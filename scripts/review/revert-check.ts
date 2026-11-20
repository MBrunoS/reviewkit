#!/usr/bin/env tsx
/**
 * Revert check: do the PR's tests actually test the PR's change?
 *
 *   reviewkit revert-check <run>            # after `reviewkit run start`, into the run's folder
 *   reviewkit revert-check --base <rev> --head <rev>
 *   options: --keep            leave the temp worktree for inspection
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
 * Your checkout, its .env and the shared git stash are never touched.
 */
import { isPrTarget, kindOf } from './target'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REVERT_WORKTREE_PREFIX } from './cleanup'
import type { Args } from './args'
import { loadConfig } from './config'
import { parseRunId } from './runs'
import { openRun } from './run-context'
import { classifyPath } from './paths'
import { noInput } from './spawn'
import {
  detectRunner, groupKey, invocation, isRunnableTest, parseReport, RUNNER_LABEL,
  type Assignment, type CaseResult, type CaseStatus, type FileResult, type Group,
} from './runners'

/** The command, run by cli.ts with its arguments already parsed. */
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

  const git = (args: string[], cwd?: string) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: noInput() }).trim()
  const root = git(['rev-parse', '--show-toplevel'])
  const cfg = loadConfig(root)

  let base: string
  let head: string
  let outDir: string
  const id = positionals[0]
  if (positionals.length > 1 || (id !== undefined && !parseRunId(id))) {
    console.error('usage: reviewkit revert-check <run> | --base <rev> --head <rev>')
    process.exit(2)
  }
  if (id) {
    const { db, run } = openRun(id)
    db.close()
    if (run.mode === 'headless') {
      console.error('reviewkit revert-check: headless Phase A does not execute PR code')
      process.exit(1)
    }
    if (kindOf(run.target) === 'uncommitted') {
      console.error('reviewkit revert-check: off for uncommitted work, which has no commit of its own to revert')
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
    const h = flag('head') ?? 'HEAD'
    head = git(['rev-parse', h])
    base = git(['merge-base', flag('base') ?? defaultBaseRef(), head])
    outDir = join(root, '.review', `local-${head.slice(0, 10)}`)
  }
  mkdirSync(outDir, { recursive: true })

  // ── what changed ────────────────────────────────────────────────────────────
  const changed = git(['diff', '--no-renames', '--name-only', base, head]).split('\n').filter(Boolean)
  const sourcePaths = changed.filter((p) => classifyPath(p, cfg) === 'source')
  // Each changed test file goes to the runner that owns it (runners.ts,
  // detectRunner): a `revert.runners` entry, the nearest runner config, the
  // package's test script or dependencies. A file no adapter can run is listed
  // with the reason instead of crashing another runner.
  const headFiles = git(['ls-tree', '-r', '--name-only', head]).split('\n').filter(Boolean)
  const headText = new Map<string, string | undefined>()
  const readAtHead = (p: string) => {
    if (!headText.has(p)) {
      const r = spawnSync('git', ['show', `${head}:${p}`], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: noInput('pipe') })
      headText.set(p, r.status === 0 ? r.stdout : undefined)
    }
    return headText.get(p)
  }
  const repo = { files: headFiles, read: readAtHead }
  const isTestFile = (p: string) => classifyPath(p, cfg) === 'test' && existsAt(head, p)
  const assigned = new Map<string, Assignment>()
  const notChecked: { file: string; reason: string }[] = []
  for (const p of changed) {
    if (!isTestFile(p) || /(^|\/)e2e\//.test(p)) continue
    // Tests in other languages: listed, never run.
    if (!/\.[cm]?[jt]sx?$/.test(p)) {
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
  const e2eTests = changed.filter((p) => /(^|\/)e2e\//.test(p) && /\.(test|spec)\./.test(p) && existsAt(head, p))
  // A changed migration or schema file means one database can't serve both sides.
  const schemaChanged = changed.some((p) => /schema|migrations?\//i.test(p) && classifyPath(p, cfg) !== 'test')

  function existsAt(rev: string, path: string): boolean {
    return spawnSync('git', ['cat-file', '-e', `${rev}:${path}`], { cwd: root, stdio: 'ignore' }).status === 0
  }

  /** The remote's default branch, for --head without --base. */
  function defaultBaseRef(): string {
    const r = spawnSync('git', ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], { cwd: root, encoding: 'utf8', stdio: noInput('pipe') })
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().replace(/^refs\/remotes\//, '')
    for (const b of ['origin/main', 'origin/master']) {
      if (spawnSync('git', ['rev-parse', '--verify', '--quiet', b], { cwd: root, stdio: 'ignore' }).status === 0) return b
    }
    throw new Error('cannot tell the default branch: pass --base <rev>')
  }

  /** Install command from the lockfile at the PR head. */
  function installCommand(): [string, string[]] {
    if (existsAt(head, 'pnpm-lock.yaml')) return ['pnpm', ['install', '--frozen-lockfile', '--prefer-offline']]
    if (existsAt(head, 'bun.lockb') || existsAt(head, 'bun.lock')) return ['bun', ['install', '--frozen-lockfile']]
    if (existsAt(head, 'yarn.lock')) return ['yarn', ['install', '--frozen-lockfile']]
    if (existsAt(head, 'package-lock.json')) return ['npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund']]
    return ['npm', ['install', '--no-audit', '--no-fund']]
  }
  const [installCmd, installArgs] = installCommand()
  const exec = (bin: string): [string, string[]] =>
    installCmd === 'npm' ? ['npx', ['--no-install', bin]] : installCmd === 'bun' ? ['bunx', [bin]] : [installCmd, ['exec', bin]]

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
    console.log(`revert check not applicable: ${why}`)
    process.exit(0)
  }

  // ── which cases belong to the PR ────────────────────────────────────────────
  // A case is the PR's if its file is new, or any line in its span (its `it(`
  // line up to the next case) was added/edited. Edits to a shared beforeEach
  // alone don't mark cases — the auditor reads tests.diff for those.
  function addedLines(path: string): Set<number> | 'all' {
    if (!existsAt(base, path)) return 'all'
    const lines = new Set<number>()
    const diff = git(['diff', '-U0', '--no-renames', base, head, '--', path])
    for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(m[1])
      const count = m[2] === undefined ? 1 : Number(m[2])
      for (let l = start; l < start + count; l++) lines.add(l)
    }
    return lines
  }

  // ── worktree + runs ─────────────────────────────────────────────────────────

  const wt = join(tmpdir(), `${REVERT_WORKTREE_PREFIX}${head.slice(0, 10)}`)
  if (existsSync(wt)) {
    spawnSync('git', ['worktree', 'remove', '--force', wt], { cwd: root, stdio: 'ignore' })
    rmSync(wt, { recursive: true, force: true })
  }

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

  const interrupt = () => {
    if (!keep) spawnSync('git', ['worktree', 'remove', '--force', wt], { cwd: root, stdio: 'ignore' })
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
      execFileSync('git', ['hash-object', ...args], { cwd: wt, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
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
  const groups = new Map<string, Group>()
  for (const [file, a] of assigned) {
    const { why: _why, ...g } = a
    const key = groupKey(g)
    groups.set(key, { ...g, files: [...(groups.get(key)?.files ?? []), file] })
  }
  const runnersUsed = [...new Set([...groups.values()].map((g) => RUNNER_LABEL[g.runner]))]

  let passExit = 0
  let runs = 0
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
  function runGroup(g: Group, label: string): FileResult[] {
    const inv = invocation(g, { wt, exec, slug: `${label}-${++runs}` })
    for (const [path, text] of Object.entries(inv.setup)) writeFileSync(path, text)
    rmSync(inv.report, { force: true })
    const what = g.config ?? (g.runner === 'command' ? g.command : `${RUNNER_LABEL[g.runner]} defaults`)
    console.log(`→ ${RUNNER_LABEL[g.runner]} (${label}): ${g.files.length} file(s), ${what}`)
    const runEnv = inv.nodeOptions ? { ...env, NODE_OPTIONS: [env.NODE_OPTIONS, ...inv.nodeOptions].filter(Boolean).join(' ') } : env
    const ran = spawnSync(inv.cmd, inv.args, { cwd: inv.cwd, env: runEnv, shell: inv.shell, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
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
      if (g.files.length > 1) return g.files.flatMap((f) => runGroup({ ...g, files: [f] }, label))
      const tail = output.split('\n').filter((l) => l.trim()).slice(-8).join('\n')
      return [{ file: g.files[0], cases: [], loadError: `${RUNNER_LABEL[g.runner]} wrote no report (exit ${ran.status ?? 'signal'}): ${tail}`.slice(0, 600) }]
    }
    results = results.filter((r) => g.files.includes(r.file))
    // A file the runner's config doesn't include is skipped silently by most
    // runners. Say so, or it would vanish from the report.
    for (const f of g.files) {
      if (!results.some((r) => r.file === f)) {
        results.push({ file: f, cases: [], loadError: `not collected: ${g.config ?? `the ${RUNNER_LABEL[g.runner]} defaults`} did not run this file (set revert.runners in .reviewkit/config.json)` })
      }
    }
    return results
  }

  // Crashes that only mean "the code under test doesn't exist at base" — not
  // that an expectation about behaviour caught the revert.
  const isCrash = (msg = '') =>
    /is not a function|is not a constructor|Cannot find module|Failed to (load|resolve)|is not defined|does not provide an export|Cannot read propert(y|ies) of (undefined|null)|No ".+" export is defined/i.test(
      msg.split('\n')[0],
    )

  let headRun: FileResult[] = []
  let revertedRun: FileResult[] = []
  const captured: { pass: 'head' | 'reverted'; ranAt: string; inputs: Record<string, string | null>; exitCode: number }[] = []
  try {
    console.log(`worktree: ${wt}`)
    git(['worktree', 'add', '--detach', wt, head], root)
    if (existsAt(head, 'package.json')) step(`${installCmd} install`, installCmd, installArgs)
    else console.log('→ no package.json at the root: nothing to install')
    // Each pass's inputs are captured before it runs: the source is switched
    // between passes, and the worktree is removed afterwards.
    const headInputs = captureInputs(passInputs)
    const headAt = new Date().toISOString()
    headRun = runTests('head')
    captured.push({ pass: 'head', ranAt: headAt, inputs: headInputs, exitCode: passExit })

    for (const p of sourcePaths) {
      if (existsAt(base, p)) git(['checkout', base, '--', p], wt)
      else rmSync(join(wt, p), { force: true })
    }
    const revertedInputs = captureInputs(passInputs)
    const revertedAt = new Date().toISOString()
    revertedRun = runTests('reverted')
    captured.push({ pass: 'reverted', ranAt: revertedAt, inputs: revertedInputs, exitCode: passExit })
  } finally {
    if (!keep) {
      spawnSync('git', ['worktree', 'remove', '--force', wt], { cwd: root, stdio: 'ignore' })
    }
  }

  // ── verdicts ────────────────────────────────────────────────────────────────
  const runnerOf = (file: string) => RUNNER_LABEL[assigned.get(file)?.runner ?? 'command']
  type Verdict = 'detects-change' | 'crashed' | 'still-passes' | 'broken-at-head' | 'not-run'
  interface Row { file: string; runner: string; name: string; isNew: boolean; verdict: Verdict; evidence?: string }
  const rows: Row[] = []
  const headLoadErrors: { file: string; error: string }[] = []

  for (const hf of headRun) {
    if (hf.loadError) {
      headLoadErrors.push({ file: hf.file, error: hf.loadError })
      continue
    }
    const added = addedLines(hf.file)
    const baseSource = added === 'all' ? '' : git(['show', `${base}:${hf.file}`])
    const sorted = [...hf.cases].sort((a, b) => (a.line ?? 0) - (b.line ?? 0))
    const rf = revertedRun.find((r) => r.file === hf.file)

    sorted.forEach((c, i) => {
      const start = c.line ?? 0
      const end = (sorted.slice(i + 1).find((n) => (n.line ?? 0) > start)?.line ?? Infinity) - 1
      const ours = added === 'all' || [...added].some((l) => l >= start && l <= end)
      if (!ours) return
      // New = its title isn't in the base file (it.each titles are formatted,
      // so a renamed parameterised case reads as new — acceptable).
      const push = (verdict: Verdict, evidence?: string) =>
        rows.push({ file: c.file, runner: runnerOf(c.file), name: c.name, isNew: added === 'all' || !baseSource.includes(c.title), verdict, evidence })

      if (c.status === 'failed') return push('broken-at-head', c.failure)
      if (c.status !== 'passed') return push('not-run')
      if (rf?.loadError) return push('crashed', rf.loadError)

      const r = rf?.cases.find((x) => x.name === c.name)
      if (!r) return push('crashed', 'case missing from reverted run')
      if (r.status === 'passed') return push('still-passes')
      if (r.status !== 'failed') return push('not-run')
      push(isCrash(r.failure) ? 'crashed' : 'detects-change', r.failure)
    })
  }

  // ── report ──────────────────────────────────────────────────────────────────
  const count = (v: Verdict) => rows.filter((r) => r.verdict === v).length
  const pick = (v: Verdict, isNew?: boolean) => rows.filter((r) => r.verdict === v && (isNew === undefined || r.isNew === isNew))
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
  const list = (v: Verdict, isNew?: boolean) =>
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
}
