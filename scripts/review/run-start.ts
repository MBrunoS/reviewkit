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
 * in the state database (state.ts), and writes
 * into the run's own folder, so a rerun for a new head never touches an
 * earlier run's files:
 *
 *   meta.json      the run id and base/head SHAs, consumed by revert-check.ts
 *   intent.md      PR title + body + linked issue(s) — the stated intent; for
 *                  a commit or range, its commit messages only
 *   source.diff    diff of everything EXCEPT tests, generated and excluded
 *                  files. This is all the test planner may read about the change.
 *   files.md       changed non-test files by kind, with line counts, and the
 *                  excluded ones (the project's `exclude` and `--exclude`)
 *   tests.diff     the PR's test changes — for the auditor only
 *   callers.md     changed symbols and source-only caller candidates
 *   comments.md    a PR's review threads and top-level comments, without
 *                  bots — for the report and the verifier only (settled.ts)
 *   non-findings.md  the project's `.reviewkit/org/non-findings.md`, the
 *                  same readers
 *   signals.md     facts from the diff (env vars, removed behaviour and
 *                  the project's own `signals`
 *                  rules) that the explainer checks the PR's claims against
 *   mechanical.md  renames that routing counted once, the hunks outside
 *                  them and old names left at the head; only when the
 *                  diff has a rename (mechanical.ts)
 *
 * Splitting tests out mechanically (instead of just telling the planner not
 * to look) is what keeps the plan from anchoring on the author's tests.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import versionInfo from '../../package.json'
import { usageError, type Args } from './args'
import { ensureReviewDirExcluded, loadConfig, ORG_MISSES_PATH, ORG_NON_FINDINGS_PATH, ORG_RULES_PATH, PROJECT_NOTES_PATH, projectRunsApp } from './config'
import {
  classifyPath,
  excludePatterns,
  excludeProblem,
  hasMobileSection,
  isExcluded,
  mobilePlatformsRequired,
  platformsTicked,
  referencedIssueNumbers,
  trivialClaimConflicts,
  type PathKind,
} from './paths'
import { housekeepingDue, markHousekeeping, pruneRevertWorktrees, removeClosedPrs } from './cleanup'
import { markWorkspaceOwner, normaliseRemote, workspaceOwner } from './repo'
import { commitKey, describeTarget, prKey, rangeKey, short, uncommittedKey } from './target'
import { extractSignals, parseDiff, removedBlocks, removedSurfaces } from './signals'
import { addedLines, fastApprovalInput } from './fast-approval'
import { chooseDepth, explanationLayout, levelName, levelOverride, riskPath, riskPathRules, TOKEN_NOTE, ULTRA_HINT, type ReviewLevel } from './depth'
import { describeEstimate, estimateReview } from './estimate'
import { coverageOf, liteRunsToEscalate, moveCoverage, unionCoverage, type Escalation, type RouteRecord } from './lite-misses'
import { ratesFrom, type Rates } from './rates'
import { renderRecord } from './report'
import { plannedSkips } from './runs'
import { openRun, repoRoot } from './run-context'
import { parseRunId } from './runs'
import { RUN_COMMANDS } from './cli'
import { reviewRules } from './review-rules'
import { assessScope, scopeFromIntent, SCOPE_UNKNOWN } from './scope'
import { LEFTOVERS_SHOWN, MECHANICAL_FILE, mechanicalChanges, mechanicalMarkdown, type Leftover, type MechanicalSummary } from './mechanical'
import { changeSignals } from './routing-signals'
import { capContext, rankCallers, scrubBoundary as scrub, untrustedBlock } from './context-limits'
import { COMMENTS_FILE, commentsQueryArgs, commentsUnavailable, NON_FINDINGS_FILE, nonFindingEntries, parseClosingIssues, parseReviewComments, renderComments, type ClosingIssue, type ReviewComments } from './settled'
import { recordUnchecked } from './evidence'
import { DEFAULT_CONTEXT_LIMITS, effectiveStages, limitsFor, loadSettings, mutationStage, secondExplainStage, type Host } from './settings'
import { targetNumber, cancelRun, getRun, hashArtifacts, lastFinished, openRepoDb, recordArtifactHashes, recordArtifacts, reviewOfHead, reviewRecordOf, resumeRun, runsOf, saveRunEstimate, stageHistory, stagesOf, startRun, usageHistory, waitForReviewer, type Db, type Run, type StartResult, type StartRun } from './state'
import { noInput } from './spawn'
import { enabledLenses } from './ultra-lenses'
import { readingFiles } from './reading-guide'
import { discoverWorkspaces, ROOT_UNIT, workspaceFiles, workspaceUnit } from './workspaces'
import { sharedPathRules, sharedPaths } from './shared-paths'
import { codeReviewRuns, isTestingRun, NEEDS_RUNNING_THE_APP, TESTING_FLAG, TESTING_NAME, TESTING_PURPOSE, testingOptionProblem, testingSkips } from './testing'

const isAncestor = (ancestor: string, head: string) =>
  spawnSync('git', ['merge-base', '--is-ancestor', ancestor, head], { stdio: 'ignore' }).status === 0

/** The command, run by cli.ts with its arguments already parsed. */
export function main(args: Args): void {
  // Before anything, inferring the target included: a testing run is pointless without a way to start the app.
  if (args.values[TESTING_FLAG] === true && !testingCanRun()) return
  const { positionals, values } = withInferredTarget(args)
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
    if (uncommitted && intent === undefined && override.level && override.level !== 'lite') {
      usageError(`reviewkit run start: --${override.level} on uncommitted work needs --intent "<one line>". Without a stated intent only Lite runs`)
    }
  }
  const testing = values[TESTING_FLAG] === true
  if (testing) {
    const problem = testingOptionProblem({ level: override.level, sinceLast: explicitSinceLast, uncommitted, intent: typeof intent === 'string' ? intent : undefined })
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
    if (isTestingRun(active) !== testing) {
      // One active run per head: a testing run and a code review can't share it, nor join each other.
      console.error(`reviewkit run refused: run ${active.id} is ${isTestingRun(active) ? `a ${TESTING_NAME} run` : 'a code review'} of this head of ${label} (started ${active.createdAt}). ` +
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

/**
 * `run start` with no target reviews what the person is most likely working on,
 * so neither they nor their agent has to name it: the current branch's open PR,
 * else the uncommitted work, else the branch's commits since the default branch.
 * It prints what it picked and what else there is. `--staged` or `--intent`
 * alone mean uncommitted work.
 */
function withInferredTarget(args: Args): Args {
  const { positionals, values } = args
  if (positionals.length || values.commit !== undefined || values.range !== undefined || values.uncommitted === true) return args
  const git = (...cmd: string[]) => execFileSync('git', cmd, { encoding: 'utf8', stdio: noInput() }).trim()
  const picked = (note: string, target: Args): Args => {
    console.log(`No target given: ${note}`)
    return target
  }
  if (values.staged === true || values.intent !== undefined) {
    return picked('reviewing uncommitted work.', { positionals: [], values: { ...values, uncommitted: true } })
  }
  let dirty: boolean
  try {
    dirty = git('status', '--porcelain', '--untracked-files=normal') !== ''
  } catch {
    usageError('reviewkit run start: run it inside the repository to review, or name a target')
  }

  // stderr is read, not shown: "no pull requests found" is an answer here, not an error.
  const lookup = spawnSync('gh', ['pr', 'view', '--json', 'number,state,headRefOid,headRefName'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (lookup.status === 0) {
    const found = JSON.parse(lookup.stdout) as { number: number; state: string; headRefOid: string; headRefName: string }
    if (found.state === 'OPEN') {
      const notes = [`reviewing PR #${found.number}, the open PR for branch ${found.headRefName}.`]
      let unpushed = 0
      try {
        unpushed = Number(git('rev-list', '--count', `${found.headRefOid}..HEAD`))
      } catch { /* the PR head isn't in this clone: nothing to compare */ }
      if (unpushed) notes.push(`This branch has ${unpushed} commit${unpushed === 1 ? '' : 's'} the PR doesn't: push to include ${unpushed === 1 ? 'it' : 'them'}.`)
      if (dirty) notes.push('You also have uncommitted changes: --uncommitted reviews those.')
      return picked(notes.join(' '), { positionals: [String(found.number)], values })
    }
  } else if (!/no (?:open )?pull requests? found/i.test(lookup.stderr ?? '')) {
    const why = (lookup.stderr || lookup.error?.message || 'gh failed').trim().split('\n')[0]
    console.warn(`warning: couldn't look up this branch's PR (${why}); looking for local work instead`)
  }

  if (dirty) {
    return picked('no open PR for this branch, so reviewing uncommitted work. Without --intent "<one line>" it runs at Lite.',
      { positionals: [], values: { ...values, uncommitted: true } })
  }
  let upstream: string
  try {
    upstream = git('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD')
  } catch {
    usageError('reviewkit run start: no open PR for this branch, no uncommitted changes, and origin has no default branch set ' +
      '(`git remote set-head origin --auto`). Name a target: <pr>, --commit, --range or --uncommitted')
  }
  let ahead = 0
  try {
    ahead = Number(git('rev-list', '--count', `${upstream}..HEAD`))
  } catch { /* unrelated histories: nothing to review this way */ }
  if (!ahead) usageError(`reviewkit run start: nothing to review: no open PR for this branch, no uncommitted changes, and no commits beyond ${upstream}`)
  return picked(`no open PR for this branch and no uncommitted changes, so reviewing its ${ahead} commit${ahead === 1 ? '' : 's'} since ${upstream}.`,
    { positionals: [], values: { ...values, range: `${upstream}..HEAD` } })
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

interface PrView {
  number: number
  url: string
  title: string
  body: string
  baseRefName: string
  headRefName: string
  headRefOid: string
  isDraft: boolean
  author: { login: string }
  closingIssuesReferences: { url: string }[]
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

export class HeadChanged extends Error {}
/** A commit or range that doesn't resolve to something reviewable here. */
export class TargetUnresolved extends Error {}

/** A local target as typed: `--commit <rev>`, `--range <base>..<head>` or `--uncommitted`. */
export type LocalRequest = { commit: string } | { range: string } | { uncommitted: true; staged: boolean; intent?: string }

interface LocalTarget {
  key: string
  base: string
  head: string
  /** The commits under review, oldest first. None for uncommitted work. */
  commits: { sha: string; subject: string; body: string }[]
  /** Uncommitted work only: what `--intent` said, if given, and whether only staged changes count. */
  uncommitted?: { intent?: string; staged: boolean }
  /** `https://<host>/<owner>/<repo>`, from the origin remote: report links need it. */
  repositoryUrl: string
}

/**
 * Resolve `--commit` or `--range` against this repository. A commit is compared
 * with its first parent. A range `A..B` reviews the commits in B that A lacks,
 * as `git log A..B` lists them: the diff runs from their merge base to B.
 */
function resolveLocal(request: LocalRequest, sh: (cmd: string, args: string[]) => string, pinned?: Pick<Run, 'base' | 'head'>): LocalTarget {
  const rev = (name: string) => {
    if (!name || name.startsWith('-')) throw new TargetUnresolved(`${JSON.stringify(name)} is not a commit`)
    try {
      return sh('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`])
    } catch {
      throw new TargetUnresolved(`${name} is not a commit in this repository`)
    }
  }
  let base: string
  let head: string
  let key: string
  let uncommitted: LocalTarget['uncommitted']
  if ('uncommitted' in request) {
    base = rev(pinned?.base ?? 'HEAD')
    head = pinned ? rev(pinned.head) : snapshot(base, request.staged)
    key = uncommittedKey(head)
    uncommitted = { staged: request.staged, ...(request.intent ? { intent: request.intent } : {}) }
  } else if ('commit' in request) {
    head = rev(request.commit)
    const [, parent] = sh('git', ['rev-list', '--parents', '-n', '1', head]).split(' ')
    if (!parent) throw new TargetUnresolved(`${request.commit} is a root commit, with no parent to compare it with`)
    base = parent
    key = commitKey(head)
  } else {
    // A..B already starts from the merge base, so A...B would mean the same thing here: ask for the one spelling.
    const ends = request.range.includes('...') ? null : /^(.+?)\.\.(.+)$/.exec(request.range)
    if (!ends) throw new TargetUnresolved(`--range takes <base>..<head>, not ${JSON.stringify(request.range)}`)
    head = rev(ends[2])
    const from = rev(ends[1])
    try {
      base = sh('git', ['merge-base', from, head])
    } catch {
      throw new TargetUnresolved(`${ends[1]} and ${ends[2]} share no history`)
    }
    if (base === head) throw new TargetUnresolved(`${request.range} has no commits: ${ends[2]} is already in ${ends[1]}`)
    key = rangeKey(base, head)
  }
  const log = uncommitted ? '' : sh('git', ['log', '--reverse', '--format=%H%x00%s%x00%b%x1e', `${base}..${head}`])
  const commits = log.split('\x1e').map((entry) => entry.replace(/^\n/, '')).filter(Boolean).map((entry) => {
    const [sha, subject, body] = entry.split('\0')
    return { sha, subject, body: (body ?? '').trim() }
  })
  let remote: string
  try {
    remote = sh('git', ['remote', 'get-url', 'origin'])
  } catch {
    throw new TargetUnresolved('this repository has no origin remote; report links need its GitHub repository')
  }
  const [host, owner, name] = normaliseRemote(remote).split('/')
  if (host === 'file' || !owner || !name) throw new TargetUnresolved(`origin ${remote} is not a GitHub repository; report links need one`)
  return { key, base, head, commits, repositoryUrl: `https://${host}/${owner}/${name}`, ...(uncommitted ? { uncommitted } : {}) }
}

/**
 * Commit the working tree, or with `staged` the index, on top of `parent`,
 * without touching the checkout, the index or any branch. Everything `git add -A`
 * would take counts, untracked files included, through a private copy of the
 * index. The dates are fixed, so the same changes always make the same commit.
 */
function snapshot(parent: string, staged: boolean): string {
  const fixed = 'ReviewKit', at = '@0 +0000'
  const run = (args: string[], env: NodeJS.ProcessEnv = process.env) =>
    execFileSync('git', args, { encoding: 'utf8', env, stdio: noInput() }).trim()
  let tree: string
  if (staged) tree = run(['write-tree'])
  else {
    const dir = mkdtempSync(join(tmpdir(), 'reviewkit-index-'))
    try {
      const index = run(['rev-parse', '--path-format=absolute', '--git-path', 'index'])
      const copy = join(dir, 'index')
      if (existsSync(index)) {
        const stat = statSync(index)
        copyFileSync(index, copy)
        // Git rehashes entries as recent as the index ("racy clean"). A fresh
        // copy timestamp would let same-size edits reuse stale cached blobs.
        utimesSync(copy, stat.atime, stat.mtime)
      }
      const env = { ...process.env, GIT_INDEX_FILE: copy }
      // From the top of the worktree, wherever run start was called.
      run(['add', '-A', '--', ':/'], env)
      tree = run(['write-tree'], env)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  if (tree === run(['rev-parse', `${parent}^{tree}`])) {
    throw new TargetUnresolved(staged ? 'nothing is staged' : 'there are no uncommitted changes')
  }
  return run(['commit-tree', tree, '-p', parent, '-m', `ReviewKit snapshot of ${staged ? 'staged' : 'uncommitted'} changes`], {
    ...process.env, GIT_AUTHOR_NAME: fixed, GIT_AUTHOR_EMAIL: 'reviewkit@localhost', GIT_AUTHOR_DATE: at,
    GIT_COMMITTER_NAME: fixed, GIT_COMMITTER_EMAIL: 'reviewkit@localhost', GIT_COMMITTER_DATE: at,
  })
}
/** The PR head shares no history with its base branch. */
export class HeadUnreachable extends Error {}

export function startReview(db: Db, repo: number, root: string, subject: string | LocalRequest, options: StartOptions): StartResult | { unchanged: Run } {
  const { replace, headless, expectedHead } = options
  const log = headless ? console.error : console.log
  const env = headless ? { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', SSH_ASKPASS_REQUIRE: 'never' } : process.env
  const sh = (cmd: string, args: string[], trim = true) => {
    const output = execFileSync(cmd, args, { env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: noInput() })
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
    view = JSON.parse(
      sh('gh', [
        'pr', 'view', pr, '--json',
        'number,url,title,body,baseRefName,headRefName,headRefOid,isDraft,author,closingIssuesReferences',
      ]),
    ) as PrView
    if (expectedHead && view.headRefOid !== expectedHead) {
      throw new HeadChanged(`PR #${pr} changed from ${expectedHead} to ${view.headRefOid}`)
    }
    if (headless) {
      const existing = reviewOfHead(db, repo, Number(pr), view.headRefOid)
      if (existing) return existing
      options.beforeNewRun?.()
    }
    ({ head, mergeBase, baseBranch } = fetchPr(view))
  }
  function fetchPr(view: PrView) {
    // Each launcher verifies its own fetch before it can claim the run.
    const fetchRef = `refs/review/incoming/${randomUUID()}`
    let head: string
    try {
      sh('git', ['fetch', '--quiet', ...(headless ? ['--no-write-fetch-head', '--no-tags'] : []),
        'origin', `+pull/${pr}/head:${fetchRef}`])
      head = sh('git', ['rev-parse', fetchRef])
    } finally {
      sh('git', ['update-ref', '-d', fetchRef])
    }
    if (head !== view.headRefOid) {
      if (headless) throw new HeadChanged(`PR #${pr}: fetched head ${head} differs from GitHub's ${view.headRefOid}`)
      console.warn(`warning: fetched head ${head} differs from GitHub's ${view.headRefOid}; re-run after the push lands`)
    }
    // A stacked PR's base branch is deleted once its parent merges; diff against
    // the default branch then, which by that point contains the parent.
    let baseBranch = view.baseRefName
    try {
      sh('git', ['fetch', '--quiet', 'origin', baseBranch])
    } catch {
      baseBranch = sh('gh', ['repo', 'view', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'])
      console.warn(`warning: base branch ${view.baseRefName} is gone; diffing against ${baseBranch}`)
      sh('git', ['fetch', '--quiet', 'origin', baseBranch])
    }
    let mergeBase: string
    try {
      mergeBase = sh('git', ['merge-base', `origin/${baseBranch}`, head])
    } catch {
      // No common history: the head predates a rewrite of the base, such as a
      // pinned PR head after a force-push.
      throw new HeadUnreachable(`PR #${pr}: head ${head} isn't reachable from origin/${baseBranch}. ` +
        'Fetch the PR again, or review its current head')
    }
    return { head, mergeBase, baseBranch }
  }

  // --since-last builds on the PR's newest finished run, if the PR still has the
  // same merge base and that run's head is in this one's history.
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
  const filesGone = last !== undefined && baselineReport === undefined
  const compatible = last && !filesGone && last.mergeBase === mergeBase && isAncestor(last.head, head) ? last : undefined
  // A level asked for at a head that was already reviewed is a new look at it, so it reviews it all.
  const relevel = compatible !== undefined && compatible.head === head && options.level !== undefined && !headless
  const previous = relevel ? undefined : compatible
  const incremental = previous !== undefined
  if (relevel) log(`${label} was already reviewed at this head (run ${compatible.id}): --${options.level} reviews it again in full.`)
  if (sinceLast && !incremental && !relevel && (last !== undefined || options.explicitSinceLast)) {
    console.warn(filesGone
      ? `The last completed review (run ${last!.id}) has no saved report. Reviewing from the PR merge base.`
      : 'No compatible completed review was found. Reviewing from the PR merge base.')
  }
  if (previous && previous.head === head) {
    const report = storedReport !== undefined
      ? `reviewkit report ${previous.id} --show` : join(previous.root, previous.workspace, 'report.md')
    log(`${label} has no commits since the last completed review (run ${previous.id}, ${head}). Its report: ${report}` +
      (headless ? '' : `\n  Next: ${nothingNew(head)} To review the whole PR again, pass --full or a level.`))
    return { unchanged: previous }
  }
  /** Where the fixes someone means by "re-review" are, when the PR has none: committed here, uncommitted, or neither. */
  function nothingNew(prHead: string): string {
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
  const baseline = previous ? {
    'report.md': baselineReport,
    'review.json': record?.review ? JSON.stringify(record.review, null, 2) + '\n' : readPrevious('review.json'),
    'plan.md': readPrevious('plan.md'),
    'explain.md': readPrevious('explain.md'),
  } : undefined
  const missingBaselineInputs = baseline && (['plan.md', 'explain.md'] as const).filter((file) => baseline[file] === undefined)
  const base = previous ? previous.head : mergeBase

  // Keep both sides of renames for classification, including moves across path kinds.
  const diff = (args: string[]) => sh('git', [
    '--literal-pathspecs', 'diff', ...(headless ? ['--no-ext-diff', '--no-textconv'] : []), ...args,
  ], !args.includes('-z'))
  const numstat = diff(['--no-renames', '--numstat', '-z', base, head])
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const [add, del, path] = /^(\S+)\t(\S+)\t([\s\S]+)$/.exec(line)!.slice(1)
      return { path, add, del, kind: classifyPath(path, cfg), excluded: isExcluded(path, excluded, cfg) }
    })

  // Excluded files keep their kind, but no diff shows them and they don't count toward the depth.
  const byKind = (k: PathKind) => numstat.filter((f) => f.kind === k && !f.excluded)
  const excludedFiles = numstat.filter((f) => f.excluded)
  const changedLines = (rows: typeof numstat) => rows.reduce((n, f) => n + (Number(f.add) || 0) + (Number(f.del) || 0), 0)
  const diffOf = (paths: string[], renameMode: string) =>
    paths.length ? diff([renameMode, base, head, '--', ...paths]) : ''

  const visible = numstat.filter((f) => !f.excluded && (f.kind === 'source' || f.kind === 'config' || f.kind === 'docs'))
  const sourceDiff = diffOf(visible.map((f) => f.path), '--find-renames=100%')
  const testsDiff = diffOf(byKind('test').map((f) => f.path), '--no-renames')

  // Count locations independently of the full patch so pure renames are cheap.
  const routedPaths = numstat.filter((f) => f.kind !== 'generated' && !f.excluded).map((f) => f.path)
  const routingDiff = routedPaths.length
    ? diff(['--find-renames', '--ignore-all-space', '--unified=0', base, head, '--', ...routedPaths])
    : ''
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
  const unitCandidates = visible.filter(({ path, kind }) => kind !== 'docs' && nonMechanical.has(path))
  const headInventory = unitCandidates.length ? workspaceFiles(root, head) : []
  const workspaces = discoverWorkspaces(root, headInventory, cfg.paths.units, head)
  const headPaths = new Set(headInventory)
  const baseWorkspaces = unitCandidates.some(({ path }) => !headPaths.has(path))
    ? discoverWorkspaces(root, workspaceFiles(root, base), cfg.paths.units, base)
    : workspaces
  const units = [...new Set(unitCandidates.map(({ path }) => workspaceUnit(path, headPaths.has(path) ? workspaces : baseWorkspaces)))].sort()
  const sharedRules = sharedPathRules(notes)
  for (const e of sharedRules.errors) console.warn(`warning: ${PROJECT_NOTES_PATH} ${e}; skipped it. Fix it, then check with \`reviewkit check config\``)
  const shared = [
    ...sharedPaths(unitCandidates.filter(({ path }) => headPaths.has(path)).map(({ path }) => path), workspaces, sharedRules),
    ...(baseWorkspaces === workspaces ? [] : sharedPaths(
      unitCandidates.filter(({ path }) => !headPaths.has(path)).map(({ path }) => path), baseWorkspaces, sharedRules,
    )),
  ].sort((a, b) => a.path.localeCompare(b.path))
  const depth = chooseDepth(changes, mechanical.riskPaths, patterns, unstated ? 'lite' : options.level ?? (testing ? 'standard' : undefined), mechanical.groups, units, shared)
  const automatic = chooseDepth(changes, mechanical.riskPaths, patterns, undefined, mechanical.groups, units, shared)
  const routing: RouteRecord = { source: unstated || options.level || testing ? 'override' : 'automatic', automatic: automatic.level, reason: automatic.reason }
  // What Lite showed, so a deeper run that follows can count findings on it (#97).
  const shownPaths = [...visible, ...byKind('test')].map((f) => f.path)
  const coverage = depth.level === 'lite'
    ? coverageOf(shownPaths.length ? diff(['--find-renames=100%', '--unified=0', base, head, '--', ...shownPaths]) : '')
    : undefined
  const escalates = ((): Escalation | undefined => {
    if (testing) return undefined // A testing run builds on no review.
    const finished = codeReviewRuns(runsOf(db, repo, number)).filter((r) => r.state === 'finished')
      .map((r) => ({ id: r.id, head: r.head, level: r.level, finishedAt: r.finishedAt, coverage: r.config?.coverage }))
    const lites = liteRunsToEscalate(finished, { level: depth.level, incremental, head, override: routing.source === 'override' }, isAncestor)
    if (!lites.length) return undefined
    try {
      const coverageByRun = lites.map((lite) => {
        const covered = lite.head === head
          ? lite.coverage!
          : moveCoverage(lite.coverage!, diff(['--find-renames', '--unified=0', lite.head, head]))
        const saved = getRun(db, repo, lite.id)
        const ready = saved && fastApprovalInput(saved)
          && reviewRecordOf(db, saved.key)?.review?.verdict.fastApproval?.outcome === 'ready'
        return { covered, ready }
      })
      const covered = unionCoverage(coverageByRun.map((item) => item.covered))
      const ready = coverageByRun.filter((item) => item.ready)
      return {
        run: lites[0].id, head: lites[0].head, covered,
        ...(ready.length ? { readyCovered: unionCoverage(ready.map((item) => item.covered)) } : {}),
      }
    } catch {
      return undefined // A Lite head is gone: the link can't place its lines.
    }
  })()
  const limits = limitsFor(settings.budget, depth.level, settings.stages.higherLimits)
  const contextLimits = { ...DEFAULT_CONTEXT_LIMITS, ...limits }
  const diffBytes = Buffer.byteLength(sourceDiff) + Buffer.byteLength(testsDiff)
  const history = usageHistory(db, repo)
  const layoutFor = (level: typeof depth.level) => explanationLayout(level, { subagents: settings.subagents, host: options.host, headless })
  const layout = layoutFor(depth.level)
  const explainInline = layout.inline

  // What the PR's reviewers already raised, for the report and the verifier
  // (#74). Only a PR has threads. A failed fetch costs the list, not the run.
  // The same query brings the closing issues, so they need no lookup each.
  let reviewComments: ReviewComments | string | undefined
  let closingIssues = new Map<string, ClosingIssue>()
  if (view) {
    try {
      // stderr is read for the note, not shown: a missing scope or an outage isn't this run's failure.
      const reply = execFileSync('gh', commentsQueryArgs(view.url), { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60_000, stdio: noInput('pipe') })
      closingIssues = parseClosingIssues(reply)
      reviewComments = parseReviewComments(reply)
    } catch (error) {
      // A field GitHub refused, such as a linked issue the token can't read, fails the whole
      // command, but gh still prints the data it got: keep the threads and issues it holds.
      const { stdout, stderr } = error as { stdout?: string; stderr?: string }
      closingIssues = stdout ? parseClosingIssues(stdout) : closingIssues
      try {
        reviewComments = parseReviewComments(stdout ?? '')
      } catch {
        reviewComments = (stderr || (error as Error).message || 'gh failed').trim().split('\n')[0]
      }
    }
  }

  const fetchIssue = (ref: string): { number: number; title: string; body: string } | null => {
    const known = closingIssues.get(ref)
    if (known) return known
    try {
      return JSON.parse(sh('gh', ['issue', 'view', ref, '--json', 'number,title,body']))
    } catch {
      return null // a PR number, a deleted issue, or not an issue at all
    }
  }
  // A commit or range has no PR text: its intent is its commit messages, and nothing is linked.
  const linked = view?.closingIssuesReferences ?? []
  const intentBoundary = randomUUID()
  const scrubBoundary = (text: string) => scrub(text, intentBoundary)
  const linkedBodies: string[] = []
  const issues = linked.flatMap(({ url }) => {
    const issue = url && fetchIssue(url)
    if (!issue) return []
    linkedBodies.push(issue.body ?? '')
    return [{ label: `Linked issue #${issue.number}`, text: `${issue.title}\n${url}\n\n${issue.body || '_(no body)_'}` }]
  })
  let missingIssueContext = issues.length < linked.length
  // Partial-work PRs point at their issue from the title or branch ("#1234,
  // section 4") without closing it. Bring that issue in too, labelled as such:
  // the PR covers only part of it.
  if (view && linked.length === 0) {
    for (const n of referencedIssueNumbers(view.title, view.headRefName, [view.number])) {
      const issue = fetchIssue(String(n))
      if (issue) {
        issues.push({
          label: `Referenced issue #${issue.number} (may be partially addressed)`,
          text: `${issue.title}\n\n${issue.body || '_(no body)_'}`,
        })
      } else {
        missingIssueContext = true
      }
    }
  }

  // The author's words only: drop CodeRabbit's generated summary (it explains
  // every hunk, so the planner would find nothing "unexplained") and leftover
  // template guidance comments.
  const body = (view?.body ?? '')
    .replace(/<!-- This is an auto-generated comment[\s\S]*?<!-- end of auto-generated comment[^>]*-->/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim()

  const expectedPaths = scopeFromIntent(body, linkedBodies)
  const changedPaths = incremental && expectedPaths.length
    ? diff(['--no-renames', '--name-only', '-z', mergeBase, head]).split('\0').filter(Boolean)
    : numstat.map(({ path }) => path)
  const scope = assessScope(changedPaths, expectedPaths)
  const effective = effectiveStages(settings, projectRunsApp(root))
  const testingPlan = testing ? testingSkips(effective) : undefined
  const skip = testingPlan ? testingPlan.skip : plannedSkips(depth.level, effective)
  if (headless) {
    skip.execute = 'headless review does not run PR code'
    skip.handoff = 'headless Phase A'
  }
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
  const lenses = enabledLenses(depth.level, runConfig.stages)
  if (second.reason) skip['second-explain'] = second.reason
  const estimateFor = (level: typeof depth.level, skips: Partial<Record<string, string>>) => estimateReview({
    level, incremental, diffBytes, skip: skips, history, stageHistory: stageSamples, rates,
    explainInline: layoutFor(level).inline, secondExplain: level === 'ultra' && second.run, lenses: level === 'ultra' && lenses.length > 0,
  })
  const estimate = estimateFor(depth.level, skip)
  const liteEstimate = depth.level === 'lite' ? estimate
    : estimateFor('lite', { ...plannedSkips('lite', effectiveStages(settings, projectRunsApp(root))), ...skip })

  const start: StartRun = {
    repo, pr: number, ...(local ? { target: key } : {}), root, base, mergeBase, head, level: depth.level, incremental,
    mode: headless ? 'headless' : 'interactive',
    coordinatorSession: headless ? randomUUID() : options.session,
    waitingFor: !headless && estimate.confirm && (options.session || depth.level === 'ultra') ? 'confirmation' : undefined,
    previous: previous?.id ?? null, scope: scope ?? null, skip,
    config: runConfig,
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
      const { meta, files, cuts, reportCuts, fastApproval } = prepareWorkspace(staging)
      if (fastApproval) runConfig.fastApproval = fastApproval
      const hashes = hashArtifacts(staging, files)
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

  function prepareWorkspace(outDir: string) {
    const cuts: string[] = []
    /** Cuts of what only the report reads: its own unchecked work, not the planner's. */
    const reportCuts: string[] = []
    const writeContext = (name: 'signals' | 'callers', text: string, prefix = '') => {
      const capped = capContext(text, contextLimits[`${name}Chars`])
      if (capped.omitted) cuts.push(`${name} context: ${capped.omitted} characters omitted by budget.limits.${name}Chars`)
      writeFileSync(join(outDir, `${name}.md`), prefix + capped.text)
    }
    writeFileSync(join(outDir, 'source.diff'), sourceDiff + '\n')
    writeFileSync(join(outDir, 'tests.diff'), testsDiff + '\n')

    const trivialTicked = !testing && !scope?.outsidePaths.length && !incremental && depth.level === 'standard' && cfg.trivialCheckbox !== '' && new RegExp(cfg.trivialCheckbox, 'i').test(body)
    const trivialConflicts = trivialTicked ? trivialClaimConflicts(numstat.map((f) => f.path), cfg) : []

    // Devs own either an iOS or an Android setup, rarely both. Say up front which
    // device(s) this change needs and which the author actually ran it on, so the
    // gap can go to a reviewer who has the other platform.
    const mobile = mobilePlatformsRequired(numstat.map((f) => f.path), sourceDiff, cfg)
    const ticked = platformsTicked(body)
    const missing =
      mobile === 'both' ? (['ios', 'android'] as const).filter((p) => !ticked[p])
      : mobile === 'ios' || mobile === 'android' ? (ticked[mobile] ? [] : [mobile])
      : mobile === 'either' && !ticked.ios && !ticked.android ? ['any device']
      : []
    const noMobileSection = !hasMobileSection(body)
    const mobileLine =
      mobile === 'none' ? ''
      : noMobileSection
        ? `\n> **Mobile:** needs ${mobile === 'either' ? 'either platform' : mobile === 'both' ? 'iOS and Android' : mobile}` +
          (view ? '. The PR has no Mobile section, so platform testing is **unknown**: look for device evidence in the description.'
            : '. Commit messages carry no device checklist, so platform testing is **unknown**.')
      : `\n> **Mobile:** needs ${mobile === 'either' ? 'either platform' : mobile === 'both' ? 'iOS and Android' : mobile}` +
        `; author ticked ${[ticked.ios && 'iOS', ticked.android && 'Android'].filter(Boolean).join(' + ') || 'nothing'}` +
        (missing.length ? `. **Not run on: ${missing.join(', ')}.**` : '.')

    let remaining = contextLimits.intentChars
    let omitted = 0
    const intentBlock = (kind: string, label: string, text: string) => {
      const safe = scrubBoundary(text)
      const capped = capContext(safe, remaining)
      const kept = safe.slice(0, safe.length - capped.omitted)
      remaining -= kept.length
      omitted += capped.omitted
      if (!kept) return ''
      return `\n## ${label}\n\n${untrustedBlock(kind, intentBoundary, kept)}`
    }
    const titleTag = `untrusted_${view ? 'pr_title' : 'commit_subject'}_${intentBoundary}`
    const oneLine = (text: string) => scrubBoundary(text).replace(/[\r\n]/g, ' ')
    const intent = view ? [
      `# PR #${view.number}: <${titleTag}>${oneLine(view.title)}</${titleTag}>`,
      `${view.url} — by @${view.author.login}${view.isDraft ? ' (draft)' : ''}`,
      trivialConflicts.length
        ? `\n> **Marked trivial, but touches runtime code:** ${trivialConflicts.length} path(s); inspect files.md for the changed paths.`
        : '',
      mobileLine,
      incremental ? `\n> Incremental review: changes since previously reviewed head \`${base}\`.` : '',
      body ? intentBlock('pr_body', 'PR description', body) : '\n## PR description\n\n_(empty — no stated intent; say so in every report)_',
      ...(issues.length ? issues.map(({ label, text }) => intentBlock('issue', label, text)) : ['\n_No linked issue._']),
    ] : localIntent(local!, titleTag, oneLine, intentBlock, mobileLine)
    if (omitted) {
      cuts.push(`intent context: ${omitted} characters omitted by budget.limits.intentChars`)
      intent.push(`\n> Context cut: ${omitted} characters omitted (limit ${contextLimits.intentChars}). Inspect the pinned source for omitted context.`)
    }
    writeFileSync(join(outDir, 'intent.md'), intent.join('\n') + '\n')

    const table = (rows: typeof numstat) =>
      rows.length ? rows.map((f) => `- \`${f.path}\` (+${f.add}/-${f.del})`).join('\n') : '_none_'
    // Excluded test paths are counted, not listed: the planner reads files.md and must not read tests.
    const excludedTests = excludedFiles.filter((f) => f.kind === 'test')
    const excludedOthers = excludedFiles.filter((f) => f.kind !== 'test')
    const excludedSection = excludedFiles.length ? [
      `\n## Excluded (not shown)\nLeft out of source.diff and tests.diff by ${excluded.map((glob) => `\`${glob}\``).join(', ')}. ` +
        `Read one at the PR head with \`git show ${head}:<path>\` when a lead needs it.`,
      ...(excludedOthers.length ? [table(excludedOthers)] : []),
      ...(excludedTests.length ? [`- ${excludedTests.length} test file(s) (${changedLines(excludedTests)} lines), not listed: the planner must not read tests.`] : []),
    ].join('\n') : ''

    writeFileSync(
      join(outDir, 'files.md'),
      [
        `# Changed files — ${label}`,
        `\n## Source\n${table(byKind('source'))}`,
        `\n## Config\n${table(byKind('config'))}`,
        `\n## Docs\n${table(byKind('docs'))}`,
        `\n## Generated (not shown in diffs)\n${table(byKind('generated'))}`,
        `\n## Tests\n${byKind('test').length} file(s) changed — listed in tests.diff, which the planner must not read.`,
        ...(units.some((unit) => unit !== ROOT_UNIT) ? [
          '\n## Workspace units touched',
          untrustedBlock('workspace_units', intentBoundary, [...units.slice(0, 20).map((unit) => `- ${JSON.stringify(unit)}`), ...(units.length > 20 ? [`- ${units.length - 20} more`] : [])].join('\n')),
        ] : []),
        ...(depth.level === 'standard' && shared.length ? [
          '\n## Shared paths touched',
          untrustedBlock('shared_paths', intentBoundary, [
            ...shared.slice(0, 20).map(({ path, dependents }) => {
              const packages = dependents.slice(0, 10).map((unit) => JSON.stringify(unit)).join(', ')
              const remaining = dependents.length > 10 ? `, and ${dependents.length - 10} more` : ''
              return `- ${JSON.stringify(path)}${packages ? ` — declared dependency of ${packages}${remaining}` : ''}`
            }),
            ...(shared.length > 20 ? [`- ${shared.length - 20} more`] : []),
          ].join('\n')),
        ] : []),
        ...(excludedSection ? [excludedSection] : []),
      ].join('\n') + '\n',
    )

    // ── signals ────────────────────────────────────────────────────────────────
    const parsedSource = parseDiff(sourceDiff)
    const signals = extractSignals(parsedSource, cfg.signals)
    const rules = reviewRules(notes, localFile(ORG_RULES_PATH), routedPaths,
      signals.rules.filter((rule) => rule.hits.length).map((rule) => rule.title), cfg.signals.map((rule) => rule.title))
    for (const error of rules.errors) console.warn(`warning: review rule ${error}`)
    writeFileSync(join(outDir, 'project.md'), rules.notes)
    const orgMisses = localFile(ORG_MISSES_PATH)
    if (orgMisses.trim()) writeFileSync(join(outDir, 'org-misses.md'), orgMisses)
    const nonFindings = localFile(ORG_NON_FINDINGS_PATH)
    if (nonFindings.trim()) {
      for (const error of nonFindingEntries(nonFindings).errors) console.warn(`warning: ${ORG_NON_FINDINGS_PATH} ${error}. Fix it, then check with \`reviewkit check config\``)
      writeFileSync(join(outDir, NON_FINDINGS_FILE), nonFindings)
    }
    if (view && reviewComments !== undefined) {
      if (typeof reviewComments === 'string') writeFileSync(join(outDir, COMMENTS_FILE), commentsUnavailable(view.number, reviewComments))
      else {
        const rendered = renderComments(reviewComments, { pr: view.number, boundary: intentBoundary, limit: contextLimits.commentsChars })
        if (rendered.omitted) reportCuts.push(`review comments context: ${rendered.omitted} characters omitted by budget.limits.commentsChars`)
        writeFileSync(join(outDir, COMMENTS_FILE), rendered.text)
      }
    }
    const removed = removedBlocks(parsedSource)
    const removedExports = removedSurfaces(parsedSource)
    // Callers at the PR head, in source files only: not tests, docs or generated
    // files, and not the defining file. Names under 4 chars would match
    // everywhere, so they're skipped.
    const callersOf = (name: string, definedIn: string): string[] => {
      if (name.length < 4) return []
      try {
        return sh('git', ['grep', '--null', '-l', '-w', '-F', '-e', name, head])
          .split('\0')
          .map((l) => l.slice(head.length + 1))
          .filter((p) => p && p !== definedIn && classifyPath(p, cfg) === 'source')
      } catch {
        return [] // git grep exits 1 on no match
      }
    }
    const symbols = signals.changedSymbols.map((s) => ({ ...s, callers: callersOf(s.name, s.path) }))

    const bullets = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join('\n') : '_none_')
    const candidates = rankCallers(symbols.flatMap((s) => s.callers.map((caller) => ({ name: s.name, path: s.path, caller }))), routedPaths)
    const selected = candidates.slice(0, contextLimits.callerCandidates)
    const omittedCallers = candidates.length - selected.length
    if (omittedCallers) cuts.push(`callers context: ${omittedCallers} caller candidates omitted by budget.limits.callerCandidates`)
    writeContext('callers', [
      ...selected.map((s) => `- \`${s.name}\` in \`${s.path}\`: \`${s.caller}\``),
      ...symbols.filter((s) => !s.callers.length).map((s) => `- \`${s.name}\` in \`${s.path}\`: no matches outside its file`),
    ].join('\n') + '\n', '# Caller candidates at the PR head\nText matches in source files only, ranked by relevance. Check whether each match is a call.\n' +
      (omittedCallers ? `> Context cut: ${omittedCallers} caller candidates omitted (limit ${contextLimits.callerCandidates}).\n` : ''))

    writeContext(
      'signals',
      [
        `# Signals from the diff: ${label}`,
        'Pulled by regex from source.diff. A miss means "no signal", not "proven absent".',
        `\n## Scope drift\n${scope
          ? `Expected paths:\n${bullets(scope.expectedPaths.map((path) => JSON.stringify(path)))}\n\nChanged paths outside scope:\n${bullets(scope.outsidePaths.map((path) => JSON.stringify(path)))}`
          : SCOPE_UNKNOWN}`,
        ...(rules.rules.length ? [
          '\n## Applicable review rules',
          ...rules.rules.map(({ source, id, text }) => `\n### ${source}:${id}\n${text}`),
        ] : []),
        `\n## Env vars\nNew: ${signals.envVarsAdded.join(', ') || 'none'}\nNo longer read: ${signals.envVarsRemoved.join(', ') || 'none'}`,
        ...signals.rules.map(
          (r) =>
            `\n## ${r.title}\n${r.hits.length ? bullets(r.hits.map((h) => `\`${h}\``)) : '_none_'}` +
            (r.warning ? `\n\n> ${r.warning}` : ''),
        ),
        `\n## Removed export and route candidates\n${bullets(removedExports)}`,
        `\n## Removed behaviour (${removed.length} block(s), line numbers at the base)\n` +
          'Removed code that was not just rewritten in place. Each block did something at the base: the explainer accounts for every one ' +
          '(what it did, what does it now, in which situations). "Reappears in" lists where the diff adds the same line again: a lead, not proof.\n' +
          (removed.length
            ? removed
                .map((b) => {
                  const shown = b.lines.slice(0, 8).map((l) => `    ${l.trim()}`).join('\n')
                  const more = b.lines.length > 8 ? `\n    … +${b.lines.length - 8} more line(s)` : ''
                  const ctx = b.context ? ` in \`${b.context.trim().slice(0, 80)}\`` : ''
                  const moved = b.reappearsIn.length ? `\n  Reappears in: ${b.reappearsIn.slice(0, 5).map((w) => `\`${w}\``).join(', ')}` : ''
                  return `- \`${b.path}:${b.from}${b.to > b.from ? `-${b.to}` : ''}\`${ctx}${moved}\n${shown}${more}`
                })
                .join('\n')
            : '_none_'),
      ].join('\n') + '\n',
    )

    // ── mechanical renames (#76) ──────────────────────────────────────────────
    const leftoverOf = (name: string): Leftover => {
      let found: string[]
      try {
        found = sh('git', ['grep', '-n', '--null', '-I', '-w', '-F', '-e', name, head, '--']).split('\n')
      } catch (error) {
        if ((error as { status?: number }).status !== 1) return { name, total: 0, at: [], failed: true }
        found = [] // git grep exits 1 on no match
      }
      const at = found.flatMap((row) => {
        const [where, line, ...text] = row.split('\0')
        const path = where.slice(head.length + 1)
        return path && classifyPath(path, cfg) !== 'generated' && !isExcluded(path, excluded, cfg)
          ? [{ path, line: Number(line), text: text.join('\0') }] : []
      })
      return { name, total: at.length, at: at.slice(0, LEFTOVERS_SHOWN) }
    }
    const mechanicalSummary: MechanicalSummary | undefined = mechanical.groups.length ? {
      groups: mechanical.groups, residual: mechanical.residual,
      leftovers: mechanical.groups.flatMap((group) => group.substitutions.map(({ from }) => leftoverOf(from))),
    } : undefined
    if (mechanicalSummary) {
      writeFileSync(join(outDir, MECHANICAL_FILE), mechanicalMarkdown(mechanicalSummary, (kind, text) => untrustedBlock(kind, intentBoundary, text)))
    }

    const fastApproval = settings.liteFastApproval && view && depth.level === 'lite' && routing.source === 'automatic' ? {
      sourceLines: addedLines(diffOfKind('source')),
      testLines: addedLines(diffOfKind('test')),
      removedBehaviour: removed.length > 0 || removedExports.length > 0 ||
        byKind('source').some(({ add, del }) => Number(add) === 0 && Number(del) > 0),
      riskySignal: (scope?.outsidePaths.length ?? 0) > 0 || signals.envVarsAdded.length > 0 || signals.envVarsRemoved.length > 0 ||
        signals.rules.some(({ hits }) => hits.length > 0) || riskPath(routedPaths, patterns) !== undefined ||
        byKind('config').length > 0 || mechanicalSummary?.leftovers.some(({ total, failed }) => total > 0 || failed) === true ||
        missing.length > 0,
      claimsIncomplete: omitted > 0 || missingIssueContext,
      incomplete: incremental || view.isDraft || cuts.some((cut) => cut.startsWith('signals context:')) || reportCuts.length > 0 ||
        excludedFiles.length > 0 || byKind('generated').length > 0 ||
        numstat.some(({ add, del }) => add === '-' || (Number(add) === 0 && Number(del) === 0)) ||
        risk.errors.length > 0 || sharedRules.errors.length > 0 || rules.errors.length > 0 ||
        parsedSource.length !== visible.length,
    } : undefined
    function diffOfKind(kind: 'source' | 'test'): string {
      const paths = byKind(kind).map(({ path }) => path)
      return paths.length ? diff([
        '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative',
        '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', base, head, '--', ...paths,
      ]) : ''
    }

    const files = ['report-prose.json', 'intent.md', 'source.diff', 'tests.diff', 'files.md',
      'callers.md', 'signals.md', 'project.md', ...(mechanicalSummary ? [MECHANICAL_FILE] : []), ...(orgMisses.trim() ? ['org-misses.md'] : []),
      ...(nonFindings.trim() ? [NON_FINDINGS_FILE] : []), ...(view && reviewComments !== undefined ? [COMMENTS_FILE] : [])]
    if (baseline) {
      mkdirSync(join(outDir, 'baseline'))
      for (const [file, contents] of Object.entries(baseline)) {
        if (contents === undefined) continue
        const path = join('baseline', file)
        writeFileSync(join(outDir, path), contents)
        files.push(path)
      }
    }
    const meta = { baseline: baseline ? 'baseline' : undefined, target: key, ...(local ? {} : { pr: Number(pr) }), base, head, headRef, mergeBase, incremental, previous: previous?.id ?? null, depth, diffBytes, explainInline, estimate, baseRefName: baseBranch, intentBoundary, trivialTicked: trivialTicked && !trivialConflicts.length && cuts.length === 0,
      exclude: { patterns: excluded, fromFlags: [...new Set(options.exclude ?? [])], files: excludedFiles.map((f) => f.path) },
      mobile: { required: mobile, ticked, missing: noMobileSection ? [] : missing, unknown: mobile !== 'none' && noMobileSection },
      readingFiles: readingFiles(root, base, head, cfg, notes, excludedFiles.map((f) => f.path)),
      ...(mechanicalSummary ? { mechanical: mechanicalSummary } : {}) }
    writeFileSync(join(outDir, 'report-prose.json'), '{}\n')
    return { meta, files, cuts, reportCuts, fastApproval }
  }

  const started = startWorkspace()
  if (!('started' in started)) return started
  const run = started.started
  const mutation = depth.level === 'ultra' ? mutationStage(run) : undefined
  const skipped = stagesOf(db, run.key).filter((st) => st.state === 'skipped')
  const lines = (k: PathKind) => changedLines(byKind(k))
  log(
    `${label} → run ${run.id}, workspace ${run.workspace}\n` +
      (previous ? `  Previous review: run ${previous.id}, baseline files in ${join(run.workspace, 'baseline')}\n` +
        `  Incremental: reviews the commits since ${short(previous.head)} and rechecks that review's open findings.${headless ? '' : ' Pass --full to review the whole PR again.'}\n` : '') +
      (missingBaselineInputs?.length ? `  Previous ${missingBaselineInputs.join(' and ')} unavailable; using the ${storedReport === undefined ? '' : 'stored '}report as baseline.\n` : '') +
      (skipped.length ? `  Skipped from the start: ${skipped.map((st) => `${st.stage} (${st.reason})`).join(', ')}\n` : '') +
      `  Review level: ${depth.level} (${unstated ? 'uncommitted work without --intent: Lite only' : depth.reason})\n` +
      (local?.uncommitted ? `  Snapshot of ${local.uncommitted.staged ? 'staged' : 'uncommitted'} changes on ${short(local.base)}: ${local.head}. Later edits don't change this review. No revert check.\n` : '') +
      (depth.risk && !headless && !testing ? `  ${ULTRA_HINT}\n` : '') +
      (mutation ? `  Mutation check: ${mutation.run ? 'enabled' : mutation.reason}.\n` : '') +
      (second.run ? '  Second explainer: enabled with a distinct model.\n' : '') +
      (lenses.length ? `  Ultra lenses: ${lenses.join(', ')}.\n` : '') +
      (testingPlan ? `  ${TESTING_NAME}: plan, execute and hand-off only; no code review and no code findings.` +
        (testingPlan.overridden.length ? ` ${testingPlan.overridden.join(' and ')} ${testingPlan.overridden.length === 1 ? 'runs' : 'run'} although your settings turn ${testingPlan.overridden.length === 1 ? 'it' : 'them'} off.` : '') + '\n'
      : depth.level === 'lite' ? '  Lite: one pass in this session. No revert check, verification, nearby, execute or hand-off.\n'
        : `  Explanation: ${explainInline ? `inline (${layout.reason})` : 'in a background explainer'}\n` +
          (depth.level === 'standard' ? '  Standard: explanation targets removed behaviour, claims, signals and shared-code impact; no nearby; execute only for an untested high-risk case; verification only for demoted Blockers. Use --deep for the full workflow.\n' : '')) +
      describeEstimate(estimate).map((line) => `  ${line}\n`).join('') +
      (estimate.size ? `  This is ${estimate.size}, so it will take more tokens.\n` : '') +
      `  ${TOKEN_NOTE}\n` +
      (estimate.confirm && !headless ? `  Confirmation required: ${estimate.why}.${testing ? '' : ` ${levelName('lite')} estimate: ~${liteEstimate.inputTokens.toLocaleString('en-US')} tokens.`}\n` : '') +
      (run.waitingFor === 'confirmation' && depth.level === 'ultra' && !options.session
        ? `  To accept, set REVIEWKIT_SESSION to a UUID in your shell, then run reviewkit run resume ${run.id}.\n` : '') +
      `  source/config/docs: ${visible.length} files, ${lines('source') + lines('config') + lines('docs')} lines changed\n` +
      `  tests: ${byKind('test').length} files, ${lines('test')} lines\n` +
      `  generated (hidden): ${byKind('generated').length} files, ${lines('generated')} lines` +
      (excluded.length ? `\n  excluded: ${excludedFiles.length} files, ${changedLines(excludedFiles)} lines (${excluded.join(', ')})` : ''),
  )
  return started
}

/**
 * intent.md for a commit or range: its commit messages, the only stated
 * intent there is, each in its own untrusted block. The heading names the
 * newest commit's subject, and the link under it names the repository.
 */
function localIntent(
  local: LocalTarget, titleTag: string, oneLine: (text: string) => string,
  block: (kind: string, label: string, text: string) => string, mobileLine: string,
): string[] {
  if (local.uncommitted) {
    const { intent, staged } = local.uncommitted
    const tag = titleTag.replace(/^untrusted_commit_subject_/, 'untrusted_stated_intent_')
    return [
      `# Uncommitted changes on ${short(local.base)}: ${intent ? `<${tag}>${oneLine(intent)}</${tag}>` : 'no stated intent'}`,
      `${local.repositoryUrl}/commit/${local.base}`,
      `\n> **${staged ? 'Staged' : 'Uncommitted'} changes**, snapshotted as \`${local.head}\` on top of \`${local.base}\`. ` +
        (intent ? 'The only stated intent is the one line above, from `--intent`: there is no commit message, PR description or linked issue. Say so in the report.'
          : '**Intent was not given:** there is no commit message, PR description or `--intent`. Say so in the report.'),
      mobileLine,
    ]
  }
  const newest = local.commits.at(-1)
  const range = local.key.startsWith('range-')
  return [
    range
      ? `# Range ${short(local.base)}..${short(local.head)}: <${titleTag}>${oneLine(`${local.commits.length} commit(s), newest: ${newest?.subject ?? ''}`)}</${titleTag}>`
      : `# Commit ${short(local.head)}: <${titleTag}>${oneLine(newest?.subject ?? '')}</${titleTag}>`,
    range ? `${local.repositoryUrl}/compare/${local.base}...${local.head}` : `${local.repositoryUrl}/commit/${local.head}`,
    '\n> **Intent is limited to commit messages:** there is no PR description or linked issue. Say so in the report.',
    mobileLine,
    ...local.commits.map((commit) => block('commit_message', `Commit ${short(commit.sha)}`, `${commit.subject}\n\n${commit.body || '_(no body)_'}`)),
  ]
}
