import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG } from '../../../scripts/review/config'
import { readingFiles, buildReadingGuide, removesLines, mentionsPath, guideConcerns, guideMarkdown, guideProblems, orderExplanation, type ReadingFile } from '../../../scripts/review/reading-guide'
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

it('promotes removals, and unresolved stage observations on the files they name only', () => {
  expect(buildReadingGuide([file('src/a.ts', { removed: true, at: 'base' })], {})[0].group).toBe('Read closely')
  const inputs = [file('src/a.ts'), file('src/b.ts')]
  expect(buildReadingGuide(inputs, { concerns: ['Untested high-risk case in src/a.ts:4'] }).map((f) => f.group)).toEqual(['Read closely', 'Skim'])
  // An observation naming no file promotes none: on a real PR it put every file, comment-only ones too, under Read closely.
  expect(buildReadingGuide(inputs, { concerns: ['Untested high-risk concurrency case'] }).map((f) => f.group)).toEqual(['Skim', 'Skim'])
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

describe('removals (#121)', () => {
  const hunk = (removed: string[], added: string[]) => ({ removed, added })

  it('counts only hunks that take lines away, not edits in place', () => {
    expect(removesLines(hunk(['a'], ['b']))).toBe(false)
    expect(removesLines(hunk(['a', 'b'], ['c', 'd']))).toBe(false)
    expect(removesLines(hunk(['a', ''], ['b', 'c']))).toBe(false)
    expect(removesLines(hunk(['', '  '], []))).toBe(false)
    expect(removesLines(hunk(['a', 'b', 'c', 'd'], ['w', 'x', 'y']))).toBe(true)
    expect(removesLines(hunk(['a', 'b'], ['c']))).toBe(true)
    expect(removesLines(hunk(['if (!user) return'], []))).toBe(true)
    expect(removesLines(hunk(['a', 'b', 'c'], ['d']))).toBe(true)
    expect(removesLines(hunk(['a', 'b', 'c', 'd'], ['e', 'f']))).toBe(true)
  })

  it('reads in-place edits and renames as no removal, and points a removal at its hunk', () => {
    const root = mkdtempSync(join(tmpdir(), 'reviewkit-reading-'))
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
    const commit = () => {
      git('add', '-A')
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Change')
      return git('rev-parse', 'HEAD')
    }
    const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i + 1)).join('\n') + '\n'
    try {
      git('init', '--quiet')
      writeFileSync(join(root, 'edits.ts'), lines(40, (i) => `const v${i} = ${i}`))
      writeFileSync(join(root, 'rename.ts'), 'const oldName = 1\nexport const y = oldName + 1\n')
      writeFileSync(join(root, 'guard.ts'), lines(20, (i) => `step(${i})`))
      writeFileSync(join(root, 'admin.ts'), 'export function del(req, id) {\n  requireAdmin(req)\n  return db.delete(id)\n}\n')
      const base = commit()
      writeFileSync(join(root, 'edits.ts'), lines(40, (i) => i % 4 === 0 ? `const v${i} = ${i * 10}` : `const v${i} = ${i}`))
      writeFileSync(join(root, 'rename.ts'), 'const newName = 1\nexport const y = newName + 1\n')
      writeFileSync(join(root, 'admin.ts'), 'export function del(req, id) {\n  return db.delete(id, { soft: true })\n}\n')
      writeFileSync(join(root, 'guard.ts'), lines(20, (i) => i === 3 ? 'step(3, true)' : `step(${i})`).split('\n').filter((_, i) => i < 11 || i > 14).join('\n'))
      const files = Object.fromEntries(readingFiles(root, base, commit(), DEFAULT_CONFIG, '').map((f) => [f.path, f]))
      expect(files['edits.ts']).toMatchObject({ removed: false, changed: 20 })
      expect(files['edits.ts'].removedLines).toBeUndefined()
      expect(files['rename.ts']).toMatchObject({ removed: false })
      expect(files['guard.ts']).toMatchObject({ removed: true, removedLines: 4, line: 11, removedRanges: [[12, 15]] })
      // A one-line guard deleted next to an edited line is still a removal (review of #126).
      expect(files['admin.ts']).toMatchObject({ removed: true, removedLines: 1, line: 2, removedRanges: [[2, 3]] })
      const guide = Object.fromEntries(buildReadingGuide(Object.values(files), {}).map((f) => [f.path, f]))
      expect(guide['edits.ts'].group).toBe('Skim')
      expect(guide['guard.ts']).toMatchObject({ group: 'Read closely', evidence: ['Net 4 fewer lines: check the old behaviour and its replacement'] })
      expect(guide['admin.ts']).toMatchObject({ group: 'Read closely', evidence: ['Net 1 fewer line: check the old behaviour and its replacement'] })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('reaches Safe to skip for an exact rename once its in-place edits are not removals', () => {
    expect(buildReadingGuide([file('src/name.ts', { removed: false })], { mechanical: rename })[0].group).toBe('Safe to skip')
  })

  describe("explain's Removed behaviour rows", () => {
    const linked = (path: string) => `[${path}:4](https://github.com/acme/app/blob/${'a'.repeat(40)}/${path.split('/').map(encodeURIComponent).join('/')}#L4)`
    const row = (where: string, verdict: string, known = true) => ({ text: `| Saved the draft at ${where} | ${where} | Yes | ${verdict}: x |`, verdict, known })
    const removing = file('src/save.ts', { removed: true, removedLines: 6 })

    it('drops a removal every naming row settles to Skim, citing the rows', () => {
      for (const where of [linked('src/save.ts'), '`src/save.ts:4`']) {
        const [entry] = buildReadingGuide([removing], { removedBehaviour: [row('`src/other.ts:1`', 'Fewer situations'), row(where, 'Replaced'), row(where, 'Mechanical')] })
        expect(entry).toMatchObject({ group: 'Skim', evidence: ["Removed lines accounted for in explain's Removed behaviour (row 2: Replaced, row 3: Mechanical)"] })
      }
      expect(buildReadingGuide([removing], { removedBehaviour: [row(linked('src/save.ts'), 'Dropped on purpose')] })[0].group).toBe('Skim')
      expect(buildReadingGuide([file('src/my file.ts', { removed: true })], { removedBehaviour: [row(linked('src/my file.ts'), 'Replaced')] })[0].group).toBe('Skim')
    })

    it('keeps Read closely a file whose lines were rewritten, not removed, that a Dropped on purpose row names', () => {
      const rewritten = file('src/gate.ts', { removed: false })
      expect(buildReadingGuide([rewritten], { removedBehaviour: [row(linked('src/gate.ts'), 'Dropped on purpose')] })[0]).toMatchObject({
        group: 'Read closely', evidence: ['Behaviour deliberately changed (explain row 1: Dropped on purpose)'],
      })
      expect(buildReadingGuide([rewritten], { removedBehaviour: [row(linked('src/gate.ts'), 'Replaced')] })[0].group).toBe('Skim')
      expect(buildReadingGuide([file('docs/gate.md', { kind: 'docs', removed: false })], { removedBehaviour: [row(linked('docs/gate.md'), 'Dropped on purpose')] })[0].group).toBe('Safe to skip')
    })

    it('keeps Read closely for a gap, an unknown verdict, or a removal no row names', () => {
      const group = (rows: ReturnType<typeof row>[]) => buildReadingGuide([removing], { removedBehaviour: rows })[0]
      expect(group([row(linked('src/save.ts'), 'Replaced'), row(linked('src/save.ts'), 'Fewer situations')])).toMatchObject({
        group: 'Read closely', evidence: ['Removed behaviour not fully replaced (explain row 2: Fewer situations)'],
      })
      expect(group([row(linked('src/save.ts'), 'Verify X', false)]).evidence).toEqual(['Removed behaviour not fully replaced (explain row 1: unknown verdict)'])
      expect(group([row(linked('lib/src/save.ts'), 'Replaced')]).group).toBe('Read closely')
      expect(group([]).evidence[0]).toMatch(/^Net 6 fewer lines/)
    })

    it('settles a removal only from the base cell, at the removing lines (review of #121)', () => {
      const at = (path: string, ranges: [number, number][]) => file(path, { removed: true, removedLines: 12, removedRanges: ranges })
      const both = buildReadingGuide([at('src/a.ts', [[10, 21]]), at('src/b.ts', [[28, 39]])], {
        removedBehaviour: [{ text: `| cache write ${linked('src/a.ts')} | ${linked('src/b.ts').replace('#L4', '#L30')} | Yes | Replaced: same |`, verdict: 'Replaced', known: true }]
          .map((r) => ({ ...r, text: r.text.replace('src/a.ts#L4', 'src/a.ts#L10') })),
      })
      expect(both.map((f) => [f.path, f.group])).toEqual([['src/b.ts', 'Read closely'], ['src/a.ts', 'Skim']])
      expect(both.every((f) => !('removedRanges' in f))).toBe(true)

      const two = at('src/save.ts', [[10, 14], [40, 41]])
      const line = (n: number | string, verdict = 'Replaced') => ({ text: `| x \`src/save.ts:${n}\` | y | Yes | ${verdict}: z |`, verdict, known: true })
      expect(buildReadingGuide([two], { removedBehaviour: [line(9)] })[0]).toMatchObject({
        group: 'Read closely', evidence: ["Net 12 fewer lines: check the old behaviour and its replacement; explain's rows account for 1 of 2 removals"],
      })
      expect(buildReadingGuide([two], { removedBehaviour: [line(5), line('12-13'), line(42, 'Mechanical')] })[0]).toMatchObject({
        group: 'Skim', evidence: ["Removed lines accounted for in explain's Removed behaviour (row 2: Replaced, row 3: Mechanical)"],
      })
      expect(buildReadingGuide([two], { removedBehaviour: [line(30), line(44)] })[0].group).toBe('Read closely')
      expect(buildReadingGuide([two], { removedBehaviour: [{ text: '| x `src/save.ts` | y | Yes | Replaced: z |', verdict: 'Replaced', known: true }] })[0].group).toBe('Read closely')
    })

    it('keeps Read closely for a gap that names the file only as the replacement, with no removal of its own', () => {
      const [entry] = buildReadingGuide([file('src/b.ts')], { removedBehaviour: [{ text: `| x \`src/a.ts:4\` | ${linked('src/b.ts')} | No | Fewer situations: offline |`, verdict: 'Fewer situations', known: true }] })
      expect(entry).toMatchObject({ group: 'Read closely', evidence: ['Removed behaviour not fully replaced (explain row 1: Fewer situations)'] })
    })

    it('keeps Read closely for a gap or unknown row that names the file by its file name alone (review of #126)', () => {
      const two = file('src/save.ts', { removed: true, removedLines: 2, removedRanges: [[10, 11]] })
      const replaced = { text: '| x `src/save.ts:10` | y | Yes | Replaced: z |', verdict: 'Replaced', known: true }
      expect(buildReadingGuide([two], { removedBehaviour: [replaced] })[0].group).toBe('Skim')
      for (const gap of [
        { text: '| x `save.ts:10` | y | No | Fewer situations: offline |', verdict: 'Fewer situations', known: true },
        { text: '| The draft autosave in save.ts | y | No | Dropped, not explained: z |', verdict: 'Dropped, not explained', known: true },
        { text: '| x `lib/save.ts:3` | y | No | Verify X |', verdict: 'Verify X', known: false },
      ]) {
        expect(buildReadingGuide([two], { removedBehaviour: [replaced, gap] })[0]).toMatchObject({ group: 'Read closely', evidence: [expect.stringMatching(/^Removed behaviour not fully replaced \(explain row 2/)] })
      }
      expect(buildReadingGuide([file('src/save.ts')], { removedBehaviour: [{ text: '| x | save.ts | No | Fewer situations: z |', verdict: 'Fewer situations', known: true }] })[0].group).toBe('Read closely')
      expect(buildReadingGuide([two], { removedBehaviour: [replaced, { text: '| x `src/unsave.ts:3` | y | No | Fewer situations: z |', verdict: 'Fewer situations', known: true }] })[0].group).toBe('Skim')
    })

    it('settles only a verdict spelled exactly, with its colon (review of #126)', () => {
      const removal = file('src/save.ts', { removed: true, removedLines: 2, removedRanges: [[10, 11]] })
      const verdictRow = (cell: string) => ({ text: `| x \`src/save.ts:10\` | y | Yes | ${cell} |`, verdict: 'Replaced', known: true })
      expect(buildReadingGuide([removal], { removedBehaviour: [verdictRow('replaced only online')] })[0]).toMatchObject({
        group: 'Read closely', evidence: ['Removed behaviour not fully replaced (explain row 1: unknown verdict)'],
      })
      expect(buildReadingGuide([removal], { removedBehaviour: [verdictRow('Replaced')] })[0].group).toBe('Read closely')
      expect(buildReadingGuide([removal], { removedBehaviour: [verdictRow('Replaced: by z')] })[0].group).toBe('Skim')
      expect(buildReadingGuide([removal], { removedBehaviour: [verdictRow('**Replaced**: by z')] })[0].group).toBe('Skim')
    })

    it('reads escaped paths, settles deleted files from the base cell, and lets settled docs reach Safe to skip', () => {
      const escaped = { text: '| x `src/foo\\_bar.ts:10` | y | Yes | Replaced: z |', verdict: 'Replaced', known: true }
      expect(buildReadingGuide([file('src/foo_bar.ts', { removed: true, removedRanges: [[10, 12]] })], { removedBehaviour: [escaped] })[0].group).toBe('Skim')
      const deleted = file('src/gone.ts', { removed: true, at: 'base' })
      expect(buildReadingGuide([deleted], { removedBehaviour: [{ text: `| x ${linked('src/gone.ts')} | Nothing | Yes | Dropped on purpose: intent |`, verdict: 'Dropped on purpose', known: true }] })[0].group).toBe('Skim')
      expect(buildReadingGuide([deleted], { removedBehaviour: [{ text: `| x | ${linked('src/gone.ts')} | Yes | Replaced: z |`, verdict: 'Replaced', known: true }] })[0].group).toBe('Read closely')
      const [docs] = buildReadingGuide([file('docs/a.md', { kind: 'docs', removed: true, removedRanges: [[3, 6]] })], { removedBehaviour: [{ text: '| x `docs/a.md:3` | y | Yes | Dropped on purpose: z |', verdict: 'Dropped on purpose', known: true }] })
      expect(docs).toMatchObject({ group: 'Safe to skip', evidence: ["Classified as docs by the run's path rules", "Removed lines accounted for in explain's Removed behaviour (row 1: Dropped on purpose)"] })
    })

    it('never demotes a file with another reason to read it', () => {
      const rows = [row(linked('src/save.ts'), 'Replaced')]
      expect(buildReadingGuide([removing], { removedBehaviour: rows, findings: [{ path: 'src/save.ts', category: 'Should fix' }] })[0].evidence).toEqual(['Should fix finding'])
      expect(buildReadingGuide([{ ...removing, risk: true }], { removedBehaviour: rows })[0].group).toBe('Read closely')
    })
  })
})
