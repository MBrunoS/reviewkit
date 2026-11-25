import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG } from '../../../scripts/review/config'
import { readingFiles, buildReadingGuide, mentionsPath, guideConcerns, guideMarkdown, guideProblems, orderExplanation, type ReadingFile } from '../../../scripts/review/reading-guide'
import type { MechanicalSummary } from '../../../scripts/review/mechanical'

const file = (path: string, extra: Partial<ReadingFile> = {}): ReadingFile => ({ path, kind: 'source', line: 4, at: 'head', changed: 10, removed: false, risk: false, excluded: false, ...extra })
const rename: MechanicalSummary = {
  groups: [{ substitutions: [{ from: 'oldName', to: 'newName', count: 2 }], hunks: 2, files: ['src/name.ts'] }],
  residual: [], leftovers: [{ name: 'oldName', total: 0, at: [] }],
}
const location = (entry: ReadingFile) => `\`${entry.path}:${entry.line}\``

it('reads unresolved cases from stage headings without swallowing the next section', () => {
  const text = '## Untested high-risk cases\n- Retry is untested at src/task.ts:4\n## Other\nIgnore\n'
  expect(guideConcerns(text, ['Untested high-risk cases'])).toEqual(['Retry is untested at src/task.ts:4'])
  expect(guideConcerns('## Open questions\n- None.\n', ['Open questions'])).toEqual([])
})

it('gives risk and findings precedence over skip evidence and defaults unknown source to Skim', () => {
  const guide = buildReadingGuide([
    file('docs/auth.md', { kind: 'docs', risk: true }), file('docs/guide.md', { kind: 'docs' }),
    file('lock', { kind: 'generated' }), file('src/unknown.ts'), file('src/name.ts'),
  ], { mechanical: rename, findings: [{ path: 'lock', startLine: 7, category: 'Should fix' }] })
  expect(guide.map((f) => [f.path, f.group])).toEqual([
    ['docs/auth.md', 'Read closely'], ['lock', 'Read closely'], ['src/unknown.ts', 'Skim'],
    ['docs/guide.md', 'Safe to skip'], ['src/name.ts', 'Safe to skip'],
  ])
  expect(guide.find((f) => f.path === 'lock')?.line).toBe(7)
  expect(guide.filter((f) => f.group === 'Safe to skip').every((f) => f.evidence.length)).toBe(true)
})

it('does not skip partial, boundary-crossing, unresolved or incompletely searched renames', () => {
  for (const mechanical of [
    { ...rename, residual: [{ path: 'src/name.ts', line: 8 }] },
    { ...rename, groups: [{ ...rename.groups[0], boundary: { name: 'oldName', reason: 'export' } }] },
    { ...rename, leftovers: [{ name: 'oldName', total: 1, at: [] }] },
    { ...rename, leftovers: [] },
    { ...rename, leftovers: [{ name: 'oldName', total: 0, at: [], failed: true as const }] },
  ]) expect(buildReadingGuide([file('src/name.ts')], { mechanical })[0].group).not.toBe('Safe to skip')
  expect(buildReadingGuide([file('src/name.ts', { excluded: true })], { mechanical: rename })[0].group).toBe('Read closely')
})

it('promotes removals and unresolved stage observations, including observations without a path', () => {
  expect(buildReadingGuide([file('src/a.ts', { removed: true, at: 'base' })], {})[0].group).toBe('Read closely')
  const inputs = [file('src/a.ts'), file('src/b.ts')]
  expect(buildReadingGuide(inputs, { concerns: ['Untested high-risk case in src/a.ts:4'] }).map((f) => f.group)).toEqual(['Read closely', 'Skim'])
  expect(buildReadingGuide(inputs, { concerns: ['Untested high-risk concurrency case'] }).every((f) => f.group === 'Read closely')).toBe(true)
})

it('never skips an opaque binary or file-mode change based on its path class', () => {
  expect(buildReadingGuide([file('docs/picture.png', { kind: 'docs', opaque: true })], {})[0].group).toBe('Read closely')
})

it('counts lines, covers every path once and refuses altered groups or missing skip evidence', () => {
  const guide = buildReadingGuide([file('src/a.ts'), file('docs/a.md', { kind: 'docs' })], {})
  const markdown = guideMarkdown(guide, location)
  expect(markdown).toContain('Read closely: 0 of 20 changed lines')
  expect(guideProblems(markdown, guide, location)).toEqual([])
  expect(guideProblems(markdown.replace('docs/a.md', 'docs/b.md'), guide, location).length).toBeGreaterThan(0)
  expect(guideProblems(markdown + '\n' + markdown, guide, location).length).toBeGreaterThan(0)
  expect(guideProblems(markdown.replace('Safe to skip', 'Skim'), guide, location).length).toBeGreaterThan(0)
  expect(() => guideMarkdown([{ ...guide[1], evidence: [] }], location)).toThrow(/evidence/)
  expect(() => guideMarkdown([guide[0], guide[0]], location)).toThrow(/exactly once/)
})

it('orders explanation rows by the highest priority file and removes old Focus prose', () => {
  const guide = buildReadingGuide([file('src/a.ts'), file('src/b.ts', { risk: true })], {})
  const summary = "- Change.\n\n## How it's built\n| Change | Where | Why |\n| --- | --- | --- |\n| A | `src/a.ts:4` | Intent |\n| B | `src/b.ts:4` | Intent |\n\n## Focus\nOld focus."
  const ordered = orderExplanation(summary, guide)
  expect(ordered.indexOf('| B |')).toBeLessThan(ordered.indexOf('| A |'))
  expect(ordered).not.toContain('## Focus')
})

it('promotes only the files a not-checked item names, so context limits do not mark everything Read closely', () => {
  const inputs = [file('src/a.ts'), file('src/b.ts')]
  expect(buildReadingGuide(inputs, { unchecked: ['callers context: 283 caller candidates omitted by budget.limits.callerCandidates'] }).map((f) => f.group)).toEqual(['Skim', 'Skim'])
  expect(buildReadingGuide(inputs, { unchecked: ['Line-by-line reading of src/b.ts'] }).map((f) => [f.path, f.group])).toEqual([['src/b.ts', 'Read closely'], ['src/a.ts', 'Skim']])
})

it('matches a concern to whole paths only', () => {
  expect(mentionsPath('Untested case in lib/a.ts:4', 'a.ts')).toBe(false)
  expect(mentionsPath('Untested case in a.ts:4', 'a.ts')).toBe(true)
  expect(mentionsPath('see `src/a.ts`.', 'src/a.ts')).toBe(true)
  expect(mentionsPath('see src/a.tsx', 'src/a.ts')).toBe(false)
  const guide = buildReadingGuide([file('a.ts'), file('lib/a.ts')], { concerns: ['Untested high-risk case in lib/a.ts:4'] })
  expect(guide.map((f) => [f.path, f.group])).toEqual([['lib/a.ts', 'Read closely'], ['a.ts', 'Skim']])
})

it('reads quoted, deleted, binary and mode-only paths from git', () => {
  const root = mkdtempSync(join(tmpdir(), 'reviewkit-reading-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const commit = () => {
    git('add', '-A')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Change')
    return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '--quiet')
    git('config', 'core.fileMode', 'true')
    writeFileSync(join(root, 'gone.ts'), 'a\nb\n')
    writeFileSync(join(root, 'tool.sh'), 'echo hi\n')
    const base = commit()
    rmSync(join(root, 'gone.ts'))
    writeFileSync(join(root, 'café menu.ts'), '\n\nconst x = 1\n')
    writeFileSync(join(root, 'logo.png'), Buffer.from([0, 1, 2, 3, 0, 255]))
    chmodSync(join(root, 'tool.sh'), 0o755)
    const head = commit()
    const files = Object.fromEntries(readingFiles(root, base, head, DEFAULT_CONFIG, '').map((f) => [f.path, f]))
    expect(files['café menu.ts']).toMatchObject({ at: 'head', line: 1, removed: false, opaque: false, changed: 3 })
    expect(files['gone.ts']).toMatchObject({ at: 'base', removed: true, changed: 2 })
    expect(files['logo.png']).toMatchObject({ opaque: true, changed: 0 })
    expect(files['tool.sh']).toMatchObject({ opaque: true, changed: 0 })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('captures removals in replacement diffs before classifying documentation', () => {
  const root = mkdtempSync(join(tmpdir(), 'reviewkit-reading-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const commit = () => {
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Docs')
    return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '--quiet')
    writeFileSync(join(root, 'README.md'), 'First rule.\nSecond rule.\nThird rule.\n')
    const base = commit()
    writeFileSync(join(root, 'README.md'), 'Replacement rule.\n')
    const head = commit()
    const files = readingFiles(root, base, head, DEFAULT_CONFIG, '')
    expect(files).toMatchObject([{ path: 'README.md', removed: true, changed: 4, at: 'head' }])
    expect(buildReadingGuide(files, {})[0].group).toBe('Read closely')
    writeFileSync(join(root, 'README.md'), 'Replacement rule.\nAdditional rule.\n')
    const added = readingFiles(root, head, commit(), DEFAULT_CONFIG, '')
    expect(added[0].removed).toBe(false)
    expect(buildReadingGuide(added, {})[0].group).toBe('Safe to skip')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
