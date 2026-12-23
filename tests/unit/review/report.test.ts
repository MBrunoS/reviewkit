import { verdictOf, type Review } from '../../../scripts/review/check-review'
import { deepReasons, deepSuggestion, exclusionNote, focusReasonsFor, inlineNote, isNoneNote, localHeadNote, render } from '../../../scripts/review/report'
import { reportProblems } from '../../../scripts/review/check-report'
import { SCOPE_UNKNOWN } from '../../../scripts/review/scope'
import type { RenderableReview } from '../../../scripts/review/run-records'

const findings: Review['findings'] = [{
  findingId: '42-1-F1', category: 'Should fix', risk: 'M', rule: 'Retry safety',
  path: 'src/task.ts', startLine: 12, endLine: 12, quote: 'return save(task)',
  evidence: { kind: 'claim', text: 'A retry can save a second task.' },
}]

function record(overrides: Partial<RenderableReview> = {}): RenderableReview {
  return {
    review: {
      specVersion: '1.0', purpose: 'codeReview', reviewId: '42-1', phase: 'final', mode: 'interactive',
      subject: { repository: 'example/tasks', kind: 'pullRequest', pullRequest: 42, base: 'b'.repeat(40), head: 'a'.repeat(40) },
      verdict: { ...verdictOf(findings), producedBy: { tool: 'reviewkit', version: '0.2.0' } },
      findings, provenance: {},
    },
    title: 'Save tasks',
    prose: {
      summary: '- Save tasks on submission.',
      details: { '42-1-F1': { what: 'Retry a save.', reason: 'A second task can appear.', fix: 'Deduplicate submissions.' } },
    },
    stageNotes: ['Skipped: execute (off)'],
    scopeUnknown: false,
    ...overrides,
  }
}

// The authored view of a record: what a report is checked as before it is completed and stored.
const renderRecord = render

it('renders a stored final review with its pinned finding', () => {
  expect(renderRecord(record())).toMatchInlineSnapshot(`
    "# Review: PR #42, Save tasks
    **0 blockers · 1 should fix · 0 test improvements · 0 follow-ups**: nothing blocks; **1 ask** before approving

    ## Should fix
    - **[M] Retry safety**
      **What happens:** Retry a save.
      **Evidence:** [src/task.ts:12](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/task.ts#L12) · A retry can save a second task.
      **Why ask before approving:** A second task can appear.
      **Fix:** Deduplicate submissions.

    ## Review coverage

    Skipped: execute (off)

    ## What this PR does
    - Save tasks on submission.
    "
  `)
})

it('shows recommendations and removed behaviour before actionable findings', () => {
  const saved = record()
  const warning = 'The retry path changed shape. Rerun with `--standard`.'
  expect(renderRecord(record({ prose: { ...saved.prose, header: warning } }))).toContain(`${warning}\n\n## Should fix`)

  const removed = 'Removed behaviour: 1 not fully replaced'
  const deeper = deepSuggestion(['1 removed behaviour not fully replaced'])!
  expect(renderRecord(record({ stageNotes: [removed, ...saved.stageNotes, deeper] }))).toContain(`${removed}\n\n${deeper}\n\n## Should fix`)
})

it('shows headless review caveats before actionable findings', () => {
  const saved = record()
  const incomplete = 'Incomplete: required work was not done (migration rollback)'
  const unchecked = 'Not checked: migration rollback (audit, blocked)'
  const report = renderRecord(record({
    review: { ...saved.review, mode: 'headless', phase: 'draft' },
    scopeUnknown: true,
    stageNotes: [SCOPE_UNKNOWN, ...saved.stageNotes, incomplete, unchecked],
  }))
  expect(report).toContain(`Headless Phase A · Advisory AI review\n\n${SCOPE_UNKNOWN}\n\n${incomplete}\n\n${unchecked}\n\n## Should fix`)
  expect(report).toContain('## Review coverage\n\nSkipped: execute (off)\n\n## What this PR does')
})

it('labels review coverage whenever it has notes, even without actionable findings', () => {
  const { review } = record()
  const saved = record({ review: { ...review, findings: [], verdict: { ...review.verdict, ...verdictOf([]) } } })
  expect(renderRecord(saved)).toContain('nothing blocks; no asks\n\n## Review coverage\n\nSkipped: execute (off)')
  expect(renderRecord({ ...saved, stageNotes: [] })).not.toContain('## Review coverage')
})

it('renders a stored trivial review with unknown scope', () => {
  const { review } = record()
  expect(renderRecord(record({
    review: { ...review, findings: [], verdict: { ...review.verdict, ...verdictOf([]) } },
    prose: { trivial: 'Trivial: a wording change.' }, scopeUnknown: true,
  }))).toMatchInlineSnapshot(`
    "Trivial: a wording change. Scope could not be checked because there was no unambiguous expected path list.
    "
  `)
})

it('says how many files the run excluded from the diffs, in a full and a trivial report', () => {
  expect(exclusionNote(undefined)).toBeUndefined()
  expect(exclusionNote({ patterns: ['vendor/**'], files: [] })).toBeUndefined()
  expect(exclusionNote({ patterns: ['vendor/**'], files: ['vendor/a.js'] })).toBe('1 file excluded from the diffs (vendor/\\*\\*).')
  const exclusions = exclusionNote({ patterns: ['vendor/**', 'fixtures/'], files: ['vendor/a.js', 'fixtures/b.json', 'vendor/c.js'] })!
  expect(exclusions).toBe('3 files excluded from the diffs (vendor/\\*\\*, fixtures/).')
  expect(renderRecord(record({ exclusions }))).toContain(`Skipped: execute (off)\n\n${exclusions}\n\n## What this PR does`)
  expect(renderRecord(record({ exclusions: undefined }))).not.toContain('excluded from the diffs')
  const trivial = record({ exclusions, review: { ...record().review, findings: [] }, prose: { trivial: 'Trivial: bump a vendored library.' } })
  expect(renderRecord(trivial)).toBe(`Trivial: bump a vendored library. ${exclusions}\n`)
})

describe('deepReasons', () => {
  it('lists a question the stages each raised once, naming who raised it', () => {
    const reasons = deepReasons(0, 0, {
      plan: '## Needs Deep\n- Whether mobile phone edits that go through the offline outbox carry the new flag, or silently drop a turned-off switch\n',
      explain: '## Needs Deep\n- Whether mobile phone edits that go through the offline outbox (sync model) carry the new flag, or silently drop a turned-off switch\n- Whether the public API should edit the new flag\n',
      audit: '## Needs Deep\n- Whether phone edits through the mobile offline outbox carry the new flag or silently drop a switch turned off\n',
    })
    expect(reasons).toEqual([
      'the planner, the explainer and the audit flagged: Whether mobile phone edits that go through the offline outbox carry the new flag, or silently drop a turned-off switch',
      'the explainer flagged: Whether the public API should edit the new flag',
    ])
  })

  it('suggests Deep only for a Blocker, a removed-behaviour gap or the explainer\'s Needs Deep list', () => {
    expect(deepReasons(0, 0, '## What the diff does\nSaves.\n## Needs Deep\nnone\n')).toEqual([])
    expect(deepReasons(0, 0, '## Needs Deep\n- _none_\n## Nearby leads\n- src/a.ts:1')).toEqual([])
    expect(deepReasons(0, 0)).toEqual([])
    expect(deepReasons(2, 1, '## Needs Deep\n- Token refresh crosses tenants\n## Nearby leads\nnone')).toEqual([
      '2 blockers', '1 removed behaviour not fully replaced', 'the explainer flagged: Token refresh crosses tenants',
    ])
  })

  it('treats any none-note under Needs Deep as empty (#86)', () => {
    for (const note of ['none', 'None.', '_none_', '- none.', '(none — nothing outside scope)', '_(none: every risk is in scope)_', 'None — nothing outside scope', 'none: in scope', '*None*', 'None (all in scope)']) {
      expect(isNoneNote(note.replace(/^- /, ''))).toBe(true)
      expect(deepReasons(0, 0, `## Needs Deep\n${note}\n## Nearby leads\nnone`)).toEqual([])
    }
    for (const note of ['n/a', 'Nothing to add.', 'nothing past scope', 'No risks past scope.', 'No further leads']) expect(isNoneNote(note)).toBe(true)
    for (const reason of ['None of the retry paths are tested', 'Nonempty filters bypass the tenant check', 'Token refresh crosses tenants', 'No retry on timeout', 'Nothingness is a valid name']) {
      expect(isNoneNote(reason)).toBe(false)
    }
    expect(deepReasons(0, 0, '## Needs Deep\n- (none — nothing outside scope)\n- Renames across src/legacy\n')).toEqual(['the explainer flagged: Renames across src/legacy'])
  })

  it('reads Needs Deep from plan.md and audit.md too', () => {
    expect(deepReasons(0, 0, { plan: '## Cases\n| P1 |\n## Needs Deep\n- The cron path\n', explain: '## Needs Deep\nnone\n', audit: '## Needs Deep\n- Malformed exclude values.\n' })).toEqual([
      'the planner flagged: The cron path', 'the audit flagged: Malformed exclude values',
    ])
  })

  it('renders the Deep suggested line with a single period', () => {
    const line = deepSuggestion(deepReasons(0, 0, '## Needs Deep\n- Excluded test names leak to the planner.\n- Renames across src/legacy;\n'))
    expect(line).toBe('Deep suggested: the explainer flagged: Excluded test names leak to the planner; the explainer flagged: Renames across src/legacy. Rerun with --deep for per-hunk explanation, nearby search and verification of every claim.')
    expect(line).not.toMatch(/\.\./)
    expect(deepSuggestion([])).toBeNull()
  })
})

describe('inlineNote', () => {
  it('names each subagent stage the coordinator ran inline, with its reason', () => {
    expect(inlineNote([{ stage: 'plan' }, { stage: 'explain', inlineReason: 'codex exec cannot spawn agents' }, { stage: 'nearby', inlineReason: null }]))
      .toBe('Ran inline instead of in a subagent: explain (codex exec cannot spawn agents)')
    expect(inlineNote([{ stage: 'explain' }])).toBe('')
  })
})

it('cites uncommitted work as local snapshot locations, never GitHub links to the snapshot', () => {
  const { review } = record()
  const rendered = renderRecord(record({
    review: { ...review, specVersion: '1.0', subject: { repository: 'example/tasks', kind: 'uncommitted', base: 'b'.repeat(40), head: 'c'.repeat(40) } },
    stageNotes: [localHeadNote('uncommitted', 'c'.repeat(40))],
    prose: { ...record().prose, summary: "- Save tasks on submission.\n\n## How it's built\n| Change | Where | Why |\n|---|---|---|\n| Save | `src/task.ts:12` | Intent |" },
  }))!
  expect(rendered).toContain('**Evidence:** `src/task.ts:12` · A retry can save a second task.')
  expect(rendered).toContain('`git show cccccccccccc:<path>`')
  expect(rendered).not.toContain('https://github.com')
  expect(reportProblems(rendered, undefined, { localHead: 'c'.repeat(40), refuseLinks: true })).toEqual([])
})

it('cites a commit GitHub does not have yet as local locations', () => {
  const { review } = record()
  const subject = { repository: 'example/tasks', kind: 'commit' as const, base: 'b'.repeat(40), head: 'd'.repeat(40) }
  const rendered = renderRecord(record({
    review: { ...review, specVersion: '1.0', subject }, localHead: 'd'.repeat(40), stageNotes: [localHeadNote('commit', 'd'.repeat(40))],
  }))!
  expect(rendered).toContain('**Evidence:** `src/task.ts:12` ·')
  expect(rendered).toContain('Locations are at dddddddddddd, which was not on GitHub when this report was first rendered')
  // Once pushed, the same subject links to GitHub.
  expect(renderRecord(record({ review: { ...review, specVersion: '1.0', subject } }))).toContain(`/blob/${'d'.repeat(40)}/src/task.ts#L12`)
})

describe('focusReasonsFor', () => {
  const guide = [{ path: 'src/a.ts', group: 'Read closely' as const }, { path: 'src/b.ts', group: 'Skim' as const }]

  it('drops a reason for a file that moved out of Read closely, instead of refusing the render (#121)', () => {
    expect(focusReasonsFor({ 'src/a.ts': 'Saves the draft.', 'src/b.ts': 'Was a removal.' }, guide)).toEqual({ reasons: { 'src/a.ts': 'Saves the draft.' }, dropped: ['src/b.ts'] })
  })

  it('still refuses a path that is not a changed file, or a bad reason, naming the path', () => {
    expect(() => focusReasonsFor({ 'src/c.ts': 'Typo.' }, guide)).toThrow(/not a changed file: "src\/c.ts"/)
    expect(() => focusReasonsFor({ 'src/a.ts': 'two\nlines' }, guide)).toThrow(/fix the reason for "src\/a.ts"/)
    expect(() => focusReasonsFor(['src/a.ts'], guide)).toThrow(/focusReasons must map/)
  })
})
