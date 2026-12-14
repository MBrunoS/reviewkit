import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chooseDepth } from '../../../scripts/review/depth'
import { changeSignals } from '../../../scripts/review/routing-signals'
import { declares, mechanicalChanges, mechanicalMarkdown, type MechanicalSummary } from '../../../scripts/review/mechanical'
import { mechanicalSection } from '../../../scripts/review/report'

interface Change { path: string; at?: number; removed: string[]; added: string[] }

/** A `--unified=0` diff: one hunk per change, files in the order they first appear. */
function diffOf(changes: Change[], extra = ''): string {
  const byPath = new Map<string, Change[]>()
  for (const change of changes) byPath.set(change.path, [...(byPath.get(change.path) ?? []), change])
  return [...byPath].map(([path, hunks]) =>
    `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n` +
    hunks.map(({ at = 1, removed, added }) =>
      `@@ -${at},${removed.length} +${at},${added.length} @@\n${[...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)].join('\n')}`).join('\n'),
  ).join('\n') + '\n' + extra
}

/** The routing count before #76: hunks per file, at least one per file. */
const oldPlaces = (diff: string) => diff.split(/^diff --git /m).slice(1)
  .reduce((total, file) => total + Math.max(1, (file.match(/^@@ /gm) ?? []).length), 0)

const files = (n: number, dir = 'src') => Array.from({ length: n }, (_, i) => `${dir}/file${i}.ts`)
/** A rename: its declaration in the first file, a call in each of the others. */
const rename = (paths: string[], from = 'fooBar', to = 'fooBaz'): Change[] =>
  paths.map((path, i) => i
    ? { path, at: 3, removed: [`  const x = ${from}(input)`], added: [`  const x = ${to}(input)`] }
    : { path, at: 3, removed: [`function ${from}(input) {`], added: [`function ${to}(input) {`] })
const pathsOf = (diff: string) => [...diff.matchAll(/^diff --git a\/(\S+) /gm)].map((m) => m[1])

describe('mechanical renames (#76)', () => {
  it('counts one identifier renamed across 20 files as one change, and routes it to Lite naming the rename', () => {
    const diff = diffOf(rename(files(20)))
    const result = mechanicalChanges(diff, pathsOf(diff))
    expect(result.places).toBe(1)
    expect(result.residual).toEqual([])
    expect(result.groups).toEqual([{ substitutions: [{ from: 'fooBar', to: 'fooBaz', count: 20 }], hunks: 20, files: files(20).sort() }])
    expect(oldPlaces(diff)).toBe(20)
    const depth = chooseDepth(changeSignals(result), result.riskPaths, [], undefined, result.groups)
    expect(depth).toEqual({ level: 'lite', reason: 'mechanical rename `fooBar → fooBaz` in 20 places; no other changes', risk: false })
  })

  it('lists an unrelated logic hunk hidden in a rename as not part of it, and counts it', () => {
    const diff = diffOf([...rename(files(20)), { path: 'src/file3.ts', at: 40, removed: ['  if (count > 1) retry()'], added: ['  if (count > 2) retry()'] }])
    const result = mechanicalChanges(diff, pathsOf(diff))
    expect(result.places).toBe(2)
    expect(result.residual).toEqual([{ path: 'src/file3.ts', line: 40 }])
    expect(chooseDepth(changeSignals(result), result.riskPaths, [], undefined, result.groups).reason)
      .toBe('mechanical rename `fooBar → fooBaz` in 20 places; 1 other change region in 1 file, 2 non-trivial lines')
  })

  it('treats a hunk the rename explains only partly as residual', () => {
    const diff = diffOf([...rename(files(5)),
      { path: 'src/extra.ts', at: 7, removed: ['  return fooBar(input) + 1'], added: ['  return fooBaz(input) + 2'] },
      { path: 'src/extra.ts', at: 9, removed: ['  fooBar(a)', '  log()'], added: ['  fooBaz(a)', '  log(a)'] }])
    const result = mechanicalChanges(diff, pathsOf(diff))
    expect(result.groups[0]).toMatchObject({ hunks: 5 })
    expect(result.residual).toEqual([{ path: 'src/extra.ts', line: 7 }, { path: 'src/extra.ts', line: 9 }])
    expect(result.places).toBe(3)
  })

  it('never collapses keywords, literals or numbers', () => {
    const flips = diffOf(files(30).map((path) => ({ path, removed: ['  enabled: true,'], added: ['  enabled: false,'] })))
    const numbers = diffOf(files(30).map((path) => ({ path, removed: ['  retries: 3,'], added: ['  retries: 5,'] })))
    const types = diffOf(files(30).map((path) => ({ path, removed: ['  let total: int = 0'], added: ['  const total: long = 0'] })))
    for (const diff of [flips, numbers, types]) {
      const result = mechanicalChanges(diff, pathsOf(diff))
      expect(result.groups).toEqual([])
      expect(result.places).toBe(oldPlaces(diff))
      expect(chooseDepth(changeSignals(result), result.riskPaths, [], undefined, result.groups).reason).toBe('30 change regions in 30 files, 60 non-trivial lines')
    }
  })

  it('drops an inconsistent map: one name renamed two ways, or two names merged into one', () => {
    const twoWays = diffOf([...rename(files(10)), ...rename(files(10, 'lib'), 'fooBar', 'fooQux')])
    expect(mechanicalChanges(twoWays, pathsOf(twoWays))).toMatchObject({ groups: [], places: 20 })
    const merged = diffOf([...rename(files(10)), ...rename(files(10, 'lib'), 'barFoo', 'fooBaz')])
    expect(mechanicalChanges(merged, pathsOf(merged))).toMatchObject({ groups: [], places: 20 })
  })

  it('needs the new name to be new: pointing uses at a name the base already had is not a rename', () => {
    const diff = diffOf(rename(files(10), 'max', 'min'))
    const result = mechanicalChanges(diff, pathsOf(diff), (name) => name !== 'min')
    expect(result).toMatchObject({ groups: [], places: 10 })
    expect(mechanicalChanges(diff, pathsOf(diff), () => true).places).toBe(1)
  })

  it('needs the old name gone: reading a new field in place of a live one at some uses is not a rename', () => {
    const diff = diffOf(rename(files(8), 'sendPostService', 'sendInvoiceReminder'))
    // 32 uses survive at the head, and the change replaced 8.
    expect(mechanicalChanges(diff, pathsOf(diff), () => true, () => 32)).toMatchObject({ groups: [], places: 8 })
    // A few missed uses are still a rename; the leftovers section lists them.
    expect(mechanicalChanges(diff, pathsOf(diff), () => true, () => 3).places).toBe(1)
    expect(mechanicalChanges(diff, pathsOf(diff), () => true, () => 16).places).toBe(1)
  })

  it('needs the old name declared in the rename: pointing calls at another function is not a rename', () => {
    for (const [from, to] of [['floor', 'ceil'], ['toLowerCase', 'toUpperCase']]) {
      const diff = diffOf(files(6).map((path) => ({ path, removed: [`  return Math.${from}(v * 1.2)`], added: [`  return Math.${to}(v * 1.2)`] })))
      const result = mechanicalChanges(diff, pathsOf(diff))
      expect(result).toMatchObject({ groups: [], places: oldPlaces(diff) })
      expect(chooseDepth(changeSignals(result), result.riskPaths, [], undefined, result.groups)).toMatchObject({ level: 'standard', reason: '6 change regions in 6 files, 12 non-trivial lines' })
    }
    // Callers moved to a function the change adds: the old one is still declared, unchanged.
    const switched = diffOf([...files(5).map((path) => ({ path, removed: ['  const x = oldFn(input)'], added: ['  const x = newFn(input)'] })),
      { path: 'src/new.ts', at: 20, removed: [], added: ['function newFn(input) {', '  return 1', '}'] }])
    expect(mechanicalChanges(switched, pathsOf(switched))).toMatchObject({ groups: [], places: 6 })
  })

  it('collapses a rename whose declaration is in the diff, in each declaration form', () => {
    const forms: [string, string, string][] = [
      ['function', 'function fooBar(input) {', '  const x = fooBar(input)'],
      ['class', 'class FooBar extends Base {', '  const x = new FooBar()'],
      ['const', 'const fooBar = 1', '  total(fooBar)'],
      ['object key', '  fooBar: 1,', '  use(config.fooBar)'],
      ['field', '    this.fooBar = 0', '  use(obj.fooBar)'],
      ['method', '  async fooBar(input: string): Promise<void> {', '  await svc.fooBar(x)'],
      ['go method', 'func (s *Service) fooBar(x int) error {', '  err := s.fooBar(1)'],
      ['python', 'def fooBar(x):', '    y = fooBar(1)'],
    ]
    for (const [form, declaration, use] of forms) {
      const swap = (line: string) => line.replace(/fooBar|FooBar/, (m) => m.replace('Bar', 'Baz'))
      const diff = diffOf([{ path: 'src/def.ts', removed: [declaration], added: [swap(declaration)] },
        ...files(3).map((path) => ({ path, removed: [use], added: [swap(use)] }))])
      expect(mechanicalChanges(diff, pathsOf(diff)).places, form).toBe(1)
    }
  })

  it('recognises declarations conservatively', () => {
    expect(declares('let fooBar = 1', 'fooBar')).toBe(true)
    expect(declares('function* fooBar() {', 'fooBar')).toBe(true)
    expect(declares('  public static fooBar<T>(x: T) {', 'fooBar')).toBe(true)
    expect(declares('  self.fooBar = 2', 'fooBar')).toBe(true)
    for (const line of ['  return Math.floor(v)', '  if (fooBar == 1) x()', '  obj.fooBar = 1', '  fooBar(x)', '  list.map(fooBar => 1)', '  Foo::fooBar', '  if (fooBar(x)) {', '  const y = fooBarBaz']) {
      expect(declares(line, line.includes('floor') ? 'floor' : 'fooBar'), line).toBe(false)
    }
  })

  it('drops an undeclared name from a group, and keeps the rest only if it still has two hunks', () => {
    const both = (path: string) => ({ path, at: 5, removed: ['  fooBar(barQux)'], added: ['  fooBaz(barQuy)'] })
    const declaration = { path: 'src/def.ts', removed: ['function fooBar(input) {'], added: ['function fooBaz(input) {'] }
    const alone = diffOf([declaration, ...files(3).map(both)])
    expect(mechanicalChanges(alone, pathsOf(alone))).toMatchObject({ groups: [], places: 4 })

    const more = diffOf([declaration, ...files(3).map(both), ...rename(files(3, 'lib')).slice(1)])
    const result = mechanicalChanges(more, pathsOf(more))
    expect(result.groups).toEqual([{ substitutions: [{ from: 'fooBar', to: 'fooBaz', count: 3 }], hunks: 3, files: ['lib/file1.ts', 'lib/file2.ts', 'src/def.ts'] }])
    expect(result.residual.map(({ path }) => path)).toEqual(files(3))
    expect(result.places).toBe(4)
  })

  it('catches floor → ceil in a real repository with run start’s new-name check', () => {
    const repo = mkdtempSync(join(tmpdir(), 'reviewkit-mechanical-'))
    try {
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' })
      git('init', '-q')
      const paths = files(6, '.').map((path) => path.slice(2))
      for (const path of paths) writeFileSync(join(repo, path), 'export const scale = (v) =>\n  Math.floor(v * 1.2)\n')
      git('add', '.')
      git('commit', '-qm', 'base')
      for (const path of paths) writeFileSync(join(repo, path), 'export const scale = (v) =>\n  Math.ceil(v * 1.2)\n')
      git('commit', '-qam', 'head')
      const isNew = (name: string) => {
        try {
          git('grep', '-q', '-w', '-F', '-e', name, 'HEAD~1', '--')
          return false
        } catch (error) {
          return (error as { status?: number }).status === 1
        }
      }
      const diff = git('diff', '--find-renames', '--ignore-all-space', '--unified=0', 'HEAD~1', 'HEAD')
      const result = mechanicalChanges(diff, paths, isNew)
      expect(isNew('ceil')).toBe(true)
      expect(result).toMatchObject({ groups: [], places: 6 })
      expect(chooseDepth(changeSignals(result), result.riskPaths, [], undefined, result.groups).level).toBe('standard')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('groups renames that share hunks, and needs two hunks for a group', () => {
    const diff = diffOf([
      ...files(4).map((path) => ({ path, removed: ['import { FooBar, fooBar } from "./x"'], added: ['import { FooBaz, fooBaz } from "./x"'] })),
      ...rename(files(4)),
      { path: 'src/types.ts', removed: ['class FooBar {'], added: ['class FooBaz {'] },
      { path: 'src/one.ts', removed: ['  const y = lonely(1)'], added: ['  const y = single(1)'] },
    ])
    const result = mechanicalChanges(diff, pathsOf(diff))
    expect(result.groups).toHaveLength(1)
    expect(result.groups[0].substitutions).toEqual([{ from: 'fooBar', to: 'fooBaz', count: 8 }, { from: 'FooBar', to: 'FooBaz', count: 5 }])
    expect(result.residual).toEqual([{ path: 'src/one.ts', line: 1 }])
    expect(result.places).toBe(2)
  })

  it('handles swaps, renamed files and files without hunks as before', () => {
    const swap = diffOf([...files(3).map((path) => ({ path, removed: ['  draw(width, height)'], added: ['  draw(height, width)'] })),
      { path: 'src/size.ts', removed: ['  width: number; height: number'], added: ['  height: number; width: number'] }])
    expect(mechanicalChanges(swap, pathsOf(swap)).places).toBe(1)
    const moved = 'diff --git a/src/old.ts b/src/new.ts\nsimilarity index 90%\nrename from src/old.ts\nrename to src/new.ts\n--- a/src/old.ts\n+++ b/src/new.ts\n'
    const binary = 'diff --git a/logo.png b/logo.png\nindex 1..2 100644\nBinary files a/logo.png and b/logo.png differ\n'
    const diff = diffOf(rename(files(3)), moved + '@@ -2 +2 @@\n-  fooBar()\n+  fooBaz()\n' + binary)
    const result = mechanicalChanges(diff, [...files(3), 'src/old.ts', 'src/new.ts', 'logo.png'])
    expect(result.places).toBe(2) // the rename, and the binary file
    expect(result.groups[0].files).toContain('src/new.ts')
    expect(result.riskPaths).toEqual(['logo.png'])
  })

  it('keeps renames that cross a boundary counted as today, and risk-checked', () => {
    const exported = diffOf([{ path: 'src/x.ts', removed: ['export function fooBar(input) {'], added: ['export function fooBaz(input) {'] }, ...rename(files(20))])
    const strings = diffOf([{ path: 'src/routes.ts', removed: ["  router.get('/fooBar', handler)"], added: ["  router.get('/fooBaz', handler)"] }, ...rename(files(20))])
    const json = diffOf([{ path: 'locales/en.json', removed: ['  "fooBar": "Hello",'], added: ['  "fooBaz": "Hello",'] }, ...rename(files(20))])
    const sql = diffOf([...files(20).map((path, i) => ({ path: i ? path : 'db/query.sql', removed: ['  select fooBar from t'], added: ['  select fooBaz from t'] })),
      { path: 'src/def.ts', removed: ['function fooBar() {'], added: ['function fooBaz() {'] }])
    const env = diffOf([...files(20).map((path) => ({ path, removed: ['  const v = read(API_TOKEN)'], added: ['  const v = read(API_SECRET)'] })),
      { path: 'src/config.ts', removed: ['const API_TOKEN = 1'], added: ['const API_SECRET = 1'] }])
    const reasons = [
      'is on an exported or public line', 'is in a string or quoted key', 'is in a data or config file', 'is in a data or config file', 'looks like an env var name',
    ]
    ;[exported, strings, json, sql, env].forEach((diff, i) => {
      const result = mechanicalChanges(diff, pathsOf(diff))
      expect(result.groups).toHaveLength(1)
      expect(result.groups[0].boundary?.reason).toBe(reasons[i])
      expect(result.places).toBe(oldPlaces(diff))
      expect(result.riskPaths).toEqual(pathsOf(diff))
      expect(chooseDepth(changeSignals(result), result.riskPaths, [], undefined, result.groups)).toMatchObject({ level: 'deep', reason: expect.stringMatching(new RegExp(`^${oldPlaces(diff)} change regions in ${oldPlaces(diff)} files, \\d+ non-trivial lines$`)) })
    })
  })

  it('skips risk paths only for files the rename alone touches', () => {
    const mechanicalOnly = diffOf(rename(['src/auth/session.ts', ...files(5)]))
    const result = mechanicalChanges(mechanicalOnly, pathsOf(mechanicalOnly))
    expect(result.riskPaths).toEqual([])
    expect(chooseDepth(changeSignals(result), result.riskPaths, [], undefined, result.groups)).toMatchObject({ level: 'lite', risk: false })

    const residual = diffOf([...rename(['src/auth/session.ts', ...files(5)]), { path: 'src/auth/session.ts', at: 30, removed: ['  if (expired) return'], added: ['  if (!expired) return'] }])
    const withResidual = mechanicalChanges(residual, pathsOf(residual))
    expect(withResidual.riskPaths).toEqual(['src/auth/session.ts'])
    expect(chooseDepth(changeSignals(withResidual), withResidual.riskPaths, [], undefined, withResidual.groups)).toMatchObject({ level: 'deep', reason: expect.stringMatching(/^risk path src\/auth\/session.ts; /), risk: true })

    const boundary = diffOf([{ path: 'src/auth/token.ts', removed: ['export const fooBar = 1'], added: ['export const fooBaz = 1'] }, ...rename(files(5))])
    const crossing = mechanicalChanges(boundary, pathsOf(boundary))
    expect(chooseDepth(changeSignals(crossing), crossing.riskPaths, [], undefined, crossing.groups)).toMatchObject({ level: 'deep', reason: expect.stringMatching(/^risk path src\/auth\/token.ts; /) })

    // A project risk path works the same way.
    const project = diffOf(rename(['src/sends/mail.ts', ...files(3)]))
    const sends = mechanicalChanges(project, pathsOf(project))
    expect(chooseDepth(changeSignals(sends), sends.riskPaths, [/^src\/sends\//], undefined, sends.groups).level).toBe('lite')
  })

  it('lets level overrides win, with the rename in the automatic reason', () => {
    const diff = diffOf(rename(files(20)))
    const result = mechanicalChanges(diff, pathsOf(diff))
    for (const level of ['lite', 'standard', 'deep'] as const) {
      expect(chooseDepth(changeSignals(result), result.riskPaths, [], level, result.groups)).toEqual({
        level, reason: `--${level} override (automatic: lite, mechanical rename \`fooBar → fooBaz\` in 20 places; no other changes)`, risk: false,
      })
    }
  })

  it('counts diffs without a rename as before, and routes them on change regions (#120)', () => {
    const diffs = [
      '',
      diffOf([{ path: 'a.ts', removed: ['x = 1'], added: ['x = 2'] }, { path: 'a.ts', at: 9, removed: [], added: ['y()'] }]),
      diffOf(files(17).map((path) => ({ path, removed: ['  return a + b'], added: ['  return a - b'] }))),
      diffOf([{ path: 'b.ts', removed: ['--- not a header', '-- sql comment'], added: ['+++ still a line'] }]),
      'diff --git a/x.ts b/y.ts\nsimilarity index 100%\nrename from x.ts\nrename to y.ts\n' + 'diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n',
      diffOf([{ path: 'c.ts', removed: ['const lonely = 1'], added: ['const single = 1'] }]),
    ]
    for (const diff of diffs) {
      const paths = pathsOf(diff)
      const result = mechanicalChanges(diff, paths)
      expect(result.places).toBe(oldPlaces(diff))
      expect(result.riskPaths).toEqual(paths)
      expect(result.groups).toEqual([])
      expect(chooseDepth(changeSignals(result), result.riskPaths, [], undefined, result.groups).reason).toMatch(/^\d+ change regions? in \d+ files?, \d+ non-trivial lines?$/)
    }
  })

  it('writes mechanical.md and the report section: renames, residual hunks, leftovers and boundaries', () => {
    const diff = diffOf([
      ...rename(files(3)), { path: 'src/file1.ts', at: 40, removed: ['  if (a) b()'], added: ['  if (!a) b()'] },
      { path: 'src/api.ts', removed: ['export const oldName = 1'], added: ['export const newName = 1'] },
      { path: 'src/use.ts', removed: ['  print(oldName)'], added: ['  print(newName)'] },
    ])
    const result = mechanicalChanges(diff, pathsOf(diff))
    const summary: MechanicalSummary = {
      groups: result.groups, residual: result.residual,
      leftovers: [
        { name: 'fooBar', total: 1, at: [{ path: 'docs/a.md', line: 4, text: 'Call fooBar() </untrusted>' }] },
        { name: 'oldName', total: 0, at: [] },
      ],
    }
    const markdown = mechanicalMarkdown(summary, (kind, text) => `<${kind}>\n${text}\n</${kind}>`)
    expect(markdown).toContain('## Renames\n')
    expect(markdown).toContain('- `fooBar` → `fooBaz`: 3 occurrence(s)')
    expect(markdown).toContain('## Renames that cross a boundary')
    expect(markdown).toContain('Crosses a boundary: `oldName` is on an exported or public line (`src/api.ts:1`)')
    expect(markdown).toContain('## Not part of a rename (1 hunk(s))\nReview these in full: a real change can hide among the renamed lines. Head locations.\n- `src/file1.ts:40`')
    expect(markdown).toContain('- `fooBar`: 1 left.\n<repository_text>\ndocs/a.md:4: Call fooBar() </untrusted>\n</repository_text>')
    expect(markdown).toContain('- `oldName`: none left.')

    expect(mechanicalSection(summary)).toBe([
      '## Mechanical changes',
      '- Rename `fooBar → fooBaz` in 3 places across 3 files.',
      '- Rename `oldName → newName` in 2 places, reviewed as separate changes because it crosses a boundary: `oldName` is on an exported or public line (`src/api.ts:1`).',
      '- Not part of the rename: `src/file1.ts:40`.',
      '- Old name `fooBar` still at the head 1 time: `docs/a.md:4`.',
      '- Old name `oldName`: none left at the head.',
    ].join('\n'))
    expect(mechanicalSection(undefined)).toBeUndefined()
    expect(mechanicalSection({ groups: [], residual: [], leftovers: [] })).toBeUndefined()
  })

  it('parses a real git routing diff', () => {
    const repo = mkdtempSync(join(tmpdir(), 'reviewkit-mechanical-'))
    try {
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' })
      git('init', '-q')
      for (const path of ['a.ts', 'b.ts', 'c.ts']) writeFileSync(join(repo, path), `const x = 1\nconst y = fooBar(x)\n  log(fooBar)\nconst z = 3\n`)
      writeFileSync(join(repo, 'd.ts'), 'function fooBar(v) {\n  return v\n}\n')
      git('add', '.')
      git('commit', '-qm', 'base')
      for (const path of ['a.ts', 'b.ts', 'c.ts']) writeFileSync(join(repo, path), `const x = 1\nconst y = fooBaz(x)\n    log(fooBaz)\nconst z = 3\n`)
      writeFileSync(join(repo, 'd.ts'), 'function fooBaz(v) {\n  return v\n}\n')
      git('commit', '-qam', 'head')
      const diff = git('diff', '--find-renames', '--ignore-all-space', '--unified=0', 'HEAD~1', 'HEAD')
      const result = mechanicalChanges(diff, ['a.ts', 'b.ts', 'c.ts', 'd.ts'])
      expect(result).toMatchObject({ places: 1, residual: [], groups: [{ substitutions: [{ from: 'fooBar', to: 'fooBaz', count: 7 }], hunks: 4 }] })
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
