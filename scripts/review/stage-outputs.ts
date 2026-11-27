/**
 * What plan, audit and the revert check produced, read from their workspace
 * files when the stage is done and kept with the run (#149, step 3). Their
 * value is in the cases and verdicts the report turns into findings, so
 * `sourceStages` alone makes them look cheap or useless; these counts are
 * what stage yield and `compare --pairs` show beside their findings.
 *
 * Recorded when plan or audit is marked done, since the workspace may be
 * trimmed after finish. Recording never refuses or fails the stage: a missing
 * file, section or table reads as null, never as zero. A stage redone after a
 * failure keeps only its last result.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Db } from './db'

export interface PlanOutputs {
  /** Rows of plan.md's case table: rows whose first cell is a case ID (P1, P2…). Null without such a table. */
  casesPlanned: number | null
  /** Of those, the rows whose Risk column says H (High). Null without a Risk column. */
  highRiskCases: number | null
}

export interface AuditOutputs {
  /** From audit.md's `Mapped: <n> of <m> plan cases have a test` line. Null when the audit wrote none (audits before #149). */
  casesMapped: number | null
  /** The `<m>` of that line: the cases the audit assessed. */
  casesAssessed: number | null
  /** Items under `## Untested high-risk cases`: 0 for an explicit `none`, null when the section is missing or empty. */
  untestedHighRisk: number | null
  /**
   * The revert check's tests by verdict (revert-check.json `summary`), when it
   * ran on this run's head and applied. These count tests, not plan cases: only
   * the audit's prose maps tests to cases. Null when it didn't run or didn't apply.
   */
  revertTests: Record<string, number> | null
}

export interface StageOutputs {
  plan?: PlanOutputs
  audit?: AuditOutputs
}

const read = (path: string): string | null => {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : null
  } catch {
    return null
  }
}

/** A markdown table row's cells, without the outer pipes, emphasis or code marks. */
const cells = (line: string): string[] | null => {
  const trimmed = line.trim()
  if (!trimmed.startsWith('|')) return null
  return trimmed.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim().replace(/\*\*|`/g, '').trim())
}

/** plan.md's case table: rows whose first cell is a case ID, and the Risk column if the header names one. */
export function planOutputs(text: string | null): PlanOutputs {
  if (text === null) return { casesPlanned: null, highRiskCases: null }
  let risk = -1
  let planned = 0
  let high = 0
  for (const line of text.split(/\r?\n/)) {
    const row = cells(line)
    if (!row) continue
    if (/^ID$/i.test(row[0] ?? '')) {
      risk = row.findIndex((cell) => /^risk$/i.test(cell))
      continue
    }
    if (!/^P\d+$/i.test(row[0] ?? '')) continue
    planned++
    if (risk >= 0 && /^H(?:igh)?\b/i.test(row[risk] ?? '')) high++
  }
  return planned ? { casesPlanned: planned, highRiskCases: risk >= 0 ? high : null } : { casesPlanned: null, highRiskCases: null }
}

const label = (line: string) => line.trim().replace(/^(?:#{1,6}\s+|[-*]\s+)/, '').replace(/\*\*/g, '').trim()

/** The list items under a heading: 0 for an explicit `none`, null when the heading is missing, repeated or has nothing under it. */
export function listCount(text: string, heading: string): number | null {
  const lines = text.split(/\r?\n/)
  const at = lines.flatMap((line, index) => /^#{1,6}\s/.test(line.trim()) && label(line) === heading ? [index] : [])
  if (at.length !== 1) return null
  const body: string[] = []
  for (const line of lines.slice(at[0] + 1)) {
    if (/^#{1,6}\s/.test(line.trim())) break
    if (line.trim()) body.push(line.trim())
  }
  if (!body.length) return null
  if (body.every((line) => /^(?:[-*]\s*)?_?none\.?_?$/i.test(line))) return 0
  const items = body.filter((line) => /^(?:[-*]|\d+[.)])\s+/.test(line)).length
  // Prose with no list: one case per line.
  return items || body.length
}

/** audit.md's mapping line, its untested high-risk cases, and the revert check's verdicts at this head. */
export function auditOutputs(text: string | null, revert: string | null, head: string): AuditOutputs {
  const mapped = text === null ? null : /^\s*(?:[-*]\s*)?(?:\*\*)?Mapped:?(?:\*\*)?:?\s*(\d+)\s+of\s+(\d+)\b/im.exec(text)
  let revertTests: Record<string, number> | null = null
  if (revert !== null) {
    try {
      const report = JSON.parse(revert) as { head?: unknown; applicable?: unknown; summary?: unknown }
      if (report.applicable === true && report.head === head && report.summary && typeof report.summary === 'object') {
        const entries = Object.entries(report.summary as Record<string, unknown>).filter((entry): entry is [string, number] => Number.isInteger(entry[1]) && (entry[1] as number) >= 0)
        revertTests = Object.fromEntries(entries)
      }
    } catch {
      revertTests = null
    }
  }
  return {
    casesMapped: mapped ? Number(mapped[1]) : null,
    casesAssessed: mapped ? Number(mapped[2]) : null,
    untestedHighRisk: text === null ? null : listCount(text, 'Untested high-risk cases'),
    revertTests,
  }
}

/** What `stage` produced, read from the run's workspace; undefined for a stage with nothing recorded here. */
export function readStageOutputs(run: { root: string; workspace: string; head: string }, stage: string): PlanOutputs | AuditOutputs | undefined {
  const ws = join(run.root, run.workspace)
  if (stage === 'plan') return planOutputs(read(join(ws, 'plan.md')))
  if (stage === 'audit') return auditOutputs(read(join(ws, 'audit.md')), read(join(ws, 'revert-check.json')), run.head)
  return undefined
}

/**
 * Record what a done plan or audit produced. Never throws: a stage is done
 * whether or not its outputs could be read, so a failure leaves no row.
 */
export function recordStageOutputs(db: Db, run: { key: number; root: string; workspace: string; head: string }, stage: string): void {
  try {
    const outputs = readStageOutputs(run, stage)
    if (!outputs) return
    db.prepare(`INSERT INTO stage_outputs (run, stage, outputs_json, recorded_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (run, stage) DO UPDATE SET outputs_json = excluded.outputs_json, recorded_at = excluded.recorded_at`)
      .run(run.key, stage, JSON.stringify(outputs), new Date().toISOString())
  } catch {
    // The stage is done regardless: its outputs stay unknown.
  }
}

/** A run's recorded outputs, by stage. Empty when none were recorded. */
export function stageOutputsOf(db: Db, key: number): StageOutputs {
  const rows = db.prepare('SELECT stage, outputs_json FROM stage_outputs WHERE run = ?').all(key) as { stage: string; outputs_json: string }[]
  const outputs: StageOutputs = {}
  for (const { stage, outputs_json } of rows) {
    try {
      if (stage === 'plan') outputs.plan = JSON.parse(outputs_json) as PlanOutputs
      if (stage === 'audit') outputs.audit = JSON.parse(outputs_json) as AuditOutputs
    } catch {
      // An unreadable row reads as not recorded.
    }
  }
  return outputs
}
