/**
 * What a hand-off preparation (`reviewkit run handoff`, handoff-drive.ts) leaves
 * behind and how it is read and stopped: its record, the prepared environment
 * in the checklist, and the app running in the worktree. Apart from the
 * command, so the TUI reads it without loading the command table.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sweepApp } from './app-sweep'
import { APP_WORKTREE_PREFIX } from './cleanup'
import { closeoutLeft } from './finish-refusal'
import { PREPARED_HEADING } from './handoff-prompt'
import { pidAlive } from './revert-job'
import type { Db } from './db'
import type { Run } from './run-records'

/** The record of the last hand-off preparation, in the run's workspace. */
export const HANDOFF_FILE = 'handoff.json'

export interface HandoffRecord {
  /** `preparing` while the launcher works, `ready` once the section is written, `failed` when it is not. */
  state: 'preparing' | 'ready' | 'failed'
  /** The launcher's process, which tells a preparation still going from one that died. */
  pid: number
  startedAt: string
  endedAt?: string
  reason?: string
}

const fileOf = (run: Pick<Run, 'root' | 'workspace'>) => join(run.root, run.workspace, HANDOFF_FILE)

/** The last preparation's record, or undefined when there is none or it is unreadable. */
export function readHandoff(run: Pick<Run, 'root' | 'workspace'>): HandoffRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(fileOf(run), 'utf8')) as Partial<HandoffRecord>
    return value.state === 'preparing' || value.state === 'ready' || value.state === 'failed'
      ? { state: value.state, pid: Number(value.pid), startedAt: String(value.startedAt), ...(value.endedAt ? { endedAt: value.endedAt } : {}), ...(value.reason ? { reason: value.reason } : {}) } : undefined
  } catch { return undefined }
}

export const saveHandoff = (run: Pick<Run, 'root' | 'workspace'>, record: HandoffRecord) => writeFileSync(fileOf(run), JSON.stringify(record, null, 2) + '\n')

/** The app worktree the run's execute and hand-off share. */
export const appWorktreeOf = (run: Pick<Run, 'id'>): string => join(tmpdir(), `${APP_WORKTREE_PREFIX}${run.id}`)

/**
 * Where the Prepared environment section sits in a checklist's lines: from its
 * heading to the next `## ` heading, or the end. Headings inside a code fence
 * are not headings (a start command's shell comment, a check's example), and
 * the section keeps whatever its lines end with.
 */
function sectionOf(lines: string[]): { start: number; end: number } | undefined {
  let fenced = false
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(?:```|~~~)/.test(lines[i])) { fenced = !fenced; continue }
    if (fenced) continue
    if (start < 0 && /^## Prepared environment\s*$/.test(lines[i])) start = i
    else if (start >= 0 && /^## /.test(lines[i])) return { start, end: i }
  }
  return start < 0 ? undefined : { start, end: lines.length }
}

/** The "Prepared environment" section of a checklist (its heading included), or undefined when it has none or none says anything. */
export function preparedEnvironment(checklist: string): string | undefined {
  const lines = checklist.split('\n')
  const at = sectionOf(lines)
  const body = at && lines.slice(at.start + 1, at.end).join('\n').replace(/\r/g, '').trim()
  return body ? `${PREPARED_HEADING}\n${body}` : undefined
}

/** The run's prepared environment, read from its checklist, or undefined. Never throws. */
export function environmentOf(run: Pick<Run, 'root' | 'workspace'>): string | undefined {
  try { return preparedEnvironment(readFileSync(join(run.root, run.workspace, 'checklist.md'), 'utf8')) } catch { return undefined }
}

/**
 * Why the app can't be prepared for this run now, or undefined: it is a
 * review with a delivered report (finished at delivery, or delivered and
 * still open) and a checklist, and no preparation of it is still going.
 * Read-only, so the TUI can say why not.
 */
export function handoffRefusal(db: Db, run: Run): string | undefined {
  if (run.mode !== 'interactive') return `run ${run.id} is a headless draft from an older ReviewKit: nothing prepares an app for it`
  const delivered = run.state === 'finished' || (run.state === 'active' && closeoutLeft(db, run))
  if (!delivered) return `run ${run.id} is ${run.state === 'active' ? 'still being reviewed' : run.state}: the app is prepared for a review whose report is delivered`
  if (run.headlessLeaseUntil !== undefined) return `ReviewKit's launcher still holds run ${run.id}`
  if (!existsSync(join(run.root, run.workspace, 'checklist.md'))) return `run ${run.id} has no manual checklist: there is nothing to prepare the app for`
  if (handoffStateOf(run) === 'preparing') return `the app for run ${run.id} is already being prepared`
  return undefined
}

/** What the app of the last preparation is doing: still being prepared (its launcher lives), or up. Undefined: no record, a failed one, or a stopped one. */
export function handoffStateOf(run: Pick<Run, 'root' | 'workspace'>): 'preparing' | 'ready' | undefined {
  const record = readHandoff(run)
  if (!record) return undefined
  if (record.state === 'ready') return 'ready'
  return record.state === 'preparing' && pidAlive(record.pid) ? 'preparing' : undefined
}

/**
 * Stop what a preparation left running in the app worktree: every process of
 * the person's whose working directory is in it, except those that were
 * already running when the preparation began (a shell they opened there).
 * `app.pids` is not read: PR code can write it. Anything started elsewhere is
 * the preparation's own note to stop (the Prepared environment section).
 * Returns the process ids it stopped.
 */
export function stopHandoffApp(run: Pick<Run, 'id' | 'root' | 'workspace'>): number[] {
  const record = readHandoff(run)
  if (!record) return []
  const since = Number.isNaN(Date.parse(record.startedAt)) ? undefined : new Date(record.startedAt)
  const stopped = sweepApp(appWorktreeOf(run), since)
  rmSync(fileOf(run), { force: true })
  noteStopped(run)
  return stopped
}

/** The note stopping the app leaves in the checklist's Prepared environment section, which outlives the app. */
export const STOPPED_NOTE = '_Stopped: this app is no longer running; prepare it again to test._'

/** Put STOPPED_NOTE under the Prepared environment heading, once. A checklist without the section is left as it is. */
function noteStopped(run: Pick<Run, 'root' | 'workspace'>): void {
  const file = join(run.root, run.workspace, 'checklist.md')
  try {
    const lines = readFileSync(file, 'utf8').split('\n')
    const at = sectionOf(lines)
    if (!at || lines.slice(at.start, at.end).some((line) => line.trim() === STOPPED_NOTE)) return
    lines.splice(at.start + 1, 0, STOPPED_NOTE, '')
    writeFileSync(file, lines.join('\n'))
  } catch { /* No checklist to note it in. */ }
}

/** Remove an earlier preparation's Prepared environment section from the checklist, so the next one replaces it. */
export function dropEnvironment(run: Pick<Run, 'root' | 'workspace'>): void {
  const file = join(run.root, run.workspace, 'checklist.md')
  try {
    const lines = readFileSync(file, 'utf8').split('\n')
    const at = sectionOf(lines)
    if (!at) return
    lines.splice(at.start, at.end - at.start)
    writeFileSync(file, lines.join('\n'))
  } catch { /* No checklist, nothing to drop. */ }
}
