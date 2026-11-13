import { compareFindings, reviewTiming } from '../../../scripts/review/compare'

const date = (seconds: number) => new Date(seconds * 1000).toISOString()

describe('review timing', () => {
  it('unions concurrent stages and keeps reviewer time out of automated work', () => {
    const span = (stage: string, start: number, end: number) =>
      ({ stage, state: 'done' as const, startedAt: date(start), endedAt: date(end) })
    const result = reviewTiming([
      span('plan', 0, 30), span('explain', 10, 40), span('audit', 30, 35),
      span('report', 40, 50), span('handoff', 51, 60), span('finish', 120, 140),
    ])
    expect(result).toMatchObject({
      automatedMs: 50_000, concurrentMs: 25_000, handoffMs: 9_000,
      beforeFinishMs: 60_000, finishMs: 20_000, missing: [],
    })
  })

  it('reports missing intervals without treating skipped stages as zero-duration work', () => {
    expect(reviewTiming([
      { stage: 'plan', state: 'done', startedAt: date(5), endedAt: date(1) },
      { stage: 'audit', state: 'skipped', startedAt: null, endedAt: date(6) },
    ])).toMatchObject({ automatedMs: null, missing: ['plan'], handoffMs: null, beforeFinishMs: null })
  })
})

describe('finding comparison', () => {
  it('matches identical code across runs with different IDs and shows changes to severity', () => {
    const finding = { findingId: 'a', path: 'index.ts', rule: 'retry', quote: 'save()', category: 'Blocker', risk: 'H' }
    const revised = { ...finding, findingId: 'b', risk: 'M' }
    const added = { ...finding, findingId: 'c', quote: 'send()' }
    expect(compareFindings([finding], [revised, added])).toEqual({
      added: [added], removed: [], matched: [{ before: finding, after: revised, changed: true }],
    })
  })
})
