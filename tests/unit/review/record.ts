import type { Db } from '../../../scripts/review/db'
import { saveReviewRecord, type RenderableReview } from '../../../scripts/review/run-records'

/** Store a finished run's review as the report step does, with the render inputs a test has no reason to set filled in. */
export function saveReview(db: Db, key: number, record: Pick<RenderableReview, 'review'> & Partial<RenderableReview>): void {
  saveReviewRecord(db, key, { title: record.review.title ?? '', prose: {}, stageNotes: [], scopeUnknown: false, ...record })
}
