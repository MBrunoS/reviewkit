import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Mark, Review } from '../../../scripts/tui/model'
import type { Decision, OpenedRun, ReviewSource, RunSummary } from '../../../scripts/tui/source'

const fixtures = join(__dirname, '..', '..', 'fixtures', 'reviews-v0.8')
export const codeReview = (): Review => JSON.parse(readFileSync(join(fixtures, 'code-review.json'), 'utf8'))
export const qaReview = (): Review => JSON.parse(readFileSync(join(fixtures, 'testing-final.json'), 'utf8'))

/** A ReviewSource over fixture reviews instead of the state database; it records the decisions asked of it. */
export function fixtureSource(runs: { id: string; review: Review; finishedAt?: string }[]) {
  const decisions: { id: string; findingIds: string[]; decision: Decision; reason?: string; kind?: string }[] = []
  const marks = new Map<string, Map<string, Mark>>()
  const summary = ({ id, review, finishedAt }: (typeof runs)[number]): RunSummary => ({
    id, subject: review.subject.pullRequest ? `PR #${review.subject.pullRequest}` : 'commit', pr: review.subject.pullRequest ?? -1,
    target: `pr-${review.subject.pullRequest}`, level: review.level ?? 'standard', qa: review.purpose === 'testing',
    finishedAt: finishedAt ?? '2026-11-20T10:00:00.000Z', findings: review.findings.length,
  })
  const source: ReviewSource = {
    root: '/nonexistent-checkout',
    recent: () => runs.map(summary),
    open(id): OpenedRun {
      const run = runs.find((r) => r.id === id)
      if (!run) throw new Error(`no run ${id}`)
      return { run: summary(run), review: run.review, marks: new Map(marks.get(id)) }
    },
    async decide(id, findingIds, decision, reason, kind) {
      decisions.push({ id, findingIds, decision, reason, kind })
      const byRun = marks.get(id) ?? new Map<string, Mark>()
      for (const f of findingIds) byRun.set(f, { decision: decision === 'file' ? 'filed' : 'dismissed', ...(kind ? { kind } : {}), ...(reason ? { reason } : {}) })
      marks.set(id, byRun)
      return [`run ${id}: ${findingIds.length} finding ${decision === 'file' ? 'filed' : 'dismissed'}${kind ? ` (${kind})` : ''}`]
    },
    close() {},
  }
  return { source, decisions }
}
