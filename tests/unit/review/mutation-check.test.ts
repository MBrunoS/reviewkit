import { describe, expect, it } from 'vitest'
import { mutationsOf, mutationVerdict, runTimedTest, selectMutations } from '../../../scripts/review/mutation-check'
import type { FileResult } from '../../../scripts/review/runners'

describe('diff-scoped mutation candidates', () => {
  const source = [
    'const note = ">= and <="',
    'const pattern = /a>=b/',
    'const el = <div> a &gt; b </div>',
    'function changed(value: number) {',
    '  if (value /* <= */ >= 3) audit()',
    '  if (value <= -2) audit()',
    '  return true',
    '}',
  ].join('\n')

  it('selects AST expressions from changed lines only', () => {
    const candidates = mutationsOf('src/test.tsx', source, new Set([1, 2, 3, 5, 7]))
    const changes = candidates.map(({ line, original, replacement }) => [line, original, replacement])
    expect(changes).toEqual([
      [5, 'value /* <= */ >= 3', '!(value /* <= */ >= 3)'],
      [5, '>=', '>'],
      [7, 'true', 'false'],
    ])
  })

  it('prioritizes boundary operators and samples deterministically under the cap', () => {
    const candidates = mutationsOf('src/test.tsx', source, 'all')
    const one = selectMutations(candidates, 1)
    expect(one).toMatchObject([{ line: 5, original: '>=', replacement: '>' }])
    expect(selectMutations(candidates, 2)).toMatchObject([
      { line: 5, original: '>=' }, { line: 6, original: '<=' },
    ])
    expect(selectMutations(candidates, 0)).toEqual([])
  })
})

describe('mutation verdicts', () => {
  const test = { file: 'test/source.test.js', name: 'changed case', title: 'changed case', status: 'passed' as const }
  const baseline: FileResult[] = [{ file: test.file, cases: [test] }]
  const isCrash = (failure?: string) => failure === 'load error'
  function verdict(results: FileResult[], exit = 0, timedOut = false) {
    return mutationVerdict(baseline, { results, exit, timedOut }, isCrash).verdict
  }

  it('requires a baseline-passing test failure for a killed verdict', () => {
    expect(verdict([{ file: test.file, cases: [{ ...test, status: 'failed', failure: 'expected true' }] }], 1)).toBe('killed')
    expect(verdict([{ file: test.file, cases: [{ ...test, status: 'failed', failure: 'load error' }] }], 1)).toBe('not-run')
    expect(verdict([{ file: test.file, cases: [], loadError: 'test file missing' }], 1)).toBe('not-run')
    expect(verdict([{ file: test.file, cases: [{ ...test, status: 'skipped' }] }])).toBe('not-run')
    expect(verdict([], 1, true)).toBe('timed-out')
    expect(verdict(baseline)).toBe('survived')
    expect(verdict(baseline, 1)).toBe('not-run')
  })

  it('stops a hanging test runner at its deadline', () => {
    const result = runTimedTest(process.execPath, ['-e', 'setInterval(() => {}, 10)'], false, 150, process.cwd(), process.env)
    expect(result.status).toBe(124)
  })
})
