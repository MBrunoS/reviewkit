/**
 * `reviewkit status --verbose`: this repository's finished reviews. A short summary by
 * default; `--json` writes the versioned export document and `--csv <kind>`
 * one flat table of it (stats-export.ts, docs/stats-export.md). Finding
 * outcome counts are precision inputs for the reader to judge, not a score.
 */
import { stripVTControlCharacters } from 'node:util'
import { usageError, type Args } from './args'
import { dbPath } from './repo'
import { repoRoot } from './run-context'
import { nonFindingHeadings } from './settled'
import { openDb, openRepoDb, type Db } from './db'
import type { RunFilter } from './history'
import { ANALYTICS_FLAGS, analyticsMain } from './analytics'
import { CSV_KINDS, statsCsv, statsExport, statsSummary, type CsvKind } from './stats-export'

export const STATS_USAGE = `usage: reviewkit status [--verbose | --json | --csv ${CSV_KINDS.join('|')} | --html [--out <file>] | --open] [--since <date>] [--pr <n>] [--all-repos]`

/**
 * `--since` as an ISO timestamp to compare with finish times. A bare date
 * (YYYY-MM-DD) means midnight UTC; anything else must carry a time and parse.
 */
export function parseSince(value: string): string | undefined {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const at = new Date(`${value}T00:00:00.000Z`)
    return Number.isFinite(at.getTime()) && at.toISOString().slice(0, 10) === value ? at.toISOString() : undefined
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return undefined
  const at = Date.parse(value)
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined
}

export function main({ positionals, values }: Args): void {
  if (values.html || values.open || values.out !== undefined) {
    if (values.json || values.csv !== undefined) usageError(`reviewkit status: choose one of --json, --csv or the page (--html, --open)\n${STATS_USAGE}`)
    return analyticsMain({ positionals, values: Object.fromEntries(ANALYTICS_FLAGS.filter((flag) => values[flag] !== undefined).map((flag) => [flag, values[flag]])) })
  }
  if (positionals.length) usageError(STATS_USAGE)
  const csv = values.csv
  if (csv !== undefined && (typeof csv !== 'string' || !(CSV_KINDS as string[]).includes(csv))) {
    usageError(`reviewkit status: --csv takes one of ${CSV_KINDS.join(', ')}\n${STATS_USAGE}`)
  }
  if (csv !== undefined && values.json) usageError(`reviewkit status: choose --json or --csv\n${STATS_USAGE}`)
  const filter: RunFilter = {}
  if (values.since !== undefined) {
    filter.since = parseSince(String(values.since))
    if (!filter.since) usageError(`reviewkit status: --since takes a date (2026-11-01) or an ISO time (2026-11-01T09:00Z)\n${STATS_USAGE}`)
  }
  if (values.pr !== undefined) {
    if (!/^[1-9]\d*$/.test(String(values.pr))) usageError(`reviewkit status: --pr takes a pull request number\n${STATS_USAGE}`)
    filter.pr = Number(values.pr)
  }
  // Across repositories, no checkout is needed: read the whole database.
  let db: Db
  // A repository's own non-findings file says which suggestions it already has.
  let headings: string[] | undefined
  if (values['all-repos']) db = openDb(dbPath())
  else {
    const root = repoRoot()
    const opened = openRepoDb(root)
    db = opened.db
    filter.repo = opened.repo
    headings = nonFindingHeadings(root)
  }
  try {
    const doc = statsExport(db, filter, { nonFindingHeadings: headings })
    if (values.json) console.log(JSON.stringify(doc, null, 2))
    else if (csv) process.stdout.write(statsCsv(doc, csv as CsvKind))
    else console.log(stripVTControlCharacters(statsSummary(doc).join('\n')))
  } finally {
    db.close()
  }
}
