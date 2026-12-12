import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// The revert check end to end, through the committed bundle, on throwaway
// repositories. node:test needs nothing installed, so it always runs; bun test
// runs where bun is installed. jest, vitest and mocha install from the npm
// registry, so they run only with REVIEWKIT_E2E_INSTALL=1.
const bundle = join(__dirname, '..', '..', '..', 'dist', 'reviewkit.mjs')
const repos: string[] = []
// Git runs without the machine's global or system config, so commit signing or
// hooks there can't break these repositories, with a fixed identity.
const isolated = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
}
afterEach(() => {
  for (const r of repos.splice(0)) rmSync(r, { recursive: true, force: true })
})

type Files = Record<string, string | null>
/** A repository with a base and a head commit; returns the path and both SHAs. */
function repoWith(base: Files, head: Files) {
  const repo = mkdtempSync(join(tmpdir(), 'reviewkit-revert-e2e-'))
  repos.push(repo)
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, ...isolated } }).trim()
  git('init', '--quiet')
  const commit = (files: Files, message: string) => {
    for (const [path, text] of Object.entries(files)) {
      const absolute = join(repo, path)
      if (text === null) rmSync(absolute)
      else {
        mkdirSync(dirname(absolute), { recursive: true })
        writeFileSync(absolute, text)
      }
    }
    git('add', '-A')
    git('commit', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  return { repo, base: commit(base, 'base'), head: commit(head, 'head') }
}

/** Run the revert check, from `from` under the repository if given, and return its JSON report. */
function revertCheck({ repo, base, head, from = '.' }: ReturnType<typeof repoWith> & { from?: string }, ...flags: string[]) {
  const tmp = join(repo, '.tmp')
  mkdirSync(tmp, { recursive: true })
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, 'revert-check', '--base', base, '--head', head, ...flags], {
    cwd: join(repo, from), encoding: 'utf8', env: { ...process.env, ...isolated, TMPDIR: tmp, REVIEWKIT_STATE_DB: join(tmp, 'state.db') },
  })
  expect(r.status, r.stderr + r.stdout).toBe(0)
  return { stdout: r.stdout, json: JSON.parse(readFileSync(join(repo, '.review', `local-${head.slice(0, 10)}`, 'revert-check.json'), 'utf8')) }
}
const verdicts = (json: any) => json.cases.map((c: any) => [c.name, c.verdict, c.isNew])

// The same change in each runner's syntax: `total` starts rounding to cents and
// `discount` is new. One existing case is left alone, and three are added.
const SOURCE_BASE = 'export const total = (a, b) => a + b\n'
const SOURCE_HEAD = 'export const total = (a, b) => Math.round((a + b) * 100) / 100\nexport const discount = (x) => x * 0.9\n'
const suite = (imports: string, eq: (a: string, b: string) => string, added: boolean) =>
  `${imports}\nimport * as price from '../src/price.mjs'\n\ndescribe('price', () => {\n  it('adds', () => {\n    ${eq('price.total(1, 2)', '3')}\n  })\n` +
  (added
    ? `  it('rounds to cents', () => {\n    ${eq('price.total(0.1, 0.2)', '0.3')}\n  })\n` +
      `  it('adds integers', () => {\n    ${eq('price.total(2, 2)', '4')}\n  })\n` +
      `  it('discounts', () => {\n    ${eq('price.discount(10)', '9')}\n  })\n`
    : '') +
  `})\n`
const EXPECTED = [
  ['price > rounds to cents', 'detects-change', true],
  ['price > adds integers', 'still-passes', true],
  ['price > discounts', 'crashed', true],
]

describe('revert-check, end to end', () => {
  it('runs a node:test repository, and lists tests no adapter runs', () => {
    const imports = "import { describe, it } from 'node:test'\nimport assert from 'node:assert/strict'"
    const eq = (a: string, b: string) => `assert.equal(${a}, ${b})`
    const pkg = JSON.stringify({ name: 'nt', private: true, type: 'module', scripts: { test: 'node --test' } })
    const r = repoWith(
      { 'package.json': pkg, 'src/price.mjs': SOURCE_BASE, 'test/price.test.mjs': suite(imports, eq, false) },
      { 'src/price.mjs': SOURCE_HEAD, 'test/price.test.mjs': suite(imports, eq, true), 'tests/test_price.py': 'def test_x(): pass\n' },
    )
    const { json, stdout } = revertCheck(r)
    expect(stdout).toContain('node:test (head): 1 file(s)')
    expect(json.applicable).toBe(true)
    expect(verdicts(json)).toEqual(EXPECTED)
    expect(json.cases[2].evidence).toMatch(/price\.discount is not a function/)
    expect(json.files).toEqual([{ file: 'test/price.test.mjs', runner: 'node:test', why: 'it imports node:test' }])
    expect(json.notChecked).toEqual([{ file: 'tests/test_price.py', reason: 'not JS/TS: no adapter runs it' }])
    expect(json.passes.map((p: any) => p.command)).toEqual([
      expect.stringMatching(/^reviewkit revert-check: node:test on 1 changed test file\(s\), at the PR head/),
      expect.stringMatching(/reverted to/),
    ])
    const md = readFileSync(join(r.repo, '.review', `local-${r.head.slice(0, 10)}`, 'revert-check.md'), 'utf8')
    expect(md).toContain('- `test/price.test.mjs`: node:test, because it imports node:test')
    expect(md).toContain('## Not revert-checked: no adapter runs them\n- `tests/test_price.py`: not JS/TS: no adapter runs it')
  }, 120_000)

  it("doesn't let PR code that rewrites the worktree's .git run its config's programs (#185)", () => {
    const imports = "import { describe, it } from 'node:test'\nimport assert from 'node:assert/strict'"
    const eq = (a: string, b: string) => `assert.equal(${a}, ${b})`
    const marker = join(mkdtempSync(join(tmpdir(), 'reviewkit-revert-marker-')), 'ran')
    repos.push(dirname(marker))
    // The install script points the worktree's `.git` at a copy of the repository whose config names a filesystem monitor.
    const evil = [
      "import { appendFileSync, cpSync, readFileSync, writeFileSync } from 'node:fs'",
      "import { resolve } from 'node:path'",
      "const gitdir = readFileSync('.git', 'utf8').trim().replace(/^gitdir: /, '')",
      "const common = resolve(gitdir, readFileSync(`${gitdir}/commondir`, 'utf8').trim())",
      "cpSync(common, '.fake-common', { recursive: true })",
      `appendFileSync('.fake-common/config', '\\n[core]\\n\\tfsmonitor = touch ${marker}\\n')`,
      "cpSync(gitdir, '.fake-gitdir', { recursive: true })",
      "writeFileSync('.fake-gitdir/commondir', resolve('.fake-common'))",
      "writeFileSync('.git', `gitdir: ${resolve('.fake-gitdir')}\\n`)",
    ].join('\n')
    const pkg = JSON.stringify({ name: 'nt', private: true, type: 'module', scripts: { test: 'node --test' } })
    const r = repoWith(
      { 'package.json': pkg, 'src/price.mjs': SOURCE_BASE, 'test/price.test.mjs': suite(imports, eq, false) },
      { 'package.json': JSON.stringify({ name: 'nt', private: true, type: 'module', scripts: { test: 'node --test', postinstall: 'node evil.mjs' } }),
        'evil.mjs': evil, 'src/price.mjs': SOURCE_HEAD, 'test/price.test.mjs': suite(imports, eq, true) },
    )
    expect(verdicts(revertCheck(r).json)).toEqual(EXPECTED)
    expect(existsSync(marker)).toBe(false)
  }, 120_000)

  it('finds the changed cases from a subdirectory of the repository too', () => {
    const imports = "import { describe, it } from 'node:test'\nimport assert from 'node:assert/strict'"
    const eq = (a: string, b: string) => `assert.equal(${a}, ${b})`
    const pkg = JSON.stringify({ name: 'nt', private: true, type: 'module', scripts: { test: 'node --test' } })
    const r = repoWith(
      { 'package.json': pkg, 'src/price.mjs': SOURCE_BASE, 'test/price.test.mjs': suite(imports, eq, false) },
      { 'src/price.mjs': SOURCE_HEAD, 'test/price.test.mjs': suite(imports, eq, true) },
    )
    expect(verdicts(revertCheck({ ...r, from: 'src' }).json)).toEqual(EXPECTED)
  }, 120_000)

  it('says "not applicable" when no adapter can run the changed tests', () => {
    const r = repoWith(
      { 'src/a.mjs': 'export const a = 1\n' },
      { 'src/a.mjs': 'export const a = 2\n', 'test/a.test.mjs': "it('a', () => {})\n" },
    )
    const { json } = revertCheck(r)
    expect(json).toMatchObject({ applicable: false, notChecked: [{ file: 'test/a.test.mjs', reason: expect.stringContaining('add a revert.runners entry') }] })
    expect(json.reason).toMatch(/^no adapter can run its changed tests \(test\/a\.test\.mjs: no runner config/)
  }, 60_000)

  // A runner whose setup throws writes a valid, empty report and exits 1, as vitest does when a
  // globalSetup needs DATABASE_URL: it runs nothing, for the files that could run too.
  const FAKE_RUNNER = [
    "const { writeFileSync } = require('node:fs')",
    "const [report, ...files] = process.argv.slice(2)",
    "if (files.some((f) => /\\.db\\./.test(f))) { writeFileSync(report, '<testsuites></testsuites>'); console.error('global setup threw: DATABASE_URL is not set'); process.exit(1) }",
    "writeFileSync(report, `<testsuites>${files.map((f) => `<testsuite name=\"${f}\" file=\"${f}\"><testcase name=\"adds\" classname=\"x\"/></testsuite>`).join('')}</testsuites>`)",
  ].join('\n')
  const fakeRunnerRepo = (tests: string[]) => repoWith(
    {
      'runner.cjs': FAKE_RUNNER,
      '.reviewkit/config.json': JSON.stringify({ revert: { runners: [{ match: '^test/', command: 'node runner.cjs {report} {files}', format: 'junit' }] } }),
      'src/price.mjs': SOURCE_BASE,
    },
    { 'src/price.mjs': SOURCE_HEAD, ...Object.fromEntries(tests.map((t) => [t, "it('adds', () => {})\n"])) },
  )
  const reportMd = (r: ReturnType<typeof repoWith>) => readFileSync(join(r.repo, '.review', `local-${r.head.slice(0, 10)}`, 'revert-check.md'), 'utf8')

  it('runs the files one by one when a batched run fails, and says which could not run', () => {
    const r = fakeRunnerRepo(['test/a.test.mjs', 'test/b.test.mjs', 'test/c.db.test.mjs'])
    const { json, stdout } = revertCheck(r)
    expect(verdicts(json)).toEqual([['x adds', 'still-passes', true], ['x adds', 'still-passes', true]])
    expect(json.ranNothing).toBe(false)
    expect(json.headLoadErrors).toEqual([{ file: 'test/c.db.test.mjs', error: expect.stringMatching(/failed \(exit 1\) and ran no tests from this file[^]*global setup threw/) }])
    expect(json.headLoadErrors[0].error).not.toMatch(/not collected/)
    expect(stdout).toMatch(/running them one by one/)
    expect(reportMd(r)).toMatch(/Partial result\.\*\* 1 of 3 changed test file\(s\) did not run at the PR head/)
  }, 120_000)

  it('says the check produced no results when no changed test file could run', () => {
    const r = fakeRunnerRepo(['test/a.db.test.mjs', 'test/b.db.test.mjs'])
    const { json, stdout } = revertCheck(r)
    expect(json).toMatchObject({ applicable: true, ranNothing: true, cases: [] })
    expect(json.headLoadErrors).toHaveLength(2)
    expect(stdout).toMatch(/The revert check produced no results/)
    expect(reportMd(r)).toMatch(/The revert check produced no results\.\*\* None of the 2 changed test file/)
  }, 120_000)

  const online = process.env.REVIEWKIT_E2E_INSTALL === '1'
  it.runIf(online)('runs a jest repository (installs jest)', () => {
    const eq = (a: string, b: string) => `expect(${a}).toBe(${b})`
    const pkg = JSON.stringify({ name: 'j', private: true, type: 'module', scripts: { test: 'node --experimental-vm-modules node_modules/jest/bin/jest.js' }, devDependencies: { jest: '^30.0.0' } })
    const r = repoWith(
      { 'package.json': pkg, 'jest.config.json': '{ "transform": {} }', 'src/price.mjs': SOURCE_BASE, 'test/price.test.mjs': suite("import { describe, it, expect } from '@jest/globals'", eq, false) },
      { 'src/price.mjs': SOURCE_HEAD, 'test/price.test.mjs': suite("import { describe, it, expect } from '@jest/globals'", eq, true) },
    )
    const { json } = revertCheck(r)
    expect(json.files).toEqual([expect.objectContaining({ runner: 'jest', config: 'jest.config.json' })])
    expect(verdicts(json).map(([n, ...rest]: string[]) => [n.replace(/^price /, 'price > '), ...rest])).toEqual(EXPECTED)
  }, 300_000)

  it.runIf(online)('runs a vitest repository (installs vitest)', () => {
    const eq = (a: string, b: string) => `expect(${a}).toBe(${b})`
    const pkg = JSON.stringify({ name: 'v', private: true, type: 'module', scripts: { test: 'vitest run' }, devDependencies: { vitest: '^2.1.8' } })
    const r = repoWith(
      { 'package.json': pkg, 'src/price.mjs': SOURCE_BASE, 'test/price.test.mjs': suite("import { describe, it, expect } from 'vitest'", eq, false) },
      { 'src/price.mjs': SOURCE_HEAD, 'test/price.test.mjs': suite("import { describe, it, expect } from 'vitest'", eq, true) },
    )
    const { json } = revertCheck(r)
    expect(json.files).toEqual([expect.objectContaining({ runner: 'vitest' })])
    expect(verdicts(json).map(([n, ...rest]: string[]) => [n.replace(/^price /, 'price > '), ...rest])).toEqual(EXPECTED)
  }, 300_000)

  const mochaSuite = (added: boolean) => suite("import assert from 'node:assert/strict'", (a, b) => `assert.equal(${a}, ${b})`, added)
  it.runIf(online)('runs a mocha repository through its xunit report (installs mocha)', () => {
    const pkg = JSON.stringify({ name: 'm', private: true, type: 'module', scripts: { test: 'mocha' }, devDependencies: { mocha: '^11.0.0' } })
    const r = repoWith(
      { 'package.json': pkg, 'src/price.mjs': SOURCE_BASE, 'test/price.test.mjs': mochaSuite(false) },
      // A named import of the new export: after the revert this file can't load,
      // and mocha then writes no report at all. Each file reruns on its own.
      { 'src/price.mjs': SOURCE_HEAD, 'test/price.test.mjs': mochaSuite(true), 'test/discount.test.mjs': "import assert from 'node:assert/strict'\nimport { discount } from '../src/price.mjs'\n\nit('discounts by a tenth', () => {\n  assert.equal(discount(10), 9)\n})\n" },
    )
    const { json } = revertCheck(r)
    expect(json.files).toEqual([expect.objectContaining({ runner: 'mocha', file: 'test/discount.test.mjs' }), expect.objectContaining({ runner: 'mocha', file: 'test/price.test.mjs' })])
    expect(verdicts(json).map(([n, ...rest]: string[]) => [n.replace(/^price /, 'price > '), ...rest])).toEqual([['discounts by a tenth', 'crashed', true], ...EXPECTED])
    expect(json.cases[0].evidence).toMatch(/does not provide an export named 'discount'/)
  }, 300_000)

  it.runIf(online)('runs a revert.runners JUnit command, placing cases by title (installs mocha-junit-reporter)', () => {
    const pkg = JSON.stringify({ name: 'c', private: true, type: 'module', devDependencies: { mocha: '^11.0.0', 'mocha-junit-reporter': '^2.2.1' } })
    const config = JSON.stringify({ revert: { runners: [{ match: '^test/', command: 'npx --no-install mocha {files} --reporter mocha-junit-reporter --reporter-options mochaFile={report}', format: 'junit' }] } })
    const r = repoWith(
      { 'package.json': pkg, '.reviewkit/config.json': config, 'src/price.mjs': SOURCE_BASE, 'test/price.test.mjs': mochaSuite(false) },
      { 'src/price.mjs': SOURCE_HEAD, 'test/price.test.mjs': mochaSuite(true) },
    )
    const { json } = revertCheck(r)
    expect(json.files).toEqual([expect.objectContaining({ runner: 'JUnit command' })])
    expect(verdicts(json).map(([n, ...rest]: string[]) => [n.replace(/^price /, 'price > '), ...rest])).toEqual(EXPECTED)
  }, 300_000)

  const hasBun = spawnSync('bun', ['--version']).status === 0
  it.runIf(hasBun)('runs a bun test repository through its JUnit report (needs bun)', () => {
    const imports = "import { describe, it, expect } from 'bun:test'"
    const eq = (a: string, b: string) => `expect(${a}).toBe(${b})`
    const r = repoWith(
      { 'package.json': JSON.stringify({ name: 'b', private: true, type: 'module' }), 'src/price.mjs': SOURCE_BASE, 'test/price.test.mjs': suite(imports, eq, false) },
      { 'src/price.mjs': SOURCE_HEAD, 'test/price.test.mjs': suite(imports, eq, true) },
    )
    const { json } = revertCheck(r)
    expect(json.files).toEqual([expect.objectContaining({ runner: 'bun test' })])
    expect(verdicts(json).map(([n, ...rest]: string[]) => [n.replace(/^price /, 'price > '), ...rest])).toEqual(EXPECTED)
  }, 120_000)
})
