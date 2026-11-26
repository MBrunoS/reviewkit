#!/usr/bin/env tsx
/**
 * Start a review run for a PR, a commit or a commit range, and build its
 * workspace: `.review/<target>/runs/<seq>/`, where the target is `pr-<N>`,
 * `commit-<sha12>` or `range-<base12>-<head12>` (target.ts).
 *
 *   reviewkit run start [<pr>] [--lite|--standard|--deep|--ultra] [--full] [--join|--replace] [--exclude <glob>]…
 *   reviewkit run start --commit <rev> | --range <base>..<head> [--lite|--standard|--deep|--ultra] [--join|--replace] [--exclude <glob>]…
 *   reviewkit run start --uncommitted [--staged] [--intent "<one line>"] [--lite|--standard|--deep|--ultra] …
 *
 * With no target, run start picks one: the current branch's open PR, else
 * uncommitted work, else the branch's commits since the default branch.
 *
 * A PR with a finished review gets an incremental review of the commits since
 * that review's head, when the history allows it. `--full` reviews the whole PR
 * again; `--since-last` is the old spelling of the default and changes nothing.
 *
 * Uncommitted work (#58) is snapshotted into a commit on HEAD, pinned at
 * `refs/review/uncommitted-<sha12>`, so editing files during the review
 * doesn't change what it reviews. Without `--intent`, only Lite runs.
 *
 * Fetches the PR head into `refs/review/pr-<N>`, or pins a local commit at
 * `refs/review/<target>` (your checkout is never touched), records the run
 * in the state database (state.ts), and writes its inputs into the run's own
 * folder, so a rerun for a new head never touches an earlier run's files.
 * meta.json holds the run id and base/head SHAs, consumed by revert-check.ts.
 *
 * This module orchestrates; the parts are their own modules (#122, step 3):
 *
 *   start-target.ts     the target: inferred, resolved, fetched, and what the PR says
 *   start-diff.ts       the diffs, and which finished review an incremental run builds on
 *   start-routing.ts    the level (depth.ts), the skipped stages and the Lite runs it escalates
 *   start-workspace.ts  the files the run's stages read
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import versionInfo from '../../package.json'
import { usageError, type Args } from './args'
import { ensureReviewDirExcluded, loadConfig, PROJECT_NOTES_PATH, projectRunsApp } from './config'
import { excludePatterns, excludeProblem, type PathKind } from './paths'
import { housekeepingDue, markHousekeeping, pruneRevertWorktrees, removeClosedPrs } from './cleanup'
import { markWorkspaceOwner, workspaceOwner } from './repo'
import { describeTarget, prKey, short } from './target'
import { fastApprovalInput } from './fast-approval'
import { levelName, levelOverride, riskPathRules, TOKEN_NOTE, ULTRA_HINT, type ReviewLevel } from './depth'
import { describeEstimate, estimateReview, type ReviewEstimate } from './estimate'
import { coverageOf } from './lite-misses'
import { ratesFrom, type Rates } from './rates'
import { renderRecord } from './report'
import { overriddenSettings, parseRunId, plannedSkips } from './runs'
import { countsAsReview, purposeDefinition, purposeOf, resolveProfile, startLevels, type Purpose } from './profiles'
import { openRun, repoRoot } from './run-context'
import { RUN_COMMANDS } from './cli'
import { assessScope, scopeFromIntent } from './scope'
import { mechanicalChanges } from './mechanical'
import { changeSignals } from './routing-signals'
import { recordUnchecked } from './evidence'
import { DEFAULT_CONTEXT_LIMITS, effectiveStages, limitsFor, loadSettings, mutationStage, secondExplainStage, type Host } from './settings'
import { targetNumber, cancelRun, getRun, hashArtifacts, lastFinished, openRepoDb, recordArtifactHashes, recordArtifacts, reviewOfHead, reviewRecordOf, resumeRun, runsOf, saveRunEstimate, stageHistory, stagesOf, startRun, usageHistory, waitForReviewer, type Db, type Run, type StartResult, type StartRun } from './state'
import { noInput } from './spawn'
import { enabledLenses } from './ultra-lenses'
import { sharedPathRules } from './shared-paths'
import { NEEDS_RUNNING_THE_APP, TESTING_FLAG, TESTING_NAME, TESTING_PURPOSE, testingOptionProblem } from './testing'
import {
  authorsWords, fetchPr, fetchPrContext, HeadChanged, HeadUnreachable, inferTarget, resolveLocal, TargetUnresolved, viewPr,
  type LocalRequest, type LocalTarget, type PrView, type Sh,
} from './start-target'
import { captureDiff, changedLines, chooseBaseline, gitDiff, ofKind, plainDiffOf, shownDiff, type DiffCapture } from './start-diff'
import { coverageAt, findEscalation, routeRun, startSkips, UNSTATED_LEVEL, unitsTouched, workspacesTouched, type Depth } from './start-routing'
import { writeWorkspace, type WorkspaceInput } from './start-workspace'

export { HeadChanged, HeadUnreachable, TargetUnresolved, type LocalRequest } from './start-target'

const isAncestor = (ancestor: string, head: string) =>
  spawnSync('git', ['merge-base', '--is-ancestor', ancestor, head], { stdio: 'ignore' }).status === 0

/** The command, run by cli.ts with its arguments already parsed. */
export function main(args: Args): void {
  // Before anything, inferring the target included: a testing run is pointless without a way to start the app.
  if (args.values[TESTING_FLAG] === true && !testingCanRun()) return
  const { positionals, values } = inferTarget(args)
  const [pr] = positionals
  const usage = `usage: reviewkit ${RUN_COMMANDS.start.usage}`
  const override = levelOverride(values)
  if (override.error) usageError(override.error)
  const { commit, range, intent } = values
  const uncommitted = values.uncommitted === true
  const full = values.full === true
  const explicitSinceLast = values['since-last'] === true
  if (full && explicitSinceLast) usageError('reviewkit run start: --full and --since-last ask for opposite things; pass one')
  const staged = values.staged === true
  if ((staged && !uncommitted) || (intent !== undefined && !uncommitted)) usageError('reviewkit run start: --staged and --intent go with --uncommitted')
  if (intent !== undefined && (typeof intent !== 'string' || !intent.trim() || /[\r\n]/.test(intent))) usageError('reviewkit run start: --intent takes one line saying what the change is for')
  const local: LocalRequest | undefined = typeof commit === 'string' ? { commit } : typeof range === 'string' ? { range }
    : uncommitted ? { uncommitted: true, staged, ...(typeof intent === 'string' ? { intent: intent.trim() } : {}) } : undefined
  if (commit !== undefined || range !== undefined || uncommitted) {
    if (!local || positionals.length || [commit !== undefined, range !== undefined, uncommitted].filter(Boolean).length > 1) usageError(usage)
    if (explicitSinceLast) usageError('reviewkit run start: --since-last is for PRs; a commit, range or uncommitted review always starts from its base')
    if (full) usageError('reviewkit run start: --full is for PRs; a commit, range or uncommitted review always covers all of it')
    if (uncommitted && intent === undefined && override.level && override.level !== UNSTATED_LEVEL) {
      usageError(`reviewkit run start: --${override.level} on uncommitted work needs --intent "<one line>". Without a stated intent only Lite runs`)
    }
  }
  const testing = values[TESTING_FLAG] === true
  if (testing) {
    const problem = testingOptionProblem({ level: override.level, startsAt: startLevels(TESTING_PURPOSE), sinceLast: explicitSinceLast, uncommitted, intent: typeof intent === 'string' ? intent : undefined })
    if (problem) usageError(problem)
  }
  const session = coordinatorSession(values.session)
  // Incremental is the default: a follow-up review covers the commits since the last finished one.
  // A testing run always covers the whole change.
  const sinceLast = !full && !testing
  const joinExisting = values.join === true
  const replace = values.replace === true
  const replaceRun = values['replace-run']
  const host = values.host
  if (host !== undefined && host !== 'claude' && host !== 'codex') usageError('--host must be claude or codex')
  if ((!local && (positionals.length !== 1 || !/^[1-9]\d*$/.test(pr))) ||
      (replaceRun !== undefined && (typeof replaceRun !== 'string' || !parseRunId(replaceRun))) ||
      [joinExisting, replace, replaceRun !== undefined].filter(Boolean).length > 1) usageError(usage)
  const exclude = Array.isArray(values.exclude) ? values.exclude : []
  for (const glob of exclude) {
    const problem = excludeProblem(glob)
    if (problem) usageError(`--exclude ${JSON.stringify(glob)} ${problem}`)
  }
  const root = repoRoot()
  const { db, repo } = openRepoDb(root)
  try {
    const result = startReview(db, repo, root, local ?? pr, { level: override.level, sinceLast, explicitSinceLast, replace, replaceRun, session, host, exclude, ...(testing ? { testing } : {}) })
    if (!('active' in result)) return
    const { active } = result
    const label = describeTarget(active.target)
    if (active.state === 'preparing') {
      console.error(`reviewkit run refused: run ${active.id} is preparing its workspace; retry after setup settles`)
      process.exitCode = 1
      return
    }
    if (active.headlessLeaseUntil !== undefined) {
      console.error(`reviewkit run refused: the headless launcher still owns run ${active.id} of ${label}`)
      process.exitCode = 1
      return
    }
    const purpose: Purpose = testing ? TESTING_PURPOSE : 'review'
    if (purposeOf(active) !== purpose) {
      // One active run per head: a testing run and a code review can't share it, nor join each other.
      console.error(`reviewkit run refused: run ${active.id} is ${purposeOf(active) === TESTING_PURPOSE ? `a ${TESTING_NAME} run` : 'a code review'} of this head of ${label} (started ${active.createdAt}). ` +
        `Finish it, or cancel that specific run, before starting ${testing ? `a ${TESTING_NAME} run` : 'a code review'}.`)
      process.exitCode = 1
      return
    }
    if (joinExisting && (active.coordinatorSession === undefined || active.coordinatorSession === session)) {
      console.log(`${label} → joined run ${active.id}, workspace ${active.workspace}`)
      return
    }
    console.error(
      `reviewkit run refused: run ${active.id} is already reviewing this head of ${label} (started ${active.createdAt}). ` +
        (active.coordinatorSession && active.coordinatorSession !== session
          ? 'Inspect its status and resume ownership after confirming its coordinator and workers stopped, or cancel that specific run.'
          : 'Pass --join to continue it, or --replace after confirming its worker stopped.'),
    )
    process.exitCode = 1
  } catch (error) {
    if (!(error instanceof HeadUnreachable) && !(error instanceof TargetUnresolved)) throw error
    console.error(`reviewkit run start: ${error.message}`)
    process.exitCode = 1
  } finally { db.close() }
}

/** Whether the project's notes say how to run the app; when not, say why a testing run can't start. */
function testingCanRun(): boolean {
  let root: string
  try { root = repoRoot() } catch (error) { usageError(`reviewkit run start: ${(error as Error).message}`) }
  if (projectRunsApp(root)) return true
  console.error(NEEDS_RUNNING_THE_APP)
  process.exitCode = 1
  return false
}

const isSessionId = (id: string) => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)

function coordinatorSession(explicit: Args['values'][string]): string | undefined {
  if (explicit !== undefined) {
    if (typeof explicit !== 'string' || !isSessionId(explicit)) usageError('--session must be a UUID')
    return explicit
  }
  const ambient = process.env.REVIEWKIT_SESSION
  return ambient && isSessionId(ambient) ? ambient : undefined
}

function requireSession(explicit: Args['values'][string]): string {
  const session = coordinatorSession(explicit)
  if (session) return session
  if (process.env.REVIEWKIT_SESSION !== undefined) usageError('REVIEWKIT_SESSION must be a UUID')
  usageError('pass --session or set REVIEWKIT_SESSION to the coordinator UUID')
}

function manageRun(positionals: string[], action: 'cancel' | 'wait' | 'resume', apply: (db: Db, run: Run) => string): void {
  const [id] = positionals
  if (positionals.length !== 1 || !parseRunId(id)) usageError(`usage: reviewkit ${RUN_COMMANDS[action].usage}`)
  const { db, run } = openRun(id)
  try {
    console.log(`run ${id}: ${apply(db, run)}`)
  } finally { db.close() }
}

export function cancel({ positionals }: Args): void {
  manageRun(positionals, 'cancel', (db, run) => {
    cancelRun(db, run.key)
    return 'cancelled'
  })
}

export function wait({ positionals, values }: Args): void {
  const { reason } = values
  if (reason !== 'confirmation' && reason !== 'reviewer') usageError('--reason must be confirmation or reviewer')
  const session = requireSession(values.session)
  manageRun(positionals, 'wait', (db, run) => {
    waitForReviewer(db, run.key, session, reason)
    return `waiting for ${reason}`
  })
}

export function resume({ positionals, values }: Args): void {
  const recover = values.recover
  if (recover !== undefined && recover !== 'unowned' && (typeof recover !== 'string' || !isSessionId(recover))) {
    usageError('--recover requires the previous session UUID or unowned')
  }
  const session = requireSession(values.session)
  manageRun(positionals, 'resume', (db, run) => {
    resumeRun(db, run.key, session, recover)
    return 'resumed'
  })
}

interface StartOptions {
  session?: string
  replaceRun?: string
  /** The level the reviewer asked for. Unset: route automatically. */
  level?: ReviewLevel
  sinceLast?: boolean
  /** `--since-last` was typed: say so when there's no review to build on. */
  explicitSinceLast?: boolean
  replace?: boolean
  headless?: boolean
  host?: Host
  /** This run's `--exclude` globs, added to the project's `exclude`. Never carried into a later run. */
  exclude?: string[]
  expectedHead?: string
  beforeNewRun?: () => void
  /** A testing run (testing.ts): plan, execute and hand-off, with no code review. */
  testing?: boolean
}

/**
 * Start a run: resolve the target, capture its diff, route it to a level,
 * then record the run and write its workspace. Returns the started run, the
 * active run that blocks it, or the finished run it would only repeat.
 */
export function startReview(db: Db, repo: number, root: string, subject: string | LocalRequest, options: StartOptions): StartResult | { unchanged: Run } {
  const { replace, headless, expectedHead } = options
  const log = headless ? console.error : console.log
  const env = headless ? { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', SSH_ASKPASS_REQUIRE: 'never' } : process.env
  // From the top of the repository: git reads pathspecs, and `git grep` its
  // search, relative to the current directory, so a start from a subdirectory
  // would capture only that part of the change.
  const sh: Sh = (cmd, args, trim = true) => {
    const output = execFileSync(cmd, args, { cwd: root, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: noInput() })
    return trim ? output.trim() : output
  }
  const cfg = loadConfig(root)
  for (const glob of cfg.exclude) {
    const problem = excludeProblem(glob)
    if (problem) throw new Error(`.reviewkit/config.json: exclude ${JSON.stringify(glob)} ${problem}. Fix it, then check with \`reviewkit check config\``)
  }
  const excluded = excludePatterns(cfg, options.exclude)
  const settings = loadSettings()
  if (headless && typeof subject !== 'string') throw new Error('headless reviews are for PRs')

  // ── target ─────────────────────────────────────────────────────────────────
  // A level change replaces the selected snapshot, even if the developer has
  // edited or committed more work while deciding. Do not snapshot it again.
  const selected = options.replaceRun ? getRun(db, repo, options.replaceRun) : undefined
  const pinned = selected?.target.startsWith('uncommitted-') ? selected : undefined
  const local = typeof subject === 'string' ? undefined : resolveLocal(subject, sh, pinned)
  const pr = typeof subject === 'string' ? subject : ''
  const key = local ? local.key : prKey(Number(pr))
  const label = describeTarget(key)
  const sinceLast = !local && options.sinceLast
  // Without a stated intent, uncommitted work gets Lite only (main refuses an explicit higher level).
  const unstated = local?.uncommitted !== undefined && local.uncommitted.intent === undefined
  const testing = options.testing === true
  if (testing && (headless || unstated)) throw new Error(`a ${TESTING_NAME} run needs an interactive session and a stated intent`)
  ensureReviewDirExcluded(root)
  // A target folder that another state database made holds that database's runs:
  // starting here would mix runs from two databases in one folder.
  const prDir = join(root, '.review', key)
  const owner = workspaceOwner(prDir)
  if (owner.owner === 'foreign') {
    throw new Error(`${prDir} holds runs recorded in another state database (${owner.path}). Set REVIEWKIT_STATE_DB to that database, or review from another checkout`)
  }
  const number = local ? targetNumber(db, repo, key, true)! : Number(pr)
  // Housekeeping, so nobody has to: leftover revert worktrees, and workspaces
  // for PRs that have closed since they were reviewed.
  // The closed-PR look lists open PRs on GitHub, so it runs at most every few hours (`reviewkit cleanup` any time).
  pruneRevertWorktrees(log)
  if (housekeepingDue(root) && removeClosedPrs(root, number, log, settings.retention, env, sinceLast)) markHousekeeping(root)

  const headRef = `refs/review/${key}`
  let head: string
  let mergeBase: string
  let baseBranch: string | undefined
  let view: PrView | undefined
  if (local) {
    head = local.head
    mergeBase = local.base
  } else {
    view = viewPr(pr, sh)
    if (expectedHead && view.headRefOid !== expectedHead) {
      throw new HeadChanged(`PR #${pr} changed from ${expectedHead} to ${view.headRefOid}`)
    }
    if (headless) {
      const existing = reviewOfHead(db, repo, Number(pr), view.headRefOid)
      if (existing) return existing
      options.beforeNewRun?.()
    }
    ({ head, mergeBase, baseBranch } = fetchPr(view, pr, sh, headless))
  }

  // ── what this run builds on ────────────────────────────────────────────────
  // --since-last builds on the PR's newest finished run (start-diff.ts, chooseBaseline).
  const last = sinceLast ? lastFinished(db, repo, Number(pr)) : undefined
  const previousDir = last && join(last.root, last.workspace)
  const record = last && reviewRecordOf(db, last.key)
  const readPrevious = (file: string) => {
    if (!previousDir) return undefined
    try {
      return readFileSync(join(previousDir, file), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const storedReport = record && renderRecord(record)
  const baselineReport = storedReport ?? readPrevious('report.md')
  const { filesGone, compatible, relevel, previous } = chooseBaseline({
    last, hasReport: baselineReport !== undefined, mergeBase, head, isAncestor, level: options.level, headless,
  })
  const incremental = previous !== undefined
  if (relevel) log(`${label} was already reviewed at this head (run ${compatible!.id}): --${options.level} reviews it again in full.`)
  if (sinceLast && !incremental && !relevel && (last !== undefined || options.explicitSinceLast)) {
    console.warn(filesGone
      ? `The last completed review (run ${last!.id}) has no saved report. Reviewing from the PR merge base.`
      : 'No compatible completed review was found. Reviewing from the PR merge base.')
  }
  if (previous && previous.head === head) {
    const report = storedReport !== undefined
      ? `reviewkit report ${previous.id} --show` : join(previous.root, previous.workspace, 'report.md')
    log(`${label} has no commits since the last completed review (run ${previous.id}, ${head}). Its report: ${report}` +
      (headless ? '' : `\n  Next: ${nothingNew(head, sh)} To review the whole PR again, pass --full or a level.`))
    return { unchanged: previous }
  }
  const baseline = previous ? {
    'report.md': baselineReport,
    'review.json': record?.review ? JSON.stringify(record.review, null, 2) + '\n' : readPrevious('review.json'),
    'plan.md': readPrevious('plan.md'),
    'explain.md': readPrevious('explain.md'),
  } : undefined
  const missingBaselineInputs = baseline && (['plan.md', 'explain.md'] as const).filter((file) => baseline[file] === undefined)
  const base = previous ? previous.head : mergeBase

  // ── diff ───────────────────────────────────────────────────────────────────
  const diff = gitDiff(sh, headless)
  const capture = captureDiff(diff, base, head, cfg, excluded)
  const { files, excludedFiles, visible, sourceDiff, testsDiff, routedPaths, routingDiff } = capture

  // ── routing ────────────────────────────────────────────────────────────────
  // A mechanical rename counts once, and risk paths skip the files only it touches (#76).
  // A rename's new name must be absent at the base: `git grep` exits 1 on no match.
  const newName = (name: string) => {
    try {
      sh('git', ['grep', '-q', '-w', '-F', '-e', name, base, '--'])
      return false
    } catch (error) {
      return (error as { status?: number }).status === 1 // any other failure keeps the rename out
    }
  }
  const mechanical = mechanicalChanges(routingDiff, routedPaths, newName)
  const changes = changeSignals(mechanical)
  const localFile = (file: string) => {
    const path = join(root, file)
    return existsSync(path) ? readFileSync(path, 'utf8') : ''
  }
  const notes = localFile(PROJECT_NOTES_PATH)
  const risk = riskPathRules(notes)
  for (const e of risk.errors) console.warn(`warning: ${PROJECT_NOTES_PATH} ${e}; skipped it. Fix it, then check with \`reviewkit check config\``)
  const patterns = risk.patterns
  const nonMechanical = new Set(mechanical.riskPaths)
  const unitCandidates = visible.filter(({ path, kind }) => kind !== 'docs' && nonMechanical.has(path)).map(({ path }) => path)
  const workspaces = workspacesTouched(root, unitCandidates, cfg.paths.units, head, base)
  const sharedRules = sharedPathRules(notes)
  for (const e of sharedRules.errors) console.warn(`warning: ${PROJECT_NOTES_PATH} ${e}; skipped it. Fix it, then check with \`reviewkit check config\``)
  const { units, shared } = unitsTouched(unitCandidates, workspaces, sharedRules)
  const { depth, routing } = routeRun({
    changes, riskPaths: mechanical.riskPaths, patterns, override: options.level, unstated, renames: mechanical.groups, units, shared,
    defaultLevel: testing ? purposeDefinition(TESTING_PURPOSE).defaultLevel : undefined,
  })
  // What Lite showed, so a deeper run that follows can count findings on it (#97).
  const coverage = depth.level === 'lite' ? coverageOf(shownDiff(diff, base, head, capture)) : undefined
  // A testing run builds on no review.
  const escalates = testing ? undefined : findEscalation({
    finished: runsOf(db, repo, number).filter((r) => countsAsReview(r) && r.state === 'finished')
      .map((r) => ({ id: r.id, head: r.head, level: r.level, finishedAt: r.finishedAt, coverage: r.config?.coverage })),
    run: { level: depth.level, incremental, head, override: routing.source === 'override' },
    isAncestor,
    moved: (lite) => coverageAt(lite, head, (from) => diff(['--find-renames', '--unified=0', from, head])),
    ready: (id) => {
      const saved = getRun(db, repo, id)
      return Boolean(saved && fastApprovalInput(saved) && reviewRecordOf(db, saved.key)?.review?.verdict.fastApproval?.outcome === 'ready')
    },
  })
  const limits = limitsFor(settings.budget, depth.level, settings.stages.higherLimits)
  const contextLimits = { ...DEFAULT_CONTEXT_LIMITS, ...limits }
  const diffBytes = Buffer.byteLength(sourceDiff) + Buffer.byteLength(testsDiff)
  const history = usageHistory(db, repo)
  const layoutFor = (level: ReviewLevel) => resolveProfile('review', level).layout({ subagents: settings.subagents, host: options.host, headless })
  const layout = layoutFor(depth.level)
  const explainInline = layout.inline

  // ── what the PR says ───────────────────────────────────────────────────────
  const { reviewComments, issues, linkedBodies, missingIssueContext } = fetchPrContext(view, sh, env)
  const intentBoundary = randomUUID()
  const body = authorsWords(view?.body ?? '')
  const expectedPaths = scopeFromIntent(body, linkedBodies)
  const changedPaths = incremental && expectedPaths.length
    ? diff(['--no-renames', '--name-only', '-z', mergeBase, head]).split('\0').filter(Boolean)
    : files.map(({ path }) => path)
  const scope = assessScope(changedPaths, expectedPaths)

  // ── stages, config and estimate ────────────────────────────────────────────
  const effective = effectiveStages(settings, projectRunsApp(root))
  // The stages the run has are its profile's (profiles.ts); a QA run's execute and hand-off run whatever the settings say.
  const profile = resolveProfile(testing ? TESTING_PURPOSE : 'review', depth.level)
  const testingPlan = testing ? { overridden: overriddenSettings(profile, effective) } : undefined
  const skip = startSkips({ plan: profile, effective, headless })
  // The money estimate needs explicit rates. A broken rates file costs the
  // estimate, not the review.
  let rates: Rates | undefined
  if (settings.rates) {
    try {
      rates = ratesFrom(settings.rates)
    } catch (error) {
      console.warn(`warning: rates file ${settings.rates} not used: ${(error as Error).message}`)
    }
  }
  const stageSamples = stageHistory(db, repo)
  const runConfig: NonNullable<StartRun['config']> = {
    schema: 1, version: versionInfo.version, host: options.host ?? null, diffBytes, project: cfg,
    subagents: settings.subagents, explainInline, stages: settings.stages, models: settings.models,
    budget: { tokens: settings.budget.tokens[depth.level] ?? null, limits, headless: settings.budget.headless },
    exclude: { patterns: excluded, files: excludedFiles.map((f) => f.path) },
    routing,
    ...(coverage ? { coverage } : {}),
    ...(escalates ? { escalates } : {}),
    ...(testing ? { purpose: TESTING_PURPOSE } : {}),
  }
  const second = secondExplainStage({ level: depth.level, mode: headless ? 'headless' : 'interactive', config: runConfig })
  const lenses = enabledLenses({ level: depth.level, config: runConfig })
  if (second.reason) skip['second-explain'] = second.reason
  const estimateFor = (level: ReviewLevel, skips: Partial<Record<string, string>>) => estimateReview({
    level, incremental, diffBytes, skip: skips, history, stageHistory: stageSamples, rates,
    explainInline: layoutFor(level).inline, secondExplain: level === 'ultra' && second.run, lenses: level === 'ultra' && lenses.length > 0,
  })
  const estimate = estimateFor(depth.level, skip)
  const liteEstimate = depth.level === 'lite' ? estimate
    : estimateFor('lite', { ...plannedSkips(resolveProfile('review', 'lite'), effectiveStages(settings, projectRunsApp(root))), ...skip })

  const start: StartRun = {
    repo, pr: number, ...(local ? { target: key } : {}), root, base, mergeBase, head, level: depth.level, incremental,
    mode: headless ? 'headless' : 'interactive',
    coordinatorSession: headless ? randomUUID() : options.session,
    waitingFor: !headless && estimate.confirm && (options.session || depth.level === 'ultra') ? 'confirmation' : undefined,
    previous: previous?.id ?? null, scope: scope ?? null, skip,
    config: runConfig,
  }

  // ── workspace ──────────────────────────────────────────────────────────────
  const workspace: WorkspaceInput = {
    root, label, view, local, cfg, testing, level: depth.level, routing, incremental, base, head, body,
    issues, missingIssueContext, reviewComments, capture, excluded, flagExcludes: options.exclude ?? [], units, shared, scope,
    boundary: intentBoundary, limits: contextLimits, notes, ruleErrors: risk.errors.length + sharedRules.errors.length,
    patterns, mechanical, liteFastApproval: settings.liteFastApproval, baseline,
    meta: { baseline: baseline ? 'baseline' : undefined, target: key, ...(local ? {} : { pr: Number(pr) }), base, head, headRef, mergeBase, incremental,
      previous: previous?.id ?? null, depth, diffBytes, explainInline, estimate, baseRefName: baseBranch, intentBoundary },
  }
  const startWorkspace = () => {
    // Prepare and hash the large files before taking the lease. Each contender
    // prepares privately, and only the winner installs files in the run folder.
    const reviewDir = join(root, '.review')
    mkdirSync(reviewDir, { recursive: true })
    const staging = mkdtempSync(join(reviewDir, 'prepare-'))
    let installedDir: string | undefined
    const discard = (directory: string) => {
      try { rmSync(directory, { recursive: true, force: true }) }
      catch (error) { console.warn(`reviewkit: could not remove setup directory ${directory}: ${(error as Error).message}`) }
    }
    try {
      const { meta, files: written, cuts, reportCuts, fastApproval } = writeWorkspace(staging, workspace, {
        sh, localFile, plainDiff: (kind) => plainDiffOf(diff, base, head, files, kind),
      })
      if (fastApproval) runConfig.fastApproval = fastApproval
      const hashes = hashArtifacts(staging, written)
      return startRun(db, start, {
        replace, replaceRun: options.replaceRun,
        install(run) {
          sh('git', ['update-ref', headRef, head])
          const outDir = join(root, run.workspace)
          mkdirSync(dirname(outDir), { recursive: true })
          renameSync(staging, outDir)
          installedDir = outDir
          if (owner.owner === 'unknown') markWorkspaceOwner(prDir)
          for (const cut of cuts) recordUnchecked(db, run.key, 'plan', cut, 'limit')
          for (const cut of reportCuts) recordUnchecked(db, run.key, 'report', cut, 'limit')
          writeFileSync(join(outDir, 'meta.json'), JSON.stringify({ run: run.id, ...meta }, null, 2) + '\n')
          recordArtifactHashes(db, run, hashes)
          saveRunEstimate(db, run.key, estimate)
          recordArtifacts(db, run, ['meta.json'])
        },
      })
    } catch (error) {
      if (installedDir) discard(installedDir)
      throw error
    } finally {
      discard(staging)
    }
  }

  const started = startWorkspace()
  if (!('started' in started)) return started
  const run = started.started
  log(startSummary({
    label, run, previous, headless, missingBaselineInputs, storedReport: storedReport !== undefined,
    skipped: stagesOf(db, run.key).filter((st) => st.state === 'skipped'),
    depth, unstated, local, testing, testingPlan, layout, estimate, liteEstimate, session: options.session,
    mutation: depth.level === 'ultra' ? mutationStage(run) : undefined, secondExplain: second.run, lenses,
    capture, excluded,
  }))
  return started
}

/** Where the fixes someone means by "re-review" are, when the PR has none: committed here, uncommitted, or neither. */
function nothingNew(prHead: string, sh: Sh): string {
  let ahead = 0
  try {
    if (isAncestor(prHead, 'HEAD')) ahead = Number(sh('git', ['rev-list', '--count', `${prHead}..HEAD`]))
  } catch { /* no HEAD to compare */ }
  let dirty = false
  try {
    dirty = sh('git', ['status', '--porcelain', '--untracked-files=normal']) !== ''
  } catch { /* not a work tree */ }
  const parts = []
  if (ahead) parts.push(`this branch has ${ahead} commit${ahead === 1 ? '' : 's'} the PR doesn't: push and run this again, or review ${ahead === 1 ? 'it' : 'them'} now with --range ${short(prHead)}..HEAD.`)
  if (dirty) parts.push(`${ahead ? 'There are also' : 'there are'} uncommitted changes: --uncommitted reviews them.`)
  return parts.length ? parts.join(' ') : 'if you fixed something, push it and run this again.'
}

/**
 * What `run start` says once the run has started: what it builds on, its
 * level and stages, the estimate and the size of the change. Pure.
 */
export function startSummary(input: {
  label: string
  run: Pick<Run, 'id' | 'workspace' | 'waitingFor'>
  previous: Pick<Run, 'id' | 'head'> | undefined
  headless: boolean | undefined
  missingBaselineInputs: string[] | undefined
  /** The previous review's report came from the database, not report.md. */
  storedReport: boolean
  skipped: { stage: string; reason?: string | null }[]
  depth: Depth
  unstated: boolean
  local: Pick<LocalTarget, 'base' | 'head' | 'uncommitted'> | undefined
  testing: boolean
  testingPlan: { overridden: string[] } | undefined
  layout: { inline: boolean; reason?: string }
  estimate: ReviewEstimate
  liteEstimate: Pick<ReviewEstimate, 'inputTokens'>
  session: string | undefined
  mutation: { run: boolean; reason?: string } | undefined
  secondExplain: boolean
  lenses: string[]
  capture: Pick<DiffCapture, 'files' | 'visible' | 'excludedFiles'>
  excluded: string[]
}): string {
  const { label, run, previous, headless, depth, local, testingPlan, estimate, excluded } = input
  const { files, visible, excludedFiles } = input.capture
  const lines = (k: PathKind) => changedLines(ofKind(files, k))
  return `${label} → run ${run.id}, workspace ${run.workspace}\n` +
    (previous ? `  Previous review: run ${previous.id}, baseline files in ${join(run.workspace, 'baseline')}\n` +
      `  Incremental: reviews the commits since ${short(previous.head)} and rechecks that review's open findings.${headless ? '' : ' Pass --full to review the whole PR again.'}\n` : '') +
    (input.missingBaselineInputs?.length ? `  Previous ${input.missingBaselineInputs.join(' and ')} unavailable; using the ${input.storedReport ? 'stored ' : ''}report as baseline.\n` : '') +
    (input.skipped.length ? `  Skipped from the start: ${input.skipped.map((st) => `${st.stage} (${st.reason})`).join(', ')}\n` : '') +
    `  Review level: ${depth.level} (${input.unstated ? 'uncommitted work without --intent: Lite only' : depth.reason})\n` +
    (local?.uncommitted ? `  Snapshot of ${local.uncommitted.staged ? 'staged' : 'uncommitted'} changes on ${short(local.base)}: ${local.head}. Later edits don't change this review. No revert check.\n` : '') +
    (depth.risk && !headless && !input.testing ? `  ${ULTRA_HINT}\n` : '') +
    (input.mutation ? `  Mutation check: ${input.mutation.run ? 'enabled' : input.mutation.reason}.\n` : '') +
    (input.secondExplain ? '  Second explainer: enabled with a distinct model.\n' : '') +
    (input.lenses.length ? `  Ultra lenses: ${input.lenses.join(', ')}.\n` : '') +
    (testingPlan ? `  ${TESTING_NAME}: plan, execute and hand-off only; no code review and no code findings.` +
      (testingPlan.overridden.length ? ` ${testingPlan.overridden.join(' and ')} ${testingPlan.overridden.length === 1 ? 'runs' : 'run'} although your settings turn ${testingPlan.overridden.length === 1 ? 'it' : 'them'} off.` : '') + '\n'
    : depth.level === 'lite' ? '  Lite: one pass in this session. No revert check, verification, nearby, execute or hand-off.\n'
      : `  Explanation: ${input.layout.inline ? `inline (${input.layout.reason})` : 'in a background explainer'}\n` +
        (depth.level === 'standard' ? '  Standard: explanation targets removed behaviour, claims, signals and shared-code impact; no nearby; execute only for an untested high-risk case; verification only for demoted Blockers. Use --deep for the full workflow.\n' : '')) +
    describeEstimate(estimate).map((line) => `  ${line}\n`).join('') +
    (estimate.size ? `  This is ${estimate.size}, so it will take more tokens.\n` : '') +
    `  ${TOKEN_NOTE}\n` +
    (estimate.confirm && !headless ? `  Confirmation required: ${estimate.why}.${input.testing ? '' : ` ${levelName('lite')} estimate: ~${input.liteEstimate.inputTokens.toLocaleString('en-US')} tokens.`}\n` : '') +
    (run.waitingFor === 'confirmation' && depth.level === 'ultra' && !input.session
      ? `  To accept, set REVIEWKIT_SESSION to a UUID in your shell, then run reviewkit run resume ${run.id}.\n` : '') +
    `  source/config/docs: ${visible.length} files, ${lines('source') + lines('config') + lines('docs')} lines changed\n` +
    `  tests: ${ofKind(files, 'test').length} files, ${lines('test')} lines\n` +
    `  generated (hidden): ${ofKind(files, 'generated').length} files, ${lines('generated')} lines` +
    (excluded.length ? `\n  excluded: ${excludedFiles.length} files, ${changedLines(excludedFiles)} lines (${excluded.join(', ')})` : '')
}
