import { describe, expect, it } from 'vitest'
import type { CaseResult, CaseStatus, FileResult } from '../../../scripts/review/runners'
import { revertVerdicts } from '../../../scripts/review/revert-verdicts'

const file = 'checks/price.mjs'
const test = (name: string, status: CaseStatus = 'passed', line = 1, failure?: string): CaseResult =>
  ({ file, name, title: name, status, line, failure })
const pass = (...cases: CaseResult[]): FileResult => ({ file, cases })

describe('revert verdicts', () => {
  it.each([
    { failure: 'expected 0.3, got 0.30000000000000004', verdict: 'detects-change' },
    { failure: 'price.discount is not a function\nstack trace', verdict: 'crashed' },
    { failure: 'Assertion failed\nprice.discount is not a function', verdict: 'detects-change' },
  ])('classifies the reverted failure "$failure" as $verdict', ({ failure, verdict }) => {
    expect(revertVerdicts([test('rounds')], pass(test('rounds', 'failed', 1, failure)), 'all', '', 'node:test'))
      .toEqual([{ file, runner: 'node:test', name: 'rounds', isNew: true, verdict, evidence: failure }])
  })

  it('distinguishes a file load error from a missing reverted case', () => {
    const head = [test('rounds')]
    expect(revertVerdicts(head, { ...pass(), loadError: 'runner wrote no report' }, 'all', '', 'node:test'))
      .toMatchObject([{ verdict: 'crashed', evidence: 'runner wrote no report' }])
    expect(revertVerdicts(head, pass(test('another test')), 'all', '', 'node:test'))
      .toMatchObject([{ verdict: 'crashed', evidence: 'case missing from reverted run' }])
  })

  it('accounts for head failures and cases skipped in either pass', () => {
    const head = [test('fails at head', 'failed', 1, 'bad assertion'), test('skipped at head', 'skipped', 2), test('skipped after revert', 'passed', 3)]
    expect(revertVerdicts(head, pass(test('skipped after revert', 'skipped')), 'all', '', 'node:test')).toMatchObject([
      { name: 'fails at head', verdict: 'broken-at-head', evidence: 'bad assertion' },
      { name: 'skipped at head', verdict: 'not-run' },
      { name: 'skipped after revert', verdict: 'not-run' },
    ])
  })

  it('separates edited and new cases that still pass and skips unchanged cases', () => {
    const head = [test('new case', 'passed', 10), test('existing case', 'passed', 5), test('unchanged', 'passed', 1)]
    const baseSource = "it('unchanged', () => {}); it('existing case', () => {});"
    expect(revertVerdicts(head, pass(...head), new Set([8, 10]), baseSource, 'node:test')).toMatchObject([
      { name: 'existing case', verdict: 'still-passes', isNew: false },
      { name: 'new case', verdict: 'still-passes', isNew: true },
    ])
  })
})
