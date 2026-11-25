import { carryChecklist, checklistMarkdown, updateChecklistResults, checklistResults, manualCheckProblems, checklistProblems, type ManualCheck } from '../../../scripts/review/manual-checklist'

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

it('keeps recorded results and added sections when check definitions change', () => {
  const other = { ...check, id: 'M2', title: 'Second check' }
  const recorded = checklistMarkdown('Task', [check]).replace('**Result:** pending', '**Result:** pass').replace('**Notes:**', '**Notes:** Saved once.') +
    '\n## Prepared environment\nDirectory: /tmp/app\n'
  const edited = { ...check, expected: 'Exactly one saved task appears.' }
  const carried = carryChecklist(recorded, checklistMarkdown('Task', [edited, other]))
  expect(carried).toContain('Exactly one saved task appears.')
  expect(carried).toContain('**Result:** pass\n**Notes:** Saved once.')
  expect(carried.match(/\*\*Result:\*\* pending/g)).toHaveLength(1)
  expect(carried).toContain('## Prepared environment\nDirectory: /tmp/app')
  expect(checklistProblems(carried, [edited, other])).toEqual([])
})

it('imports multiline human results into the JSON source and honors explicit chat results', () => {
  const markdown = checklistMarkdown('Task', [check]).replace('**Result:** pending', '**Result:** pass').replace('**Notes:**', '**Notes:** First observation.\nSecond observation.')
  expect(checklistResults([check], markdown)[0].result).toEqual({ status: 'pass', notes: 'First observation.\nSecond observation.' })
  const updated = { ...check, result: { status: 'fail' as const, notes: 'Newer chat result.' } }
  expect(checklistResults([updated], markdown)[0].result).toEqual(updated.result)
  expect(checklistProblems(markdown, [updated])).toEqual([])
})

it('refreshes only matching result fields and preserves imported escaped notes on rerender', () => {
  const other = { ...check, id: 'M2' }
  const completed = { ...check, result: { status: 'fail' as const, notes: 'Retry *failed* with $&.\nMore detail.' } }
  const preparation = '\n## Prepared environment\nInstall: ready.\n'
  const markdown = checklistMarkdown('Task', [check, other]) + preparation
  const updated = updateChecklistResults(markdown, [completed, other])
  expect(updated).toContain('**Result:** fail')
  expect(updated).toContain('**Result:** pending')
  expect(updated).toContain(preparation)
  expect(updated).toContain('**Notes:** Retry \\*failed\\* with $&amp;.\nMore detail.')
  expect(updateChecklistResults(updated, checklistResults([check, other], updated))).toBe(updated)
})
