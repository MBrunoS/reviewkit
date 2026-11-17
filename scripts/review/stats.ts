/**
 * `reviewkit stats [--json]`: what happened to this repository's findings,
 * per rule and per model (lifecycle.ts). Counts are precision inputs for the
 * reader to judge, not a quality score.
 */
import { stripVTControlCharacters } from 'node:util'
import { usageError, type Args } from './args'
import { findingStats } from './lifecycle'
import { repoRoot } from './run-context'
import { openRepoDb } from './state'

export function main({ positionals, values }: Args): void {
  if (positionals.length) usageError('usage: reviewkit stats [--json]')
  const { db, repo } = openRepoDb(repoRoot())
  try {
    const stats = findingStats(db, repo)
    if (values.json) {
      console.log(JSON.stringify(stats, null, 2))
      return
    }
    const columns = ['findings', 'filed', 'dismissed', 'resolved', 'unknown'] as const
    const table = (title: string, rows: { name: string; counts: Record<(typeof columns)[number], number> }[]) => [
      [title, ...columns.map((c) => c.toUpperCase())].join('\t'),
      ...rows.map(({ name, counts }) => [name, ...columns.map((c) => counts[c])].join('\t')),
    ]
    const lines = [
      `Finding outcomes from ${stats.runs.tracked} finished run${stats.runs.tracked === 1 ? '' : 's'} with statuses` +
        (stats.runs.untracked ? ` and ${stats.runs.untracked} older run${stats.runs.untracked === 1 ? '' : 's'} without (counted as unknown)` : '') +
        '. Counts per PR finding, not a quality score.',
    ]
    if (!stats.byRule.length) lines.push('No findings recorded in this repository.')
    else {
      lines.push('', ...table('RULE', stats.byRule.map(({ rule, ...counts }) => ({ name: rule, counts }))))
      lines.push('', ...table('MODEL', stats.byModel.map(({ model, ...counts }) => ({ name: model, counts }))))
    }
    console.log(stripVTControlCharacters(lines.join('\n')))
  } finally {
    db.close()
  }
}
