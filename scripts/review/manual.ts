/**
 * A run's manual checks and their results, and recording one (`reviewkit
 * manual`, #158): pass, fail or skip, with a note, from the TUI, a shell or
 * an agent. A result is kept only in the run's action log (`run_actions`):
 * review.json, report.md and checklist.md are never edited, and a finished
 * run stays finished, until `run finish` writes them into its final report.
 * Reading a check's result takes the newer of the latest recorded one and
 * what checklist.md says (recordedWins), then what the report says.
 *
 * Loaded by the TUI too: it must not import cli.ts.
 */
import { safeText } from './safe-text'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { toUSVString } from 'node:util'
import { usageError, type Args } from './args'
import { actionOrigin, latestBySubject, originText, recordAction, type ActionOrigin, type RunAction } from './actions'
import { transaction, type Db } from './db'
import { checklistResults, manualCheckProblems, type ManualCheck } from './manual-checklist'
import { reportDone, reviewRecordOf, type Run } from './run-records'
import { Refused } from './run-lifecycle'
import { openRun } from './run-context'

export const RESULTS = ['pass', 'fail', 'skip'] as const
export type CheckResultStatus = (typeof RESULTS)[number]

/** One manual check as it stands now: its result, where that result comes from, and who recorded it when it was recorded here. */
export interface CheckResult {
  id: string
  title: string
  risk: ManualCheck['risk']
  status: 'pending' | CheckResultStatus
  note: string
  /** `report`: the review says it; `checklist`: checklist.md does; `recorded`: `reviewkit manual` (or the TUI) recorded it; `none`: no result yet. */
  from: 'none' | 'report' | 'checklist' | 'recorded'
  /** Who recorded it, and when: for a recorded result, and one `run finish` then wrote into the report. */
  by?: { via: string; at: string }
}

/** A note is one line of plain text, so it reads the same in the TUI, the log and a post. */
const NOTE_MAX = 2000

function noteProblem(note: string): string | undefined {
  if (note.length > NOTE_MAX) return `--note is longer than ${NOTE_MAX} characters`
  if (/[\r\n]/.test(note)) return '--note must be one line'
  // Control characters (escape sequences included) have no place in a note; the TUI would strip them anyway.
  if (/[\u0000-\u001F\u007F-\u009F]/.test(note)) return '--note must not contain control characters'
  if (note !== toUSVString(note)) return '--note must contain well-formed Unicode'
  return undefined
}

/** The run's checks as its report defined them (`report`), and with checklist.md's results read in (`withChecklist`). */
function readChecks(db: Db, run: Run): { report: ManualCheck[]; withChecklist: ManualCheck[] } | undefined {
  const ws = join(run.root, run.workspace)
  const read = (file: string): unknown => {
    try { return (JSON.parse(readFileSync(join(ws, file), 'utf8')) as { manualChecks?: unknown }).manualChecks } catch { return undefined }
  }
  const stored = run.state === 'finished' ? reviewRecordOf(db, run.key)?.review?.manualChecks : undefined
  const checks = stored ?? read('report-prose.json') ?? read('review.json')
  if (checks === undefined || manualCheckProblems(checks).length) return undefined
  const report = checks as ManualCheck[]
  const checklist = join(ws, 'checklist.md')
  try {
    return { report, withChecklist: existsSync(checklist) ? checklistResults(report, readFileSync(checklist, 'utf8')) : report }
  } catch {
    return { report, withChecklist: report }
  }
}

/**
 * The run's manual checks as its report defined them, with the results the
 * report and checklist.md give: a finished run's stored review, else the
 * workspace's report-prose.json, else its review.json. Undefined when the run
 * has no readable checks (none, or a report from before structured reports).
 */
export function definedChecks(db: Db, run: Run): ManualCheck[] | undefined {
  return readChecks(db, run)?.withChecklist
}

type ResultLike = { status: string; notes?: string; note?: string } | undefined
const sameResult = (a: ResultLike, b: ResultLike) =>
  (a?.status ?? 'pending') === (b?.status ?? 'pending') && (a?.notes ?? a?.note ?? '') === (b?.notes ?? b?.note ?? '')

/**
 * Whether a recorded result is the check's result now, over what `check`
 * (the report with checklist.md read in) says. The newer one wins: a result
 * recorded after the last edit stands, and an edit of the check's result in
 * checklist.md after it was recorded wins over it. The action keeps the
 * result it replaced (`replaced`); the check's result differing from that
 * means it was edited since. Actions from before `replaced` was kept win.
 * A check whose result is already the recorded one (a finish wrote it into
 * the report) reads as recorded.
 */
function recordedWins(check: ManualCheck, action: RunAction): boolean {
  const replaced = action.detail.replaced as ResultLike
  return replaced === undefined || sameResult(check.result, replaced) || sameResult(check.result, action.detail as ResultLike)
}

/**
 * `checks` (the report's, with checklist.md read in) with each one's newer
 * recorded result in place of its own (`recordedWins`): what `run finish`
 * reads to decide whether a check still needs the reviewer, and what its
 * final render writes into review.json, report.md and checklist.md.
 */
export function withRecorded(db: Db, run: Pick<Run, 'key'>, checks: ManualCheck[]): ManualCheck[] {
  const recorded = latestBySubject(db, run, ['manual'])
  return checks.map((check) => {
    const action = recorded.get(check.id)
    if (!action || !recordedWins(check, action)) return check
    const status = action.detail.status as CheckResultStatus
    const note = typeof action.detail.note === 'string' ? action.detail.note : ''
    return { ...check, result: { status, notes: note, checkedBy: `via ${originText(action)}` } }
  })
}

/** Each manual check of a run with its result now, in the report's order. Empty when it has none. */
export function checkResults(db: Db, run: Run): CheckResult[] {
  const read = readChecks(db, run)
  if (!read) return []
  const recorded = latestBySubject(db, run, ['manual'])
  return read.withChecklist.map((check, i): CheckResult => {
    const base = { id: check.id, title: check.title, risk: check.risk }
    const action = recorded.get(check.id)
    if (action && recordedWins(check, action)) {
      // Once `run finish` wrote it into the final report, the report says it too: it's no longer only recorded.
      const inReport = sameResult(read.report[i].result, action.detail as ResultLike)
      return {
        ...base, status: action.detail.status as CheckResultStatus, note: typeof action.detail.note === 'string' ? action.detail.note : '',
        from: inReport ? 'report' : 'recorded', by: { via: originText(action), at: action.at },
      }
    }
    const result = check.result
    if (!result || result.status === 'pending') return { ...base, status: 'pending', note: result?.notes ?? '', from: 'none' }
    // checklistResults keeps a result the report already has, and reads one from checklist.md only where it has none.
    const own = read.report[i].result
    return { ...base, status: result.status, note: result.notes, from: own && own.status !== 'pending' ? 'report' : 'checklist' }
  })
}

/**
 * Record a manual check's result (`reviewkit manual <run> <check> --result …`).
 * Allowed once the run's report is done, and after it finished; never while
 * a headless launcher holds it. A fail needs a note: what you saw. A later
 * result on the same check replaces the earlier one; both stay in the log.
 */
export function recordCheckResult(db: Db, run: Run, checkId: string, status: CheckResultStatus, note: string | undefined, who: ActionOrigin): CheckResult {
  if (!RESULTS.includes(status)) throw new Refused(`unknown result ${status}: use one of ${RESULTS.join(', ')}`)
  const text = note?.trim() ?? ''
  const problem = noteProblem(text)
  if (problem) throw new Refused(problem)
  if (status === 'fail' && !text) throw new Refused('a fail needs --note: say what you saw')
  return transaction(db, () => {
    const current = db.prepare('SELECT state, headless_lease_until FROM runs WHERE key = ?').get(run.key) as
      { state: Run['state']; headless_lease_until: number | null } | undefined
    if (!current || (current.state !== 'active' && current.state !== 'finished')) throw new Refused(`run ${run.id} is ${current?.state ?? 'missing'}`)
    if (current.state === 'active' && current.headless_lease_until !== null) throw new Refused('headless Phase A cannot record manual check results; the reviewer does')
    if (current.state === 'active' && !reportDone(db, run.key)) throw new Refused(`run ${run.id} has no completed report yet, so it has no manual checks to record`)
    const checks = definedChecks(db, { ...run, state: current.state })
    if (!checks?.length) throw new Refused(`run ${run.id} has no manual checks`)
    if (!checks.some((check) => check.id === checkId)) throw new Refused(`run ${run.id} has no manual check ${checkId}; its checks are ${checks.map((check) => check.id).join(', ')}`)
    // Keep the result this one replaces, so a later edit of checklist.md can be told apart and win (recordedWins).
    const before = checks.find((check) => check.id === checkId)!.result
    const replaced = { status: before?.status ?? 'pending', notes: before?.notes ?? '' }
    recordAction(db, run, 'manual', checkId, { status, ...(text ? { note: text } : {}), replaced }, who)
    return checkResults(db, { ...run, state: current.state }).find((check) => check.id === checkId)!
  })
}

const USAGE = 'usage: reviewkit manual <run> [--json] | manual <run> <check-id> --result pass|fail|skip [--note <text>]'

/** One check as a line: `M2  fail     [H] Login on Safari  (button does nothing)  via Codex`. */
export function checkLine(check: CheckResult): string {
  const note = check.note ? `  (${check.note})` : ''
  const from = check.by ? `  via ${check.by.via}` : check.from === 'checklist' ? '  from checklist.md' : ''
  // The title and note are agent- or person-written: no escape sequence reaches the terminal.
  return safeText(`${check.id}  ${check.status.padEnd(7)}  [${check.risk}] ${check.title}${note}${from}`)
}

/** `reviewkit manual <run> [<check-id> --result … [--note …]] [--json]`. */
export function main({ positionals, values }: Args): void {
  const [id, checkId, ...extra] = positionals
  const result = typeof values.result === 'string' ? values.result : undefined
  const note = typeof values.note === 'string' ? values.note : undefined
  if (!id || extra.length) usageError(USAGE)
  if (checkId === undefined && (result !== undefined || note !== undefined)) usageError(`${USAGE}\n--result and --note record one check's result: name it`)
  if (checkId !== undefined && result === undefined) usageError(`${USAGE}\nreviewkit manual: --result is required with a check id`)
  if (result !== undefined && !RESULTS.includes(result as CheckResultStatus)) usageError(`reviewkit manual: unknown --result ${result}: use one of ${RESULTS.join(', ')}`)
  const { db, run } = openRun(id)
  try {
    if (checkId !== undefined) {
      const saved = recordCheckResult(db, run, checkId, result as CheckResultStatus, note, actionOrigin())
      if (values.json) console.log(JSON.stringify(saved, null, 2))
      else console.log(`run ${run.id}: ${saved.id} recorded as ${saved.status}${saved.note ? ` (${saved.note})` : ''}`)
      return
    }
    const checks = checkResults(db, run)
    if (values.json) {
      console.log(JSON.stringify({ run: run.id, checks }, null, 2))
      return
    }
    if (!checks.length) {
      console.log(`run ${run.id} has no manual checks`)
      return
    }
    const open = checks.filter((check) => check.status === 'pending').length
    console.log(`run ${run.id}: ${checks.length} manual check${checks.length === 1 ? '' : 's'}${open ? `, ${open} without a result` : ', each with a result'}`)
    for (const check of checks) console.log(checkLine(check))
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    console.error(`reviewkit manual refused: ${error.message}`)
    process.exitCode = 1
  } finally {
    db.close()
  }
}
