// Test runner adapters for the revert check (`revert-check.ts`). Pure: no git
// and no spawning, so detection and every result parser are unit-tested with
// recorded reporter output (tests/unit/review/runners.test.ts).
//
// The revert check needs four things from a runner, for each case in the
// changed test files: its name, its status, its failure message, and its line
// in the file (which cases the PR added or edited). An adapter says how to tell
// a file is the runner's, how to run a list of files with a machine-readable
// reporter, and how to read that report into the shared case shape below. The
// worktree, the revert and the verdicts stay in revert-check.ts.

import { posix } from 'node:path'
import { DEFAULT_CONFIG, RUNNER_NAMES, type ReviewConfig, type RunnerName } from './config'

export type CaseStatus = 'passed' | 'failed' | 'skipped' | 'pending' | 'todo'
export interface CaseResult { file: string; name: string; title: string; status: CaseStatus; line?: number; failure?: string }
export interface FileResult { file: string; loadError?: string; cases: CaseResult[] }

/** What runs a test file: a built-in runner, or a `revert.runners` command that writes JUnit XML. */
export interface Assignment {
  runner: RunnerName | 'command'
  /** Runner config file, repo-relative, passed with `--config`. */
  config?: string
  /** Directory the runner runs from, repo-relative ('' is the root). */
  cwd: string
  /** For `command`: the shell command, with `{files}` and `{report}`. */
  command?: string
  /** For `node`: flags from the package's test script, such as `--import tsx`. */
  nodeFlags?: string[]
  /** For `jest`: NODE_OPTIONS its test script runs it with (`--experimental-vm-modules` for ESM). */
  nodeOptions?: string[]
  /** How it was chosen, for the report. */
  why: string
}

/** The repository at the PR head, as detection reads it. */
export interface RepoView {
  files: Iterable<string>
  /** A file's text at the head, or undefined when it doesn't exist. */
  read: (path: string) => string | undefined
}

/** How the report names a runner. */
export const RUNNER_LABEL: Record<Assignment['runner'], string> = {
  vitest: 'vitest', jest: 'jest', node: 'node:test', mocha: 'mocha', bun: 'bun test', command: 'JUnit command',
}

// ── which files a runner runs ─────────────────────────────────────────────────

export const SPEC_NAME = /\.(test|spec)\.[cm]?[jt]sx?$/
export const JS_FILE = /\.[cm]?[jt]sx?$/
export const E2E = /(^|\/)e2e\//
// node --test's own default names, besides *.test.js: test.js, test-x.js, x-test.js, x_test.js.
const NODE_TEST_NAME = /(^|\/)(test|test-[^/]+|[^/]+[-_]test)\.[cm]?[jt]s$/
// A file under test/ with test calls in it: mocha's and node's default layout.
const CALLS_TESTS = /^\s*(describe|it|test|suite)(\.\w+)?\s*\(/m

/**
 * Is this a test file the runner runs (not a helper, fixture or e2e flow)?
 * vitest, jest and bun go by name, as their default `include` does. node:test
 * and mocha projects often keep plain `test/foo.js` files, so for them a JS
 * file that calls `describe(`/`it(`/`test(` counts too.
 */
export function isRunnableTest(path: string, runner: Assignment['runner'], text = ''): boolean {
  if (E2E.test(path) || !JS_FILE.test(path)) return false
  if (SPEC_NAME.test(path)) return true
  if (runner === 'jest' && /(^|\/)__tests__\//.test(path)) return true
  if (runner === 'node' && NODE_TEST_NAME.test(path)) return true
  if (runner === 'node' || runner === 'mocha' || runner === 'command') return CALLS_TESTS.test(text)
  return false
}

// ── detection ─────────────────────────────────────────────────────────────────

const CONFIGS: { runner: RunnerName; re: RegExp }[] = [
  { runner: 'vitest', re: /^vitest(\.[\w-]+)?\.(config|workspace)\.[cm]?[jt]s$/ },
  { runner: 'vitest', re: /^vite(\.[\w-]+)?\.config\.[cm]?[jt]s$/ },
  { runner: 'jest', re: /^jest(\.[\w-]+)?\.config\.([cm]?[jt]s|json)$/ },
  { runner: 'mocha', re: /^\.mocharc\.(js|cjs|mjs|json|jsonc|ya?ml)$/ },
]

const IMPORTS: { runner: RunnerName; re: RegExp }[] = [
  { runner: 'node', re: /(from\s+|require\(\s*|import\(\s*)['"]node:test['"]/ },
  { runner: 'bun', re: /(from\s+|require\(\s*|import\(\s*)['"]bun:test['"]/ },
]

/** The runner a package.json `test` script calls, if any: the first one named in it. */
export function runnerInScript(script: string): { runner: RunnerName; nodeFlags?: string[] } | undefined {
  const hits: { at: number; runner: RunnerName }[] = []
  const find = (runner: RunnerName, re: RegExp) => {
    const m = re.exec(script)
    if (m) hits.push({ at: m.index, runner })
  }
  find('vitest', /\bvitest\b/)
  find('jest', /\bjest\b/)
  find('mocha', /\bmocha\b/)
  find('bun', /\bbun\s+test\b/)
  find('node', /\bnode\b[^&|;]*\s--test\b/)
  const first = hits.sort((a, b) => a.at - b.at)[0]
  if (!first) return undefined
  return first.runner === 'node' ? { runner: 'node', nodeFlags: nodeFlags(script) } : { runner: first.runner }
}

/**
 * Flags the project's `node --test` command loads code with: `--import tsx`,
 * `--require`, `--loader`, `--experimental-*`, `--env-file`. The revert check
 * passes them on, so a TypeScript suite runs as the project runs it.
 */
export function nodeFlags(script: string): string[] {
  const m = /\bnode\b([^&|;]*?)\s--test\b/.exec(script)
  if (!m) return []
  const words = m[1].trim().split(/\s+/).filter(Boolean)
  const out: string[] = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    if (/^(--import|--require|-r|--loader|--experimental-loader)$/.test(w) && words[i + 1]) out.push(w, words[++i])
    else if (/^(--import|--require|--loader|--experimental-loader|--env-file)=/.test(w) || /^--experimental-[\w-]+$/.test(w) || /^--no-warnings/.test(w)) out.push(w)
  }
  return out.map((w) => w.replace(/^(['"])(.*)\1$/, '$2'))
}

function packageJson(repo: RepoView, dir: string): Record<string, any> | undefined {
  const text = repo.read(dir ? `${dir}/package.json` : 'package.json')
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const depsOf = (pkg: Record<string, any>) => ({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies })
const RUNNER_DEPS: { runner: RunnerName; dep: string }[] = [
  { runner: 'vitest', dep: 'vitest' },
  { runner: 'jest', dep: 'jest' },
  { runner: 'mocha', dep: 'mocha' },
]

/** Directories from the file's own up to the root ('' is the root). */
const ancestors = (path: string) => {
  const parts = path.split('/').slice(0, -1)
  return Array.from({ length: parts.length + 1 }, (_, i) => parts.slice(0, parts.length - i).join('/'))
}
const inDir = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)

const indexes = new WeakMap<RepoView, Map<string, string[]>>()
function byDir(repo: RepoView): Map<string, string[]> {
  let m = indexes.get(repo)
  if (!m) {
    m = new Map()
    for (const f of repo.files) {
      const i = f.lastIndexOf('/')
      const dir = i < 0 ? '' : f.slice(0, i)
      m.set(dir, [...(m.get(dir) ?? []), f.slice(i + 1)])
    }
    indexes.set(repo, m)
  }
  return m
}

/**
 * Which runner runs a changed test file, or why none can. In order:
 *   1. a `revert.runners` entry whose `match` matches the path;
 *   2. an import of `node:test` or `bun:test`, which only that runner runs;
 *   3. the nearest runner config above the file: vitest's or vite's, jest's
 *      (or a `jest` key in package.json), mocha's (or a `mocha` key);
 *   4. the nearest package.json whose `test` script names a runner;
 *   5. the nearest package.json that depends on vitest, jest or mocha;
 *   6. the one runner any package.json in the repository depends on.
 */
export function detectRunner(path: string, repo: RepoView, cfg: ReviewConfig = DEFAULT_CONFIG): Assignment | { runner: null; reason: string } {
  const found = detect(path, repo, cfg)
  if (found.runner !== 'jest') return found
  // An ESM jest project runs jest with --experimental-vm-modules, from its test script.
  const script = ancestors(path).map((d) => packageJson(repo, d)?.scripts?.test).find((x) => typeof x === 'string') ?? ''
  return /--experimental-vm-modules\b/.test(script) ? { ...found, nodeOptions: ['--experimental-vm-modules'] } : found
}

function detect(path: string, repo: RepoView, cfg: ReviewConfig): Assignment | { runner: null; reason: string } {
  const dirs = ancestors(path)
  const exists = (p: string) => (byDir(repo).get(posix.dirname(p) === '.' ? '' : posix.dirname(p)) ?? []).includes(posix.basename(p))
  const nearestPackage = (from = path) => ancestors(from).find((d) => exists(inDir(d, 'package.json'))) ?? ''
  const configDir = (config: string) => (posix.dirname(config) === '.' ? '' : posix.dirname(config))

  const entry = cfg.revert.runners.find((r) => new RegExp(r.match).test(path))
  if (entry) {
    const why = `revert.runners entry ${JSON.stringify(entry.match)}`
    if (entry.command) return { runner: 'command', command: entry.command, cwd: '', why }
    if (!isRunnerName(entry.runner)) return { runner: null, reason: `${why} names no runner or command` }
    const runner = entry.runner
    if (entry.config) return { runner, config: entry.config, cwd: configDir(entry.config), why }
    return { ...defaults(runner), why }
  }

  /** A runner chosen without a config file: its own config lookup, else the nearest package. */
  function defaults(runner: RunnerName): Omit<Assignment, 'why'> {
    if (runner === 'vitest') {
      const config = vitestConfigFor(path, exists)
      return config ? { runner, config, cwd: configDir(config) } : { runner, cwd: nearestPackage() }
    }
    const cwd = nearestPackage()
    if (runner === 'node') return { runner, cwd, nodeFlags: nodeFlags(packageJson(repo, cwd)?.scripts?.test ?? '') }
    return { runner, cwd }
  }

  const text = repo.read(path) ?? ''
  for (const { runner, re } of IMPORTS) if (re.test(text)) return { ...defaults(runner), why: `it imports ${runner}:test` }

  for (const dir of dirs) {
    const names = byDir(repo).get(dir) ?? []
    for (const { runner, re } of CONFIGS) {
      const name = names.find((n) => re.test(n))
      if (!name) continue
      if (runner === 'vitest') return { ...defaults('vitest'), why: `nearest runner config is ${inDir(dir, name)}` }
      return { runner, config: inDir(dir, name), cwd: dir, why: `nearest runner config is ${inDir(dir, name)}` }
    }
    const pkg = names.includes('package.json') ? packageJson(repo, dir) : undefined
    if (pkg?.jest) return { runner: 'jest', cwd: dir, why: `${inDir(dir, 'package.json')} has a jest config` }
    if (pkg?.mocha) return { runner: 'mocha', cwd: dir, why: `${inDir(dir, 'package.json')} has a mocha config` }
  }

  for (const dir of dirs) {
    const script = packageJson(repo, dir)?.scripts?.test
    const hit = typeof script === 'string' ? runnerInScript(script) : undefined
    if (hit) {
      const why = `${inDir(dir, 'package.json')} test script runs ${RUNNER_LABEL[hit.runner]}`
      if (hit.runner === 'vitest') return { ...defaults('vitest'), why }
      return { runner: hit.runner, cwd: dir, ...(hit.nodeFlags ? { nodeFlags: hit.nodeFlags } : {}), why }
    }
  }

  for (const dir of dirs) {
    const pkg = packageJson(repo, dir)
    const dep = pkg && RUNNER_DEPS.find(({ dep }) => dep in depsOf(pkg))
    if (dep) return { ...defaults(dep.runner), why: `${inDir(dir, 'package.json')} depends on ${dep.dep}` }
  }

  const used = new Set<RunnerName>()
  for (const f of repo.files) {
    if (!/(^|\/)package\.json$/.test(f) || f.includes('node_modules/')) continue
    const pkg = packageJson(repo, configDir(f))
    for (const { runner, dep } of RUNNER_DEPS) if (pkg && dep in depsOf(pkg)) used.add(runner)
  }
  if (used.size === 1) {
    const [runner] = used
    return { ...defaults(runner), why: `the repository depends only on ${runner}` }
  }
  return {
    runner: null,
    reason: used.size
      ? `no runner config, test script or dependency near it says which of ${[...used].join(', ')} runs it (add a revert.runners entry)`
      : 'no runner config, test script or dependency says which runner runs it (add a revert.runners entry)',
  }
}

const VITEST_CONFIG = /^vitest(\.[\w-]+)?\.config\.[cm]?[jt]s$/
const VITE_CONFIG = /^vite(\.[\w-]+)?\.config\.[cm]?[jt]s$/

/**
 * Which vitest config a test belongs to, relative to the repo root: the
 * nearest `vitest.config.*` walking up from the test file, then the nearest
 * `vite.config.*`. `null` when there is none: vitest's own defaults apply.
 * `exists` checks a repo-relative path.
 */
export function vitestConfigFor(path: string, exists: (p: string) => boolean): string | null {
  const names = (re: RegExp) =>
    ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map((ext) => `${re === VITEST_CONFIG ? 'vitest' : 'vite'}.config.${ext}`)
  for (const re of [VITEST_CONFIG, VITE_CONFIG]) {
    for (const dir of ancestors(path)) {
      for (const n of names(re)) if (exists(inDir(dir, n))) return inDir(dir, n)
    }
  }
  return null
}

// ── running ───────────────────────────────────────────────────────────────────

/** Files that run together: same runner, config, directory and command. */
export interface Group extends Omit<Assignment, 'why'> { files: string[] }

export function groupKey(a: Omit<Assignment, 'why'>): string {
  return JSON.stringify([a.runner, a.config ?? '', a.cwd, a.command ?? '', a.nodeFlags ?? [], a.nodeOptions ?? []])
}

export interface Invocation {
  cmd: string
  args: string[]
  /** Absolute directory to run in. */
  cwd: string
  /** Run `cmd` through the shell (a `revert.runners` command). */
  shell?: boolean
  /** Absolute path of the report the runner writes. */
  report: string
  format: 'jest-json' | 'node-events' | 'junit'
  /** Files to write first: absolute path → content. */
  setup: Record<string, string>
  /** Added to NODE_OPTIONS for this run. */
  nodeOptions?: string[]
}

export interface InvokeContext {
  /** Absolute worktree root. */
  wt: string
  /** How to run a package's binary with the repo's package manager. */
  exec: (bin: string) => [string, string[]]
  /** A short unique name for this group and pass, for temp files. */
  slug: string
}

/** The node:test reporter: one JSON line per finished test and per stderr line. */
export const NODE_REPORTER = `export default async function* reviewkitReporter(source) {
  for await (const { type, data } of source) {
    if (type === 'test:pass' || type === 'test:fail') {
      const error = data.details?.error
      yield JSON.stringify({
        event: type === 'test:pass' ? 'pass' : 'fail', file: data.file, line: data.line, name: data.name, nesting: data.nesting,
        suite: data.details?.type === 'suite', skip: Boolean(data.skip), todo: Boolean(data.todo),
        error: error ? String(error.cause?.message ?? error.message ?? error) : undefined,
      }) + '\\n'
    } else if (type === 'test:stderr' && data.file) {
      yield JSON.stringify({ event: 'stderr', file: data.file, message: String(data.message) }) + '\\n'
    }
  }
}
`

/** Shell-quote one word. */
const quote = (s: string) => (/^[\w./@:=+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

/** How to run a group of files with its runner, writing a report the parsers read. */
export function invocation(g: Group, ctx: InvokeContext): Invocation {
  const abs = (p: string) => posix.join(ctx.wt, p)
  const cwd = abs(g.cwd)
  const files = g.files.map(abs)
  const out = (ext: string) => abs(`.review-${ctx.slug}.${ext}`)
  const withExec = (bin: string, args: string[]) => {
    const [cmd, pre] = ctx.exec(bin)
    return { cmd, args: [...pre, ...args] }
  }
  switch (g.runner) {
    case 'vitest': {
      // includeTaskLocation has no CLI flag in vitest 2: wrap the real config,
      // next to it so its relative paths still resolve. Run from the config's
      // own directory, as the project runs it; absolute file filters match
      // wherever its root is.
      const dir = g.config ? abs(posix.dirname(g.config)) : cwd
      const wrapper = posix.join(dir, `.review-wrapper-${ctx.slug}.mts`)
      const report = out('json')
      const setup = {
        [wrapper]: g.config
          ? `import { mergeConfig } from 'vitest/config'\nimport base from './${posix.basename(g.config)}'\n` +
            `export default mergeConfig(base, { test: { includeTaskLocation: true } })\n`
          : `import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { includeTaskLocation: true } })\n`,
      }
      return { ...withExec('vitest', ['run', '--config', wrapper, '--reporter=json', `--outputFile=${report}`, ...files]), cwd: dir, report, format: 'jest-json', setup }
    }
    case 'jest': {
      const report = out('json')
      const config = g.config ? ['--config', abs(g.config)] : []
      return {
        ...withExec('jest', ['--ci', '--no-watchman', '--json', '--testLocationInResults', `--outputFile=${report}`, ...config, '--runTestsByPath', ...files]),
        cwd, report, format: 'jest-json', setup: {}, ...(g.nodeOptions?.length ? { nodeOptions: g.nodeOptions } : {}),
      }
    }
    case 'node': {
      const report = out('jsonl')
      const reporter = abs('.review-node-reporter.mjs')
      return {
        cmd: 'node',
        args: [...(g.nodeFlags ?? []), '--test', `--test-reporter=${reporter}`, `--test-reporter-destination=${report}`, ...files],
        cwd, report, format: 'node-events', setup: { [reporter]: NODE_REPORTER },
      }
    }
    case 'mocha': {
      // mocha's built-in xunit reporter is JUnit-shaped, and needs no package.
      const report = out('xml')
      const config = g.config ? ['--config', abs(g.config)] : []
      return { ...withExec('mocha', [...config, '--reporter', 'xunit', '--reporter-option', `output=${report}`, ...files]), cwd, report, format: 'junit', setup: {} }
    }
    case 'bun': {
      const report = out('xml')
      return { cmd: 'bun', args: ['test', '--reporter=junit', `--reporter-outfile=${report}`, ...files], cwd, report, format: 'junit', setup: {} }
    }
    case 'command': {
      const report = out('xml')
      const command = (g.command ?? '').replaceAll('{files}', files.map(quote).join(' ')).replaceAll('{report}', quote(report))
      return { cmd: command, args: [], cwd, shell: true, report, format: 'junit', setup: {} }
    }
  }
}

// ── reading results ───────────────────────────────────────────────────────────

export interface ParseContext {
  /** Absolute roots a report may name files under: the worktree, and its real path. */
  roots: string[]
  /** Absolute directory the runner ran in, for relative paths in a report. */
  cwd: string
  /** The repo-relative files the runner was given. */
  files: string[]
  /** A test file's text at the head, to place JUnit cases that carry no line. */
  source: (file: string) => string | undefined
}

const ANSI = /\u001b\[[0-9;]*m/g
const clip = (s: string | undefined) => (s === undefined ? undefined : s.replace(ANSI, '').slice(0, 600))

/** A path from a report, repo-relative. */
function relPath(p: string, ctx: ParseContext): string {
  const full = posix.isAbsolute(p) ? p : posix.join(ctx.cwd, p)
  for (const root of ctx.roots) if (full.startsWith(`${root}/`)) return full.slice(root.length + 1)
  return p
}

export function parseReport(format: Invocation['format'], text: string, ctx: ParseContext): FileResult[] {
  if (format === 'jest-json') return parseJestJson(text, ctx)
  if (format === 'node-events') return parseNodeEvents(text, ctx)
  return parseJunit(text, ctx)
}

/** vitest's and jest's JSON reporter: the same shape (vitest copies jest's). */
export function parseJestJson(text: string, ctx: ParseContext): FileResult[] {
  const json = JSON.parse(text)
  return (json.testResults ?? []).map((tr: any) => {
    const file = relPath(String(tr.name), ctx)
    const cases: CaseResult[] = (tr.assertionResults ?? []).map((a: any) => ({
      file,
      name: a.fullName ?? a.title,
      title: a.title,
      status: a.status === 'disabled' ? 'skipped' : a.status,
      line: a.location?.line ?? undefined,
      failure: clip(a.failureMessages?.join('\n')),
    }))
    // jest prefixes a load failure with "● Test suite failed to run".
    const message = String(tr.message ?? tr.failureMessage ?? '').replace(ANSI, '').replace(/^\s*● Test suite failed to run\s*/, '').trim()
    return { file, cases, loadError: cases.length === 0 && tr.status === 'failed' ? clip(message || 'the file failed to load') : undefined }
  })
}

/**
 * The node:test reporter's lines (NODE_REPORTER). Events arrive with children
 * before their parent, so a case's full name is built as its suites report.
 * Only leaves are cases: a test with subtests is a suite here. A file that
 * fails to load shows as one failed top-level test named after the file; its
 * stderr says why.
 */
export function parseNodeEvents(text: string, ctx: ParseContext): FileResult[] {
  const pending = new Map<string, { nesting: number; cases: CaseResult[] }[]>()
  const stderr = new Map<string, string[]>()
  const loadErrors = new Map<string, string>()
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const e = JSON.parse(line)
    if (!e.file) continue
    const file = relPath(String(e.file), ctx)
    if (e.event === 'stderr') {
      const lines = stderr.get(file) ?? []
      if (lines.length < 200) stderr.set(file, [...lines, String(e.message)])
      continue
    }
    if (e.nesting === 0 && (e.name === e.file || relPath(String(e.name), ctx) === file)) {
      if (e.event === 'fail') loadErrors.set(file, e.error ?? 'the file failed to load')
      continue
    }
    const stack = pending.get(file) ?? []
    pending.set(file, stack)
    let i = stack.length
    while (i > 0 && stack[i - 1].nesting > e.nesting) i--
    const children = stack.splice(i)
    if (children.length || e.suite) {
      stack.push({ nesting: e.nesting, cases: children.flatMap((c) => c.cases).map((c) => ({ ...c, name: `${e.name} > ${c.name}` })) })
      continue
    }
    const status: CaseStatus = e.todo ? 'todo' : e.skip ? 'skipped' : e.event === 'pass' ? 'passed' : 'failed'
    stack.push({ nesting: e.nesting, cases: [{ file, name: e.name, title: e.name, status, line: e.line, failure: status === 'failed' ? clip(e.error) : undefined }] })
  }
  const files = [...new Set([...pending.keys(), ...loadErrors.keys()])]
  return files.map((file) => {
    const cases = (pending.get(file) ?? []).flatMap((c) => c.cases)
    const why = loadErrors.get(file)
    if (!why || cases.length) return { file, cases }
    const out = (stderr.get(file) ?? []).join('').split('\n')
    return { file, cases, loadError: clip(out.find((l) => /^\w*(Error|Exception)\b/.test(l.trim()))?.trim() ?? why) }
  })
}

// ── JUnit XML ─────────────────────────────────────────────────────────────────

export interface XmlNode { name: string; attrs: Record<string, string>; children: XmlNode[]; text: string }

const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (_, e: string) =>
    e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()],
  )

/**
 * A small XML reader, enough for test reports: elements, attributes, text,
 * CDATA and entities. No namespaces or DTDs. Returns the root element.
 */
export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '' }
  const stack = [root]
  let i = 0
  while (i < xml.length) {
    const lt = xml.indexOf('<', i)
    if (lt < 0) break
    if (lt > i) stack[stack.length - 1].text += decode(xml.slice(i, lt))
    if (xml.startsWith('<!--', lt)) i = end(xml.indexOf('-->', lt), 3)
    else if (xml.startsWith('<![CDATA[', lt)) {
      const close = xml.indexOf(']]>', lt)
      stack[stack.length - 1].text += xml.slice(lt + 9, close < 0 ? xml.length : close)
      i = end(close, 3)
    } else if (xml.startsWith('<?', lt)) i = end(xml.indexOf('?>', lt), 2)
    else if (xml.startsWith('<!', lt)) i = end(xml.indexOf('>', lt), 1)
    else if (xml.startsWith('</', lt)) {
      const gt = xml.indexOf('>', lt)
      const name = xml.slice(lt + 2, gt).trim()
      const at = stack.map((n) => n.name).lastIndexOf(name)
      if (at > 0) stack.length = at
      i = end(gt, 1)
    } else {
      const tag = /^<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/.exec(xml.slice(lt))
      if (!tag) throw new Error(`malformed XML at offset ${lt}`)
      const node: XmlNode = { name: tag[1], attrs: {}, children: [], text: '' }
      for (const a of tag[2].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attrs[a[1]] = decode(a[2] ?? a[3])
      stack[stack.length - 1].children.push(node)
      if (!tag[3]) stack.push(node)
      i = lt + tag[0].length
    }
  }
  return root.children.find((n) => n.name !== '#text') ?? root
  function end(at: number, len: number) {
    return at < 0 ? xml.length : at + len
  }
}

/**
 * Where a case is defined in its file, when the report doesn't say: the
 * `occurrence`-th line (from 0) with one of the candidate titles in quotes.
 * JUnit names are often the full title ("suite case"), so shorter word
 * suffixes are tried too. Returns the title that was found with its line.
 */
export function locateTitle(source: string, candidates: string[], occurrence = 0): { line: number; title: string } | undefined {
  const lines = source.split('\n')
  const tries: string[] = []
  for (const c of candidates) {
    const words = c.trim().split(/\s+/)
    for (let i = 0; i < words.length; i++) tries.push(words.slice(i).join(' '))
  }
  for (const t of [...new Set(tries)].filter((t) => t.length >= 2)) {
    const quoted = ['\'', '"', '`'].map((q) => `${q}${t}${q}`)
    const hits = lines.flatMap((l, n) => (quoted.some((q) => l.includes(q)) ? [n + 1] : []))
    if (hits.length) return { line: hits[Math.min(occurrence, hits.length - 1)], title: t }
  }
  return undefined
}

/**
 * JUnit XML, as mocha's xunit reporter, bun, mocha-junit-reporter and most
 * runners write it. A case's file is its `file` attribute or its suite's;
 * without one, the only file run, or the file whose text has its title. A
 * case's line is its `line` attribute; without one, the line of its title.
 */
export function parseJunit(text: string, ctx: ParseContext): FileResult[] {
  const results = new Map<string, CaseResult[]>(ctx.files.map((f) => [f, []]))
  const seen = new Map<string, number>()
  const walk = (node: XmlNode, file?: string) => {
    const here = node.attrs.file ?? node.attrs.filepath ?? file
    if (node.name !== 'testcase') {
      for (const c of node.children) walk(c, here)
      return
    }
    const name = node.attrs.name ?? ''
    const classname = node.attrs.classname ?? ''
    const failed = node.children.find((c) => c.name === 'failure' || c.name === 'error')
    const skipped = node.children.some((c) => c.name === 'skipped')
    const candidates = [name, classname && name.startsWith(`${classname} `) ? name.slice(classname.length + 1) : '', classname].filter(Boolean)
    const fromAttr = here ? relPath(here, ctx) : undefined
    const caseFile =
      (fromAttr && (results.has(fromAttr) ? fromAttr : ctx.files.find((f) => f.endsWith(`/${fromAttr}`)) ?? fromAttr)) ??
      (ctx.files.length === 1 ? ctx.files[0] : ctx.files.find((f) => locateTitle(ctx.source(f) ?? '', [name]) !== undefined)) ??
      ctx.files[0]
    // mocha's xunit puts the suites in classname; mocha-junit-reporter puts the
    // full title in name. Either way the full name reads "suite case".
    const fullName = classname && !name.includes(classname) ? `${classname} ${name}` : name
    const key = `${caseFile}\u0000${name}`
    const n = seen.get(key) ?? 0
    seen.set(key, n + 1)
    const attrLine = Number(node.attrs.line)
    const found = locateTitle(ctx.source(caseFile) ?? '', candidates, n)
    results.set(caseFile, [
      ...(results.get(caseFile) ?? []),
      {
        file: caseFile,
        name: fullName,
        title: found?.title ?? name,
        status: failed ? 'failed' : skipped ? 'skipped' : 'passed',
        line: Number.isFinite(attrLine) && attrLine > 0 ? attrLine : found?.line,
        failure: failed ? clip((failed.attrs.message || failed.text).trim() || failed.text.trim()) : undefined,
      },
    ])
  }
  walk(parseXml(text))
  return [...results].filter(([, cases]) => cases.length).map(([file, cases]) => ({ file, cases }))
}

/**
 * bun's JUnit report, as of bun 1.3, gives a failed case only
 * `<failure type="AssertionError" />`: no message, even when the test threw a
 * TypeError. Without one, isRevertCrash can't tell a missing export from a
 * failed assertion, and every crash would read as detects-change. bun's
 * console output has it: the error line comes before each `(fail) suite > case`
 * line, under a `path/to/file.test.ts:` header. This fills in only the
 * failures the report left empty.
 */
export function withBunFailures(results: FileResult[], output: string): FileResult[] {
  const found: { file?: string; name: string; message: string }[] = []
  let file: string | undefined
  let error: string | undefined
  for (const raw of output.replace(ANSI, '').split('\n')) {
    const line = raw.trimEnd()
    const header = /^(\S.*\.[cm]?[jt]sx?):$/.exec(line)
    const outcome = /^\((pass|fail|skip|todo)\) (.+?)(?:\s+\[[\d.]+m?s\])?$/.exec(line)
    if (header) {
      file = header[1]
      error = undefined
    } else if (outcome) {
      if (outcome[1] === 'fail' && error) found.push({ file, name: outcome[2].split(' > ').join(' '), message: error })
      error = undefined
    } else if (error === undefined && /^(?:[A-Z]\w*Error|error)\b[^:]*:/.test(line)) {
      error = line
    }
  }
  const sameFile = (a: string, b?: string) => b !== undefined && (a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`))
  return results.map((result) => ({
    ...result,
    cases: result.cases.map((c) => {
      if (c.status !== 'failed' || c.failure) return c
      const named = found.filter((f) => f.name === c.name)
      const match = named.find((f) => sameFile(c.file, f.file)) ?? (named.length === 1 ? named[0] : undefined)
      return match ? { ...c, failure: clip(match.message) } : c
    }),
  }))
}

export const isRunnerName = (x: unknown): x is RunnerName => typeof x === 'string' && (RUNNER_NAMES as readonly string[]).includes(x)
