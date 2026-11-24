import { buildReadingGuide, guideConcerns, guideMarkdown, guideProblems, orderExplanation, type ReadingFile } from '../../../scripts/review/reading-guide'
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
