// How the TUI reads a delivered run that never finished (#153): waiting for you, never running, its clock stopped at the report.
import { runState, waitsForYou } from '../../../scripts/tui/model'
import { deliveredAt, deliveredLines, runElapsed, runLine, type RunProgress, type StageProgress } from '../../../scripts/tui/progress'

const T = (minutes: number) => new Date(Date.parse('2026-11-25T10:00:00.000Z') + minutes * 60_000).toISOString()
const stage = (name: StageProgress['stage'], state: StageProgress['state'], startedAt?: number, endedAt?: number): StageProgress => ({
  stage: name, state, waitingOn: [], ready: false,
  ...(startedAt === undefined ? {} : { startedAt: T(startedAt) }), ...(endedAt === undefined ? {} : { endedAt: T(endedAt) }),
})

function progress(over: Partial<RunProgress> = {}): RunProgress {
  return {
    run: { id: '7-1', state: 'active', subject: 'PR #7', pr: 7, target: 'pr-7', level: 'standard', codeFindings: true, createdAt: T(0), finishedAt: null, findings: 0, head: 'abc', deliveredAt: T(20) },
    state: 'active', mode: 'interactive', activity: 'ready', createdAt: T(0), finishedAt: null,
    stages: [stage('plan', 'done', 0, 5), stage('report', 'done', 10, 20), stage('handoff', 'skipped'), { ...stage('finish', 'pending'), ready: true }],
    budget: { tokens: null, used: null, measured: false, recorded: null, state: 'none', decision: null, checkpoint: false, optionalPending: [] },
    revert: { state: 'off', text: 'off' },
    ...over,
  }
}

const DAYS = 3 * 86_400_000

describe('a delivered run in the TUI', () => {
  it('stops its clock at the report, however long it then waits', () => {
    const now = Date.parse(T(20)) + DAYS
    expect(deliveredAt(progress())).toBe(Date.parse(T(20)))
    expect(runElapsed(progress(), now)).toBe('20m 00s')
    // Still going before the report: the clock runs.
    const going = progress({ stages: [stage('plan', 'done', 0, 5), stage('report', 'running', 10)] })
    expect(runElapsed({ ...going, run: { ...going.run, deliveredAt: undefined } }, Date.parse(T(30)))).toBe('30m 00s')
    // A hand-off after the report: the clock runs on through it, and stops at its end.
    const handoff = progress({ run: { ...progress().run, deliveredAt: undefined }, stages: [stage('report', 'done', 10, 20), stage('handoff', 'running', 20)] })
    expect(runElapsed(handoff, Date.parse(T(25)))).toBe('25m 00s')
    const handedOff = progress({ run: { ...progress().run, deliveredAt: T(30) }, stages: [stage('report', 'done', 10, 20), stage('handoff', 'done', 20, 30), stage('finish', 'pending')] })
    expect(runElapsed(handedOff, now)).toBe('30m 00s')
  })

  it('adds closeout’s own time once it ran, not the days the run waited for it', () => {
    const finished = progress({
      state: 'finished', finishedAt: new Date(Date.parse(T(20)) + DAYS).toISOString(),
      stages: [stage('plan', 'done', 0, 5), stage('report', 'done', 10, 20), stage('finish', 'done', 60 * 24 * 3, 60 * 24 * 3 + 2)],
    })
    expect(runElapsed(finished, Date.now())).toBe('22m 00s')
    const withHandoff = progress({ ...finished, stages: [stage('report', 'done', 10, 20), stage('handoff', 'done', 20, 30), stage('finish', 'done', 30, 32)] })
    expect(runElapsed(withHandoff, Date.now())).toBe('32m 00s')
    expect(runLine(finished, Date.now())).toEqual({ text: 'Finished in 22m 00s', tone: 'good' })
  })

  it('counts closeout begun after a wait from the delivery, not from the days between', () => {
    const began = 60 * 24 * 3
    const closing = progress({ run: { ...progress().run, deliveredAt: undefined }, stages: [stage('report', 'done', 10, 20), stage('handoff', 'skipped'), stage('finish', 'running', began)] })
    expect(runElapsed(closing, Date.parse(T(began + 2)))).toBe('22m 00s')
  })

  it('says it waits for you, and for what, never that it runs', () => {
    const waiting = progress({ activity: 'waiting', waitingFor: 'reviewer', waitingReason: 'the final report does not render: no intent.md' })
    expect(runLine(waiting, Date.now())).toEqual({ text: 'Delivered in 20m 00s · waiting for you: the final report does not render: no intent.md', tone: 'warn' })
    expect(deliveredLines(waiting)).toEqual(["Closeout couldn't finish it: the final report does not render: no intent.md. f tries again; x cancels it, keeping its work."])
    // Delivered before the CLI settled it: closeout is left, and F may finish it.
    expect(runLine(progress(), Date.now()).text).toBe('Delivered in 20m 00s · waiting for you: closeout')
    expect(deliveredLines(progress())).toEqual(['Only closeout is left: f finishes it.'])
    // More than closeout left (a hand-off to run): not delivered, so the line says what runs.
    const handoff = progress({ run: { ...progress().run, deliveredAt: undefined }, stages: [stage('report', 'done', 10, 20), stage('handoff', 'running', 20)] })
    expect(runLine(handoff, Date.parse(T(25))).text).toBe('Running handoff · 25m 00s')
    expect(deliveredLines(handoff)).toEqual([])
    const confirm = progress({ run: { ...progress().run, deliveredAt: undefined }, activity: 'waiting', waitingFor: 'confirmation', waitingReason: 'confirm the estimate', stages: [stage('plan', 'pending')] })
    expect(runLine(confirm, Date.parse(T(5))).text).toBe('Waiting for you: confirm the estimate; x cancels it · 5m 00s')
  })

  it('reads a stale run as expired', () => {
    const stale = progress({ state: 'abandoned', disposition: 'stale', dispositionDetail: 'PR #7 is closed', dispositionAt: T(30), stages: [stage('plan', 'done', 0, 5)] })
    expect(runLine(stale, Date.now())).toEqual({ text: 'Expired: PR #7 is closed', tone: 'warn' })
  })

  it('names where a run stands in a word: waiting for you, running, expired, cancelled', () => {
    expect(waitsForYou({ state: 'active', waitingFor: 'reviewer', waitingReason: '1 issue draft' })).toBe('1 issue draft')
    expect(waitsForYou({ state: 'active', deliveredAt: T(20) })).toBe('closeout')
    expect(waitsForYou({ state: 'active' })).toBeUndefined()
    // A question asked mid-review is no closeout.
    expect(waitsForYou({ state: 'active', waitingFor: 'reviewer' })).toBe('your answer')
    expect(waitsForYou({ state: 'finished', deliveredAt: T(20) })).toBeUndefined()
    expect(runState({ state: 'active', deliveredAt: T(20) })).toBe('waiting for you')
    expect(runState({ state: 'active', waitingFor: 'confirmation' })).toBe('waiting for you')
    expect(runState({ state: 'active' })).toBe('running')
    expect(runState({ state: 'abandoned', disposition: 'stale' })).toBe('expired')
    expect(runState({ state: 'abandoned', disposition: 'cancelled' })).toBe('cancelled')
  })
})
