// Manual check results after the report (#158): `reviewkit manual`, kept in run_actions, over the report's
// and checklist.md's own results, on active and finished runs, and never in the run's files.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actionsOf } from '../../../scripts/review/actions'
import { openDb, type Db } from '../../../scripts/review/db'
import { checklistMarkdown, type ManualCheck } from '../../../scripts/review/manual-checklist'
import { checkLine, checkResults, recordCheckResult, withRecorded } from '../../../scripts/review/manual'
import { getRun, type Run } from '../../../scripts/review/run-records'
import { codeReview, qaReview } from '../tui/fixtures'
import { makeRepo, seedRun } from '../tui/seed'

const CHECK = (id: string, over: Partial<ManualCheck> = {}): ManualCheck => ({
  id, title: `Check ${id}`, risk: 'H', kind: 'web', startingState: 'Signed in.', steps: ['Save the task'], expected: 'One task.',
  breakCondition: { notApplicable: 'No other path.' }, ...over,
})

let dir: string
let root: string
let dbFile: string
let db: Db
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-manual-'))
  root = makeRepo(join(dir, 'repo'))
  dbFile = join(dir, 'state.db')
})
afterEach(() => {
  db?.close()
  rmSync(dir, { recursive: true, force: true })
})

/** A finished code review whose report has `checks`. */
function finished(checks: ManualCheck[]): Run {
  const run = seedRun(dbFile, root, { ...codeReview(), manualChecks: checks } as ReturnType<typeof codeReview>)
  db = openDb(dbFile)
  return getRun(db, run.repo, run.id)!
}

describe('a run\'s manual checks and their results', () => {
  it('reads the report\'s results, then checklist.md\'s where the report has none, then the newest recorded one', () => {
    const run = finished([CHECK('M1'), CHECK('M2', { result: { status: 'pass', notes: 'Fine.' } }), CHECK('M3')])
    const ws = join(root, run.workspace)
    mkdirSync(ws, { recursive: true })
    const checklist = checklistMarkdown('Tasks', [CHECK('M1'), CHECK('M2'), CHECK('M3')]).replace(/(## M3[\s\S]*?)\*\*Result:\*\* pending/, '$1**Result:** skip')
    writeFileSync(join(ws, 'checklist.md'), checklist)
    expect(checkResults(db, run).map(({ id, status, note, from }) => [id, status, note, from])).toEqual([
      ['M1', 'pending', '', 'none'], ['M2', 'pass', 'Fine.', 'report'], ['M3', 'skip', '', 'checklist'],
    ])
    recordCheckResult(db, run, 'M2', 'fail', '  The banner says Error.  ', { origin: 'agent', host: 'claude' })
    recordCheckResult(db, run, 'M1', 'pass', undefined, { origin: 'tui' })
    const now = checkResults(db, run)
    expect(now.map(({ id, status, note, from, by }) => [id, status, note, from, by?.via ?? null])).toEqual([
      ['M1', 'pass', '', 'recorded', 'the TUI'], ['M2', 'fail', 'The banner says Error.', 'recorded', 'Claude Code'], ['M3', 'skip', '', 'checklist', null],
    ])
    expect(now.map(checkLine)).toEqual([
      'M1  pass     [H] Check M1  via the TUI',
      'M2  fail     [H] Check M2  (The banner says Error.)  via Claude Code',
      'M3  skip     [H] Check M3  from checklist.md',
    ])
    // The newest recorded result wins; every one stays in the log.
    recordCheckResult(db, run, 'M2', 'pass', 'Fixed by a reload.', { origin: 'cli' })
    expect(checkResults(db, run)[1]).toMatchObject({ status: 'pass', note: 'Fixed by a reload.', by: { via: 'the CLI' } })
    expect(actionsOf(db, run, ['manual']).map(({ subject, detail }) => [subject, detail])).toEqual([
      ['M2', { status: 'fail', note: 'The banner says Error.', replaced: { status: 'pass', notes: 'Fine.' } }],
      ['M1', { status: 'pass', replaced: { status: 'pending', notes: '' } }],
      ['M2', { status: 'pass', note: 'Fixed by a reload.', replaced: { status: 'pass', notes: 'Fine.' } }],
    ])
    // The run stays finished, and its files are untouched.
    expect(getRun(db, run.repo, run.id)!.state).toBe('finished')
    expect(readFileSync(join(ws, 'checklist.md'), 'utf8')).toBe(checklist)
    expect(withRecorded(db, run, [CHECK('M2', { result: { status: 'pass', notes: 'Fine.' } })])[0].result).toEqual({ status: 'pass', notes: 'Fixed by a reload.', checkedBy: 'via the CLI' })
  })

  it('takes the newer of a recorded result and checklist.md: an edit of the check after it was recorded wins', () => {
    const run = finished([CHECK('M1'), CHECK('M2')])
    const ws = join(root, run.workspace)
    mkdirSync(ws, { recursive: true })
    const checklist = checklistMarkdown('Tasks', [CHECK('M1'), CHECK('M2')])
    const edit = (id: string, result: string) => writeFileSync(join(ws, 'checklist.md'), readFileSync(join(ws, 'checklist.md'), 'utf8')
      .replace(new RegExp(`(## ${id}[\\s\\S]*?)\\*\\*Result:\\*\\* \\w+`), `$1**Result:** ${result}`))
    writeFileSync(join(ws, 'checklist.md'), checklist)
    edit('M1', 'fail')
    recordCheckResult(db, run, 'M1', 'pass', 'Works after the fix.', { origin: 'cli' })
    recordCheckResult(db, run, 'M2', 'skip', 'No staging.', { origin: 'cli' })
    // Recorded after the checklist said fail: the recorded pass stands.
    expect(checkResults(db, run).map(({ id, status, from }) => [id, status, from])).toEqual([['M1', 'pass', 'recorded'], ['M2', 'skip', 'recorded']])
    // M1's result edited in checklist.md since: that edit is newer, and wins; editing M1 leaves M2's recorded result alone.
    edit('M1', 'skip')
    expect(checkResults(db, run).map(({ id, status, from }) => [id, status, from])).toEqual([['M1', 'skip', 'checklist'], ['M2', 'skip', 'recorded']])
    expect(withRecorded(db, run, [CHECK('M1', { result: { status: 'skip', notes: '' } })])[0].result).toEqual({ status: 'skip', notes: '' })
    // Recording again makes the recorded one newer again.
    recordCheckResult(db, run, 'M1', 'pass', 'Checked twice.', { origin: 'cli' })
    expect(checkResults(db, run)[0]).toMatchObject({ status: 'pass', note: 'Checked twice.', from: 'recorded' })
  })

  it('refuses an unknown check, a fail without a note, a bad note, and a run without checks', () => {
    const run = finished([CHECK('M1')])
    const who = { origin: 'cli' } as const
    expect(() => recordCheckResult(db, run, 'M9', 'pass', undefined, who)).toThrow(`run ${run.id} has no manual check M9; its checks are M1`)
    expect(() => recordCheckResult(db, run, 'M1', 'fail', '  ', who)).toThrow('a fail needs --note: say what you saw')
    expect(() => recordCheckResult(db, run, 'M1', 'pass', 'two\nlines', who)).toThrow('--note must be one line')
    expect(() => recordCheckResult(db, run, 'M1', 'pass', 'red \u001b[31m', who)).toThrow('--note must not contain control characters')
    expect(() => recordCheckResult(db, run, 'M1', 'pass', 'x'.repeat(2001), who)).toThrow('longer than 2000')
    expect(() => recordCheckResult(db, run, 'M1', 'maybe' as never, undefined, who)).toThrow('unknown result maybe')
    expect(actionsOf(db, run)).toEqual([])
    db.close()
    const none = seedRun(dbFile, root, codeReview())
    db = openDb(dbFile)
    expect(() => recordCheckResult(db, getRun(db, none.repo, none.id)!, 'M1', 'pass', undefined, who)).toThrow(`run ${none.id} has no manual checks`)
    expect(checkResults(db, getRun(db, none.repo, none.id)!)).toEqual([])
  })

  it('refuses an active run before its report is done, and one a headless launcher holds', () => {
    const active = seedRun(dbFile, root, codeReview(), { finish: false })
    db = openDb(dbFile)
    const run = getRun(db, active.repo, active.id)!
    expect(() => recordCheckResult(db, run, 'M1', 'pass', undefined, { origin: 'cli' })).toThrow(/has no completed report yet/)
    db.prepare('UPDATE runs SET headless_lease_until = ? WHERE key = ?').run(Date.now() + 60_000, run.key)
    expect(() => recordCheckResult(db, run, 'M1', 'pass', undefined, { origin: 'cli' })).toThrow(/headless Phase A cannot record/)
    db.prepare("UPDATE runs SET headless_lease_until = NULL, state = 'abandoned' WHERE key = ?").run(run.key)
    expect(() => recordCheckResult(db, run, 'M1', 'pass', undefined, { origin: 'cli' })).toThrow(`run ${run.id} is abandoned`)
  })

  it('takes a QA run\'s checks, over the hand-off\'s own results', () => {
    const run = seedRun(dbFile, root, qaReview())
    db = openDb(dbFile)
    const saved = getRun(db, run.repo, run.id)!
    expect(checkResults(db, saved).map(({ id, status, from }) => [id, status, from])).toEqual([['M1', 'fail', 'report'], ['M2', 'pass', 'report']])
    recordCheckResult(db, saved, 'M1', 'pass', 'Retested after the fix.', { origin: 'agent', host: 'codex' })
    expect(checkResults(db, saved)[0]).toMatchObject({ status: 'pass', from: 'recorded', by: { via: 'Codex' } })
  })
})
