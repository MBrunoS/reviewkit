/**
 * Move a review run through its stages, and show where runs stand.
 *
 *   reviewkit stage begin <run> <stage>                → refuses a step out of order; prints the attempt id
 *   reviewkit stage done <run> <stage> [--model <id>] [--attempt <id>]
 *   reviewkit stage fail <run> <stage> [--attempt <id>]
 *   reviewkit stage skip <run> <stage>… --reason <why>
 *   reviewkit next <run> [--json]                      → the stages that can begin now, or "done"
 *   reviewkit status <pr|run> [--json]                 → a PR's runs and their stages
 *
 * `reviewkit work` and `submit` (work.ts) combine these steps for the coordinator.
 *
 * The rules live in runs.ts, and the records in state.ts. `stage done` needs
 * the stage's file (plan.md, audit.md…) in the run's workspace, and records
 * its hash. `reviewkit usage` reads the `stage begin` calls in the agents'
 * session logs to split a review's tokens by stage.
 */
import { isTestingRun, TESTING_NAME, TESTING_PURPOSE } from './testing'
import { describeTarget, isPrTarget, isTargetKey, prKey } from './target'
import { main as statsMain } from './stats'
import { main as usageMain } from './usage'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { NEEDS_DEEP_FILES, spec } from './stage-spec'
import { checkpoint, describeBudget } from './budget'
import { fastApprovalInput } from './fast-approval'
import { checkRunReview, hasStructuredReview } from './check-review'
import { sessionArg, usageError, type Args } from './args'
import { recordLifecycle } from './lifecycle'
import { openRun, repoRoot } from './run-context'
import { needsDeep, renderRecord, requireHumanConfirmation } from './report'
import { copiedTextProblem } from './check-report'
import { hasParaphrase, isStage, nextStages, OUTPUT, parseRunId, pinnedStages, STAGES, type RunState, type Stage, type StageAction } from './runs'
import { checkStep, coordinatorWait, finishedRuns, hashArtifacts, recordArtifactHashes, leaseExpired, openRepoDb, recordArtifacts, Refused, reportDone, reviewRecordOf, runsOf, saveReviewRecord, stagesOf, stageStep, targetNumber, workspaceFrom, type Db, type Run } from './state'
import { independent, knownModel, modelName } from './verification'
import { mutationStage, secondExplainStage } from './settings'
import { enabledLenses, lensOutputProblem } from './ultra-lenses'

const ACTIONS: readonly StageAction[] = ['begin', 'done', 'fail', 'skip']

function refuse(why: string): never {
  console.error(`reviewkit stage refused: ${why}`)
  process.exit(1)
}

export function main({ positionals, values }: Args): void {
  const [action, id, ...names] = positionals
  const model = typeof values.model === 'string' ? values.model.trim() : values.model
  if (model !== undefined && (action !== 'done' || !knownModel(model))) {
    usageError('--model requires a known model ID and is only for stage done')
  }
  if (action === 'spec') {
    if (values.session !== undefined) usageError('--session is for stage lifecycle commands')
    return spec({ positionals: positionals.slice(1), values })
  }
  const session = sessionArg(values)
  if (values.json || values.host) usageError('--json and --host are only for stage spec')
  const reason = typeof values.reason === 'string' ? values.reason.trim() : undefined
  const usage = 'usage: reviewkit stage begin <run> <stage>, stage fail <run> <stage> [--attempt <id>], stage done <run> <stage> [--model <id>] [--attempt <id>], or stage skip <run> <stage>… --reason <why>'
  if (!ACTIONS.includes(action as StageAction) || !id || !names.length) usageError(usage)
  if (action !== 'skip' && names.length !== 1) usageError(usage)
  if (action === 'skip' && !reason) usageError('reviewkit stage skip needs --reason: the report\'s "Skipped:" line gives it')
  const bad = names.find((n) => !isStage(n))
  if (bad !== undefined) usageError(`not a stage: ${bad}. The stages: ${STAGES.join(', ')}`)
  const stages = names as Stage[]
  const attempt = typeof values.attempt === 'string' ? values.attempt : undefined
  if (attempt !== undefined && action !== 'done' && action !== 'fail') usageError('--attempt is only for stage done and stage fail')

  const { db, run, root } = openRun(id)
  if (stages.includes('finish')) {
    try { guardFinish(run, action as StageAction) } catch (error) { refuse((error as Error).message) }
  }
  try { for (const stage of stages) guardPinned(run, stage, action as StageAction) } catch (error) { refuse((error as Error).message) }
  let after = run
  // Printed, so a stage begun here can be submitted with its attempt.
  const begun = action === 'begin' ? randomUUID() : undefined
  try {
    if (action === 'done') after = completeStage(db, run, root, stages[0], { model: model as string | undefined, session, attempt })
    else for (const stage of stages) after = stageStep(db, run.key, action as StageAction, stage, reason, { session, attempt: begun ?? attempt })
  } catch (error) {
    if (error instanceof Refused) refuse(error.message)
    throw error
  }

  const next = nextStages(after.state, stagesOf(db, run.key))
  const then = after.state === 'finished' ? 'run finished' : next.done ? 'every stage settled' : `next: ${next.ready.join(', ') || 'wait for ' + next.running.join(', ')}`
  const what = action === 'begin' ? `${stages[0]} stage, attempt ${begun}` : `${stages.join(', ')} ${AFTER_WORD[action as StageAction]}`
  console.log(`${describeTarget(run.target)}: ${what} (run ${id}; ${then})`)
}

/**
 * A stage session begins, completes and fails only its own stages, so it
 * can't claim a later one and exit with it running. Skips stay open: a
 * trivial plan skips the analysis stages. Throws `Refused`.
 */
export function guardPinned(run: Pick<Run, 'id' | 'mode'>, stage: Stage, action: StageAction): void {
  const pinned = pinnedStages(run)
  if (pinned && action !== 'skip' && !pinned.includes(stage)) {
    const own = pinned.join(' and ')
    throw new Refused(`this headless session runs only ${own}; the launcher starts a new session for ${stage}. Submit ${own} and stop`)
  }
}

/**
 * Finish belongs to the human reviewer. A headless launch never acts on it,
 * and beginning it on a headless draft needs the reviewer's results first.
 * Every path that begins or takes over finish runs this: stage begin, work,
 * and work --adopt. Throws `Refused`.
 */
export function guardFinish(run: Run, action: StageAction): void {
  if (run.mode === 'headless' && process.env.REVIEWKIT_HEADLESS_RUN === run.id) {
    throw new Refused('headless Phase A stops after report; finish belongs to the human reviewer')
  }
  if (action === 'begin' && run.mode === 'headless' && run.headlessLeaseUntil === undefined) {
    try { requireHumanConfirmation(join(run.root, run.workspace)) } catch (error) { throw new Refused((error as Error).message) }
  }
}

/**
 * Mark a running stage done: its output file must exist, report and finish
 * must pass their review checks, and with an `attempt` it must be the stage's
 * current attempt. Records the output's hash. Throws `Refused` and changes
 * nothing when a check fails, so the stage stays running and can be fixed.
 */
export function completeStage(db: Db, run: Run, root: string, stage: Stage, { model, session, attempt, inlineReason }: { model?: string; session?: string; attempt?: string; inlineReason?: string } = {}): Run {
  // Owner, state and attempt first: a stale worker must hear that, not to write the output the live attempt owns.
  const { stages } = checkStep(db, run.key, 'done', stage, { session, attempt })
  if (stage === 'second-explain') {
    const primary = stages.find((row) => row.stage === 'explain')?.model
    // A run can resume under a different host: its alternate must still come from the pinned settings.
    const hosts = ['claude', 'codex'] as const
    const expected = hosts.some((host) => secondExplainStage(run, host).run
      && knownModel(model) && modelName(model) === modelName(run.config!.models[host].explain))
    if (!expected || !knownModel(model) || !knownModel(primary) || !independent(model, { sourceModels: [primary] })) {
      throw new Refused('second-explain requires --model naming the pinned alternate model, distinct from the recorded primary')
    }
  }
  const ws = join(run.root, run.workspace)
  const file = OUTPUT[stage]
  if (file && (!existsSync(join(ws, file)) || statSync(join(ws, file)).size === 0)) {
    throw new Refused(`${stage} has no ${file} in ${workspaceFrom(run, root)}. Write it, then mark the stage done`)
  }
  if (stage === 'lenses') {
    const problem = lensOutputProblem(readFileSync(join(ws, OUTPUT.lenses!), 'utf8'), enabledLenses(run.level, run.config?.stages))
    if (problem) throw new Refused(problem)
  }
  if ((stage === 'explain' || stage === 'second-explain') && !hasParaphrase(readFileSync(join(ws, file!), 'utf8'))) {
    throw new Refused(`${file} has no "## What the diff does" section with a description under it. Write it from the code, before reading intent.md, then mark the stage done`)
  }
  // The report's "Deep suggested" line copies these as written, and the report stage can't edit another stage's output.
  const deepFile = NEEDS_DEEP_FILES[stage]
  // An unreadable output is refused by the hashing below, with its own message.
  const deepText = deepFile ? (() => { try { return readFileSync(join(ws, deepFile), 'utf8') } catch { return '' } })() : ''
  if (deepText) {
    for (const line of needsDeep(deepText)) {
      const problem = copiedTextProblem(line)
      if (problem) throw new Refused(`${deepFile}'s "## Needs Deep" line "${line}" ${problem}; the report copies it as written. Fix the line, then mark the stage done`)
    }
  }
  // Hash the outputs before the done step, and record them inside it: a file that can't be read refuses the step instead of following it.
  const files = [...(file && stage !== 'report' ? [file] : []), ...(stage === 'finish' ? Object.values(OUTPUT).filter((f) => f !== 'report.md') : [])]
  let hashes: ReturnType<typeof hashArtifacts>
  try {
    hashes = hashArtifacts(ws, files)
  } catch (error) {
    throw new Refused(`could not read ${stage}'s output to record it: ${(error as Error).message}`)
  }
  return stageStep(db, run.key, 'done', stage, undefined, {
    model,
    inlineReason,
    session,
    attempt,
    beforeDone(current) {
      recordArtifactHashes(db, current, hashes)
      if (stage !== 'report' && stage !== 'finish') return
      // Runs begun before structured rendering can still finish their Markdown report.
      if (!hasStructuredReview(db, current)) {
        if (fastApprovalInput(current)) throw new Refused('an opt-in Lite verdict requires a structured report')
        recordArtifacts(db, current, ['report.md'])
        if (stage === 'finish') {
          saveReviewRecord(db, current.key, { markdown: readFileSync(join(ws, 'report.md'), 'utf8') })
          recordLifecycle(db, current)
        }
        return
      }
      try {
        const problems = checkRunReview(db, current, stage === 'finish')
        if (problems.length) throw new Refused(problems.join('\n'))
        if (stage === 'finish') {
          const saved = reviewRecordOf(db, current.key)
          const review = JSON.parse(readFileSync(join(ws, 'review.json'), 'utf8'))
          if (!saved || !('prose' in saved) || !isDeepStrictEqual(saved.review, review) ||
              renderRecord(saved) !== readFileSync(join(ws, 'report.md'), 'utf8')) {
            throw new Refused('stored render inputs differ from the final artifacts; render the final review again with reviewkit report --final')
          }
          recordLifecycle(db, current)
        }
      } catch (error) {
        throw new Refused((error as Error).message)
      }
    },
  })
}

const AFTER_WORD: Record<StageAction, string> = { begin: 'begun', done: 'done', fail: 'failed', skip: 'skipped' }

export function next({ positionals, values }: Args): void {
  if (positionals.length !== 1) usageError('usage: reviewkit next <run> [--json]')
  const { db, run } = openRun(positionals[0])
  try {
    // The stage boundary: a headless run applies its budget policy here, an interactive one asks.
    const stages = stagesOf(db, run.key)
    const details = runDetails(db, run, stages)
    const { state } = details
    const owns = !run.coordinatorSession || run.coordinatorSession === process.env.REVIEWKIT_SESSION
    const waiting = coordinatorWait(run)
    const budget = state === 'active' && owns && !waiting ? checkpoint(db, run) : undefined
    const next = nextStages(state, stagesOf(db, run.key))
    const settled = waiting || !owns ? { ...next, ready: [] } : next
    const result = budget?.decisionRequired ? { ...settled, ready: [] } : settled
    if (values.json) {
      console.log(JSON.stringify({ run: run.id, ...details, ...result, ...(budget && budget.state !== 'none' ? { budget } : {}) }, null, 2))
      return
    }
    if (state !== 'active') console.log(`run ${run.id} is ${state}${dispositionText(details)}`)
    else if (details.waitingFor) console.log(`run ${run.id} is waiting for ${details.waitingFor}`)
    else if (!owns) console.log(`run ${run.id} is owned by another coordinator`)
    else if (budget?.decisionRequired) console.log(describeBudget(budget, run.id))
    else if (result.done) console.log('done')
    else if (!result.ready.length) console.log(`wait for ${result.running.join(', ')}`)
    else console.log(`${result.ready.join(', ')}${result.running.length ? ` (running: ${result.running.join(', ')})` : ''}`)
  } finally {
    db.close()
  }
}

export function runDetails(db: Db, run: Run, stages: ReturnType<typeof stagesOf>) {
  const expired = run.state === 'active' && leaseExpired(run)
  const state: RunState = expired ? 'interrupted' : run.state
  const draft = run.mode === 'headless' && run.headlessLeaseUntil === undefined && !run.coordinatorSession
    && reportDone(db, run.key)
  const stopped = state === 'abandoned' || state === 'interrupted'
  const activity = state !== 'active' ? undefined : draft ? 'draft' : run.waitingFor ? 'waiting'
    : stages.some((row) => row.state === 'running') ? 'analyzing' : 'ready'
  return {
    state, activity, coordinatorSession: run.coordinatorSession, waitingFor: state === 'active' ? run.waitingFor : undefined,
    disposition: expired ? 'interrupted' : stopped ? run.disposition : undefined,
    dispositionDetail: expired ? 'Headless coordinator lease expired' : stopped ? run.dispositionDetail : undefined,
    dispositionAt: expired ? new Date(run.headlessLeaseUntil!).toISOString() : stopped ? run.dispositionAt : undefined,
    replacedBy: run.replacedBy, finishedAt: run.finishedAt,
  }
}

function dispositionText({ disposition, dispositionAt, dispositionDetail, replacedBy }: Pick<Run, 'disposition' | 'dispositionAt' | 'dispositionDetail' | 'replacedBy'>): string {
  return (disposition ? ` · ${disposition}${dispositionAt ? ` at ${dispositionAt}` : ''}` : '')
    + (dispositionDetail ? ` (${dispositionDetail})` : '')
    + (replacedBy ? ` · superseded by ${replacedBy}` : '')
}

/** Flags about every finished review, not one PR: `--verbose` and the exports, from stats.ts. */
const ALL_REVIEWS_FLAGS = ['verbose', 'csv', 'html', 'open', 'out', 'since', 'pr', 'all-repos'] as const

/**
 * With a PR or run: its runs, newest first (stale: an active run that a newer
 * run of the PR has overtaken). Without: the finished reviews, and with
 * `--verbose` or an export flag, the numbers across them (stats.ts).
 */
export function status({ positionals, values }: Args): void {
  const oneRun = (['line', 'record'] as const).find((flag) => values[flag] !== undefined)
  // A headless session may run status, but not write or open a file with it (#105).
  const writes = (['out', 'open', 'html'] as const).find((flag) => values[flag] !== undefined)
  if (writes && process.env.REVIEWKIT_HEADLESS_RUN) usageError(`reviewkit status: --${writes} writes or opens a file, which a headless review doesn't do`)
  if (!positionals.length) {
    if (oneRun) usageError(`reviewkit status: --${oneRun} needs a PR or run`)
    if (ALL_REVIEWS_FLAGS.some((flag) => values[flag] !== undefined) || values.json) return statsMain({ positionals, values })
    return listRuns({ positionals, values })
  }
  const allReviews = ALL_REVIEWS_FLAGS.find((flag) => flag !== 'verbose' && values[flag] !== undefined)
  if (allReviews) usageError(`reviewkit status: --${allReviews} is about every finished review; drop the PR, or narrow it with --pr <n>`)
  // --verbose adds the tokens the review used (usage.ts). --json, --line and --record print only those.
  if (values.verbose || oneRun) {
    if (values.line && values.json) usageError('reviewkit status: choose --line or --json')
    if (!values.json && !values.line) {
      runsOfPr({ positionals, values })
      console.log('')
    }
    return usageMain({ positionals, values })
  }
  runsOfPr({ positionals, values })
}

function runsOfPr({ positionals, values }: Args): void {
  const target = positionals[0]
  if (positionals.length !== 1 || !(/^[1-9]\d*$/.test(target) || isTargetKey(target) || parseRunId(target))) usageError('usage: reviewkit status [<pr|target|run>] [--verbose] [--json | --line] [--record] | status [--verbose | --json | --csv <table> | --open] [--since <date>] [--pr <n>] [--all-repos]')
  const root = repoRoot()
  const { db, repo } = openRepoDb(root)
  const key = parseRunId(target)?.target ?? (isTargetKey(target) ? target : prKey(Number(target)))
  const pr = targetNumber(db, repo, key)
  const all = pr === undefined ? [] : runsOf(db, repo, pr)
  const runs = parseRunId(target) ? all.filter((r) => r.id === target) : all
  const rows = runs.map((run) => {
    const stages = stagesOf(db, run.key)
    const newest = all.find(({ state }) => state === 'active' || state === 'finished')?.id === run.id
    const details = runDetails(db, run, stages)
    const next = nextStages(details.state, stages)
    if (coordinatorWait(run)) next.ready = []
    return {
      run: run.id,
      ...details,
      state: details.state === 'active' && !newest ? 'stale' : details.state,
      head: run.head,
      base: run.base,
      level: run.level,
      ...(isTestingRun(run) ? { purpose: TESTING_PURPOSE } : {}),
      mode: run.mode,
      ...(run.level === 'ultra' ? { mutationCheck: mutationStage(run) } : {}),
      incremental: run.incremental,
      previous: run.previous,
      workspace: workspaceFrom(run, root),
      createdAt: run.createdAt,
      next,
      stages: stages.map(({ stage, state, reason, model, endedAt, inlineReason }) => ({
        stage, state, ...(reason ? { reason } : {}), ...(model ? { model } : {}), ...(inlineReason ? { inlineReason } : {}),
        ...(state === 'failed' && endedAt ? { endedAt } : {}),
      })),
    }
  })
  if (values.json) {
    console.log(JSON.stringify({ ...(isPrTarget(key) ? { pr } : {}), target: key, runs: rows }, null, 2))
    return
  }
  if (!rows.length) {
    console.log(`no review runs of ${describeTarget(key)} here`)
    return
  }
  for (const r of rows) {
    const next = r.activity === 'draft' ? ' · headless draft'
      : r.waitingFor ? ` · waiting for ${r.waitingFor}`
      : r.state === 'active' ? ` · next: ${r.next.done ? 'done' : r.next.ready.join(', ') || `wait for ${r.next.running.join(', ')}`}` : ''
    console.log(`run ${r.run}  ${r.state}  ${r.level}${'purpose' in r ? ` ${TESTING_NAME}` : ''}${r.incremental ? `, since run ${r.previous}` : ''}  head ${r.head.slice(0, 12)}  ${r.workspace}${next}${dispositionText(r)}`)
    console.log(`  ${r.stages.map((s) => `${s.stage} ${s.state}${s.reason ? ` (${s.reason})` : ''}${s.inlineReason ? ` (ran inline: ${s.inlineReason})` : ''}${s.endedAt ? ` at ${s.endedAt}` : ''}`).join(' · ')}`)
  }
}


/** The repository's finished review history. */
export function listRuns({ positionals }: Args): void {
  if (positionals.length) usageError('usage: reviewkit status')
  const { db, repo } = openRepoDb(repoRoot())
  try {
    const runs = finishedRuns(db, repo)
    if (!runs.length) {
      console.log('no finished review runs in this repository yet.\nStart one with /review <N> in Claude Code or $review <N> in Codex; `reviewkit doctor` checks the setup first.')
      return
    }
    console.log('RUN\tPR\tHEAD\tLEVEL\tFINISHED\tFINDINGS')
    for (const run of runs) {
      console.log([run.id, isPrTarget(run.target) ? run.pr : run.target, run.head, isTestingRun(run) ? `${run.level} ${TESTING_NAME}` : run.level, run.finishedAt ?? '-', run.findingCount].join('\t'))
    }
  } finally {
    db.close()
  }
}
