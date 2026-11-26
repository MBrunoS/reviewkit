/**
 * What the start wizard shows before anything starts (#124): the target `run
 * start` would pick, the level routing gives it and why, and the estimate at
 * each level. It runs run start's own parts (start-target.ts, start-diff.ts,
 * start-routing.ts, depth.ts, routing-signals.ts, estimate.ts) in the order
 * startReview runs them, and writes nothing: no ref, no state database row,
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
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import versionInfo from '../../package.json'
import { loadConfig, PROJECT_NOTES_PATH, projectRunsApp } from '../review/config'
import { LEVELS, riskPathRules, type ReviewLevel } from '../review/depth'
import { estimateReview, type ReviewEstimate } from '../review/estimate'
import { mechanicalChanges } from '../review/mechanical'
import { excludePatterns, excludeProblem } from '../review/paths'
import { ratesFrom, type Rates } from '../review/rates'
import { renderRecord } from '../review/report'
import { dbPath, repoKey } from '../review/repo'
import { changeSignals } from '../review/routing-signals'
import { repoRoot } from '../review/run-context'
import { effectiveStages, loadSettings, secondExplainStage } from '../review/settings'
import { sharedPathRules } from '../review/shared-paths'
import { noInput } from '../review/spawn'
import { captureDiff, changedLines, chooseBaseline, gitDiff } from '../review/start-diff'
import { routeRun, startSkips, unitsTouched, workspacesTouched } from '../review/start-routing'
import { inferTarget, resolveLocal, TargetUnresolved, viewPr, type LocalRequest, type Sh } from '../review/start-target'
import { lastFinished, reviewRecordOf, stageHistory, usageHistory, type Db, type Run } from '../review/state'
import { describeTarget, prKey, short } from '../review/target'
import { TESTING_PURPOSE } from '../review/testing'
import { resolveProfile } from '../review/profiles'
import { enabledLenses } from '../review/ultra-lenses'
import { safeText, sanitize } from './model'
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

const isAncestor = (ancestor: string, head: string) =>
  spawnSync('git', ['merge-base', '--is-ancestor', ancestor, head], { stdio: 'ignore' }).status === 0

/**
 * The preview, in this process. Mirrors startReview in run-start.ts up to the
 * estimate, minus every write. This duplicates startReview's order of steps:
 * the parity test in tests/unit/tui/start-preview.test.ts ("agrees with …
 * run start") runs both on the same targets and fails when they drift. A
 * shared planReview() that both call is the follow-up, once #122's run start
 * changes have landed.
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
  const local: LocalRequest | undefined = target.kind === 'commit' ? { commit: target.rev }
    : target.kind === 'range' ? { range: target.range }
      : target.kind === 'uncommitted' ? { uncommitted: true, staged: target.staged } : undefined
  const fallbackLabel = target.kind === 'pr' ? `PR #${target.pr}` : target.kind === 'commit' ? `commit ${target.rev}`
    : target.kind === 'range' ? `range ${target.range}` : `${target.staged ? 'staged' : 'uncommitted'} changes`
  const stop = (problem: string, label = fallbackLabel): StartPreview => ({ target, label, notes, problem, estimates: [] })

  const cfg = loadConfig(root)
  for (const glob of [...cfg.exclude, ...input.exclude]) {
    const problem = excludeProblem(glob)
    if (problem) return stop(`exclude ${JSON.stringify(glob)} ${problem}`)
  }
  const excluded = excludePatterns(cfg, input.exclude)
  const settings = loadSettings()

  // ── target: resolved as run start resolves it, but nothing fetched or pinned ──
  let key: string
  let head: string
  let mergeBase: string
  let asOf: string | undefined
  if (local) {
    let resolved
    try {
      resolved = resolveLocal(local, sh, undefined, previewSnapshot)
    } catch (error) {
      if (error instanceof TargetUnresolved) return stop(error.message)
      throw error
    }
    ;({ key, head, base: mergeBase } = resolved)
  } else {
    const pr = String((target as { pr: number }).pr)
    key = prKey(Number(pr))
    let view
    try {
      view = viewPr(pr, sh)
    } catch (error) {
      return stop(`gh couldn't read PR #${pr}: ${((error as { stderr?: string }).stderr || (error as Error).message).trim().split('\n')[0]}`)
    }
    head = view.headRefOid
    try {
      sh('git', ['cat-file', '-e', `${head}^{commit}`])
    } catch {
      return stop(`PR #${pr}'s head ${short(head)} isn't in this clone yet. run start fetches it; the level and estimates show once it is here (git fetch origin pull/${pr}/head)`, describeTarget(key))
    }
    try {
      mergeBase = sh('git', ['merge-base', `origin/${view.baseRefName}`, head])
    } catch {
      return stop(`origin/${view.baseRefName}, PR #${pr}'s base, isn't in this clone or shares no history with its head. run start fetches it`, describeTarget(key))
    }
    asOf = `As of your last fetch: the PR's head and origin/${view.baseRefName} as this clone has them. run start fetches both first, so its diff and estimates can differ.`
  }
  const label = describeTarget(key)

  // ── what this run builds on: run start's choice, read from the database ──
  const opened = readOnlyDb(root)
  try {
    const sinceLast = !local && !input.full && !qa
    const last: Run | undefined = sinceLast && opened ? lastFinished(opened.db, opened.repo, Number(key.slice(3))) : undefined
    const hasReport = last !== undefined && ((() => {
      const record = opened && reviewRecordOf(opened.db, last.key)
      return (record !== undefined && renderRecord(record) !== undefined) || existsSync(join(last.root, last.workspace, 'report.md'))
    })())
    const { previous } = chooseBaseline({ last, hasReport, mergeBase, head, isAncestor, level: undefined, headless: false })
    // With no commits since that review, run start only points at it, unless a level or --full asks for a new look:
    // that reviews it in full, so the estimates are for a full review.
    const unchanged = previous && previous.head === head ? previous.id : undefined
    const builtOn = unchanged ? undefined : previous
    const incremental = builtOn !== undefined
    const base = builtOn ? builtOn.head : mergeBase

    // ── diff and routing ──
    const diff = gitDiff(sh, false)
    const capture = captureDiff(diff, base, head, cfg, excluded)
    const newName = (name: string) => {
      try {
        sh('git', ['grep', '-q', '-w', '-F', '-e', name, base, '--'])
        return false
      } catch (error) {
        return (error as { status?: number }).status === 1
      }
    }
    const mechanical = mechanicalChanges(capture.routingDiff, capture.routedPaths, newName)
    const changes = changeSignals(mechanical)
    const notesFile = join(root, PROJECT_NOTES_PATH)
    const projectNotes = existsSync(notesFile) ? readFileSync(notesFile, 'utf8') : ''
    const risk = riskPathRules(projectNotes)
    for (const e of risk.errors) note(`warning: ${PROJECT_NOTES_PATH} ${e}; skipped it. Fix it, then check with \`reviewkit check config\``)
    const nonMechanical = new Set(mechanical.riskPaths)
    const unitCandidates = capture.visible.filter(({ path, kind }) => kind !== 'docs' && nonMechanical.has(path)).map(({ path }) => path)
    const workspaces = workspacesTouched(root, unitCandidates, cfg.paths.units, head, base)
    const sharedRules = sharedPathRules(projectNotes)
    for (const e of sharedRules.errors) note(`warning: ${PROJECT_NOTES_PATH} ${e}; skipped it. Fix it, then check with \`reviewkit check config\``)
    const { units, shared } = unitsTouched(unitCandidates, workspaces, sharedRules)
    const { depth } = routeRun({
      changes, riskPaths: mechanical.riskPaths, patterns: risk.patterns, override: undefined, unstated: false, defaultLevel: undefined,
      renames: mechanical.groups, units, shared,
    })

    // ── each level's estimate, as run start makes the one it prints ──
    const diffBytes = Buffer.byteLength(capture.sourceDiff) + Buffer.byteLength(capture.testsDiff)
    const history = opened ? usageHistory(opened.db, opened.repo) : []
    const samples = opened ? stageHistory(opened.db, opened.repo) : []
    let rates: Rates | undefined
    if (settings.rates) {
      try {
        rates = ratesFrom(settings.rates)
      } catch (error) {
        note(`warning: rates file ${settings.rates} not used: ${(error as Error).message}`)
      }
    }
    const effective = effectiveStages(settings, projectRunsApp(root))
    const estimates = LEVELS.map((level): LevelEstimate => {
      // The run's profile, as run start resolves it: its layout and the stages it has.
      const profile = resolveProfile(input.purpose, level)
      const layout = profile.layout({ subagents: settings.subagents, headless: false })
      const skip = startSkips({ plan: profile, effective, headless: false })
      const config = {
        schema: 1, version: versionInfo.version, host: null, diffBytes, project: cfg, subagents: settings.subagents,
        explainInline: layout.inline, stages: settings.stages, models: settings.models,
      } satisfies NonNullable<Run['config']>
      const second = secondExplainStage({ level, mode: 'interactive', config })
      if (second.reason) skip['second-explain'] = second.reason
      const estimate = estimateReview({
        level, incremental, diffBytes, skip, history, stageHistory: samples, rates, explainInline: layout.inline,
        secondExplain: profile.additions && second.run, lenses: profile.additions && enabledLenses({ level, config }).length > 0,
      })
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
      ...(builtOn ? { incremental: { run: builtOn.id, since: short(builtOn.head) } } : {}),
      ...(unchanged ? { unchanged } : {}),
      ...(asOf ? { asOf } : {}),
      route: { level: depth.level, reason: depth.reason, risk: depth.risk },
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

/** previewStart in a child process: gh and git can take seconds, and the screen keeps answering keys meanwhile. */
export function previewInChild(root: string, input: PreviewInput, signal?: AbortSignal, bundle = tuiBundle()): Promise<StartPreview> {
  return new Promise((resolve, reject) => {
    let objects: string
    let env: NodeJS.ProcessEnv
    try {
      objects = mkdtempSync(join(tmpdir(), 'reviewkit-preview-objects-'))
      env = previewEnv(root, objects)
    } catch (error) {
      return reject(error)
    }
    const script = `const { previewChild } = await import(${JSON.stringify(pathToFileURL(bundle).href)}); previewChild(process.argv.at(-1))`
    execFile(
      process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script, JSON.stringify(input)],
      { cwd: root, env, signal, maxBuffer: 64 * 1024 * 1024, timeout: 5 * 60_000 },
      (error, stdout, stderr) => {
        rmSync(objects, { recursive: true, force: true })
        if (error) return reject(new Error(firstLine(stderr, error.message.split('\n')[0])))
        try {
          resolve(JSON.parse(stdout) as StartPreview)
        } catch {
          reject(new Error('the preview printed no result'))
        }
      },
    )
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

/** `reviewkit <argv>` in a child process, with the argument array as is: no shell reads it. */
export function runCli(root: string, argv: string[], signal?: AbortSignal, bundle = cliBundle()): Promise<StartOutcome> {
  return new Promise((resolve) => {
    execFile(
      process.execPath, ['--disable-warning=ExperimentalWarning', bundle, ...argv],
      { cwd: root, env: withoutSession(process.env), signal, maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60_000 },
      (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0
        resolve({ code, stdout, stderr: stderr || (error && !stdout ? error.message : '') })
      },
    )
  })
}

/** What the start wizard reads and runs. */
export interface Starter {
  /** Whether `.reviewkit/project.md` says how to run the app, which QA needs (testing.ts). */
  runsApp(): boolean
  preview(input: PreviewInput, signal?: AbortSignal): Promise<StartPreview>
  /** Run `reviewkit` with these arguments (the wizard's `run start …`). */
  start(argv: string[], signal?: AbortSignal): Promise<StartOutcome>
}

export function openStarter(root: string): Starter {
  return {
    runsApp: () => projectRunsApp(root),
    preview: (input, signal) => previewInChild(root, input, signal),
    start: (argv, signal) => runCli(root, argv, signal),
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
  }
}
