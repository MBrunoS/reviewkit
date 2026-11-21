import {
  coverageOf, covers, findingsOnCovered, liteRunToEscalate, liteStats, liteSuggestion, moveCoverage, type EscalationCandidate,
} from '../../../scripts/review/lite-misses'

const diff = (path: string, ...hunks: string[]) =>
  `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n${hunks.map((h) => `@@ ${h} @@\n-x\n+y`).join('\n')}\n`

describe('Lite coverage', () => {
  it('covers each hunk’s new lines, and both sides of a removal', () => {
    const text = diff('src/a.ts', '-3,2 +3,3', '-20 +21', '-30,4 +31,0') +
      'diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n' +
      'diff --git a/new.ts b/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1,2 @@\n+a\n+b\n'
    expect(coverageOf(text)).toEqual([
      { path: 'new.ts', lines: [[1, 2]] },
      { path: 'src/a.ts', lines: [[3, 5], [21, 21], [31, 32]] },
    ])
    expect(coverageOf('')).toEqual([])
  })

  it('moves covered lines to a later head, dropping the ones that changed', () => {
    const covered = [{ path: 'src/a.ts', lines: [[10, 12], [40, 40]] as [number, number][] }, { path: 'src/b.ts', lines: [[5, 5]] as [number, number][] }, { path: 'old.ts', lines: [[2, 2]] as [number, number][] }]
    // Two lines inserted after line 1, line 11 rewritten, and old.ts renamed.
    const later = diff('src/a.ts', '-1,0 +2,2', '-11 +13') +
      'diff --git a/old.ts b/renamed.ts\nsimilarity index 100%\nrename from old.ts\nrename to renamed.ts\n'
    expect(moveCoverage(covered, later)).toEqual([
      { path: 'renamed.ts', lines: [[2, 2]] },
      { path: 'src/a.ts', lines: [[12, 12], [14, 14], [42, 42]] },
      { path: 'src/b.ts', lines: [[5, 5]] },
    ])
    const deleted = 'diff --git a/src/b.ts b/src/b.ts\ndeleted file mode 100644\n--- a/src/b.ts\n+++ /dev/null\n@@ -1,9 +0,0 @@\n'
    expect(moveCoverage(covered, deleted).map(({ path }) => path)).toEqual(['old.ts', 'src/a.ts'])
  })

  it('matches a finding whose lines touch a covered range', () => {
    const covered = [{ path: 'src/a.ts', lines: [[10, 12]] as [number, number][] }]
    expect(covers(covered, 'src/a.ts', 12, 20)).toBe(true)
    expect(covers(covered, 'src/a.ts', 8, 9)).toBe(false)
    expect(covers(covered, 'src/b.ts', 10, 10)).toBe(false)
    expect(covers(covered, null, null, null)).toBe(false)
  })

  it('counts findings on covered lines by category, and Blockers and Should fixes as misses', () => {
    const covered = [{ path: 'src/a.ts', lines: [[10, 12]] as [number, number][] }]
    const at = (category: string, startLine: number, path = 'src/a.ts') => ({ category, path, startLine, endLine: startLine })
    expect(findingsOnCovered(covered, [at('Blocker', 10), at('Should fix', 11), at('Test improvement', 12), at('Should fix', 30), at('Blocker', 10, 'src/b.ts')])).toEqual({
      onCovered: { Blocker: 1, 'Should fix': 1, 'Test improvement': 1, 'Follow-up': 0 }, misses: 2,
    })
  })
})

describe('escalation', () => {
  const lite: EscalationCandidate = { id: '7-1', head: 'h1', level: 'lite', finishedAt: '2026-11-20T10:00:00.000Z', coverage: [] }
  const never = () => false

  it('links a full, deeper run on the Lite run’s head', () => {
    expect(liteRunToEscalate([lite], { level: 'standard', incremental: false, head: 'h1' }, never)).toBe(lite)
    expect(liteRunToEscalate([lite], { level: 'deep', incremental: false, head: 'h2' }, (a, b) => a === 'h1' && b === 'h2')).toBe(lite)
  })

  it('does not link an incremental run, a Lite run, a rewritten head, or a Lite run that a later review followed', () => {
    expect(liteRunToEscalate([lite], { level: 'standard', incremental: true, head: 'h2' }, () => true)).toBeUndefined()
    expect(liteRunToEscalate([lite], { level: 'lite', incremental: false, head: 'h1' }, never)).toBeUndefined()
    expect(liteRunToEscalate([lite], { level: 'standard', incremental: false, head: 'h3' }, never)).toBeUndefined()
    const standard = { id: '7-2', head: 'h1', level: 'standard', finishedAt: '2026-11-20T11:00:00.000Z' }
    expect(liteRunToEscalate([lite, standard], { level: 'deep', incremental: false, head: 'h1' }, never)).toBeUndefined()
  })

  it('does not link a Lite run from before coverage was recorded', () => {
    const { coverage: _, ...older } = lite
    expect(liteRunToEscalate([older], { level: 'standard', incremental: false, head: 'h1' }, never)).toBeUndefined()
  })
})

describe('Lite stats', () => {
  it('reads a suggestion only from a header that names a deeper level', () => {
    expect(liteSuggestion('Removed behaviour: rerun with --standard.')).toBe('Removed behaviour: rerun with --standard.')
    expect(liteSuggestion('Checked the one change.')).toBeNull()
    expect(liteSuggestion(undefined)).toBeNull()
  })

  it('counts routed and overridden runs apart, and leaves out runs without routing', () => {
    const onCovered = { Blocker: 0, 'Should fix': 1, 'Test improvement': 1, 'Follow-up': 0 }
    const stats = liteStats([
      { repository: 'r', id: '1-1', level: 'lite', routing: { source: 'automatic', automatic: 'lite', reason: '2 separate diff locations' }, liteSuggestion: 'rerun with --standard' },
      { repository: 'r', id: '1-2', level: 'standard', routing: { source: 'override', automatic: 'lite', reason: '2 separate diff locations' },
        escalates: { run: '1-1', sameHead: true, liteSuggestion: 'rerun with --standard', onCovered, misses: 1 } },
      { repository: 'r', id: '2-1', level: 'deep', routing: { source: 'automatic', automatic: 'deep', reason: 'risk path src/auth.ts' } },
      { repository: 'r', id: '3-1', level: 'standard', routing: null },
      { repository: 'r', id: '4-1', level: 'quick' },
    ])
    expect(stats).toEqual({
      runs: { recorded: 3, unrecorded: 2 },
      routed: { total: 2, lite: 1, standard: 0, deep: 1, ultra: 0 },
      overridden: { total: 1, lite: 0, standard: 1, deep: 0, ultra: 0 },
      liteRuns: { total: 1, suggested: 1 },
      escalations: {
        total: 1, suggested: 1, sameHead: 1, onCovered, misses: 1,
        items: [{ repository: 'r', lite: '1-1', run: '1-2', level: 'standard', sameHead: true, suggested: true, onCovered, misses: 1 }],
      },
    })
  })
})
