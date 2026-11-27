import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG, mergeConfig } from '../../../scripts/review/config'
import {
  detectRunner, invocation, isRunnableTest, locateTitle, nodeFlags, parseJestJson, parseJunit, parseNodeEvents, parseXml,
  runnerInScript, vitestConfigFor, withBunFailures, type ParseContext,
} from '../../../scripts/review/runners'

// Recorded reporter output: each runner ran the same small suite (a pass, an
// assertion failure, a "not a function" crash in a nested suite, a skip, a
// todo) plus a file that fails to load. Paths are rewritten to /ROOT.
const fixture = (name: string) => readFileSync(join(__dirname, '../../fixtures/runners', name), 'utf8')
const ctx = (files: string[], source: Record<string, string> = {}): ParseContext => ({
  roots: ['/ROOT'], cwd: '/ROOT', files, source: (f) => source[f],
})
const brief = (cases: { name: string; status: string; line?: number; failure?: string }[]) =>
  cases.map((c) => [c.name, c.status, c.line, c.failure?.split('\n')[0]])

/** A repository at the PR head: paths, and the text of the ones that matter. */
const repoOf = (files: Record<string, string>) => ({ files: Object.keys(files), read: (p: string) => files[p] })
const pkg = (x: object) => JSON.stringify(x)

describe('detectRunner', () => {
  it('takes the nearest runner config above the file', () => {
    const repo = repoOf({
      'vitest.config.ts': '',
      'packages/api/jest.config.js': '',
      'packages/api/src/a.test.ts': '',
      'packages/web/vite.config.ts': '',
      'packages/web/src/b.test.ts': '',
      'packages/old/.mocharc.yml': '',
      'packages/old/test/c.spec.js': '',
      'src/d.test.ts': '',
    })
    expect(detectRunner('packages/api/src/a.test.ts', repo)).toMatchObject({ runner: 'jest', config: 'packages/api/jest.config.js', cwd: 'packages/api' })
    // vite's config marks vitest; which vitest config runs it is vitest's own lookup.
    expect(detectRunner('packages/web/src/b.test.ts', repo)).toMatchObject({ runner: 'vitest', config: 'vitest.config.ts', cwd: '' })
    expect(detectRunner('packages/old/test/c.spec.js', repo)).toMatchObject({ runner: 'mocha', config: 'packages/old/.mocharc.yml' })
    expect(detectRunner('src/d.test.ts', repo)).toMatchObject({ runner: 'vitest', config: 'vitest.config.ts', why: 'nearest runner config is vitest.config.ts' })
  })

  it('reads a jest or mocha key in package.json as a config', () => {
    const repo = repoOf({ 'package.json': pkg({ jest: { testEnvironment: 'node' } }), 'a.test.js': '' })
    expect(detectRunner('a.test.js', repo)).toMatchObject({ runner: 'jest', cwd: '' })
    expect(detectRunner('a.test.js', repoOf({ 'package.json': pkg({ mocha: { spec: 'test' } }), 'a.test.js': '' }))).toMatchObject({ runner: 'mocha' })
  })

  it('without a config, uses the nearest test script, then dependencies', () => {
    const repo = repoOf({
      'package.json': pkg({ devDependencies: { vitest: '2' } }),
      'packages/a/package.json': pkg({ scripts: { test: 'node --import tsx --test' } }),
      'packages/a/test/x.test.ts': '',
      'packages/b/package.json': pkg({ scripts: { test: 'tsc && jest --ci' } }),
      'packages/b/x.test.ts': '',
      'packages/c/package.json': pkg({ devDependencies: { mocha: '11' } }),
      'packages/c/x.test.js': '',
      'packages/d/x.test.ts': '',
      'packages/e/package.json': pkg({ scripts: { test: 'bun test' } }),
      'packages/e/x.test.ts': '',
    })
    expect(detectRunner('packages/a/test/x.test.ts', repo)).toMatchObject({ runner: 'node', cwd: 'packages/a', nodeFlags: ['--import', 'tsx'] })
    expect(detectRunner('packages/b/x.test.ts', repo)).toMatchObject({ runner: 'jest', cwd: 'packages/b' })
    expect(detectRunner('packages/c/x.test.js', repo)).toMatchObject({ runner: 'mocha', why: 'packages/c/package.json depends on mocha' })
    expect(detectRunner('packages/d/x.test.ts', repo)).toMatchObject({ runner: 'vitest', cwd: '', why: 'package.json depends on vitest' })
    expect(detectRunner('packages/e/x.test.ts', repo)).toMatchObject({ runner: 'bun', cwd: 'packages/e' })
  })

  it("keeps jest's ESM flag from the test script", () => {
    const repo = repoOf({ 'package.json': pkg({ scripts: { test: 'NODE_OPTIONS=--experimental-vm-modules jest' } }), 'jest.config.js': '', 'a.test.js': '' })
    expect(detectRunner('a.test.js', repo)).toMatchObject({ runner: 'jest', nodeOptions: ['--experimental-vm-modules'] })
  })

  it('trusts a node:test or bun:test import over a config', () => {
    const repo = repoOf({ 'vitest.config.ts': '', 'scripts/a.test.mjs': "import { test } from 'node:test'\n", 'b.test.ts': "import { expect, test } from 'bun:test'" })
    expect(detectRunner('scripts/a.test.mjs', repo)).toMatchObject({ runner: 'node', why: 'it imports node:test' })
    expect(detectRunner('b.test.ts', repo)).toMatchObject({ runner: 'bun' })
  })

  it('falls back to the one runner the repository depends on, else says why not', () => {
    expect(detectRunner('src/a.test.ts', repoOf({ 'tools/package.json': pkg({ devDependencies: { jest: '30' } }), 'src/a.test.ts': '' }))).toMatchObject({ runner: 'jest' })
    const both = repoOf({ 'a/package.json': pkg({ devDependencies: { jest: '30' } }), 'b/package.json': pkg({ devDependencies: { vitest: '2' } }), 'src/a.test.ts': '' })
    expect(detectRunner('src/a.test.ts', both)).toEqual({ runner: null, reason: expect.stringContaining('which of jest, vitest runs it') })
    expect(detectRunner('a.test.js', repoOf({ 'a.test.js': '' }))).toEqual({ runner: null, reason: expect.stringContaining('add a revert.runners entry') })
  })

  it('lets a revert.runners entry override detection', () => {
    const cfg = mergeConfig({
      revert: {
        runners: [
          { match: '^packages/api/', command: 'pnpm exec mocha {files} --reporter mocha-junit-reporter --reporter-options mochaFile={report}', format: 'junit' },
          { match: '^\\.github/scripts/', runner: 'vitest', config: 'vitest.scripts.config.ts' },
          { match: '^tools/', runner: 'jest' },
        ],
      },
    })
    const repo = repoOf({ 'vitest.config.ts': '', 'tools/package.json': '{}', 'packages/api/a.test.js': '', '.github/scripts/__tests__/x.test.mjs': '', 'tools/x.test.js': '' })
    expect(detectRunner('packages/api/a.test.js', repo, cfg)).toMatchObject({ runner: 'command', cwd: '', command: expect.stringContaining('{files}') })
    expect(detectRunner('.github/scripts/__tests__/x.test.mjs', repo, cfg)).toMatchObject({ runner: 'vitest', config: 'vitest.scripts.config.ts', cwd: '' })
    expect(detectRunner('tools/x.test.js', repo, cfg)).toMatchObject({ runner: 'jest', cwd: 'tools' })
  })

  it('routes the sample monorepo through its runners entries', () => {
    const pp = mergeConfig(JSON.parse(fixture('../review-config.json')))
    const repo = repoOf({ 'vitest.config.ts': '', 'apps/web/vite.config.ts': '', 'apps/web/tests/lib/x.test.ts': '', '.github/scripts/__tests__/stack.test.mjs': '' })
    expect(detectRunner('.github/scripts/__tests__/stack.test.mjs', repo, pp)).toMatchObject({ runner: 'vitest', config: 'vitest.scripts.config.ts' })
    expect(detectRunner('apps/web/tests/lib/x.test.ts', repo, pp)).toMatchObject({ runner: 'vitest', config: 'vitest.config.ts' })
    expect(detectRunner('packages/legacy/test/x.spec.js', repo, pp)).toMatchObject({ runner: 'command' })
  })
})

describe('vitestConfigFor', () => {
  it('finds the nearest vitest config, then vite config, else none', () => {
    const files = new Set(['packages/api/vitest.config.mts', 'vite.config.ts'])
    const exists = (p: string) => files.has(p)
    expect(vitestConfigFor('packages/api/src/a.test.ts', exists)).toBe('packages/api/vitest.config.mts')
    expect(vitestConfigFor('packages/web/src/a.test.ts', exists)).toBe('vite.config.ts')
    expect(vitestConfigFor('src/a.test.ts', () => false)).toBeNull()
  })
})

describe('isRunnableTest', () => {
  it('runs test files, never helpers, fixtures or e2e flows', () => {
    expect(isRunnableTest('libs/core/tests/utils/dates.test.ts', 'vitest')).toBe(true)
    expect(isRunnableTest('tests/integration/test-fixtures/note.ts', 'vitest')).toBe(false)
    expect(isRunnableTest('e2e/specs/notes/create.spec.ts', 'jest')).toBe(false)
    expect(isRunnableTest('tests/test_notes.py', 'node')).toBe(false)
  })

  it("follows each runner's own naming", () => {
    expect(isRunnableTest('src/__tests__/a.ts', 'jest')).toBe(true)
    expect(isRunnableTest('src/__tests__/a.ts', 'vitest')).toBe(false)
    expect(isRunnableTest('lib/parse_test.mjs', 'node')).toBe(true)
    // Plain files under test/, as mocha and node:test lay them out: only if they call tests.
    expect(isRunnableTest('test/parse.js', 'mocha', "describe('parse', () => {\n  it('reads', () => {})\n})")).toBe(true)
    expect(isRunnableTest('test/helpers.js', 'mocha', 'export const seed = () => {}')).toBe(false)
  })
})

describe('test scripts', () => {
  it('names the first runner a script calls', () => {
    expect(runnerInScript('vitest run')).toEqual({ runner: 'vitest' })
    expect(runnerInScript('tsc -b && jest --coverage && vitest')).toEqual({ runner: 'jest' })
    expect(runnerInScript('NODE_ENV=test mocha')).toEqual({ runner: 'mocha' })
    expect(runnerInScript('bun test')).toEqual({ runner: 'bun' })
    expect(runnerInScript('node --test')).toEqual({ runner: 'node', nodeFlags: [] })
    expect(runnerInScript('eslint .')).toBeUndefined()
  })

  it('keeps the flags node loads code with', () => {
    expect(nodeFlags('node --import tsx --experimental-test-coverage --test test/')).toEqual(['--import', 'tsx', '--experimental-test-coverage'])
    expect(nodeFlags('node --env-file=.env.test -r ts-node/register --test')).toEqual(['--env-file=.env.test', '-r', 'ts-node/register'])
  })
})

describe('invocation', () => {
  const exec = (bin: string): [string, string[]] => ['pnpm', ['exec', bin]]
  const base = { wt: '/wt', exec, slug: 'head-1' }

  it('asks each runner for a machine-readable report', () => {
    const jest = invocation({ runner: 'jest', config: 'api/jest.config.js', cwd: 'api', files: ['api/a.test.ts'] }, base)
    expect(jest).toMatchObject({ cmd: 'pnpm', cwd: '/wt/api', format: 'jest-json' })
    expect(jest.args).toEqual(['exec', 'jest', '--ci', '--no-watchman', '--json', '--testLocationInResults', '--outputFile=/wt/.review-head-1.json', '--config', '/wt/api/jest.config.js', '--runTestsByPath', '/wt/api/a.test.ts'])

    const node = invocation({ runner: 'node', cwd: '', nodeFlags: ['--import', 'tsx'], files: ['test/a.test.ts'] }, base)
    expect(node.cmd).toBe('node')
    expect(node.args).toEqual(['--import', 'tsx', '--test', '--test-reporter=/wt/.review-node-reporter.mjs', '--test-reporter-destination=/wt/.review-head-1.jsonl', '/wt/test/a.test.ts'])
    expect(Object.keys(node.setup)).toEqual(['/wt/.review-node-reporter.mjs'])

    const vitest = invocation({ runner: 'vitest', config: 'pkg/vitest.config.ts', cwd: 'pkg', files: ['pkg/a.test.ts'] }, base)
    expect(vitest).toMatchObject({ cwd: '/wt/pkg', format: 'jest-json' })
    expect(vitest.setup['/wt/pkg/.review-wrapper-head-1.mts']).toContain("import base from './vitest.config.ts'")

    expect(invocation({ runner: 'mocha', cwd: '', files: ['test/a.js'] }, base).args).toEqual(['exec', 'mocha', '--reporter', 'xunit', '--reporter-option', 'output=/wt/.review-head-1.xml', '/wt/test/a.js'])
    expect(invocation({ runner: 'bun', cwd: '', files: ['a.test.ts'] }, base)).toMatchObject({ cmd: 'bun', format: 'junit' })
  })

  it('fills a JUnit command with quoted files and the report path', () => {
    const inv = invocation({ runner: 'command', cwd: '', command: 'pnpm exec mocha {files} --reporter-options mochaFile={report}', files: ["it's.test.js", 'b.test.js'] }, base)
    expect(inv).toMatchObject({ shell: true, format: 'junit', args: [] })
    expect(inv.cmd).toBe(`pnpm exec mocha '/wt/it'\\''s.test.js' /wt/b.test.js --reporter-options mochaFile=/wt/.review-head-1.xml`)
  })
})

describe('result parsers, on recorded reports', () => {
  const expected = [
    ['sum adds', 'passed'],
    ['sum fails', 'failed'],
    ['sum nested crashes', 'failed'],
    ['sum skipped', expect.stringMatching(/skipped|pending/)],
    ['sum later', expect.stringMatching(/skipped|pending|todo/)],
  ]

  it('reads vitest JSON', () => {
    const [broken, sum] = parseJestJson(fixture('vitest.json'), ctx(['broken.test.mjs', 'sum.test.mjs']))
    expect(broken).toMatchObject({ file: 'broken.test.mjs', cases: [], loadError: expect.stringContaining('Failed to load url ./missing.mjs') })
    expect(brief(sum.cases).map(([n, s]) => [n, s])).toEqual(expected)
    expect(brief(sum.cases)[2]).toEqual(['sum nested crashes', 'failed', 12, 'TypeError: sum.nope is not a function'])
    expect(sum.cases[0]).toMatchObject({ file: 'sum.test.mjs', title: 'adds', line: 5 })
  })

  it('reads jest JSON, with locations and load errors', () => {
    const [broken, sum] = parseJestJson(fixture('jest.json'), ctx(['broken.test.js', 'sum.test.js']))
    expect(broken.loadError?.split('\n')[0]).toBe("Cannot find module './missing' from 'broken.test.js'")
    expect(brief(sum.cases).map(([n, s]) => [n, s])).toEqual(expected)
    expect(brief(sum.cases)[1]).toEqual(['sum fails', 'failed', 7, 'Error: expect(received).toBe(expected) // Object.is equality'])
    expect(sum.cases.map((c) => c.line)).toEqual([4, 7, 11, 15, 16])
  })

  it('reads the node:test reporter, nesting names and only counting leaves', () => {
    const [a, b] = parseNodeEvents(fixture('node-test.jsonl'), ctx(['a.test.mjs', 'b.test.mjs']))
    expect(brief(a.cases)).toEqual([
      ['suite > passes', 'passed', 4, undefined],
      ['suite > fails', 'failed', 5, '1 == 2'],
      ['suite > inner > deep', 'passed', 6, undefined],
      ['suite > skipped', 'skipped', 7, undefined],
      ['suite > todo one', 'todo', 8, undefined],
      ['top', 'failed', 10, 'undefinedFn is not defined'],
      ['parent > child', 'passed', 11, undefined],
    ])
    expect(a.cases[2].title).toBe('deep')
    expect(b).toEqual({ file: 'b.test.mjs', cases: [], loadError: expect.stringMatching(/^Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module/) })
  })

  it("reads mocha's xunit report", () => {
    const [sum] = parseJunit(fixture('mocha-xunit.xml'), ctx(['sum.test.js'], { 'sum.test.js': fixture('mocha-sum.test.js') }))
    expect(brief(sum.cases)).toEqual([
      ['sum adds', 'passed', 4, undefined],
      ['sum fails', 'failed', 7, '2 == 3'],
      ['sum skipped', 'skipped', 15, undefined],
      ['sum later', 'skipped', 16, undefined],
      ['sum nested crashes', 'failed', 11, 'sum.nope is not a function'],
    ])
  })

  it("reads bun's JUnit report, with its own lines and relative paths", () => {
    const [sum] = parseJunit(fixture('bun-junit.xml'), ctx(['sum.test.js']))
    expect(brief(sum.cases)).toEqual([
      ['sum adds', 'passed', 5, undefined],
      ['sum fails', 'failed', 8, 'expect(received).toBe(expected)'],
      ['nested > sum crashes', 'failed', 12, "sum.nope is not a function. (In 'sum.nope()', 'sum.nope' is undefined)"],
      ['sum skipped', 'skipped', 16, undefined],
      ['sum later', 'skipped', 17, undefined],
    ])
  })

  it('places JUnit cases without lines by their title in the file (mocha-junit-reporter)', () => {
    const [sum] = parseJunit(fixture('mocha-junit-reporter.xml'), ctx(['sum.test.js'], { 'sum.test.js': fixture('mocha-sum.test.js') }))
    expect(sum.cases.map((c) => [c.name, c.title, c.line])).toEqual([
      ['sum adds', 'adds', 4],
      ['sum fails', 'fails', 7],
      ['sum nested crashes', 'crashes', 11],
    ])
  })

  it('attributes JUnit cases with no file to the file whose text has the title', () => {
    const xml = '<testsuite><testcase name="reads a date" classname="dates"/><testcase name="rounds &amp; clamps" classname="money"><failure><![CDATA[expected 2 to equal 3]]></failure></testcase></testsuite>'
    const sources = { 'a.test.js': "describe('dates', () => {\n  it('reads a date', () => {})\n})", 'b.test.js': "\n\nit('rounds & clamps', () => {})" }
    const results = parseJunit(xml, ctx(['a.test.js', 'b.test.js'], sources))
    expect(results.map((r) => [r.file, brief(r.cases)])).toEqual([
      ['a.test.js', [['dates reads a date', 'passed', 2, undefined]]],
      ['b.test.js', [['money rounds & clamps', 'failed', 3, 'expected 2 to equal 3']]],
    ])
  })
})

describe('parseXml / locateTitle', () => {
  it('reads attributes, entities, CDATA and nesting, and skips comments', () => {
    const doc = parseXml(`<?xml version="1.0"?>\n<!-- c --><a x='1 &lt; 2' y="&#65;&#x42;"><b>t&amp;u</b><c/><![CDATA[<raw>]]></a>`)
    expect(doc.name).toBe('a')
    expect(doc.attrs).toEqual({ x: '1 < 2', y: 'AB' })
    expect(doc.children.map((c) => [c.name, c.text])).toEqual([['b', 't&u'], ['c', '']])
    expect(doc.text).toBe('<raw>')
  })

  it('finds the nth definition of a title, trying shorter suffixes of a full name', () => {
    const src = "describe('cart', () => {\n  it('adds', () => {})\n  it(\"adds\", () => {})\n})"
    expect(locateTitle(src, ['cart adds'])).toEqual({ line: 2, title: 'adds' })
    expect(locateTitle(src, ['adds'], 1)).toEqual({ line: 3, title: 'adds' })
    expect(locateTitle(src, ['missing case'])).toBeUndefined()
  })
})

it('has no runner entries by default', () => {
  expect(DEFAULT_CONFIG.revert.runners).toEqual([])
})

describe('withBunFailures', () => {
  // bun 1.3.10's console output for one file: an assertion failure, a pass, and a throw.
  const output = [
    'bun test v1.3.10 (30e609e0)',
    '',
    'test/price.test.mjs:',
    '5 |     expect(price.total(0.1, 0.2)).toBe(0.3)',
    '                                      ^',
    'error: expect(received).toBe(expected)',
    '',
    'Expected: 0.3',
    'Received: 0.30000000000000004',
    '',
    '      at <anonymous> (/ROOT/test/price.test.mjs:5:35)',
    '\u001b[31m(fail)\u001b[0m price > rounds to cents [0.40ms]',
    '(pass) price > adds',
    '5 |     expect(price.discount(10)).toBe(9)',
    '                     ^',
    "TypeError: price.discount is not a function. (In 'price.discount(10)', 'price.discount' is undefined)",
    '      at <anonymous> (/ROOT/test/price.test.mjs:5:18)',
    '(fail) price > discounts',
    '',
    ' 1 pass',
    ' 2 fail',
  ].join('\n')
  const failed = (name: string, failure?: string) => ({ file: 'test/price.test.mjs', name, title: name, status: 'failed' as const, failure })

  it("takes each empty failure's message from the error line above its (fail) line", () => {
    const [result] = withBunFailures([{ file: 'test/price.test.mjs', cases: [
      failed('price rounds to cents'), { file: 'test/price.test.mjs', name: 'price adds', title: 'adds', status: 'passed' }, failed('price discounts'),
    ] }], output)
    expect(result.cases.map((c) => c.failure)).toEqual([
      'error: expect(received).toBe(expected)',
      undefined,
      "TypeError: price.discount is not a function. (In 'price.discount(10)', 'price.discount' is undefined)",
    ])
  })

  it("keeps a message the report gave, and leaves a case the output doesn't name alone", () => {
    const [result] = withBunFailures([{ file: 'test/price.test.mjs', cases: [failed('price discounts', 'from the report'), failed('price other')] }], output)
    expect(result.cases.map((c) => c.failure)).toEqual(['from the report', undefined])
  })
})
