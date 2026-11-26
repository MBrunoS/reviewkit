/**
 * What the start wizard shows before anything starts (#124): the target `run
 * start` would pick, the level routing gives it and why, and the estimate at
 * each level. It runs run start's own plan (start-plan.ts's planReview, which
 * startReview calls before it writes anything), and writes nothing: no ref, no state database row,
 * no workspace, no index refresh, and no new object in the repository's
 * object store. (Git may still touch the modification time of an object it
 * finds already there, as it does whenever it would write an object again.)
 *
 *   previewStart    the preview itself, in the calling process
 *   previewChild    the same, as the child process's entry point
 *   openStarter     what the wizard uses: the preview in a child process, and
 *                   `reviewkit run start` itself, both off the UI thread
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
 * - The child process leads its own process group: leaving the wizard stops
 *   it and the gh or git it waits on, which would otherwise run to the end.
 */
import { readTargets, type Targets } from './targets'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadConfig, projectRunsApp } from '../review/config'
import { LEVELS, type ReviewLevel } from '../review/depth'
import type { ReviewEstimate } from '../review/estimate'
import { excludeProblem } from '../review/paths'
import { dbPath, repoKey } from '../review/repo'
import { repoRoot } from '../review/run-context'
import { noInput } from '../review/spawn'
import { changedLines } from '../review/start-diff'
import { planReview, type PrHead } from '../review/start-plan'
import { inferTarget, TargetUnresolved, viewPr, type LocalRequest, type Sh } from '../review/start-target'
import type { Db } from '../review/state'
import { describeTarget, prKey, short } from '../review/target'
import { TESTING_PURPOSE } from '../review/testing'
import { safeText, sanitize } from './model'
import { runGroup } from './process-group'
import { cliBundle } from './source'
import type { Purpose, TargetChoice } from './start'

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
 * Uncommitted work as a commit, as start-target.ts's snapshot makes it (same
 * tree, parent, message and dates, so the same SHA and target key), but from
 * a private copy of the index even for staged work: `git write-tree` on the
 * real index would write its cache back.
 */
export function previewSnapshot(parent: string, staged: boolean): string {
  const fixed = 'ReviewKit', at = '@0 +0000'
  const dir = mkdtempSync(join(tmpdir(), 'reviewkit-preview-index-'))
  try {
    const run = (args: string[], env: NodeJS.ProcessEnv = process.env) =>
      execFileSync('git', args, { encoding: 'utf8', env, stdio: noInput() }).trim()
    const index = run(['rev-parse', '--path-format=absolute', '--git-path', 'index'])
    const copy = join(dir, 'index')
    if (existsSync(index)) {
      const stat = statSync(index)
      copyFileSync(index, copy)
      utimesSync(copy, stat.atime, stat.mtime)
    }
    const env = { ...process.env, GIT_INDEX_FILE: copy }
    if (!staged) run(['add', '-A', '--', ':/'], env)
    const tree = run(['write-tree'], env)
    if (tree === run(['rev-parse', `${parent}^{tree}`])) {
      throw new TargetUnresolved(staged ? 'nothing is staged' : 'there are no uncommitted changes')
    }
    return run(['commit-tree', tree, '-p', parent, '-m', `ReviewKit snapshot of ${staged ? 'staged' : 'uncommitted'} changes`], {
      ...process.env, GIT_AUTHOR_NAME: fixed, GIT_AUTHOR_EMAIL: 'reviewkit@localhost', GIT_AUTHOR_DATE: at,
      GIT_COMMITTER_NAME: fixed, GIT_COMMITTER_EMAIL: 'reviewkit@localhost', GIT_COMMITTER_DATE: at,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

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
  // From the top of the repository, as run start's runner: pathspecs and `git grep` are relative to the current directory.
  const sh: Sh = (cmd, args, trim = true) => {
    const output = execFileSync(cmd, args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: noInput() })
    return trim ? output.trim() : output
  }
  // A QA run builds on no review and always covers the whole change, as run start's.
  const qa = input.purpose === TESTING_PURPOSE
  const subject: string | LocalRequest = target.kind === 'commit' ? { commit: target.rev }
    : target.kind === 'range' ? { range: target.range }
      : target.kind === 'uncommitted' ? { uncommitted: true, staged: target.staged } : String(target.pr)
  const fallbackLabel = target.kind === 'pr' ? `PR #${target.pr}` : target.kind === 'commit' ? `commit ${target.rev}`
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
      }, { root, sh, snapshot: previewSnapshot, db: opened, pullRequest: fromClone, log: note, warn: note })
    } catch (error) {
      if (error instanceof Unavailable) return stop(error.message, error.label)
      if (error instanceof TargetUnresolved) return stop(error.message)
      throw error
    }
    if (!('automatic' in plan)) throw new Error('the preview stopped before its plan')
    // The route shown is routing's own: the wizard says itself what a level, QA or unstated work changes.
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

/** The TUI bundle: this file's bundle in dist/, or the clone's dist/reviewkit-tui.mjs when run from scripts/tui (tests). */
export function tuiBundle(from = dirname(fileURLToPath(import.meta.url))): string {
  const file = [join(from, 'reviewkit-tui.mjs'), join(from, '..', '..', 'dist', 'reviewkit-tui.mjs')].find((path) => existsSync(path))
  if (!file) throw new Error('reviewkit ui: dist/reviewkit-tui.mjs not found, so the start can\'t be previewed')
  return file
}

/** The first line of a failed child's stderr that says something, without run start's prefix. */
const firstLine = (text: string, fallback: string) =>
  text.split('\n').map((line) => line.trim()).find(Boolean)?.replace(/^reviewkit run start: /, '') ?? fallback

/** The environment the preview child runs in: optional locks off, and git objects written to `objects` only. */
export function previewEnv(root: string, objects: string): NodeJS.ProcessEnv {
  const own = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], { cwd: root, encoding: 'utf8', stdio: noInput('pipe') }).trim()
  const alternates = [own, process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(':')
  return { ...withoutSession(process.env), GIT_OPTIONAL_LOCKS: '0', GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' }
}

/** How long the preview may take: a slow gh, a big diff. */
export const PREVIEW_TIMEOUT_MS = 5 * 60_000
/** The most the preview's result, or its stderr, may hold. */
const MAX_OUTPUT = 64 * 1024 * 1024

/**
 * previewStart in a child process: gh and git can take seconds, and the screen
 * keeps answering keys meanwhile. The child leads its own process group
 * (process-group.ts), so an abort (the wizard closing) or the timeout stops
 * the gh or git it waits on too.
 */
export function previewInChild(root: string, input: PreviewInput, signal?: AbortSignal, bundle = tuiBundle(), timeoutMs = PREVIEW_TIMEOUT_MS): Promise<StartPreview> {
  if (signal?.aborted) return Promise.reject(new Error('the preview was stopped'))
  let objects: string
  let env: NodeJS.ProcessEnv
  try {
    objects = mkdtempSync(join(tmpdir(), 'reviewkit-preview-objects-'))
    env = previewEnv(root, objects)
  } catch (error) {
    return Promise.reject(error)
  }
  const script = `const { previewChild } = await import(${JSON.stringify(pathToFileURL(bundle).href)}); previewChild(process.argv.at(-1))`
  return runGroup(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script, JSON.stringify(input)],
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

/**
 * Environment variables that tie a CLI command to a session or a headless
 * launcher. The wizard's run start must not inherit them: with
 * REVIEWKIT_SESSION set (run start tells Ultra users to set it), the run would
 * belong to that session, and the agent asked to resume it would be refused.
 */
export const SESSION_ENV = ['REVIEWKIT_SESSION', 'REVIEWKIT_HEADLESS_RUN', 'REVIEWKIT_HEADLESS_STAGE'] as const

/** `env` without SESSION_ENV. */
export function withoutSession(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env }
  for (const name of SESSION_ENV) delete clean[name]
  return clean
}

/** What `reviewkit run start` did: its exit code and what it printed. */
export interface StartOutcome { code: number; stdout: string; stderr: string }

/** Said when the TUI closes while the wizard's run start is still writing the run. */
export const RUN_START_WAITING = 'reviewkit ui: run start is still running; waiting for it to finish (ctrl-c stops it)'

/** How long the wizard's run start may take before it is stopped. */
export const START_TIMEOUT_MS = 30 * 60_000

/**
 * `reviewkit <argv>` in a child process, with the argument array as is: no
 * shell reads it. The child leads its own process group (process-group.ts),
 * so an abort of `signal`, or the timeout, stops the gh or git it waits on
 * too. Unlike the preview, it is not killed when the TUI exits: run start
 * writes the run, and stopping it halfway would leave a half-started one. The
 * wizard passes no signal and ignores q while it runs, and after Ink exits
 * (ctrl-c) the TUI's process waits for it to finish. A signal to the TUI
 * (a second ctrl-c, SIGTERM, SIGHUP) stops it, and what it waits on, first.
 */
export function runCli(root: string, argv: string[], signal?: AbortSignal, bundle = cliBundle(), timeoutMs = START_TIMEOUT_MS): Promise<StartOutcome> {
  return runGroup(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, ...argv],
    { cwd: root, env: withoutSession(process.env), signal, timeoutMs, killOnExit: false }).then(({ code, stdout, stderr, error, stopped }) => {
    const name = `reviewkit ${argv.slice(0, 2).join(' ')}`
    if (stopped) return { code: code || 1, stdout, stderr: [stderr.trimEnd(), `${name} ${stopped}`].filter(Boolean).join('\n') }
    const failed = error?.message ?? (code === 0 ? undefined : `${name} exited with ${code ?? 'a signal'}`)
    return { code: code === 0 ? 0 : code || 1, stdout, stderr: stderr || (failed && !stdout ? failed : '') }
  })
}

/** What the start wizard reads and runs. */
export interface Starter {
  /** Whether `.reviewkit/project.md` says how to run the app, which QA needs (testing.ts). */
  runsApp(): boolean
  preview(input: PreviewInput, signal?: AbortSignal): Promise<StartPreview>
  /** Run `reviewkit` with these arguments (the wizard's `run start …`). */
  start(argv: string[], signal?: AbortSignal): Promise<StartOutcome>
  /** The open PRs, this branch's commits and the uncommitted work, for the wizard's lists (targets.ts). Without it, targets are typed. */
  targets?(signal?: AbortSignal): Promise<Targets>
}

export function openStarter(root: string): Starter {
  return {
    runsApp: () => projectRunsApp(root),
    preview: (input, signal) => previewInChild(root, input, signal),
    start: (argv, signal) => runCli(root, argv, signal),
    targets: (signal) => readTargets(root, signal),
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
    start: (argv, signal) => {
      try {
        return starter.start(argv, signal).then(sanitize, clean)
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
  }
}
