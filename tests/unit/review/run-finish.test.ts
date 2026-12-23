// `reviewkit run finish` (#153, #154): finishing a delivered review from the command line when nothing needs the reviewer.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COMMAND_REGISTRY } from '../../../scripts/review/cli'
import { renderReport } from '../../../scripts/review/report'
import { FINISH_REASON, finishRefusal, finishRun } from '../../../scripts/review/run-finish'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import { getRun, reviewRecordOf, stagesOf, type Run } from '../../../scripts/review/run-records'
import { Refused, stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'
import { recordCheckResult } from '../../../scripts/review/manual'
import { holdRun } from './record'
import { openTasks } from '../../../scripts/review/finish-refusal'
import { lastFinished, saveUsageCollection, usageCollectionOf } from '../../../scripts/review/history'
import type { UsageCollection } from '../../../scripts/review/usage'

const SESSION = '11111111-2222-3333-4444-555555555555'
const CHECK = {
  id: 'M1', title: 'Offline retry', risk: 'H', kind: 'web', startingState: 'Editor signed in with an unsaved task.',
  steps: ['Set Network to Offline', 'Save the task', 'Restore Online'], expected: 'One task appears after the retry.',
  breakCondition: { notApplicable: 'Saving has no other path.' },
}

let dir: string
let repoDir: string
let db: Db
let repo: number
let base: string
let head: string
let pr = 0

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-run-finish-'))
  repoDir = join(dir, 'repo')
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repoDir, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '--quiet')
  writeFileSync(join(repoDir, 'src', 'values.ts'), 'export const value = 0\n')
  git('add', '.')
  git('commit', '-qm', 'Base')
  base = git('rev-parse', 'HEAD')
  writeFileSync(join(repoDir, 'src', 'values.ts'), 'export const value = 1\n')
  git('commit', '-qam', 'Value')
  head = git('rev-parse', 'HEAD')
  db = openDb(join(dir, 'state.db'))
  repo = ensureRepo(db, repoDir)
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

/** A run whose report is drafted and done, at the point a session stops after delivering it. */
function delivered({ prose = { trivial: 'Trivial: sets the value to 1.' } as Record<string, unknown>, report = true, handoff = 'skip' as 'skip' | 'pending', coordinatorSession: session, ...startOptions }: Partial<StartRun> & { coordinatorSession?: string; prose?: Record<string, unknown>; report?: boolean; handoff?: 'skip' | 'pending' } = {}): Run {
  pr++
  const result = startRun(db, { repo, pr, root: repoDir, base, mergeBase: base, head, level: 'standard', incremental: false, previous: null, skip: { nearby: 'off', execute: 'off' }, ...startOptions })
  if (!('started' in result)) throw new Error('expected a new run')
  const run = result.started
  if (session) holdRun(db, run.key, session)
  const ws = join(repoDir, run.workspace)
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'intent.md'), `# PR #${pr}: Set the value\nhttps://github.com/example/values/pull/${pr} — by @test\n`)
  writeFileSync(join(ws, 'plan.md'), '# Plan\n\n## Cases\n- Setting works.\n')
  writeFileSync(join(ws, 'report-prose.json'), JSON.stringify(prose))
  if (startOptions.waitingFor) return session ? getRun(db, repo, run.id)! : run
  for (const stage of ['plan', 'explain', 'audit'] as const) {
    stageStep(db, run.key, 'begin', stage, undefined, { session })
    stageStep(db, run.key, 'done', stage, undefined, { session })
  }
  if (!report) return getRun(db, repo, run.id)!
  renderReport(db, repo, run.id)
  stageStep(db, run.key, 'begin', 'report', undefined, { session })
  stageStep(db, run.key, 'done', 'report', undefined, { session })
  if (handoff === 'skip') stageStep(db, run.key, 'skip', 'handoff', 'off', { session })
  return getRun(db, repo, run.id)!
}

const finish = (run: Run, usage: UsageCollection | null = null) => finishRun(db, repo, run.id, { usage })
const refusalOf = (run: Run) => finishRefusal(db, getRun(db, repo, run.id)!)

describe('run finish', () => {
  it('is a user command, so the TUI may offer it', () => {
    expect(COMMAND_REGISTRY.find((entry) => entry.name === 'run finish')).toMatchObject({ audience: 'user', usage: 'run finish <run>' })
    expect(COMMAND_REGISTRY.find((entry) => entry.name === 'run cancel')).toMatchObject({ audience: 'user' })
    // Nothing hands a run back to an agent session any more (#158).
    expect(COMMAND_REGISTRY.find((entry) => entry.name === 'run resume')).toBeUndefined()
  })

  it('finishes a delivered run that needs no one: final report, finding statuses, finish done with its reason, and it becomes the baseline', () => {
    const run = delivered()
    expect(refusalOf(run)).toBeUndefined()
    const { run: after, usageRecorded } = finish(run)
    expect(usageRecorded).toBe(false)
    expect(after).toMatchObject({ state: 'finished', coordinatorSession: undefined, waitingFor: undefined })
    expect(stagesOf(db, run.key).find(({ stage }) => stage === 'finish')).toMatchObject({ state: 'done', reason: FINISH_REASON })
    expect((db.prepare('SELECT findings_tracked_at FROM runs WHERE key = ?').get(run.key) as { findings_tracked_at: string | null }).findings_tracked_at).not.toBeNull()
    expect(lastFinished(db, repo, run.pr)?.id).toBe(run.id)
    expect(refusalOf(run)).toBe(`run ${run.id} is already finished`)
    expect(() => finish(run)).toThrow(Refused)
  })

  it('takes over a run a session still owns, and ends its reviewer wait', () => {
    const run = delivered({ coordinatorSession: SESSION })
    db.prepare("UPDATE runs SET waiting_for = 'reviewer' WHERE key = ?").run(run.key)
    expect(finish(run).run).toMatchObject({ state: 'finished', coordinatorSession: undefined, waitingFor: undefined })
    // The session's next step hears the run is finished.
    expect(() => stageStep(db, run.key, 'begin', 'finish', undefined, { session: SESSION })).toThrow(/finished/)
  })

  it('records the usage collection it is given, as closeout', () => {
    const run = delivered()
    const usage = { schema: 1, collectedAt: '2026-11-26T00:00:00.000Z', phase: 'closeout', summary: { rows: [{}] }, gaps: [] } as unknown as UsageCollection
    expect(finish(run, usage).usageRecorded).toBe(true)
    expect(usageCollectionOf(db, run.key)).toMatchObject({ phase: 'closeout' })
  })

  it('says no usage was recorded when it keeps the better record already stored', () => {
    const run = delivered()
    const summary = (claude: number) => ({ start: '2026-11-26T00:00:00.000Z', sessions: { claude, codex: 0 }, rows: [], total: { calls: 0, tokens: {} } })
    const stored = { schema: 1, collectedAt: '2026-11-26T00:00:00.000Z', phase: 'report', summary: summary(2), gaps: [] } as unknown as UsageCollection
    saveUsageCollection(db, run.key, stored)
    expect(usageCollectionOf(db, run.key)).toMatchObject({ phase: 'report' })
    // Fewer sessions than the stored record: pruned logs, which must not replace it.
    const pruned = { ...stored, phase: 'closeout', summary: summary(1) } as unknown as UsageCollection
    expect(finish(run, pruned).usageRecorded).toBe(false)
    expect(usageCollectionOf(db, run.key)).toMatchObject({ phase: 'report' })
  })

  it('refuses, in one line, while the review is not delivered or something runs or waits', () => {
    const early = delivered({ report: false })
    expect(refusalOf(early)).toBe(`run ${early.id} has no finished report yet; cancel it with \`reviewkit run cancel ${early.id}\``)
    const confirming = delivered({ report: false, coordinatorSession: SESSION, waitingFor: 'confirmation' })
    expect(refusalOf(confirming)).toMatch(/waiting for its estimate to be confirmed/)
    // A pending hand-off no longer keeps a run open (#158): only one still running does.
    const handoff = delivered({ handoff: 'pending' })
    expect(refusalOf(handoff)).toBeUndefined()
    stageStep(db, handoff.key, 'begin', 'handoff')
    expect(refusalOf(handoff)).toBe(`handoff is still running in run ${handoff.id}; let it finish, or cancel the run`)
    const begun = delivered()
    stageStep(db, begun.key, 'begin', 'finish')
    expect(refusalOf(begun)).toMatch(/finish is still running/)
    const leased = delivered()
    db.prepare('UPDATE runs SET headless_lease_until = ? WHERE key = ?').run(Date.now() + 60_000, leased.key)
    expect(refusalOf(leased)).toBe(`ReviewKit's launcher still holds run ${leased.id}; wait for it to finish, or cancel the run`)
    // A lease that ran out means the launcher stopped: nothing will publish, so waiting is the wrong advice.
    const lapsed = delivered()
    db.prepare('UPDATE runs SET headless_lease_until = ? WHERE key = ?').run(Date.now() - 1, lapsed.key)
    expect(refusalOf(lapsed)).toBe(`run ${lapsed.id}'s launcher stopped before it released its report, so the run was interrupted; cancel it with \`reviewkit run cancel ${lapsed.id}\``)
    const cancelled = delivered()
    db.prepare("UPDATE runs SET state = 'abandoned', disposition = 'cancelled' WHERE key = ?").run(cancelled.key)
    expect(refusalOf(cancelled)).toBe(`run ${cancelled.id} is abandoned (cancelled); only an active run can be finished`)
  })

  it('finishes what a session would have waited on, saying what was left undone (#158)', () => {
    const pendingLine = delivered({ prose: { trivial: 'Trivial: sets the value to 1.', header: '**Hand-off:** pending, 1 check for the reviewer' } })
    expect(refusalOf(pendingLine)).toBeUndefined()
    const { undone } = finish(pendingLine)
    expect(undone).toBe('hand-off pending')
    expect(stagesOf(db, pendingLine.key).find(({ stage }) => stage === 'finish')).toMatchObject({ state: 'done', reason: `${FINISH_REASON}; left undone: hand-off pending` })
    expect(readFileSync(join(repoDir, pendingLine.workspace, 'report-prose.json'), 'utf8')).toContain("**Hand-off:** not done: the run was finished before the reviewer's results came in")

    const handoff = delivered({ handoff: 'pending' })
    expect(finish(handoff).undone).toBe('handoff pending')
    expect(stagesOf(db, handoff.key).find(({ stage }) => stage === 'handoff')).toMatchObject({ state: 'skipped' })

    // An unreadable report can't be finished: the final render says why.
    const unreadable = delivered()
    writeFileSync(join(repoDir, unreadable.workspace, 'report-prose.json'), '{')
    expect(refusalOf(unreadable)).toBeUndefined()
    expect(() => finish(unreadable)).toThrow(/the final report doesn't render/)
    expect(getRun(db, repo, unreadable.id)!.state).toBe('active')
  })

  it('finishes with the person’s later tasks open: a check without a result, a failed check, an unfiled draft (#158)', () => {
    const summary = 'Trivial: sets the value to 1.'
    const unchecked = delivered({ prose: { trivial: summary, manualChecks: [CHECK] } })
    expect(refusalOf(unchecked)).toBeUndefined()
    const failed = delivered({ prose: { trivial: summary, manualChecks: [{ ...CHECK, result: { status: 'fail', notes: 'Two tasks appeared.' } }] } })
    expect(refusalOf(failed)).toBeUndefined()
    const drafted = delivered()
    const issues = join(repoDir, drafted.workspace, 'issues')
    mkdirSync(issues)
    writeFileSync(join(issues, 'retry.md'), 'Retries duplicate tasks\n\nBody.\n')
    expect(refusalOf(drafted)).toBeUndefined()
    finish(drafted)
    expect(getRun(db, repo, drafted.id)!.state).toBe('finished')
    // The draft stays, and the finished run lists it.
    expect(openTasks(db, getRun(db, repo, drafted.id)!)).toMatchObject({ drafts: ['retry.md'] })
  })

  it('writes a result recorded with `reviewkit manual` before the finish into the final report (#158)', () => {
    const unchecked = delivered({ prose: { trivial: 'Trivial: sets the value to 1.', manualChecks: [CHECK] } })
    recordCheckResult(db, unchecked, 'M1', 'fail', 'Two tasks appeared.', { origin: 'cli' })
    recordCheckResult(db, unchecked, 'M1', 'pass', undefined, { origin: 'agent', host: 'codex' })
    // The final render writes the result, so the stored review and its files don't call M1 pending.
    finish(unchecked)
    expect(reviewRecordOf(db, unchecked.key)?.review?.manualChecks?.[0].result).toEqual({ status: 'pass', notes: '', checkedBy: 'via Codex' })
    const ws = join(repoDir, unchecked.workspace)
    expect((JSON.parse(readFileSync(join(ws, 'review.json'), 'utf8')) as { manualChecks: { result: unknown }[] }).manualChecks[0].result).toMatchObject({ status: 'pass' })
    if (existsSync(join(ws, 'checklist.md'))) expect(readFileSync(join(ws, 'checklist.md'), 'utf8')).toMatch(/\*\*Result:\*\* pass/)
    expect(openTasks(db, getRun(db, repo, unchecked.id)!)).toEqual({ checks: [], failed: [], drafts: [], post: false })
  })

  it('takes a result recorded after the finish, and the run lists the check as done', () => {
    const later = delivered({ prose: { trivial: 'Trivial: sets the value to 1.', manualChecks: [CHECK] } })
    finish(later)
    const finished = getRun(db, repo, later.id)!
    expect(openTasks(db, finished)).toMatchObject({ checks: ['M1'] })
    recordCheckResult(db, finished, 'M1', 'fail', 'Two tasks appeared.', { origin: 'cli' })
    expect(openTasks(db, finished)).toMatchObject({ checks: [], failed: ['M1'] })
    recordCheckResult(db, finished, 'M1', 'skip', undefined, { origin: 'cli' })
    expect(openTasks(db, finished)).toMatchObject({ checks: [], failed: [] })
  })

  it('changes nothing when the final render fails', () => {
    const run = delivered({ coordinatorSession: SESSION })
    writeFileSync(join(repoDir, run.workspace, 'intent.md'), '# Not a PR heading\n')
    expect(() => finish(run)).toThrow(/^the final report doesn't render: /)
    expect(getRun(db, repo, run.id)).toMatchObject({ state: 'active', coordinatorSession: SESSION })
    expect(stagesOf(db, run.key).find(({ stage }) => stage === 'finish')?.state).toBe('pending')
  })

  it('puts the final files back as they were when the finish stage refuses after the render', () => {
    const run = delivered({ prose: { trivial: 'Trivial: sets the value to 1.', manualChecks: [{ ...CHECK, result: { status: 'pass', notes: 'One task.' } }] } })
    const ws = join(repoDir, run.workspace)
    writeFileSync(join(ws, 'report.md'), 'the report as delivered\n')
    rmSync(join(ws, 'checklist.md'), { force: true })
    const review = readFileSync(join(ws, 'review.json'), 'utf8')
    // An output finish hashes that can't be read: the render succeeds, then the finish stage refuses.
    rmSync(join(ws, 'plan.md'))
    mkdirSync(join(ws, 'plan.md'))
    expect(() => finish(run)).toThrow(Refused)
    expect(getRun(db, repo, run.id)!.state).toBe('active')
    expect(readFileSync(join(ws, 'report.md'), 'utf8')).toBe('the report as delivered\n')
    expect(readFileSync(join(ws, 'review.json'), 'utf8')).toBe(review)
    expect(existsSync(join(ws, 'checklist.md'))).toBe(false)
  })
})
