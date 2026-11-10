/**
 * Mark the start of a review stage, for `reviewkit usage`:
 *
 *   reviewkit stage <pr> <stage>
 *
 * Prints `PR #<pr>: <stage> stage`. Refuses `nearby` until this run's
 * `audit.md` is written: it must be newer than the workspace's `meta.json`.
 */
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { usageError, type Args } from './args'

export const STAGE_NAMES = ['plan', 'explain', 'audit', 'execute', 'nearby', 'report', 'handoff', 'finish'] as const

export function main({ positionals }: Args): void {
  const [pr, stage] = positionals
  if (positionals.length !== 2 || !/^\d+$/.test(pr) || !(STAGE_NAMES as readonly string[]).includes(stage)) {
    usageError('usage: reviewkit stage <pr> <stage>')
  }
  const ws = join('.review', `pr-${pr}`)
  if (stage === 'nearby') {
    const audit = join(ws, 'audit.md')
    const meta = join(ws, 'meta.json')
    if (!existsSync(audit) || statSync(audit).size === 0 || !existsSync(meta) || statSync(audit).mtimeMs < statSync(meta).mtimeMs) {
      console.error('reviewkit stage refused: complete audit.md for this run before starting nearby')
      process.exit(1)
    }
  }
  console.log(`PR #${pr}: ${stage} stage`)
}
