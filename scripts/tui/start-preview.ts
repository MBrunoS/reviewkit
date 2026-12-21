/**
 * What the New review popup shows before anything starts (#124): the target `run
 * start` would pick, the level routing gives it and why, and the estimate at
 * each level. It runs run start's own plan (start-plan.ts's planReview, which
 * startReview calls before it writes anything), and writes nothing: no ref, no state database row,
 * no workspace, no index refresh, and no new object in the repository's
 * object store. (Git may still touch the modification time of an object it
 * finds already there, as it does whenever it would write an object again.)
 *
 *   previewStart    the preview itself, in the calling process
 *   previewChild    the same, as the child process's entry point (the CLI's
 *                   hidden `internal preview-start`)
 *   openStarter     what New review uses: the preview in a child process, and
 *                   `reviewkit run start` itself, both off the UI thread; the
 *                   review screen's source drives the run it sets up (#161)
 *
 * How it stays read-only, where run start writes:
 *
 * - Housekeeping, `.review/` and `.git/info/exclude`, the workspace and the run
 *   rows are run start's alone: the preview never calls them.
 * - The state database is opened with `query_only`, for history only.
 * - A PR isn't fetched. Its head and base come from this clone, when they are
 *   in it; when they aren't, the preview says so and run start fetches them.
 * - Uncommitted work is snapshotted as run start does it, so the target key
 *   is the same, but into a private copy of the index, and the child process
 *   writes its git objects to a temporary object directory (the repository's
 *   own objects stay readable as an alternate), removed when it exits.
 *   GIT_OPTIONAL_LOCKS=0 keeps `git status` from refreshing the index.
 * - The child process leads its own process group: leaving New review stops
 *   it and the gh or git it waits on, which would otherwise run to the end.
 */
import { readTargets, type Targets } from './targets'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, projectRunsApp } from '../review/config'
import { LEVELS, type ReviewLevel } from '../review/depth'
import type { ReviewEstimate } from '../review/estimate'
import { excludeProblem } from '../review/paths'
import { git, onPath, runner } from '../review/proc'
import { selfArgs } from '../review/self'
import { describeAuthPath, readAuthPath, type AuthKind } from '../review/auth-path'
import { dbPath, repoKey } from '../review/repo'
import { repoRoot } from '../review/run-context'
import { changedLines } from '../review/start-diff'
import { planReview, type PrHead } from '../review/start-plan'
import { inferTarget, snapshotCommit, TargetUnresolved, viewPr, type LocalRequest, type Sh } from '../review/start-target'
import type { Db } from '../review/db'
import { describeTarget, prKey, short } from '../review/target'
import { TESTING_PURPOSE } from '../review/testing'
import { safeText, sanitize } from './model'
import { runGroup, withoutSession } from '../review/process-group'
import { startedRun, type Purpose, type TargetChoice } from './start'
import { cliInChild } from './source'
import type { Host } from '../review/settings'

export interface PreviewInput {
  /** Undefined: find it as `run start` with no target does. */
  target?: TargetChoice
  purpose: Purpose
  full: boolean
  exclude: string[]
}

/** One level's estimate, as `run start` would print it for that level. */
export interface LevelEstimate {
  level: ReviewLevel
  inputTokens: number
  basis: ReviewEstimate['basis']
  samples: number
  usual: string | null
  confirm: boolean
  why: string | null
  /** The API-equivalent amount, when rates are set and the history covers it. */
  cost?: { amount: number | null; currency: string; unavailable: string | null }
}

export interface StartPreview {
  target: TargetChoice
  /** "PR #7", "commit 0123456789ab", … */
  label: string
  /** What `run start` with no target says it picked, and any warning on the way. */
  notes: string[]
  /** Why there is no route or estimate: the PR isn't in this clone, the config is broken, … */
  problem?: string
  /** The change, as routing counts it. */
  change?: { files: number; lines: number; excluded: number }
  /** The finished review an incremental run builds on. */
  incremental?: { run: string; since: string }
  /** For a PR: the preview used this clone's copy of its head and base, as of the last fetch. */
  asOf?: string
  /** The PR has no commits since this finished review: automatic routing would only point at it. */
  unchanged?: string
  /** What automatic routing picks, and why. */
  route?: { level: ReviewLevel; reason: string; risk: boolean }
  estimates: LevelEstimate[]
}

/** The state database, for reading only: history and the last finished review. Undefined when there is none yet. */
function readOnlyDb(root: string): { db: Db; repo: number } | undefined {
  const path = dbPath()
  if (!existsSync(path)) return undefined
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;')
    const row = db.prepare('SELECT id FROM repos WHERE key = ?').get(repoKey(root)) as { id: number } | undefined
    if (row) return { db, repo: row.id }
  } catch {
    // An older or newer schema: no history to estimate from.
  }
  db.close()
  return undefined
}

/**
 * Uncommitted work as a commit, as run start makes it (start-target.ts's
 * snapshotCommit: same tree, parent, message and dates, so the same SHA and
 * target key), but from a private copy of the index even for staged work.
 */
export const previewSnapshot = (parent: string, staged: boolean): string => snapshotCommit(parent, staged, { privateIndex: true })

/** The target `run start` with no target picks (start-target.ts's inferTarget), as a choice. It prints what it picked, as run start does. */
export function detectTarget(): TargetChoice {
  const { positionals, values } = inferTarget({ positionals: [], values: {} })
  if (positionals[0]) return { kind: 'pr', pr: Number(positionals[0]) }
  if (typeof values.range === 'string') return { kind: 'range', range: values.range }
  return { kind: 'uncommitted', staged: false }
}

/** Why the preview stops short of a route and estimates, under the label it shows. */
class Unavailable extends Error {
  constructor(message: string, readonly label?: string) { super(message) }
}

/**
 * The preview, in this process: run start's own plan (start-plan.ts's
 * planReview, which startReview calls too), with run start's writes left out.
 * The PR is read from this clone instead of fetched, uncommitted work is
 * snapshotted into a private index, the state database is read-only, and
 * there is no housekeeping, workspace or run row.
 */
export function previewStart(input: PreviewInput): StartPreview {
  const notes: string[] = []
  const note = (line: string) => { notes.push(line) }
  const target = input.target ?? detectTarget()
  const root = repoRoot()
  // run start's runner (proc.ts), from the top of the repository: pathspecs and `git grep` are relative to the current directory.
  const sh: Sh = runner(root)
  // A QA run builds on no review and always covers the whole change, as run start's.
  const qa = input.purpose === TESTING_PURPOSE
  const subject: string | LocalRequest = target.kind === 'commit' ? { commit: target.rev }
    : target.kind === 'range' ? { range: target.range }
      : target.kind === 'stack' ? { stack: target.pr }
      : target.kind === 'uncommitted' ? { uncommitted: true, staged: target.staged } : String(target.pr)
  const fallbackLabel = target.kind === 'pr' ? `PR #${target.pr}` : target.kind === 'stack' ? `the stack ending at PR #${target.pr}` : target.kind === 'commit' ? `commit ${target.rev}`
    : target.kind === 'range' ? `range ${target.range}` : `${target.staged ? 'staged' : 'uncommitted'} changes`
  const stop = (problem: string, label = fallbackLabel): StartPreview => ({ target, label, notes, problem, estimates: [] })

  const cfg = loadConfig(root)
  for (const glob of [...cfg.exclude, ...input.exclude]) {
    const problem = excludeProblem(glob)
    if (problem) return stop(`exclude ${JSON.stringify(glob)} ${problem}`)
  }

  let asOf: string | undefined
  /** A PR's head and base as this clone has them: run start fetches them, the preview doesn't. */
  const fromClone = (pr: string): PrHead => {
    const label = describeTarget(prKey(Number(pr)))
    let view
    try {
      view = viewPr(pr, sh)
    } catch (error) {
      throw new Unavailable(`gh couldn't read PR #${pr}: ${((error as { stderr?: string }).stderr || (error as Error).message).trim().split('\n')[0]}`)
    }
    const head = view.headRefOid
    try {
      sh('git', ['cat-file', '-e', `${head}^{commit}`])
    } catch {
      throw new Unavailable(`PR #${pr}'s head ${short(head)} isn't in this clone yet. run start fetches it; the level and estimates show once it is here (git fetch origin pull/${pr}/head)`, label)
    }
    let mergeBase: string
    try {
      mergeBase = sh('git', ['merge-base', `origin/${view.baseRefName}`, head])
    } catch {
      throw new Unavailable(`origin/${view.baseRefName}, PR #${pr}'s base, isn't in this clone or shares no history with its head. run start fetches it`, label)
    }
    asOf = `As of your last fetch: the PR's head and origin/${view.baseRefName} as this clone has them. run start fetches both first, so its diff and estimates can differ.`
    return { view, head, mergeBase }
  }

  const opened = readOnlyDb(root)
  try {
    let plan
    try {
      plan = planReview<never>({
        subject, sinceLast: !input.full && !qa, exclude: input.exclude, stopWhenUnchanged: false,
      }, { root, sh, snapshot: previewSnapshot, db: opened, pullRequest: fromClone, offline: true, log: note, warn: note })
    } catch (error) {
      if (error instanceof Unavailable) return stop(error.message, error.label)
      if (error instanceof TargetUnresolved) return stop(error.message)
      throw error
    }
    if (!('automatic' in plan)) throw new Error('the preview stopped before its plan')
    // The route shown is routing's own: New review says itself what a level, QA or unstated work changes.
    const { label, capture, previous, unchangedSince, automatic } = plan
    // Each level's estimate, as run start makes the one it prints.
    const estimates = LEVELS.map((level): LevelEstimate => {
      const { estimate } = plan.atLevel(level, input.purpose)
      return {
        level, inputTokens: estimate.inputTokens, basis: estimate.basis, samples: estimate.samples, usual: estimate.usual,
        confirm: estimate.confirm, why: estimate.why,
        ...(estimate.cost ? { cost: { amount: estimate.cost.amount, currency: estimate.cost.currency, unavailable: estimate.cost.unavailable } } : {}),
      }
    })
    const routed = capture.files.filter((f) => !f.excluded && f.kind !== 'generated')
    return {
      target, label, notes,
      change: { files: routed.length, lines: changedLines(routed), excluded: capture.excludedFiles.length },
      ...(previous ? { incremental: { run: previous.id, since: short(previous.head) } } : {}),
      // With no commits since that review, run start only points at it, unless a level or --full asks for a new look:
      // that reviews it in full, so the estimates are for a full review.
      ...(unchangedSince ? { unchanged: unchangedSince.id } : {}),
      ...(asOf ? { asOf } : {}),
      route: { level: automatic.level, reason: automatic.reason, risk: automatic.risk },
      estimates,
    }
  } finally {
    opened?.db.close()
  }
}

/**
 * The child process's entry point: the preview for `json` (a PreviewInput)
 * as JSON on stdout. What run start would print on the way is collected into
 * the notes instead. A target run start couldn't infer exits 2 with its
 * message on stderr, as `run start` does.
 */
export function previewChild(json: string): void {
  // run start's own messages (the target it picked, warnings) become notes; stdout carries only the result.
  const lines: string[] = []
  const keep = (...args: unknown[]) => { lines.push(args.map(String).join(' ').replace(/^No target given: /, '')) }
  console.log = keep
  console.warn = keep
  try {
    const result = previewStart(JSON.parse(json) as PreviewInput)
    result.notes = [...new Set([...lines, ...result.notes])]
    process.stdout.write(JSON.stringify(result))
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    process.exitCode = 1
  }
}

/** The first line of a failed child's stderr that says something, without run start's prefix. */
const firstLine = (text: string, fallback: string) =>
  text.split('\n').map((line) => line.trim()).find(Boolean)?.replace(/^reviewkit run start: /, '') ?? fallback

/** The environment the preview child runs in: optional locks off, and git objects written to `objects` only. */
export function previewEnv(root: string, objects: string): NodeJS.ProcessEnv {
  const own = git(['rev-parse', '--path-format=absolute', '--git-path', 'objects'], { cwd: root, stderr: 'pipe' })
  const alternates = [own, process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(':')
  return { ...withoutSession(process.env), GIT_OPTIONAL_LOCKS: '0', GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' }
}

/** How long the preview may take: a slow gh, a big diff. */
export const PREVIEW_TIMEOUT_MS = 5 * 60_000
/** The most the preview's result, or its stderr, may hold. */
const MAX_OUTPUT = 64 * 1024 * 1024

/**
 * previewStart in a child process: gh and git can take seconds, and the screen
 * keeps answering keys meanwhile. The child is the CLI's hidden
 * `internal preview-start` (cli.ts), which runs previewChild from the TUI
 * bundle; `bundle` overrides the CLI bundle under Node (self.ts). The child
 * leads its own process group (process-group.ts), so an abort (New review
 * closing) or the timeout stops the gh or git it waits on too.
 */
export function previewInChild(root: string, input: PreviewInput, signal?: AbortSignal, bundle?: string, timeoutMs = PREVIEW_TIMEOUT_MS): Promise<StartPreview> {
  if (signal?.aborted) return Promise.reject(new Error('the preview was stopped'))
  let objects: string
  let env: NodeJS.ProcessEnv
  try {
    objects = mkdtempSync(join(tmpdir(), 'reviewkit-preview-objects-'))
    env = previewEnv(root, objects)
  } catch (error) {
    return Promise.reject(error)
  }
  return runGroup(process.execPath, selfArgs(['internal', 'preview-start', JSON.stringify(input)], bundle),
    { cwd: root, env, signal, timeoutMs, maxBuffer: MAX_OUTPUT }).then(({ code, stdout, stderr, error, stopped }) => {
    rmSync(objects, { recursive: true, force: true })
    if (stopped) throw new Error(`the preview ${stopped}`)
    if (error || code !== 0) throw new Error(firstLine(stderr, error?.message ?? `the preview exited with ${code}`))
    try {
      return JSON.parse(stdout) as StartPreview
    } catch {
      throw new Error('the preview printed no result')
    }
  })
}

// SESSION_ENV and withoutSession live in process-group.ts, which the review screen's run commands share.
export { SESSION_ENV, withoutSession } from '../review/process-group'

/** What the New review popup reads. */
export interface Starter {
  /** Whether `.reviewkit/project.md` says how to run the app, which QA needs (testing.ts). */
  runsApp(): boolean
  preview(input: PreviewInput, signal?: AbortSignal): Promise<StartPreview>
  /** The open PRs, this branch's commits and the uncommitted work, for New review's lists (targets.ts). Without it, targets are typed. */
  targets?(signal?: AbortSignal): Promise<Targets>
  /**
   * Which bill the review would use (#161 part c): whether `host` bills the
   * person's plan or an API key. Without a host, the one `run drive` picks
   * (Claude Code when it is on PATH). Undefined when that host isn't on PATH.
   */
  bill?(host?: Host, signal?: AbortSignal): Promise<Bill | undefined>
  /** The agent CLIs on PATH that can run a review, Claude Code first. Absent: New review can't tell, and `run drive` picks. */
  hosts?(): Host[]
  /**
   * `reviewkit run start <argv…>` in a child process (#161): sets the run up,
   * and resolves to its id and what run start printed. Rejects with run
   * start's refusal. Absent where nothing can start a review (a fixture).
   */
  start?(argv: string[]): Promise<Started>
}

/** A run `run start` set up: its id, and what it printed. */
export interface Started { run: string; lines: string[] }

/** How long `run start` may take: it fetches a PR, snapshots work and captures the diff. */
export const START_TIMEOUT_MS = 10 * 60_000

/** `run start` in a child process, as a person would type it, and the run it set up (startedRun). */
export async function startInChild(root: string, argv: string[], options: { bundle?: string; timeoutMs?: number } = {}): Promise<Started> {
  if (argv[0] !== 'run' || argv[1] !== 'start') throw new Error('only run start sets a run up')
  const stdout = await cliInChild(root, argv, { timeoutMs: START_TIMEOUT_MS, ...options })
  const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean)
  const run = startedRun(stdout)
  if (!run) throw new Error(lines.at(-1) ?? 'run start set no run up')
  return { run, lines }
}

/** The hosts on PATH, Claude Code first, as `run drive` prefers it. */
export const installedHosts = (env: NodeJS.ProcessEnv = process.env): Host[] => (['claude', 'codex'] as const).filter((host) => onPath(host, env))

/** The host a review would run on, and what it bills, in words (auth-path.ts). */
export interface Bill {
  host: 'claude' | 'codex'
  kind: AuthKind
  text: string
}

/** The bill of `host`, else of the host `run drive` would pick: never a credential, only the host's own status command and which variables are set. */
export async function readBill(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal, asked?: Host): Promise<Bill | undefined> {
  const host = asked ? (onPath(asked, env) ? asked : undefined) : installedHosts(env)[0]
  if (!host) return undefined
  const path = await readAuthPath(host, env, signal)
  return { host, kind: path.kind, text: describeAuthPath(path) }
}

export function openStarter(root: string): Starter {
  return {
    runsApp: () => projectRunsApp(root),
    preview: (input, signal) => previewInChild(root, input, signal),
    targets: (signal) => readTargets(root, signal),
    bill: (host, signal) => readBill(process.env, signal, host),
    hosts: () => installedHosts(),
    start: (argv) => startInChild(root, argv),
  }
}

/** `starter` with everything it returns, and every error, passed through sanitize before the screen draws it. */
export function safeStarter(starter: Starter): Starter {
  const clean = (error: unknown) => { throw new Error(safeText(error instanceof Error ? error.message : String(error))) }
  return {
    runsApp: () => starter.runsApp(),
    preview: (input, signal) => {
      try {
        return starter.preview(input, signal).then(sanitize, clean)
      } catch (error) {
        return Promise.reject(new Error(safeText((error as Error).message)))
      }
    },
    ...(starter.targets ? {
      targets: (signal?: AbortSignal) => {
        try {
          return starter.targets!(signal).then(sanitize, clean)
        } catch (error) {
          return Promise.reject(new Error(safeText((error as Error).message)))
        }
      },
    } : {}),
    ...(starter.bill ? {
      // A bill that can't be read is left out, never an error on the screen.
      bill: (host?: Host, signal?: AbortSignal) => starter.bill!(host, signal).then((bill) => bill && { ...bill, text: safeText(bill.text) }, () => undefined),
    } : {}),
    ...(starter.hosts ? { hosts: () => starter.hosts!() } : {}),
    ...(starter.start ? {
      start: (argv: string[]) => {
        try {
          return starter.start!(argv).then(sanitize, clean)
        } catch (error) {
          return Promise.reject(new Error(safeText((error as Error).message)))
        }
      },
    } : {}),
  }
}
