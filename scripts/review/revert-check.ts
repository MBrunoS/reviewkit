#!/usr/bin/env tsx
/**
 * Revert check: do the PR's tests actually test the PR's change?
 *
 *   reviewkit revert-check <run>            # after `reviewkit run start`, into the run's folder
 *   reviewkit revert-check --base <rev> --head <rev>
 *   options: --rerun           with <run>: run again even when a saved result matches
 *            --keep            leave the temp worktree for inspection
 *            --mutation        run the mutation check in standalone mode
 *            --database-url U  run DB-gated tests (describe.skipIf(!hasDb)) against
 *                              U. Use a local throwaway DB, never your dev/staging copy.
 *
 * Runs JS/TS test runners through adapters (`runners.ts`): vitest, jest,
 * node:test, mocha, bun test, and any command that writes JUnit XML
 * (`revert.runners`). Each changed test file goes to the runner that owns it.
 * A file no adapter can run (pytest, `go test`, a runner it can't tell) is
 * listed as not revert-checked, with the reason; when that leaves nothing to
 * run, the report says "not applicable" and the auditor reasons about the
 * tests without it.
 *
 * In a throwaway worktree at the PR head:
 *   1. install deps, run the PR's changed test files         → baseline
 *   2. roll back every `source` path to the merge base
 *      (tests, fixtures, deps, config stay at head)
 *   3. run the same files again                              → reverted
 *
 * Per test case the PR added or edited:
 *   detects-change  passed at head, failed an expectation after revert (good)
 *   crashed         passed at head, crashed after revert: missing export,
 *                   "is not a function"… (the runners don't typecheck) (weak)
 *   still-passes    passed at head AND after revert. For a NEW case this is
 *                   the finding — unless it's a deliberate negative control
 *                   that pins unchanged behaviour; the auditor judges which.
 *                   For an EDITED pre-existing case it's expected.
 *   broken-at-head  failed before anything was reverted (env/flake)   (excluded)
 *   not-run         skipped at head (usually DB-gated without a DB)   (unknown)
 * e2e suites are listed, never run: they hit a running app, which only reverts
 * if it's restarted from the temp tree.
 *
 * Before each pass runs, and so before the source is switched or the worktree
 * removed, it captures the git blob ids of that pass's inputs (the test files
 * and the reverted source). `revert-check.json` keeps them per pass, so audit
 * can record a pass in the evidence ledger after the worktree is gone
 * (`kind: "revert-check"`), and the ledger checks them against the revisions
 * the pass pinned.
 *
 * With <run>, one check runs per workspace (revert-job.ts): a second
 * invocation waits for the running one, and one that finds a saved result for
 * the pinned base and head reuses it. Running the command again joins the check.
 *
 * Your checkout, its .env and the shared git stash are never touched.
 */
import { isPrTarget, kindOf, UNCOMMITTED_REVERT } from './target'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { REVERT_WORKTREE_PREFIX } from './cleanup'
import type { Args } from './args'
import { loadConfig } from './config'
import { gitOk, git as runGit } from './proc'
import { detectPackageManager, LOCKFILES, lockedInstall } from './package-manager'
import { parseRunId } from './runs'
import { openRun, repoRoot } from './run-context'
import { classifyPath, isExcluded } from './paths'
import { mutationStage } from './settings'
import { profileOf } from './profiles'
import { MUTATION_LIMITS, mutationsOf, mutationVerdict, runTimedTest, selectMutations, writeMutationReport, type MutationOutcome } from './mutation-check'
import { launched, projectConfigOf } from './run-records'
import { isRevertCrash, revertVerdicts, type RevertVerdict, type RevertVerdictRow } from './revert-verdicts'
import { acquireLock, savedResult, waitForExit } from './revert-job'
import { recordSpans, SpanLog, type Span } from './timings'
import { openDb } from './db'
import { dbPath } from './repo'
import {
  detectRunner, E2E, groupKey, invocation, isRunnableTest, JS_FILE, parseReport, RUNNER_LABEL, withBunFailures,
  type Assignment, type CaseStatus, type FileResult, type Group,
} from './runners'

/**
 * The revert check's install: the package manager and lockfile flags that
 * hand-off preparation uses too (package-manager.ts's detectPackageManager and
 * lockedInstall), but with the repository's install scripts run, since its
 * tests may need what they build, and a cached download preferred.
 */
export function revertInstall(manifest: { packageManager?: unknown }, files: string[]): [string, string[]] {
  const choice = detectPackageManager(manifest, files)
  const extra = choice.manager === 'npm' ? [...(choice.locked ? ['--prefer-offline'] : []), '--no-audit', '--no-fund']
    : choice.manager === 'pnpm' ? ['--prefer-offline'] : []
  return [choice.manager, [...lockedInstall(choice), ...extra]]
}

/** The command, run by cli.ts with its arguments already parsed. */
/** What a finished check printed, from the result it saved: a reused or joined check ends the same way. */
function printSaved(outDir: string): void {
  const report = JSON.parse(readFileSync(join(outDir, 'revert-check.json'), 'utf8')) as { applicable: boolean; reason?: string; summary?: Record<string, number> }
  if (!report.applicable) {
    console.log(`revert check not applicable: ${report.reason}`)
    return
  }
  console.log(`${Object.entries(report.summary ?? {}).map(([k, n]) => `${k}: ${n}`).join('  ')}\n→ ${join(outDir, 'revert-check.md')}`)
}

/** The run a check belongs to, as it was when the check began: its key may be reused after cleanup deletes it. */
export interface RunIdentity { key: number; id: string; createdAt: string }

/**
 * Write a check's spans for its run, if the run is still the one the check
 * began for. Runs from the check's exit listener, so it never exits and never
 * throws: a run deleted meanwhile, or a key reused by another run, records nothing.
 */
export function recordForRun(path: string, run: RunIdentity, spans: Span[]): boolean {
  try {
    const db = openDb(path)
    try {
      const row = db.prepare('SELECT id, created_at FROM runs WHERE key = ?').get(run.key) as { id: string; created_at: string } | undefined
      if (row?.id !== run.id || row.created_at !== run.createdAt) return false
      recordSpans(db, run.key, spans)
      return true
    } finally { db.close() }
  } catch {
    return false // the check's result stands; its time stays unknown
  }
}

export function main({ positionals, values }: Args): void {
  if (process.env.REVIEWKIT_HEADLESS_RUN) throw new Error('headless Phase A does not execute PR code')
  // ── args ────────────────────────────────────────────────────────────────────
  const flag = (name: 'base' | 'head' | 'database-url') => {
    const v = values[name]
    return typeof v === 'string' ? v : undefined
  }
  const keep = values.keep === true
  const databaseUrl = flag('database-url')
  const useDb = Boolean(databaseUrl)

  const root = repoRoot()
  // From the top of the repository unless told otherwise: pathspecs are relative to the current directory.
  const gitRaw = (args: string[], cwd = root) => runGit(args, { cwd, trim: false })
  const git = (args: string[], cwd?: string) => gitRaw(args, cwd).trim()
  let cfg: ReturnType<typeof loadConfig>

  let base: string
  let head: string
  let outDir: string
  let mutation = values.mutation === true
  let excludedFiles = new Set<string>()
  const id = positionals[0]
  if (positionals.length > 1 || (id !== undefined && !parseRunId(id))) {
    console.error('usage: reviewkit revert-check <run> | --base <rev> --head <rev>')
    process.exit(2)
  }
  if (!id && values.rerun === true) {
    console.error('reviewkit revert-check: --rerun is for a run: reviewkit revert-check <run> --rerun')
    process.exit(2)
  }
  let runIdentity: RunIdentity | undefined
  if (id) {
    if (mutation) throw new Error('--mutation is only for standalone checks; Ultra uses stages.mutation')
    const { db, run } = openRun(id)
    db.close()
    runIdentity = { key: run.key, id: run.id, createdAt: run.createdAt }
    cfg = projectConfigOf(run)
    mutation = mutationStage(run).run
    if (profileOf(run).alwaysConfirms && run.waitingFor === 'confirmation') throw new Error(`run ${id} is awaiting Ultra confirmation`)
    excludedFiles = new Set(run.config?.exclude?.files)
    if (launched(run)) {
      console.error(`reviewkit revert-check: ${run.mode === 'headless' ? 'headless Phase A' : 'a review ReviewKit runs'} does not execute PR code`)
      process.exit(1)
    }
    if (kindOf(run.target) === 'uncommitted') {
      console.error(`reviewkit revert-check: off: ${UNCOMMITTED_REVERT}`)
      process.exit(1)
    }
    outDir = join(run.root, run.workspace)
    const metaPath = join(outDir, 'meta.json')
    if (!existsSync(metaPath)) {
      console.error(`no ${metaPath}: run ${id} never built its workspace. Start a new run with reviewkit run start ${isPrTarget(run.target) ? run.pr : kindOf(run.target) === 'commit' ? `--commit ${run.head}` : kindOf(run.target) === 'range' ? `--range ${run.base}..${run.head}` : '--uncommitted'}`)
      process.exit(2)
    }
    ;({ base, head } = JSON.parse(readFileSync(metaPath, 'utf8')))
  } else {
    cfg = loadConfig(root)
    const h = flag('head') ?? 'HEAD'
    head = git(['rev-parse', h])
    base = git(['merge-base', flag('base') ?? defaultBaseRef(), head])
    outDir = join(root, '.review', `local-${head.slice(0, 10)}`)
  }
  mkdirSync(outDir, { recursive: true })
  // A run's check is shared (revert-job.ts): one process holds the workspace's lock,
  // and a second invocation waits for it. The lock comes first, so a check that is
  // running, a --rerun included, is never answered with the result it is replacing.
  // Holding the lock, an invocation reuses a saved result for the pinned revisions.
  if (id) {
    const pinned = { base, head }
    for (;;) {
      const lock = acquireLock(outDir, pinned)
      if ('acquired' in lock) break
      console.log(`waiting for the revert check already running for run ${id} (pid ${lock.pid})`)
      waitForExit(lock.pid)
    }
    if (values.rerun !== true && savedResult(outDir, pinned, mutation)) {
      printSaved(outDir)
      return
    }
  }
  // A run's check records its time, and its passes', when it exits, however it exits (timings.ts, #152).
  const timing = new SpanLog()
  let outcome: string | null = 'failed'
  if (runIdentity) {
    const identity = runIdentity
    const began = new Date().toISOString()
    // Nothing in here may exit or throw: it would change the check's exit status and skip later listeners.
    process.once('exit', () => recordForRun(dbPath(), identity, [
      { name: 'revert-check', startedAt: began, endedAt: new Date().toISOString(), outcome }, ...timing.spans,
    ]))
  }
  if (mutation) {
    for (const name of ['mutation-check.json', 'mutation-check.md']) rmSync(join(outDir, name), { force: true })
  }
  const noMutation = (reason: string, failed?: true) => writeMutationReport(outDir, {
    base, head, applicable: false, reason, failed, testFiles: [],
    generated: 0, skippedByCap: 0, skippedByTime: 0, ran: 0, verdicts: [],
  })

  // ── what changed ────────────────────────────────────────────────────────────
  const changed = gitRaw(['diff', '--no-renames', '--name-only', '-z', base, head]).split('\0').filter(Boolean)
  const sourcePaths = changed.filter((p) => classifyPath(p, cfg) === 'source')
  // Each changed test file goes to the runner that owns it (runners.ts,
  // detectRunner): a `revert.runners` entry, the nearest runner config, the
  // package's test script or dependencies. A file no adapter can run is listed
  // with the reason instead of crashing another runner.
  const headFiles = gitRaw(['ls-tree', '-r', '--name-only', '-z', head]).split('\0').filter(Boolean)
  const headText = new Map<string, string | undefined>()
  const readAtHead = (p: string) => {
    if (!headText.has(p)) {
      let text: string | undefined
      try {
        text = runGit(['show', `${head}:${p}`], { cwd: root, trim: false, maxBuffer: 64 * 1024 * 1024, stderr: 'pipe' })
      } catch { /* not a file at the head, or too large to read */ }
      headText.set(p, text)
    }
    return headText.get(p)
  }
  const repo = { files: headFiles, read: readAtHead }
  const isTestFile = (p: string) => classifyPath(p, cfg) === 'test' && existsAt(head, p)
  const assigned = new Map<string, Assignment>()
  const notChecked: { file: string; reason: string }[] = []
  for (const p of changed) {
    if (!isTestFile(p) || E2E.test(p)) continue
    // Tests in other languages: listed, never run.
    if (!JS_FILE.test(p)) {
      if (/(^|\/)(test_[^/]+\.py|[^/]+_test\.\w+|[^/]+_spec\.rb|[^/]+\.(test|spec)\.\w+)$/.test(p)) notChecked.push({ file: p, reason: 'not JS/TS: no adapter runs it' })
      continue
    }
    const a = detectRunner(p, repo, cfg)
    if (a.runner === null) {
      if (isRunnableTest(p, 'command', readAtHead(p))) notChecked.push({ file: p, reason: a.reason })
      continue
    }
    // Helpers and fixtures stay at the head; only test files run.
    if (isRunnableTest(p, a.runner, readAtHead(p))) assigned.set(p, a)
  }
  const runnable = [...assigned.keys()]
  if ((cfg.revert as Record<string, unknown>).vitestConfigs !== undefined) {
    console.warn('reviewkit revert-check: revert.vitestConfigs is ignored: it is now revert.runners ({ "match", "runner": "vitest", "config" })')
  }
  // e2e suites need a running app started from the temp tree. Never run here.
  const e2eTests = changed.filter((p) => E2E.test(p) && /\.(test|spec)\./.test(p) && existsAt(head, p))
  // A changed migration or schema file means one database can't serve both sides.
  const schemaChanged = changed.some((p) => /schema|migrations?\//i.test(p) && classifyPath(p, cfg) !== 'test')

  function existsAt(rev: string, path: string): boolean {
    return gitOk(['cat-file', '-e', `${rev}:${path}`], { cwd: root })
  }

  /** The remote's default branch, for --head without --base. */
  function defaultBaseRef(): string {
    let ref = ''
    try {
      ref = runGit(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], { cwd: root, stderr: 'pipe' })
    } catch { /* origin has no default branch set */ }
    if (ref) return ref.replace(/^refs\/remotes\//, '')
    for (const b of ['origin/main', 'origin/master']) {
      if (gitOk(['rev-parse', '--verify', '--quiet', b], { cwd: root })) return b
    }
    throw new Error('cannot tell the default branch: pass --base <rev>')
  }

  /** The install at the PR head: its package.json and lockfiles, read once it is needed (revertInstall). */
  let install: [string, string[]] | undefined
  const installCommand = (): [string, string[]] => {
    if (install) return install
    let manifest: { packageManager?: unknown } = {}
    try {
      const parsed: unknown = JSON.parse(readAtHead('package.json') ?? '{}')
      if (parsed && typeof parsed === 'object') manifest = parsed
    } catch { /* an unreadable package.json: the lockfiles decide */ }
    return install = revertInstall(manifest, Object.values(LOCKFILES).flat().filter((file) => existsAt(head, file)))
  }
  const exec = (bin: string): [string, string[]] => {
    const [installCmd] = installCommand()
    return installCmd === 'npm' ? ['npx', ['--no-install', bin]] : installCmd === 'bun' ? ['bunx', [bin]] : [installCmd, ['exec', bin]]
  }

  if (sourcePaths.length === 0 || runnable.length === 0) {
    const why =
      sourcePaths.length === 0
        ? 'the PR changes no source files'
        : notChecked.length
          ? `no adapter can run its changed tests (${notChecked.slice(0, 3).map((n) => `${n.file}: ${n.reason}`).join('; ')}${notChecked.length > 3 ? '; …' : ''})`
          : 'the PR changes no test files the review can run'
    const report = { base, head, applicable: false, reason: why, e2eTests, notChecked, cases: [] }
    writeFileSync(join(outDir, 'revert-check.json'), JSON.stringify(report, null, 2) + '\n')
    writeFileSync(join(outDir, 'revert-check.md'), `# Revert check\n\nNot applicable: ${why}.\n` + notRunSection())
    if (mutation) noMutation(why)
    console.log(`revert check not applicable: ${why}`)
    outcome = 'not applicable'
    process.exit(0)
  }

  // ── which cases belong to the PR ────────────────────────────────────────────
  // A case is the PR's if its file is new, or any line in its span (its `it(`
  // line up to the next case) was added/edited. Edits to a shared beforeEach
  // alone don't mark cases — the auditor reads tests.diff for those.
  function addedLines(path: string, renamedFrom?: string): Set<number> | 'all' {
    if (!renamedFrom && !existsAt(base, path)) return 'all'
    const lines = new Set<number>()
    const paths = renamedFrom ? [renamedFrom, path] : [path]
    const diff = git(['--literal-pathspecs', 'diff', '-U0', renamedFrom ? '--find-renames' : '--no-renames',
      '--no-ext-diff', '--no-textconv', base, head, '--', ...paths])
    for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(m[1])
      const count = m[2] === undefined ? 1 : Number(m[2])
      for (let l = start; l < start + count; l++) lines.add(l)
    }
    return lines
  }

  // ── worktree + runs ─────────────────────────────────────────────────────────

  const env = { ...process.env }
  delete env.DATABASE_URL
  if (databaseUrl) {
    assertSafeDatabaseUrl(databaseUrl)
    env.DATABASE_URL = databaseUrl
  }

  /** Only a local database, and never the one in the repo's `.env`. */
  function assertSafeDatabaseUrl(url: string): void {
    const host = new URL(url).hostname
    if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
      throw new Error(`refusing --database-url on host ${host}: use a local throwaway database`)
    }
    const envFile = join(root, '.env')
    if (existsSync(envFile)) {
      const dev = /^DATABASE_URL\s*=\s*["']?([^"'\n]+)/m.exec(readFileSync(envFile, 'utf8'))?.[1]
      if (dev && dev.trim() === url.trim()) {
        throw new Error('refusing --database-url: it is the DATABASE_URL from your .env (dev/staging copy)')
      }
    }
  }

  const wt = mkdtempSync(join(tmpdir(), `${REVERT_WORKTREE_PREFIX}${head.slice(0, 10)}-`))
  const wtRoot = realpathSync(wt)
  function removeWorktree() {
    if (!gitOk(['worktree', 'remove', '--force', wt], { cwd: root })) rmSync(wt, { recursive: true, force: true })
  }
  const interrupt = () => {
    outcome = 'interrupted'
    if (!keep) removeWorktree()
    process.exit(130)
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)

  function step(label: string, cmd: string, args: string[]) {
    console.log(`→ ${label}`)
    const r = spawnSync(cmd, args, { cwd: wt, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
    if (r.status !== 0) throw new Error(`${label} failed:\n${(r.stderr || r.stdout).slice(-4000)}`)
  }

  /**
   * Blob ids of the paths in the worktree now, as git would store them; null
   * for a missing path. A symlink is hashed by its link text, as git stores it,
   * even when it points at a directory. A path git can't store as a blob (a
   * submodule, say) gets a marker that never matches, so its pass reads as
   * unverifiable instead of aborting the check.
   */
  function captureInputs(paths: string[]): Record<string, string | null> {
    const ids: Record<string, string | null> = {}
    const files: string[] = []
    const hashObject = (args: string[], input?: Buffer) =>
      runGit(['hash-object', ...args], { cwd: wt, input, stderr: 'pipe' })
    for (const p of paths) {
      const full = join(wt, p)
      let stat
      try {
        stat = lstatSync(full)
      } catch {
        ids[p] = null
        continue
      }
      if (stat.isSymbolicLink()) ids[p] = hashObject(['--stdin'], readlinkSync(full, { encoding: 'buffer' }))
      else if (stat.isFile()) files.push(p)
      else ids[p] = `unhashable: ${stat.isDirectory() ? 'a directory' : 'not a file'}`
    }
    if (files.length) {
      try {
        hashObject(['--', ...files]).split('\n').forEach((id, i) => (ids[files[i]] = id))
      } catch {
        for (const p of files) {
          try {
            ids[p] = hashObject(['--', p])
          } catch {
            ids[p] = 'unhashable: git could not hash it'
          }
        }
      }
    }
    return Object.fromEntries(paths.map((p) => [p, ids[p]]))
  }
  const passInputs = [...new Set([...runnable, ...sourcePaths])].sort()

  // Files that run together: same runner, config, directory and command.
  function groupFiles(assignments: Iterable<[string, Assignment]>): Group[] {
    const grouped = new Map<string, Group>()
    for (const [file, a] of assignments) {
      const { why: _why, ...g } = a
      const key = groupKey(g)
      grouped.set(key, { ...g, files: [...(grouped.get(key)?.files ?? []), file] })
    }
    return [...grouped.values()]
  }
  const groups = groupFiles(assigned)
  const runnersUsed = [...new Set([...groups.values()].map((g) => RUNNER_LABEL[g.runner]))]

  let passExit = 0
  let runs = 0
  let timedOut = false
  /** Run every group once for a pass. */
  function runTests(label: 'head' | 'reverted'): FileResult[] {
    passExit = 0
    return [...groups.values()].flatMap((g) => runGroup(g, label))
  }

  /**
   * Run a group and read its report. A runner that writes no report, as mocha
   * does when one file fails to load, gets each file on its own, so one
   * broken file doesn't hide the others.
   */
  function runGroup(g: Group, label: string, deadline?: number): FileResult[] {
    if (deadline !== undefined && performance.now() >= deadline) {
      timedOut = true
      return []
    }
    const inv = invocation(g, { wt, exec, slug: `${label}-${++runs}` })
    for (const [path, text] of Object.entries(inv.setup)) writeFileSync(path, text)
    rmSync(inv.report, { force: true })
    const what = g.config ?? (g.runner === 'command' ? g.command : `${RUNNER_LABEL[g.runner]} defaults`)
    console.log(`→ ${RUNNER_LABEL[g.runner]} (${label}): ${g.files.length} file(s), ${what}`)
    const runEnv = inv.nodeOptions ? { ...env, NODE_OPTIONS: [env.NODE_OPTIONS, ...inv.nodeOptions].filter(Boolean).join(' ') } : env
    const ran = deadline === undefined
      ? spawnSync(inv.cmd, inv.args, { cwd: inv.cwd, env: runEnv, shell: inv.shell, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
      : runTimedTest(inv.cmd, inv.args, inv.shell, Math.max(1, Math.floor(deadline - performance.now())), inv.cwd, runEnv)
    if (deadline !== undefined && (ran.status === 124 || (ran.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT')) {
      timedOut = true
      return []
    }
    if (ran.status !== 0 && passExit === 0) passExit = ran.status ?? 1
    const output = `${ran.stderr ?? ''}\n${ran.stdout ?? ''}`.trim() || String(ran.error ?? '')
    let results: FileResult[] | undefined
    if (existsSync(inv.report)) {
      try {
        results = parseReport(inv.format, readFileSync(inv.report, 'utf8'), {
          roots: [...new Set([wt, realpathSync(wt)])], cwd: inv.cwd, files: g.files, source: (f) => readAtHead(f),
        })
      } catch (e) {
        console.log(`  could not read the ${RUNNER_LABEL[g.runner]} report: ${(e as Error).message}`)
      }
    }
    if (!results) {
      if (g.files.length > 1 && deadline === undefined) return g.files.flatMap((f) => runGroup({ ...g, files: [f] }, label))
      const tail = output.split('\n').filter((l) => l.trim()).slice(-8).join('\n')
      return [{ file: g.files[0], cases: [], loadError: `${RUNNER_LABEL[g.runner]} wrote no report (exit ${ran.status ?? 'signal'}): ${tail}`.slice(0, 600) }]
    }
    results = results.filter((r) => g.files.includes(r.file))
    if (g.runner === 'bun') results = withBunFailures(results, output)
    // A file the runner's config doesn't include is skipped silently by most
    // runners. Say so, or it would vanish from the report.
    for (const f of g.files) {
      if (!results.some((r) => r.file === f)) {
        results.push({ file: f, cases: [], loadError: `not collected: ${g.config ?? `the ${RUNNER_LABEL[g.runner]} defaults`} did not run this file (set revert.runners in .reviewkit/config.json)` })
      }
    }
    return results
  }

  const rows: RevertVerdictRow[] = []
  const headLoadErrors: { file: string; error: string }[] = []

  /** Run bounded groups on one source snapshot. */
  function mutationPass(selected: Group[], label: string, deadline: number) {
    passExit = 0
    timedOut = false
    const results: FileResult[] = []
    for (const group of selected) {
      results.push(...runGroup(group, label, deadline))
      if (timedOut) break
    }
    return { results, timedOut, exit: passExit }
  }

  /** A pure rename changes the file's path without adding any source lines. */
  function renamedSourcePaths(): Map<string, string> {
    const records = gitRaw(['diff', '--find-renames', '--name-status', '-z', base, head]).split('\0')
    const renames = new Map<string, string>()
    for (let i = 0; i < records.length - 1;) {
      const status = records[i++]
      const original = records[i++]
      if (status.startsWith('R')) renames.set(records[i++], original)
      else if (status.startsWith('C')) i++
    }
    return renames
  }

  function runMutation(): void {
    const end = performance.now() + MUTATION_LIMITS.totalMs
    const eligible = rows.filter((row) => row.verdict === 'detects-change' && !excludedFiles.has(row.file) && !isExcluded(row.file, cfg.exclude, cfg))
    const testFiles = [...new Set(eligible.map((r) => r.file))]
    if (testFiles.length === 0) return noMutation('no changed test file detected the revert')
    const overrides = cfg.mutation?.runners ?? []
    const mutationConfig = { ...cfg, revert: { ...cfg.revert, runners: [...overrides, ...cfg.revert.runners] } }
    const selectedGroups = groupFiles(testFiles.flatMap((file): [string, Assignment][] => {
      const assignment = detectRunner(file, repo, mutationConfig)
      return assignment.runner === null ? [] : [[file, assignment]]
    }))
    if (selectedGroups.length === 0) return noMutation('no mutation runner can run the selected tests')

    if (!lstatSync(wt).isDirectory() || realpathSync(wt) !== wtRoot) throw new Error('the isolated worktree was replaced')
    git(['reset', '--hard', head], wt)
    const renames = renamedSourcePaths()
    const contents = new Map<string, { source: string; mode: number }>()
    const regularFile = (p: string) => {
      try {
        const stat = lstatSync(p)
        if (stat.isFile() && realpathSync(p) === p) return stat
      } catch {}
    }
    const candidates = sourcePaths.flatMap((file) => {
      if (performance.now() >= end) return []
      if (excludedFiles.has(file) || isExcluded(file, cfg.exclude, cfg) || !/\.[cm]?[jt]sx?$/.test(file)) return []
      const path = join(wtRoot, file)
      const stat = regularFile(path)
      if (!stat) return []
      const source = readFileSync(path, 'utf8')
      const found = mutationsOf(file, source, addedLines(file, renames.get(file)))
      if (found.length > 0) contents.set(file, { source, mode: stat.mode & 0o777 })
      return found
    })
    if (performance.now() >= end) return noMutation('the time budget expired while collecting mutation candidates', true)
    if (candidates.length === 0) return noMutation('no supported mutation on a changed source line')

    // The selected subset (and any runner override) can behave differently
    // from the full revert check. Compare to a clean pass with these same groups.
    const clean = mutationPass(selectedGroups, 'mutation baseline', Math.min(end, performance.now() + MUTATION_LIMITS.perMutantMs))
    const baseline = clean.results
    const baselineValid = !clean.timedOut && eligible.every((row) =>
      baseline.some((file) => file.file === row.file && !file.loadError
        && file.cases.some((c) => c.name === row.name && c.status === 'passed')))
    const selected = selectMutations(candidates, MUTATION_LIMITS.mutants)
    let ran = 0
    let skippedByTime = 0

    const verdicts = selected.map(({ file, line, original, replacement, start, end: offsetEnd }) => {
      const row = { file, line, original, replacement }
      const path = join(wtRoot, file)
      const { source, mode } = contents.get(file)!
      if (performance.now() >= end) {
        skippedByTime++
        return { ...row, verdict: 'not-run' as const, reason: 'time cap reached' }
      }
      if (!baselineValid) return { ...row, verdict: 'not-run' as const, reason: 'the mutation baseline did not run the revert-detecting cases' }
      if (!regularFile(path) || readFileSync(path, 'utf8') !== source) {
        return { ...row, verdict: 'not-run' as const, reason: 'the worktree file changed since the mutation baseline' }
      }

      // Replace atomically without following a hard-linked destination. Restore
      // only within the checked worktree, even if a test rewrites this file.
      const parent = dirname(path)
      const writeSource = (text: string) => {
        if (realpathSync(parent) !== parent) throw new Error('a mutation path no longer belongs to the isolated worktree')
        const temp = mkdtempSync(join(parent, '.reviewkit-mutation-'))
        try {
          const pending = join(temp, 'source')
          writeFileSync(pending, text, { mode })
          renameSync(pending, path)
        } finally {
          rmSync(temp, { recursive: true, force: true })
        }
      }
      let outcome: MutationOutcome
      try {
        writeSource(source.slice(0, start) + replacement + source.slice(offsetEnd))
        ran++
        const pass = mutationPass(selectedGroups, `mutant ${ran}`, Math.min(end, performance.now() + MUTATION_LIMITS.perMutantMs))
        outcome = mutationVerdict(baseline, pass, isRevertCrash)
      } finally {
        writeSource(source)
      }
      return { ...row, ...outcome }
    })
    writeMutationReport(outDir, {
      base, head, applicable: true, testFiles, generated: candidates.length,
      skippedByCap: candidates.length - selected.length, skippedByTime, ran, verdicts,
    })
  }

  let headRun: FileResult[] = []
  let revertedRun: FileResult[] = []
  const captured: { pass: 'head' | 'reverted'; ranAt: string; inputs: Record<string, string | null>; exitCode: number }[] = []
  try {
    console.log(`worktree: ${wt}`)
    git(['worktree', 'add', '--detach', wt, head], root)
    if (existsAt(head, 'package.json')) {
      const [installCmd, installArgs] = installCommand()
      timing.time('revert-check/install', () => step(`${installCmd} install`, installCmd, installArgs))
    }
    else console.log('→ no package.json at the root: nothing to install')
    // Each pass's inputs are captured before it runs: the source is switched
    // between passes, and the worktree is removed afterwards.
    const headInputs = captureInputs(passInputs)
    const headAt = new Date().toISOString()
    headRun = timing.time('revert-check/head', () => runTests('head'))
    captured.push({ pass: 'head', ranAt: headAt, inputs: headInputs, exitCode: passExit })

    for (const p of sourcePaths) {
      if (existsAt(base, p)) git(['--literal-pathspecs', 'checkout', base, '--', p], wt)
      else rmSync(join(wt, p), { force: true })
    }
    const revertedInputs = captureInputs(passInputs)
    const revertedAt = new Date().toISOString()
    revertedRun = timing.time('revert-check/reverted', () => runTests('reverted'))
    captured.push({ pass: 'reverted', ranAt: revertedAt, inputs: revertedInputs, exitCode: passExit })
    for (const result of headRun) {
      if (result.loadError) {
        headLoadErrors.push({ file: result.file, error: result.loadError })
        continue
      }
      const added = addedLines(result.file)
      const baseSource = added === 'all' ? '' : git(['show', `${base}:${result.file}`])
      const reverted = revertedRun.find(({ file }) => file === result.file)
      const runner = RUNNER_LABEL[assigned.get(result.file)?.runner ?? 'command']
      for (const verdict of revertVerdicts(result.cases, reverted, added, baseSource, runner)) rows.push(verdict)
    }
    if (mutation) {
      try {
        timing.time('mutation', runMutation)
      } catch (error) {
        console.warn(`reviewkit mutation check: ${(error as Error).message}`)
        noMutation('the mutation probe could not finish', true)
      }
    }
  } finally {
    if (!keep) removeWorktree()
  }

  // ── report ──────────────────────────────────────────────────────────────────
  const count = (v: RevertVerdict) => rows.filter((r) => r.verdict === v).length
  const pick = (v: RevertVerdict, isNew?: boolean) => rows.filter((r) => r.verdict === v && (isNew === undefined || r.isNew === isNew))
  const tally = (run: FileResult[]) => {
    const cases = run.flatMap((f) => f.cases)
    const by = (status: CaseStatus) => cases.filter((c) => c.status === status).length
    const unloaded = run.filter((f) => f.loadError).length
    return `${by('passed')} passed, ${by('failed')} failed, ${cases.length - by('passed') - by('failed')} skipped` + (unloaded ? `, ${unloaded} file(s) failed to load` : '')
  }
  const passCommand = (pass: string) => `reviewkit revert-check: ${runnersUsed.join(', ')} on ${runnable.length} changed test file(s), ${pass}`
  const verdictLines = rows.map((r) => `${r.verdict}${r.verdict === 'still-passes' ? (r.isNew ? ' (new)' : ' (edited)') : ''}: ${r.file} › ${r.name}`)
  const passes = captured.map(({ pass, ranAt, inputs, exitCode }) => ({
    pass, ranAt, exitCode, inputs,
    command: passCommand(pass === 'head' ? 'at the PR head' : `with ${sourcePaths.length} source file(s) reverted to ${base.slice(0, 12)}`),
    output: (pass === 'head' ? tally(headRun) : [tally(revertedRun), ...verdictLines].join('\n')).slice(0, 4000),
  }))
  const report = {
    base, head, applicable: true,
    revertedSource: sourcePaths,
    dbGatedTestsRan: useDb,
    schemaChanged,
    summary: {
      'detects-change': count('detects-change'),
      crashed: count('crashed'),
      'still-passes (new case)': pick('still-passes', true).length,
      'still-passes (edited case)': pick('still-passes', false).length,
      'broken-at-head': count('broken-at-head'),
      'not-run': count('not-run'),
    },
    // Which runner ran each changed test file, and why that one.
    files: runnable.map((file) => {
      const a = assigned.get(file)!
      return { file, runner: RUNNER_LABEL[a.runner], ...(a.config ? { config: a.config } : {}), ...(a.command ? { command: a.command } : {}), why: a.why }
    }),
    headLoadErrors,
    e2eTests,
    notChecked,
    cases: rows,
    passes,
  }
  writeFileSync(join(outDir, 'revert-check.json'), JSON.stringify(report, null, 2) + '\n')

  function notRunSection() {
    return (
      (e2eTests.length
        ? `\n## Not revert-checked: e2e (needs a running app; never run here)\n${e2eTests.map((p) => `- \`${p}\``).join('\n')}\n`
        : '') +
      (notChecked.length
        ? `\n## Not revert-checked: no adapter runs them\n${notChecked.map((n) => `- \`${n.file}\`: ${n.reason}`).join('\n')}\n`
        : '')
    )
  }
  const list = (v: RevertVerdict, isNew?: boolean) =>
    pick(v, isNew).map((r) => `- \`${r.file}\` › ${r.name}${r.evidence ? `\n  > ${r.evidence.split('\n')[0].slice(0, 200)}` : ''}`).join('\n') || '_none_'

  writeFileSync(
    join(outDir, 'revert-check.md'),
    [
      `# Revert check — ${head.slice(0, 10)} vs ${base.slice(0, 10)}`,
      `Reverted ${sourcePaths.length} source file(s); ran ${runnable.length} test file(s). ` +
        `DB tests ${databaseUrl ? 'ran on --database-url' : 'did NOT run (no --database-url)'}.` +
        (schemaChanged && databaseUrl ? ' **Schema changed: DB results are inconclusive (one database for both sides).**' : ''),
      `\n## Runners\n${report.files.map((f) => `- \`${f.file}\`: ${f.runner}${f.config ? ` (${f.config})` : ''}, because ${f.why}`).join('\n')}`,
      `\n| verdict | cases |\n|---|---|\n${Object.entries(report.summary).map(([k, n]) => `| ${k} | ${n} |`).join('\n')}`,
      `\n## still-passes, NEW cases — not testing the change, unless a deliberate negative control\n${list('still-passes', true)}`,
      `\n## crashed — fail only because the code is missing (weak evidence)\n${list('crashed')}`,
      `\n## detects-change\n${list('detects-change')}`,
      `\n## not-run\n${list('not-run')}`,
      `\n## broken-at-head (excluded)\n${list('broken-at-head')}`,
      `\n## still-passes, EDITED pre-existing cases (expected — regression guards)\n${list('still-passes', false)}`,
      headLoadErrors.length ? `\n## Files that failed to load at head\n${headLoadErrors.map((e) => `- \`${e.file}\`: ${e.error.split('\n')[0]}`).join('\n')}` : '',
      notRunSection(),
    ].join('\n') + '\n',
  )

  console.log(`\n${Object.entries(report.summary).map(([k, n]) => `${k}: ${n}`).join('  ')}\n→ ${join(outDir, 'revert-check.md')}`)
  outcome = null
}
