import type { Db } from '../../scripts/review/state'

// Old-schema fixtures start from a current database and remove later migrations.
export function dropOwnershipColumns(db: Db): void {
  dropDismissalKinds(db)
  db.exec('DROP TABLE targets; ALTER TABLE runs DROP COLUMN target')
  db.exec('ALTER TABLE stages DROP COLUMN inline_reason')
  db.exec('ALTER TABLE stages DROP COLUMN attempt; ALTER TABLE stages DROP COLUMN claimed_by; ALTER TABLE stages DROP COLUMN attempt_bound')
  for (const column of ['setup_scope', 'setup_pid', 'coordinator_session', 'waiting_for', 'disposition', 'disposition_at', 'disposition_detail', 'replaced_by']) {
    db.exec(`ALTER TABLE runs DROP COLUMN ${column}`)
  }
}

/** Undo schema 22: decisions without a dismissal kind. */
export function dropDismissalKinds(db: Db): void {
  db.exec('ALTER TABLE finding_status DROP COLUMN dismissal_kind')
}
