/**
 * What a run would be, before anything is written (#42, from #124's review):
 * the target, the change it reviews, the level routing gives it and the
 * estimate at any level. `run start` (run-start.ts) plans, then records the
 * run and writes its workspace; the TUI's start wizard
 * (scripts/tui/start-preview.ts) plans only, and shows the plan. One planner,
 * so the two can't drift.
 *
 *   planReview   target → what it builds on → diff → routing → estimates
 *   isAncestor   whether one commit is in another's history
 *
 * The planner writes nothing itself. What differs between its callers is
 * injected (PlanSides):
 *
 *   sh           the git and gh runner, from the top of the repository: both
 *                are proc.ts's runner; run start's carries the headless
 *                environment, the preview's runs in a child process whose git
 *                objects go to a private directory
 *   snapshot     how uncommitted work becomes a commit (start-target.ts's
 *                snapshotCommit): in the repository (run start) or from a
 *                private copy of the index (the preview)
 *   pullRequest  a PR's head and base: fetched (run start) or as this clone
 *                has them (the preview); or an end to the plan
 *   onTarget     run start's checks and housekeeping, once the target is known
 *   db           the state database: run start's, or the preview's read-only one
 *   log, warn    where the planner's messages go
 *   step         run start's setup timer (timings.ts): each step's name as it begins
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import versionInfo from '../../package.json'
import { loadConfig, PROJECT_NOTES_PATH, projectRunsApp, type ReviewConfig } from './config'
import { riskPathRules, type ReviewLevel } from './depth'
import { estimateReview, type ReviewEstimate } from './estimate'
import type { RouteRecord } from './lite-misses'
import { mechanicalChanges, type MechanicalChanges } from './mechanical'
import { excludePatterns, excludeProblem } from './paths'
import { gitOk } from './proc'
import { DEFAULT_PURPOSE, resolveProfile, type Layout, type Purpose, type RunProfile } from './profiles'
import { ratesFrom, type Rates } from './rates'
import { renderRecord } from './report'
import { changeSignals } from './routing-signals'
import { effectiveStages, loadSettings, secondExplainStage, type EffectiveStage, type Host, type UserSettings } from './settings'
import { sharedPathRules, type SharedPath, type SharedPathRules } from './shared-paths'
import { captureDiff, chooseBaseline, gitDiff, type DiffCapture, type GitDiff } from './start-diff'
import { routeRun, startSkips, unitsTouched, workspacesTouched, type Depth } from './start-routing'
import { resolveLocal, snapshot as repositorySnapshot, type LocalRequest, type LocalTarget, type PrView, type Sh } from './start-target'
import type { Db } from './db'
import { reviewRecordOf, type ReviewRecord, type Run } from './run-records'
import type { StartRun } from './run-lifecycle'
import { lastFinished, stageHistory, usageHistory } from './history'
import { describeTarget, prKey, short } from './target'
import { enabledLenses } from './ultra-lenses'

/** Whether `ancestor` is in `head`'s history, asked from the top of the repository. */
export const isAncestor = (root: string) => (ancestor: string, head: string) =>
  gitOk(['merge-base', '--is-ancestor', ancestor, head], { cwd: root })

/** What the plan is for, as run start's flags say it. */
export interface PlanRequest {
  /** A PR number, or a commit, range or uncommitted work. */
  subject: string | LocalRequest
  /** The level asked for. Unset: route automatically. */
  level?: ReviewLevel
  /** The purpose's own level without a flag (QA's Standard), which replaces routing's. */
  defaultLevel?: ReviewLevel
  /** Build on the PR's last finished review (incremental). */
  sinceLast?: boolean
  /** `--since-last` was typed: say so when there's no review to build on. */
  explicitSinceLast?: boolean
  headless?: boolean
  host?: Host
  /** This run's `--exclude` globs, added to the project's `exclude`. */
  exclude?: string[]
  /** The uncommitted snapshot a level change keeps, instead of taking a new one. */
  pinned?: Pick<Run, 'base' | 'head'>
  /**
   * A PR with no commits since its last finished review: run start says so and
   * stops (`{ unchanged }`); the preview plans a review of all of it, which a
   * level or `--full` asks for.
   */
  stopWhenUnchanged: boolean
}

/** A PR's head and the merge base with its base branch. */
export interface PrHead { view: PrView; head: string; mergeBase: string; baseBranch?: string }

/** What the plan does through the outside world. `E` is what a step may end the plan with. */
export interface PlanSides<E> {
  root: string
  sh: Sh
  /** Uncommitted work as a commit on `parent`. Default: start-target.ts's, in the repository. */
  snapshot?: (parent: string, staged: boolean) => string
  db?: { db: Db; repo: number }
  /** Once the target is known, before a PR is read. */
  onTarget?: (target: { key: string; label: string; local: LocalTarget | undefined; unstated: boolean; settings: UserSettings }) => void
  /** A PR's head and base, or `{ end }` to stop here. */
  pullRequest: (pr: string) => PrHead | { end: E }
  log: (line: string) => void
  warn: (line: string) => void
  /** Called as each step begins: target, housekeeping, fetch, baseline, diff, routing, estimate (#152). */
  step?: (name: string) => void
}

/** A run at one level for one purpose, as run start sets it up. */
export interface LevelPlan {
  profile: RunProfile
  layout: Layout
  /** The stages skipped from the start, Ultra's second explainer settled. */
  skip: Partial<Record<string, string>>
  second: EffectiveStage
  lenses: string[]
  estimate: ReviewEstimate
}

export interface ReviewPlan {
  root: string
  cfg: ReviewConfig
  settings: UserSettings
  /** The project's and this run's exclude globs. */
  excluded: string[]
  key: string
  label: string
  local: LocalTarget | undefined
  view: PrView | undefined
  baseBranch: string | undefined
  /** Uncommitted work without a stated intent: Lite only. */
  unstated: boolean
  head: string
  mergeBase: string
  /** The finished review this run builds on. */
  previous: Run | undefined
  /** The PR's last finished review is at this head (only when `stopWhenUnchanged` is off). */
  unchangedSince: Run | undefined
  incremental: boolean
  base: string
  /** The last finished review's stored record and its report, rendered. */
  record: ReviewRecord | undefined
  storedReport: string | undefined
  /** A file of the last finished review's workspace, if it is there. */
  readPrevious: (file: string) => string | undefined
  diff: GitDiff
  capture: DiffCapture
  mechanical: MechanicalChanges
  /** A file of the checkout, or '' when it isn't there. */
  localFile: (file: string) => string
  /** `.reviewkit/project.md`. */
  notes: string
  risk: { patterns: RegExp[]; errors: string[] }
  sharedRules: SharedPathRules
  units: string[]
  shared: SharedPath[]
  depth: Depth
  /** What routing alone picks: no level asked for, no purpose's level, no Lite for unstated work. */
  automatic: Depth
  routing: RouteRecord
  diffBytes: number
  rates: Rates | undefined
  effective: ReturnType<typeof effectiveStages>
  /** The estimate for `level` with these skips, as run start makes it. */
  estimateFor: (level: ReviewLevel, skip: Partial<Record<string, string>>, ultra?: { secondExplain: boolean; lenses: boolean }) => ReviewEstimate
  /** The run at `level` for `purpose`: its profile, layout, skips and estimate. */
  atLevel: (level: ReviewLevel, purpose: Purpose) => LevelPlan
}

/**
 * Plan a run: resolve the target, choose what it builds on, capture its diff,
 * route it to a level, and set up the estimate. Returns the plan, `{ unchanged }`
 * when run start would only point at the last review, or what a side ended it with.
 */
export function planReview<E>(request: PlanRequest, sides: PlanSides<E>): ReviewPlan | { unchanged: Run } | { end: E } {
  const { subject, headless } = request
  const { root, sh, log, warn } = sides
  const step = sides.step ?? (() => {})
  step('target')
  const cfg = loadConfig(root)
  for (const glob of cfg.exclude) {
    const problem = excludeProblem(glob)
    if (problem) throw new Error(`.reviewkit/config.json: exclude ${JSON.stringify(glob)} ${problem}. Fix it, then check with \`reviewkit check config\``)
  }
  const excluded = excludePatterns(cfg, request.exclude)
  const settings = loadSettings()

  // ── target ─────────────────────────────────────────────────────────────────
  const local = typeof subject === 'string' ? undefined : resolveLocal(subject, sh, request.pinned, sides.snapshot ?? repositorySnapshot)
  const pr = typeof subject === 'string' ? subject : ''
  const key = local ? local.key : prKey(Number(pr))
  const label = describeTarget(key)
  const sinceLast = !local && request.sinceLast === true
  // Without a stated intent, uncommitted work gets Lite only (run start refuses an explicit higher level).
  const unstated = local?.uncommitted !== undefined && local.uncommitted.intent === undefined
  step('housekeeping')
  sides.onTarget?.({ key, label, local, unstated, settings })

  let head: string
  let mergeBase: string
  let baseBranch: string | undefined
  let view: PrView | undefined
  if (local) {
    head = local.head
    mergeBase = local.base
  } else {
    step('fetch')
    const found = sides.pullRequest(pr)
    if ('end' in found) return found
    ;({ view, head, mergeBase, baseBranch } = found)
  }

  // ── what this run builds on ────────────────────────────────────────────────
  step('baseline')
  // --since-last builds on the PR's newest finished run (start-diff.ts, chooseBaseline).
  const db = sides.db
  const last = sinceLast && db ? lastFinished(db.db, db.repo, Number(pr)) : undefined
  const previousDir = last && join(last.root, last.workspace)
  const record = last && db ? reviewRecordOf(db.db, last.key) : undefined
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
  const ancestor = isAncestor(root)
  const { filesGone, compatible, relevel, previous: found } = chooseBaseline({
    last, hasReport: baselineReport !== undefined, mergeBase, head, isAncestor: ancestor, level: request.level, headless,
  })
  if (relevel) log(`${label} was already reviewed at this head (run ${compatible!.id}): --${request.level} reviews it again in full.`)
  if (sinceLast && found === undefined && !relevel && (last !== undefined || request.explicitSinceLast)) {
    warn(filesGone
      ? `The last completed review (run ${last!.id}) has no saved report. Reviewing from the PR merge base.`
      : 'No compatible completed review was found. Reviewing from the PR merge base.')
  }
  let unchangedSince: Run | undefined
  if (found && found.head === head) {
    if (!request.stopWhenUnchanged) unchangedSince = found
    else {
      const report = storedReport !== undefined
        ? `reviewkit report ${found.id} --show` : join(found.root, found.workspace, 'report.md')
      log(`${label} has no commits since the last completed review (run ${found.id}, ${head}). Its report: ${report}` +
        (headless ? '' : `\n  Next: ${nothingNew(head, sh, ancestor)} To review the whole PR again, pass --full or a level.`))
      return { unchanged: found }
    }
  }
  const previous = unchangedSince ? undefined : found
  const incremental = previous !== undefined
  const base = previous ? previous.head : mergeBase

  // ── diff ───────────────────────────────────────────────────────────────────
  step('diff')
  const diff = gitDiff(sh, headless)
  const capture = captureDiff(diff, base, head, cfg, excluded)

  // ── routing ────────────────────────────────────────────────────────────────
  step('routing')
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
  const mechanical = mechanicalChanges(capture.routingDiff, capture.routedPaths, newName)
  const changes = changeSignals(mechanical)
  const localFile = (file: string) => {
    const path = join(root, file)
    return existsSync(path) ? readFileSync(path, 'utf8') : ''
  }
  const notes = localFile(PROJECT_NOTES_PATH)
  const risk = riskPathRules(notes)
  for (const e of risk.errors) warn(`warning: ${PROJECT_NOTES_PATH} ${e}; skipped it. Fix it, then check with \`reviewkit check config\``)
  const nonMechanical = new Set(mechanical.riskPaths)
  const unitCandidates = capture.visible.filter(({ path, kind }) => kind !== 'docs' && nonMechanical.has(path)).map(({ path }) => path)
  const workspaces = workspacesTouched(root, unitCandidates, cfg.paths.units, head, base)
  const sharedRules = sharedPathRules(notes)
  for (const e of sharedRules.errors) warn(`warning: ${PROJECT_NOTES_PATH} ${e}; skipped it. Fix it, then check with \`reviewkit check config\``)
  const { units, shared } = unitsTouched(unitCandidates, workspaces, sharedRules)
  const { depth, automatic, routing } = routeRun({
    changes, riskPaths: mechanical.riskPaths, patterns: risk.patterns, override: request.level, unstated, renames: mechanical.groups, units, shared,
    defaultLevel: request.defaultLevel,
  })

  // ── estimates ──────────────────────────────────────────────────────────────
  step('estimate')
  const diffBytes = Buffer.byteLength(capture.sourceDiff) + Buffer.byteLength(capture.testsDiff)
  const history = db ? usageHistory(db.db, db.repo) : []
  const stageSamples = db ? stageHistory(db.db, db.repo) : []
  // The money estimate needs explicit rates. A broken rates file costs the estimate, not the review.
  let rates: Rates | undefined
  if (settings.rates) {
    try {
      rates = ratesFrom(settings.rates)
    } catch (error) {
      warn(`warning: rates file ${settings.rates} not used: ${(error as Error).message}`)
    }
  }
  const effective = effectiveStages(settings, projectRunsApp(root))
  const layoutOf = (profile: RunProfile) => profile.layout({ subagents: settings.subagents, host: request.host, headless })
  const estimateFor: ReviewPlan['estimateFor'] = (level, skip, ultra = { secondExplain: false, lenses: false }) => estimateReview({
    level, incremental, diffBytes, skip, history, stageHistory: stageSamples, rates,
    explainInline: layoutOf(resolveProfile(DEFAULT_PURPOSE, level)).inline, secondExplain: ultra.secondExplain, lenses: ultra.lenses,
  })
  const atLevel = (level: ReviewLevel, purpose: Purpose): LevelPlan => {
    // The stages the run has are its profile's (profiles.ts); a QA run's execute and hand-off run whatever the settings say.
    const profile = resolveProfile(purpose, level)
    const layout = layoutOf(profile)
    const skip = startSkips({ plan: profile, effective, headless })
    // What Ultra's additions read of the run's config.
    const config = {
      schema: 1, version: versionInfo.version, host: request.host ?? null, diffBytes, project: cfg, subagents: settings.subagents,
      explainInline: layout.inline, stages: settings.stages, models: settings.models,
      ...(purpose === DEFAULT_PURPOSE ? {} : { purpose }),
    } satisfies NonNullable<StartRun['config']>
    const second = secondExplainStage({ level, mode: headless ? 'headless' : 'interactive', config })
    const lenses = enabledLenses({ level, config })
    if (second.reason) skip['second-explain'] = second.reason
    const estimate = estimateFor(level, skip, { secondExplain: profile.additions && second.run, lenses: profile.additions && lenses.length > 0 })
    return { profile, layout, skip, second, lenses, estimate }
  }

  return {
    root, cfg, settings, excluded, key, label, local, view, baseBranch, unstated, head, mergeBase, previous, unchangedSince, incremental, base,
    record, storedReport, readPrevious, diff, capture, mechanical, localFile, notes, risk, sharedRules, units, shared, depth, automatic, routing,
    diffBytes, rates, effective, estimateFor, atLevel,
  }
}

/** Where the fixes someone means by "re-review" are, when the PR has none: committed here, uncommitted, or neither. */
function nothingNew(prHead: string, sh: Sh, ancestor: (ancestor: string, head: string) => boolean): string {
  let ahead = 0
  try {
    if (ancestor(prHead, 'HEAD')) ahead = Number(sh('git', ['rev-list', '--count', `${prHead}..HEAD`]))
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
