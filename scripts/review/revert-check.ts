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
 * Runs vitest only. A repo whose changed tests aren't vitest gets a "not
 * applicable" report saying so, and the auditor reasons about the tests
 * without it.
 *
 * In a throwaway worktree at the PR head:
 *   1. install deps, run the PR's changed vitest files       → baseline
 *   2. roll back every `source` path to the merge base
 *      (tests, fixtures, deps, config stay at head)
 *   3. run the same files again                              → reverted
 *
 * Per test case the PR added or edited:
 *   detects-change  passed at head, failed an expectation after revert (good)
 *   crashed         passed at head, crashed after revert: missing export,
 *                   "is not a function"… (vitest doesn't typecheck)   (weak)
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
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REVERT_WORKTREE_PREFIX } from './cleanup'
import type { Args } from './args'
import { loadConfig } from './config'
import { parseRunId } from './runs'
import { openRun } from './run-context'
import { classifyPath, isVitestFile, vitestConfigFor } from './paths'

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
    execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).trim()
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
    outDir = join(run.root, run.workspace)
    const metaPath = join(outDir, 'meta.json')
    if (!existsSync(metaPath)) {
      console.error(`no ${metaPath}: run ${id} never built its workspace. Start a new run with reviewkit run start ${run.pr}`)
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
  // Each changed test file goes to vitest only when vitest is what runs it: the
  // nearest runner config above it is vitest's or vite's, or there is none and
  // the repo uses vitest. A jest package in a vitest monorepo, or a jest repo,
  // gets listed instead of crashing vitest.
  const headFiles = new Set(git(['ls-tree', '-r', '--name-only', head]).split('\n'))
  const vitestInRepo = usesVitest()
  const isTestFile = (p: string) => classifyPath(p, cfg) === 'test' && existsAt(head, p)
  const testFiles = changed.filter((p) => isTestFile(p) && isVitestFile(p) && runnerFor(p) === 'vitest')
  // Changed test files vitest won't run: another runner's (`_test.go`,
  // `test_x.py`, jest) or helpers. Only listed, never run.
  const otherTests = changed.filter(
    (p) => isTestFile(p) && !testFiles.includes(p) && /(^|\/)(test_[^/]+\.py|[^/]+_test\.\w+|[^/]+_spec\.rb|[^/]+\.(test|spec)\.\w+)$/.test(p) && !/(^|\/)e2e\//.test(p),
  )
  const runnable = testFiles
  // e2e suites need a running app started from the temp tree. Never run here.
  const e2eTests = changed.filter((p) => /(^|\/)e2e\//.test(p) && /\.(test|spec)\./.test(p) && existsAt(head, p))
  // A changed migration or schema file means one database can't serve both sides.
  const schemaChanged = changed.some((p) => /schema|migrations?\//i.test(p) && classifyPath(p, cfg) !== 'test')

  function existsAt(rev: string, path: string): boolean {
    return spawnSync('git', ['cat-file', '-e', `${rev}:${path}`], { cwd: root, stdio: 'ignore' }).status === 0
  }

  /** The remote's default branch, for --head without --base. */
  function defaultBaseRef(): string {
    const r = spawnSync('git', ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], { cwd: root, encoding: 'utf8' })
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().replace(/^refs\/remotes\//, '')
    for (const b of ['origin/main', 'origin/master']) {
      if (spawnSync('git', ['rev-parse', '--verify', '--quiet', b], { cwd: root, stdio: 'ignore' }).status === 0) return b
    }
    throw new Error('cannot tell the default branch: pass --base <rev>')
  }

  /** Does the repo at the PR head use vitest at all (a dependency or a config)? */
  function usesVitest(): boolean {
    if ([...headFiles].some((f) => /(^|\/)vitest(\.[\w-]+)?\.config\.[cm]?[jt]s$/.test(f) || /(^|\/)vitest\.workspace\.[cm]?[jt]s$/.test(f))) return true
    return [...headFiles]
      .filter((f) => /(^|\/)package\.json$/.test(f) && !f.includes('node_modules/'))
      .some((f) => /"vitest"\s*:/.test(git(['show', `${head}:${f}`])))
  }

  /** Which runner owns a test file: the nearest runner config above it, else the repo's. */
  function runnerFor(path: string): 'vitest' | 'other' {
    const parts = path.split('/').slice(0, -1)
    for (let i = parts.length; i >= 0; i--) {
      const dir = parts.slice(0, i).join('/')
      const inDir = (re: RegExp) => [...headFiles].some((f) => f.startsWith(dir ? `${dir}/` : '') && !f.slice(dir ? dir.length + 1 : 0).includes('/') && re.test(f))
      if (inDir(/(^|\/)(vitest|vite)(\.[\w-]+)?\.config\.[cm]?[jt]s$/)) return 'vitest'
      if (inDir(/(^|\/)jest\.config\.[cm]?[jt]s(on)?$/)) return 'other'
    }
    return vitestInRepo ? 'vitest' : 'other'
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
  const execVitest: [string, string[]] =
    installCmd === 'npm' ? ['npx', ['--no-install', 'vitest']] : installCmd === 'bun' ? ['bunx', ['vitest']] : [installCmd, ['exec', 'vitest']]

  if (sourcePaths.length === 0 || runnable.length === 0) {
    const why =
      sourcePaths.length === 0
        ? 'the PR changes no source files'
        : testFiles.length === 0 && otherTests.length
          ? `its changed tests aren't vitest (${otherTests.slice(0, 3).join(', ')}${otherTests.length > 3 ? ', …' : ''})` +
            `${vitestInRepo ? '' : ' and the repo does not use vitest'}; the revert check only runs vitest`
            : 'the PR changes no vitest files the review can run'
    const report = { base, head, applicable: false, reason: why, e2eTests, otherTests, cases: [] }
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
  type Status = 'passed' | 'failed' | 'skipped' | 'pending' | 'todo'
  interface CaseResult { file: string; name: string; title: string; status: Status; line?: number; failure?: string }
  interface FileResult { file: string; loadError?: string; cases: CaseResult[] }

  const wt = join(tmpdir(), `${REVERT_WORKTREE_PREFIX}${head.slice(0, 10)}`)
  if (existsSync(wt)) {
    spawnSync('git', ['worktree', 'remove', '--force', wt], { cwd: root })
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
    if (!keep) spawnSync('git', ['worktree', 'remove', '--force', wt], { cwd: root })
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

  let vitestExit = 0
  function runVitest(label: string): FileResult[] {
    vitestExit = 0
    const results: FileResult[] = []
    const groups = new Map<string, string[]>()
    for (const f of runnable) {
      const config = vitestConfigFor(f, (p) => existsSync(join(wt, p)), cfg) ?? ''
      groups.set(config, [...(groups.get(config) ?? []), f])
    }

    for (const [config, files] of groups) {
      // includeTaskLocation has no CLI flag in vitest 2: wrap the real config,
      // next to it so its relative paths still resolve.
      const slug = (config || 'default').replace(/[^\w.-]+/g, '_')
      const dir = config ? join(wt, config, '..') : wt
      const wrapper = join(dir, `.review-wrapper-${slug}.mts`)
      writeFileSync(
        wrapper,
        config
          ? `import { mergeConfig } from 'vitest/config'\nimport base from './${config.split('/').pop()}'\n` +
              `export default mergeConfig(base, { test: { includeTaskLocation: true } })\n`
          : `import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { includeTaskLocation: true } })\n`,
      )
      const out = join(wt, `.review-${label}-${slug}.json`)
      console.log(`→ vitest (${label}): ${files.length} file(s), ${config || 'vitest defaults'}`)
      // From the config's own directory, as the project runs it; absolute file
      // filters match wherever its root is.
      const ran = spawnSync(execVitest[0], [...execVitest[1], 'run', '--config', wrapper, '--reporter=json', `--outputFile=${out}`, ...files.map((f) => join(wt, f))], {
        cwd: dir, env, stdio: 'ignore', maxBuffer: 256 * 1024 * 1024,
      })
      if (ran.status !== 0 && vitestExit === 0) vitestExit = ran.status ?? 1
      if (!existsSync(out)) throw new Error(`vitest (${label}) produced no report — try --keep and run it by hand in ${wt}`)
      const json = JSON.parse(readFileSync(out, 'utf8'))
      for (const tr of json.testResults ?? []) {
        const file = String(tr.name).slice(wt.length + 1)
        const cases: CaseResult[] = (tr.assertionResults ?? []).map((a: any) => ({
          file,
          name: a.fullName ?? a.title,
          title: a.title,
          status: a.status,
          line: a.location?.line,
          failure: a.failureMessages?.join('\n').slice(0, 600),
        }))
        results.push({ file, cases, loadError: cases.length === 0 && tr.status === 'failed' ? String(tr.message).slice(0, 600) : undefined })
      }
      // A file the config's `include` doesn't cover is silently skipped by
      // vitest. Say so, or it would vanish from the report.
      for (const f of files) {
        if (!results.some((r) => r.file === f)) {
          results.push({ file: f, cases: [], loadError: `not collected: ${config || 'the default vitest config'} does not include this file (set revert.vitestConfigs in .reviewkit/config.json)` })
        }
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
    step(`${installCmd} install`, installCmd, installArgs)
    // Each pass's inputs are captured before it runs: the source is switched
    // between passes, and the worktree is removed afterwards.
    const headInputs = captureInputs(passInputs)
    const headAt = new Date().toISOString()
    headRun = runVitest('head')
    captured.push({ pass: 'head', ranAt: headAt, inputs: headInputs, exitCode: vitestExit })

    for (const p of sourcePaths) {
      if (existsAt(base, p)) git(['checkout', base, '--', p], wt)
      else rmSync(join(wt, p), { force: true })
    }
    const revertedInputs = captureInputs(passInputs)
    const revertedAt = new Date().toISOString()
    revertedRun = runVitest('reverted')
    captured.push({ pass: 'reverted', ranAt: revertedAt, inputs: revertedInputs, exitCode: vitestExit })
  } finally {
    if (!keep) {
      spawnSync('git', ['worktree', 'remove', '--force', wt], { cwd: root })
    }
  }

  // ── verdicts ────────────────────────────────────────────────────────────────
  type Verdict = 'detects-change' | 'crashed' | 'still-passes' | 'broken-at-head' | 'not-run'
  interface Row { file: string; name: string; isNew: boolean; verdict: Verdict; evidence?: string }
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
        rows.push({ file: c.file, name: c.name, isNew: added === 'all' || !baseSource.includes(c.title), verdict, evidence })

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
    const by = (status: Status) => cases.filter((c) => c.status === status).length
    const unloaded = run.filter((f) => f.loadError).length
    return `${by('passed')} passed, ${by('failed')} failed, ${cases.length - by('passed') - by('failed')} skipped` + (unloaded ? `, ${unloaded} file(s) failed to load` : '')
  }
  const passCommand = (pass: string) => `reviewkit revert-check: vitest on ${runnable.length} changed test file(s), ${pass}`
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
    headLoadErrors,
    e2eTests,
    cases: rows,
    passes,
  }
  writeFileSync(join(outDir, 'revert-check.json'), JSON.stringify(report, null, 2) + '\n')

  function notRunSection() {
    return (
      (e2eTests.length
        ? `\n## Not revert-checked: e2e (needs a running app; never run here)\n${e2eTests.map((p) => `- \`${p}\``).join('\n')}\n`
        : '') +
      (otherTests.length
        ? `\n## Not revert-checked: not vitest (the revert check runs only vitest)\n${otherTests.map((p) => `- \`${p}\``).join('\n')}\n`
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
