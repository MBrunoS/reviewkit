import { checklistMarkdown, manualCheckProblems, checklistProblems, type ManualCheck } from '../../../scripts/review/manual-checklist'

const check: ManualCheck = {
  id: 'M1', title: 'Retry while offline', risk: 'H', kind: 'web',
  startingState: 'Sign in as an editor with an unsaved task in your own dev setup.',
  steps: ['Open the task editor.', 'Save the task.'], expected: 'One saved task appears.',
  breakCondition: { steps: ['Set Network to Offline.', 'Save again, then restore Online.'], expected: 'The error stays visible until one save succeeds; no duplicate task.' },
}

it('writes an actionable checklist with no running app or project notes', () => {
  const text = checklistMarkdown('PR #7: Retry', [check])
  expect(text).toContain('your own dev setup')
  for (const field of ['Starting state:', 'Steps:', 'Expected:', 'Break a condition:', 'Result:', 'Notes:']) expect(text).toContain(field)
  expect(text).toContain('Set Network to Offline.')
  expect(checklistProblems(text, [check])).toEqual([])
  expect(checklistProblems(text.replace('**Expected:** One saved task appears.', ''), [check]).length).toBeGreaterThan(0)
})

it('rejects vague or incomplete checks, duplicate IDs, and workspace-only references', () => {
  expect(manualCheckProblems([check])).toEqual([])
  for (const invalid of [null, {}, [{ ...check, steps: [] }], [{ ...check, expected: '' }], [{ ...check, breakCondition: undefined }],
    [{ ...check, startingState: 'See plan.md P1' }], [check, check]]) {
    expect(manualCheckProblems(invalid).length).toBeGreaterThan(0)
  }
})

it('requires a broken-condition check or an explicit reason no independent condition exists', () => {
  expect(manualCheckProblems([{ ...check, breakCondition: { notApplicable: 'Static text: no session, input, network or state dependency.' } }])).toEqual([])
  expect(manualCheckProblems([{ ...check, breakCondition: { notApplicable: '' } }]).length).toBeGreaterThan(0)
})
