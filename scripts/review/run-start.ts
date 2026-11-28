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
 * in the state database (run-lifecycle.ts), and writes its inputs into the run's own
 * folder, so a rerun for a new head never touches an earlier run's files.
 * meta.json holds the run id and base/head SHAs, consumed by revert-check.ts.
 *
 * This module orchestrates; the parts are their own modules (#122, step 3):
 *
 *   start-target.ts     the target: inferred, resolved, fetched, and what the PR says
 *   start-diff.ts       the diffs, and which finished review an incremental run builds on
 *   start-routing.ts    the level (depth.ts), the skipped stages and the Lite runs it escalates
 *   start-plan.ts       the four above in order, up to the estimate: what the TUI's preview shows too
 *   start-workspace.ts  the files the run's stages read
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import versionInfo from '../../package.json'
import { usageError, type Args } from './args'
import { ensureReviewDirExcluded, projectRunsApp } from './config'
import { excludeProblem, type PathKind } from './paths'
import { runner } from './proc'
import { housekeepingDue, markHousekeeping, pruneRevertWorktrees, removeClosedPrs, settleRuns } from './cleanup'
import { markWorkspaceOwner, workspaceOwner } from './repo'
import { describeTarget, short } from './target'
import { fastApprovalInput } from './fast-approval'
import { levelName, levelOverride, TOKEN_NOTE, ULTRA_HINT, type ReviewLevel } from './depth'
import { describeEstimate, type ReviewEstimate } from './estimate'
import { coverageOf } from './lite-misses'
import { overriddenSettings, parseRunId, plannedSkips } from './runs'
import { countsAsReview, purposeDefinition, purposeOf, resolveProfile, startLevels, type Purpose } from './profiles'
import { openRun, repoRoot } from './run-context'
import { RUN_COMMANDS } from './cli'
import { assessScope, scopeFromIntent } from './scope'
import { recordUnchecked } from './evidence'
import { DEFAULT_CONTEXT_LIMITS, limitsFor, mutationStage, unfinishedDays, type Host } from './settings'
import { targetNumber, openRepoDb, type Db } from './db'
import { getRun, hashArtifacts, recordArtifactHashes, recordArtifacts, reviewRecordOf, runsOf, stagesOf, type Run } from './run-records'
import { cancelRun, reviewOfHead, resumeRun, startRun, waitForReviewer, type StartResult, type StartRun } from './run-lifecycle'
import { saveRunEstimate } from './history'
import { NEEDS_RUNNING_THE_APP, TESTING_FLAG, TESTING_NAME, TESTING_PURPOSE, testingOptionProblem } from './testing'
import {
  authorsWords, fetchPr, fetchPrContext, HeadChanged, HeadUnreachable, inferTarget, TargetUnresolved, viewPr,
  type LocalRequest, type LocalTarget, type Sh,
} from './start-target'
import { changedLines, ofKind, plainDiffOf, shownDiff, type DiffCapture } from './start-diff'
import { coverageAt, findEscalation, UNSTATED_LEVEL, type Depth } from './start-routing'
import { isAncestor, planReview } from './start-plan'
import { writeWorkspace, type WorkspaceInput } from './start-workspace'
import { SpanBuffer } from './timings'

export { HeadChanged, HeadUnreachable, TargetUnresolved, type LocalRequest } from './start-target'

/** The command, run by cli.ts with its arguments already parsed. */
export function main(args: Args): void {
  // Setup's time counts from here, its arguments (#152).
  const startedAt = Date.now()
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
  const post = values.post === true
  if (post && local) usageError('reviewkit run start: --post is for PRs; a commit, range or uncommitted review has no PR to post on')
  const exclude = Array.isArray(values.exclude) ? values.exclude : []
  for (const glob of exclude) {
    const problem = excludeProblem(glob)
    if (problem) usageError(`--exclude ${JSON.stringify(glob)} ${problem}`)
  }
  const root = repoRoot()
  const { db, repo } = openRepoDb(root)
  try {
    const result = startReview(db, repo, root, local ?? pr, { level: override.level, sinceLast, explicitSinceLast, replace, replaceRun, session, host, exclude, startedAt, ...(testing ? { testing } : {}), ...(post ? { post } : {}) })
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
  const why = values.why === undefined ? undefined : typeof values.why === 'string' ? values.why.replace(/\s+/g, ' ').trim() : ''
  if (why !== undefined && (!why || why.length > 80)) usageError('--why takes a few words saying what the run waits for, such as "choose the hand-off preparation"')
  const session = requireSession(values.session)
  manageRun(positionals, 'wait', (db, run) => {
    waitForReviewer(db, run.key, session, reason, why)
    return `waiting for ${reason}${why ? ` (${why})` : ''}`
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
  /** `--post`: the reviewer asked to post the review, a task on the run until `reviewkit post` sends it (#158). */
  post?: boolean
  /** When setup began (`Date.now()`), for its span: run start's argument parsing. Default: now. */
  startedAt?: number
}

/**
 * Start a run: plan it (start-plan.ts: the target, what it builds on, its
 * diff, its level and estimate), then record the run and write its workspace.
 * Returns the started run, the active run that blocks it, or the finished run
 * it would only repeat.
 */
export function startReview(db: Db, repo: number, root: string, subject: string | LocalRequest, options: StartOptions): StartResult | { unchanged: Run } {
  const { replace, headless, expectedHead } = options
  const log = headless ? console.error : console.log
  const env = headless ? { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', SSH_ASKPASS_REQUIRE: 'never' } : process.env
  // From the top of the repository: git reads pathspecs, and `git grep` its
  // search, relative to the current directory, so a start from a subdirectory
  // would capture only that part of the change.
  const sh: Sh = runner(root, env)
  if (headless && typeof subject !== 'string') throw new Error('headless reviews are for PRs')
  const testing = options.testing === true
  const purpose: Purpose = testing ? TESTING_PURPOSE : 'review'
  // Setup's steps, held until the run is activated (timings.ts). From run start's arguments,
  // `args` covers what comes before the plan: inferring the target, the repository, the database.
  const timer = new SpanBuffer(options.startedAt, options.startedAt === undefined ? undefined : 'args')

  // ── plan: target, baseline, diff, routing, estimate ────────────────────────
  // A level change replaces the selected snapshot, even if the developer has
  // edited or committed more work while deciding. Do not snapshot it again.
  const selected = options.replaceRun ? getRun(db, repo, options.replaceRun) : undefined
  const pinned = selected?.target.startsWith('uncommitted-') ? selected : undefined
  let prDir = ''
  let owner: ReturnType<typeof workspaceOwner> | undefined
  let number = 0
  const planned = planReview<StartResult>({
    subject, level: options.level, sinceLast: options.sinceLast, explicitSinceLast: options.explicitSinceLast, headless, host: options.host,
    exclude: options.exclude, pinned, stopWhenUnchanged: true,
    defaultLevel: testing ? purposeDefinition(TESTING_PURPOSE).defaultLevel : undefined,
  }, {
    root, sh, db: { db, repo }, log, warn: console.warn, step: (name) => timer.step(name),
    onTarget({ key, local, unstated, settings }) {
      if (testing && (headless || unstated)) throw new Error(`a ${TESTING_NAME} run needs an interactive session and a stated intent`)
      ensureReviewDirExcluded(root)
      // A target folder that another state database made holds that database's runs:
      // starting here would mix runs from two databases in one folder.
      prDir = join(root, '.review', key)
      const found = workspaceOwner(prDir)
      if (found.owner === 'foreign') {
        throw new Error(`${prDir} holds runs recorded in another state database (${found.path}). Set REVIEWKIT_STATE_DB to that database, or review from another checkout`)
      }
      owner = found
      number = local ? targetNumber(db, repo, key, true)! : Number(subject)
      // Housekeeping, so nobody has to: leftover revert worktrees, and workspaces
      // for PRs that have closed since they were reviewed.
      // The closed-PR look lists open PRs on GitHub, so it runs at most every few hours (`reviewkit cleanup` any time).
      pruneRevertWorktrees(log)
      // Every start settles runs left waiting or idle (#153); closed and moved PRs only when it lists them.
      const days = unfinishedDays(settings)
      if (housekeepingDue(root) && removeClosedPrs(root, number, log, settings.retention, env, !local && options.sinceLast, days)) markHousekeeping(root)
      else settleRuns(root, { log, days })
    },
    pullRequest(pr) {
      const view = viewPr(pr, sh)
      if (expectedHead && view.headRefOid !== expectedHead) {
        throw new HeadChanged(`PR #${pr} changed from ${expectedHead} to ${view.headRefOid}`)
      }
      if (headless) {
        const existing = reviewOfHead(db, repo, Number(pr), view.headRefOid)
        if (existing) return { end: existing }
        options.beforeNewRun?.()
      }
      return { view, ...fetchPr(view, pr, sh, headless) }
    },
  })
  if ('end' in planned) return planned.end
  if ('unchanged' in planned) return planned
  const {
    cfg, settings, excluded, key, label, local, view, baseBranch, unstated, head, mergeBase, previous, incremental, base,
    record, storedReport, readPrevious, diff, capture, mechanical, localFile, notes, risk, sharedRules, units, shared, depth, routing,
    diffBytes, effective,
  } = planned
  const { files, excludedFiles } = capture
  const headRef = `refs/review/${key}`
  const baseline = previous ? {
    'report.md': storedReport ?? readPrevious('report.md'),
    'review.json': record?.review ? JSON.stringify(record.review, null, 2) + '\n' : readPrevious('review.json'),
    'plan.md': readPrevious('plan.md'),
    'explain.md': readPrevious('explain.md'),
  } : undefined
  const missingBaselineInputs = baseline && (['plan.md', 'explain.md'] as const).filter((file) => baseline[file] === undefined)
  timer.step('context')

  // What Lite showed, so a deeper run that follows can count findings on it (#97).
  const coverage = depth.level === 'lite' ? coverageOf(shownDiff(diff, base, head, capture)) : undefined
  // A testing run builds on no review.
  const escalates = testing ? undefined : findEscalation({
    finished: runsOf(db, repo, number).filter((r) => countsAsReview(r) && r.state === 'finished')
      .map((r) => ({ id: r.id, head: r.head, level: r.level, finishedAt: r.finishedAt, coverage: r.config?.coverage })),
    run: { level: depth.level, incremental, head, override: routing.source === 'override' },
    isAncestor: isAncestor(root),
    moved: (lite) => coverageAt(lite, head, (from) => diff(['--find-renames', '--unified=0', from, head])),
    ready: (id) => {
      const saved = getRun(db, repo, id)
      return Boolean(saved && fastApprovalInput(saved) && reviewRecordOf(db, saved.key)?.review?.verdict.fastApproval?.outcome === 'ready')
    },
  })
  const limits = limitsFor(settings.budget, depth.level, settings.stages.higherLimits)
  const contextLimits = { ...DEFAULT_CONTEXT_LIMITS, ...limits }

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
  timer.step('estimate')
  const { profile, layout, skip, second, lenses, estimate } = planned.atLevel(depth.level, purpose)
  const explainInline = layout.inline
  const testingPlan = testing ? { overridden: overriddenSettings(profile, effective) } : undefined
  const runConfig: NonNullable<StartRun['config']> = {
    schema: 1, version: versionInfo.version, host: options.host ?? null, diffBytes, project: cfg,
    subagents: settings.subagents, explainInline, stages: settings.stages, models: settings.models,
    budget: { tokens: settings.budget.tokens[depth.level] ?? null, limits, headless: settings.budget.headless },
    exclude: { patterns: excluded, files: excludedFiles.map((f) => f.path) },
    routing,
    ...(coverage ? { coverage } : {}),
    ...(escalates ? { escalates } : {}),
    ...(testing ? { purpose: TESTING_PURPOSE } : {}),
    ...(options.post && !headless ? { post: true as const } : {}),
  }
  const liteEstimate = depth.level === 'lite' ? estimate
    : planned.estimateFor('lite', { ...plannedSkips(resolveProfile('review', 'lite'), effective), ...skip })

  const start: StartRun = {
    repo, pr: number, ...(local ? { target: key } : {}), root, base, mergeBase, head, level: depth.level, incremental,
    mode: headless ? 'headless' : 'interactive',
    coordinatorSession: headless ? randomUUID() : options.session,
    waitingFor: !headless && estimate.confirm && (options.session || depth.level === 'ultra') ? 'confirmation' : undefined,
    previous: previous?.id ?? null, scope: scope ?? null, skip,
    config: runConfig,
  }

  // ── workspace ──────────────────────────────────────────────────────────────
  timer.step('workspace')
  const workspace: WorkspaceInput = {
    root, label, view, local, cfg, testing, level: depth.level, routing, incremental, base, head, body,
    issues, missingIssueContext, reviewComments, capture, excluded, flagExcludes: options.exclude ?? [], units, shared, scope,
    boundary: intentBoundary, limits: contextLimits, notes, ruleErrors: risk.errors.length + sharedRules.errors.length,
    patterns: risk.patterns, mechanical, liteFastApproval: settings.liteFastApproval, baseline,
    meta: { baseline: baseline ? 'baseline' : undefined, target: key, ...(local ? {} : { pr: Number(subject) }), base, head, headRef, mergeBase, incremental,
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
          if (owner?.owner === 'unknown') markWorkspaceOwner(prDir)
          for (const cut of cuts) recordUnchecked(db, run.key, 'plan', cut, 'limit')
          for (const cut of reportCuts) recordUnchecked(db, run.key, 'report', cut, 'limit')
          writeFileSync(join(outDir, 'meta.json'), JSON.stringify({ run: run.id, ...meta }, null, 2) + '\n')
          recordArtifactHashes(db, run, hashes)
          saveRunEstimate(db, run.key, estimate)
          recordArtifacts(db, run, ['meta.json'])
          timer.step()
        },
        spans: () => timer.close(),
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
