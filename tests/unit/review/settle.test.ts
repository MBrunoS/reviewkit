// Delivered reviews that never finished (#153): settled on delivery, and by the sweep at start and cleanup.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FINISH_USAGE, finishRefusal } from '../../../scripts/review/run-finish'
import { COMMAND_REGISTRY } from '../../../scripts/review/cli'
import { renderReport } from '../../../scripts/review/report'
import { AUTO_FINISH_REASON, closeoutLeft, describeSettled, settleDelivery, staleReason, sweepRuns } from '../../../scripts/review/settle'
import { DEFAULT_UNFINISHED_DAYS, mergeSettings, unfinishedDays } from '../../../scripts/review/settings'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import { getRun, runDetails, stagesOf, type Run, type RunConfig } from '../../../scripts/review/run-records'
import { publishHeadlessReview, stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'
import { lastFinished } from '../../../scripts/review/history'
import { failedChecksText, openTasks, POST_WAIT, tasksText } from '../../../scripts/review/finish-refusal'
import { actionsOf, recordAction } from '../../../scripts/review/actions'
import { declineSend } from '../../../scripts/review/post'

const SESSION = '11111111-2222-3333-4444-555555555555'
const DAY = 86_400_000
const later = (days: number) => Date.now() + days * DAY
/** A minute on: the sweep has no grace period any more (#158), so this is any later sweep. */
const idle = () => Date.now() + 60_000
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
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-settle-'))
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

type Options = Partial<StartRun> & { prose?: Record<string, unknown>; report?: boolean; handoff?: 'skip' | 'pending' | 'done'; drafts?: number; post?: boolean }

/** A run up to its report, as a session leaves it once it has delivered the report. */
function delivered({ prose = { trivial: 'Trivial: sets the value to 1.' }, report = true, handoff = 'skip', drafts = 0, post = false, ...over }: Options = {}): Run {
  pr++
  const config = post ? { post: true } as unknown as RunConfig : undefined
  const result = startRun(db, { repo, pr, root: repoDir, base, mergeBase: base, head, level: 'standard', incremental: false, previous: null, skip: { nearby: 'off', execute: 'off' }, ...(config ? { config } : {}), ...over })
  if (!('started' in result)) throw new Error('expected a new run')
  const run = result.started
  const ws = join(repoDir, run.workspace)
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'intent.md'), `# PR #${pr}: Set the value\nhttps://github.com/example/values/pull/${pr} — by @test\n`)
  writeFileSync(join(ws, 'plan.md'), '# Plan\n\n## Cases\n- Setting works.\n')
  writeFileSync(join(ws, 'report-prose.json'), JSON.stringify(prose))
  if (drafts) {
    mkdirSync(join(ws, 'issues'))
    for (let i = 1; i <= drafts; i++) writeFileSync(join(ws, 'issues', `draft-${i}.md`), `Follow-up ${i}\n\nSomething older than the PR.\n`)
  }
  const session = over.coordinatorSession
  if (over.waitingFor) return run
  for (const stage of ['plan', 'explain', 'audit'] as const) {
    stageStep(db, run.key, 'begin', stage, undefined, { session })
    stageStep(db, run.key, 'done', stage, undefined, { session })
  }
  if (!report) return getRun(db, repo, run.id)!
  renderReport(db, repo, run.id)
  stageStep(db, run.key, 'begin', 'report', undefined, { session })
  stageStep(db, run.key, 'done', 'report', undefined, { session })
  if (handoff === 'skip') stageStep(db, run.key, 'skip', 'handoff', 'off', { session })
  if (handoff === 'done') {
    stageStep(db, run.key, 'begin', 'handoff', undefined, { session })
    stageStep(db, run.key, 'done', 'handoff', undefined, { session })
  }
  return getRun(db, repo, run.id)!
}

const now = (run: Run) => getRun(db, repo, run.id)!
const stage = (run: Run, name: string) => stagesOf(db, run.key).find((s) => s.stage === name)!
const sweep = (options: Parameters<typeof sweepRuns>[2] = {}) => sweepRuns(db, repo, { usage: null, ...options })
const summary = () => `- Sets the value to 1.\n\n## How it's built\n| Change | Where | Why |\n|---|---|---|\n| Value | [src/values.ts:1](https://github.com/example/values/blob/${head}/src/values.ts#L1) | Intent |`
const handoffPending = () => ({ summary: summary(), header: '**Hand-off:** pending, 1 checks for the reviewer', manualChecks: [CHECK] })

describe('settling a delivered run', () => {
  it('finishes a run that needs no one on delivery, as closeout would, and it becomes the baseline', () => {
    const run = delivered({ coordinatorSession: SESSION })
    expect(closeoutLeft(db, run)).toBe(true)
    const settled = settleDelivery(db, repo, run.id, { usage: null })
    expect(settled).toMatchObject({ outcome: 'finished', reason: 'delivered' })
    expect(now(run)).toMatchObject({ state: 'finished', coordinatorSession: undefined, waitingFor: undefined })
    expect(stage(run, 'finish')).toMatchObject({ state: 'done', reason: AUTO_FINISH_REASON })
    expect((db.prepare('SELECT findings_tracked_at FROM runs WHERE key = ?').get(run.key) as { findings_tracked_at: string | null }).findings_tracked_at).not.toBeNull()
    // The next incremental review of the PR builds on it.
    expect(lastFinished(db, repo, run.pr)?.id).toBe(run.id)
    expect(JSON.parse(readFileSync(join(repoDir, run.workspace, 'review.json'), 'utf8')).phase).toBe('final')
  })

  it('finishes a run with a pending hand-off line, saying it was not done: no session waits for it (#158)', () => {
    const handoff = delivered({ coordinatorSession: SESSION, prose: handoffPending(), handoff: 'done' })
    expect(settleDelivery(db, repo, handoff.id, { usage: null })).toMatchObject({ outcome: 'finished', reason: 'left undone: hand-off pending' })
    expect(now(handoff)).toMatchObject({ state: 'finished', waitingFor: undefined })
    expect(stage(handoff, 'finish')).toMatchObject({ reason: `${AUTO_FINISH_REASON}; left undone: hand-off pending` })
    expect(JSON.parse(readFileSync(join(repoDir, handoff.workspace, 'review.json'), 'utf8')).presentation.header).toMatch(/^\*\*Hand-off:\*\* not done/m)
  })

  it('waits, saying why, when the final report does not render', () => {
    const run = delivered()
    rmSync(join(repoDir, run.workspace, 'intent.md'))
    expect(settleDelivery(db, repo, run.id, { usage: null })).toMatchObject({ outcome: 'waiting', reason: expect.stringMatching(/^the final report does not render: /) })
    expect(runDetails(db, now(run), stagesOf(db, run.key))).toMatchObject({ activity: 'waiting', waitingFor: 'reviewer' })
  })

  it('finishes a run whose only open tasks are the person’s later ones: drafts, checks without a result, a failed check, a requested post (#158)', () => {
    const drafts = delivered({ coordinatorSession: SESSION, drafts: 2 })
    const checks = delivered({ prose: { summary: summary(), manualChecks: [CHECK] } })
    const failed = delivered({ prose: { summary: summary(), manualChecks: [{ ...CHECK, result: { status: 'fail', notes: 'the value stays 0' } }] } })
    const post = delivered({ post: true })
    for (const run of [drafts, checks, failed, post]) {
      expect(settleDelivery(db, repo, run.id, { usage: null })).toMatchObject({ outcome: 'finished', reason: 'delivered' })
      expect(now(run).state).toBe('finished')
    }
    // They stay the person's tasks, listed on the finished run.
    expect(openTasks(db, now(drafts))).toEqual({ checks: [], failed: [], drafts: ['draft-1.md', 'draft-2.md'], post: false })
    expect(openTasks(db, now(checks))).toMatchObject({ checks: ['M1'], failed: [] })
    expect(openTasks(db, now(failed))).toMatchObject({ checks: [], failed: ['M1'] })
    expect(openTasks(db, now(post))).toMatchObject({ post: true })
    expect(tasksText(openTasks(db, now(drafts)))).toBe('2 issue drafts')
    expect(tasksText(openTasks(db, now(checks)))).toBe('1 manual check (M1)')
    // A failed check is an outcome, said with the verdict: not a task, with nothing left to do (#158).
    expect(tasksText(openTasks(db, now(failed)))).toBeUndefined()
    expect(failedChecksText(openTasks(db, now(failed)))).toBe('1 manual check failed (M1)')
    expect(tasksText(openTasks(db, now(post)))).toBe(POST_WAIT)
    expect(tasksText(openTasks(db, delivered()))).toBeUndefined()
  })

  it('counts a requested post done once the whole report was sent, and a draft filed once its issue was, even without its Filed: line', () => {
    const run = delivered({ post: true, drafts: 1 })
    settleDelivery(db, repo, run.id, { usage: null })
    const who = { origin: 'cli' } as const
    // A single finding posted isn't the report; a send that never heard back isn't done either.
    recordAction(db, run, 'post', null, { status: 'sent', findingIds: ['F1'], token: 'a' }, who)
    recordAction(db, run, 'post', null, { status: 'unknown', findingIds: [], token: 'b' }, who)
    recordAction(db, run, 'issue', 'draft-1.md', { status: 'unknown', token: 'c' }, who)
    expect(openTasks(db, now(run))).toMatchObject({ drafts: ['draft-1.md'], post: true })
    recordAction(db, run, 'post', null, { status: 'sent', findingIds: [], token: 'd', url: 'https://github.com/example/values/pull/1#issuecomment-1' }, who)
    recordAction(db, run, 'issue', 'draft-1.md', { status: 'sent', token: 'e', url: null }, who)
    expect(openTasks(db, now(run))).toEqual({ checks: [], failed: [], drafts: [], post: false })
  })

  it('says a failed check in the final report it finishes with: never "nothing blocks" over it (#158)', () => {
    const run = delivered({ prose: { summary: summary(), manualChecks: [{ ...CHECK, result: { status: 'fail', notes: 'the value stays 0' } }] } })
    expect(settleDelivery(db, repo, run.id, { usage: null })).toMatchObject({ outcome: 'finished' })
    const report = readFileSync(join(repoDir, run.workspace, 'report.md'), 'utf8')
    expect(report).toMatch(/^\*\*0 blockers · 0 should fix · 0 test improvements · 0 follow-ups\*\*: \*\*1 manual check failed\*\*; no asks$/m)
    expect(report).not.toContain('nothing blocks')
    expect(report).toMatch(/^## Failed manual checks\n- \*\*M1\*\* \[H\] .+: the value stays 0$/m)
  })

  it('clears a draft and a requested post you decline, sending nothing (#158)', () => {
    const run = delivered({ post: true, drafts: 2 })
    settleDelivery(db, repo, run.id, { usage: null })
    const who = { origin: 'cli' } as const
    expect(openTasks(db, now(run))).toMatchObject({ drafts: ['draft-1.md', 'draft-2.md'], post: true })
    expect(declineSend(db, now(run), 'post', undefined, who)).toMatch(/declined the post/)
    expect(declineSend(db, now(run), 'issue', 'draft-1.md', who)).toMatch(/declined issues\/draft-1\.md/)
    expect(declineSend(db, now(run), 'issue', 'draft-1.md', who)).toMatch(/already declined/)
    expect(openTasks(db, now(run))).toMatchObject({ drafts: ['draft-2.md'], post: false })
    expect(() => declineSend(db, now(run), 'issue', 'draft-9.md', who)).toThrow(/has no draft draft-9\.md/)
    const plain = delivered()
    settleDelivery(db, repo, plain.id, { usage: null })
    expect(() => declineSend(db, now(plain), 'post', undefined, who)).toThrow(/wasn't started with --post/)
    // Declining sends nothing and holds no token: a preview and its token can still send it later.
    expect(actionsOf(db, now(run), ['post', 'issue']).every((action) => action.detail.status === 'declined' && action.detail.token === undefined)).toBe(true)
  })

  it('leaves a run alone while more than closeout is left, and once it is settled', () => {
    const handoff = delivered({ handoff: 'pending' })
    expect(closeoutLeft(db, handoff)).toBe(false)
    expect(settleDelivery(db, repo, handoff.id, { usage: null })).toBeUndefined()
    expect(now(handoff)).toMatchObject({ state: 'active', waitingFor: undefined })
    const early = delivered({ report: false })
    expect(settleDelivery(db, repo, early.id, { usage: null })).toBeUndefined()
    const done = delivered()
    settleDelivery(db, repo, done.id, { usage: null })
    expect(settleDelivery(db, repo, done.id, { usage: null })).toBeUndefined()
  })
})

describe('the sweep', () => {
  it('finishes a delivered run left over at once, with what it left undone: no grace period (#158)', () => {
    const left = delivered()
    const drafts = delivered({ drafts: 1 })
    const handoff = delivered({ prose: handoffPending(), handoff: 'done' })
    const settled = sweep()
    expect(settled.map(({ run, outcome, reason }) => [run.id, outcome, reason])).toEqual([
      [left.id, 'finished', 'delivered'],
      [drafts.id, 'finished', 'delivered'],
      [handoff.id, 'finished', 'left undone: hand-off pending'],
    ])
    expect(now(left).state).toBe('finished')
    expect(sweep({ now: idle() })).toEqual([])
  })

  it('finishes a run that waited for what no longer keeps it open, as runs from before #158 did', () => {
    const run = delivered({ drafts: 2 })
    // Recorded before #158: waiting for its drafts.
    db.prepare("UPDATE runs SET waiting_for = 'reviewer', waiting_reason = '2 issue drafts', waiting_since = ? WHERE key = ?").run(new Date().toISOString(), run.key)
    expect(sweep()).toMatchObject([{ run: { id: run.id }, outcome: 'finished', reason: 'delivered' }])
    expect(now(run).state).toBe('finished')
  })

  it('abandons an estimate never confirmed, once past the cutoff, as stale', () => {
    const run = delivered({ coordinatorSession: SESSION, waitingFor: 'confirmation' })
    expect(now(run)).toMatchObject({ waitingReason: 'confirm the estimate', waitingSince: expect.any(String) })
    expect(sweep()).toEqual([])
    expect(sweep({ now: later(DEFAULT_UNFINISHED_DAYS - 1) })).toEqual([])
    const settled = sweep({ now: later(DEFAULT_UNFINISHED_DAYS) })
    expect(settled).toMatchObject([{ outcome: 'abandoned', reason: `its estimate waited ${DEFAULT_UNFINISHED_DAYS} days for confirmation` }])
    expect(now(run)).toMatchObject({ state: 'abandoned', disposition: 'stale', dispositionDetail: settled[0].reason, waitingFor: undefined })
  })

  it('abandons a run that never reached its report, once idle past the cutoff, failing what still ran', () => {
    const run = delivered({ report: false })
    stageStep(db, run.key, 'begin', 'report')
    expect(sweep({ now: later(3), days: 3 })).toMatchObject([{ outcome: 'abandoned', reason: 'nothing happened to it for 3 days' }])
    expect(stage(run, 'report')).toMatchObject({ state: 'failed', reason: 'Run stale' })
  })

  it('finishes a stale delivered run with what it left undone', () => {
    const run = delivered({ prose: { ...handoffPending(), summary: summary() }, handoff: 'done', drafts: 1 })
    // Recorded before #158: waiting for the hand-off in a session.
    db.prepare("UPDATE runs SET waiting_for = 'reviewer', waiting_reason = 'hand-off pending', waiting_since = ? WHERE key = ?").run(new Date().toISOString(), run.key)
    const settled = sweep({ now: later(DEFAULT_UNFINISHED_DAYS) })
    expect(settled).toMatchObject([{ outcome: 'finished', reason: `finished as stale (it waited ${DEFAULT_UNFINISHED_DAYS} days for the reviewer); left undone: hand-off pending` }])
    expect(now(run).state).toBe('finished')
    expect(stage(run, 'finish')).toMatchObject({ state: 'done', reason: settled[0].reason })
    // The draft stays next to the report, unfiled.
    expect(readFileSync(join(repoDir, run.workspace, 'issues', 'draft-1.md'), 'utf8')).not.toContain('Filed:')
  })

  it('finishes a stale run with a pending hand-off: skipped, and the report says it was not done', () => {
    const run = delivered({ prose: handoffPending(), handoff: 'pending' })
    stageStep(db, run.key, 'begin', 'handoff')
    // Still running: not delivered, and not stale yet.
    expect(sweep()).toEqual([])
    const settled = sweep({ now: later(DEFAULT_UNFINISHED_DAYS) })
    expect(settled).toMatchObject([{ outcome: 'finished', reason: expect.stringContaining('left undone: handoff running') }])
    expect(now(run).state).toBe('finished')
    expect(stage(run, 'handoff')).toMatchObject({ state: 'skipped' })
    const review = JSON.parse(readFileSync(join(repoDir, run.workspace, 'review.json'), 'utf8'))
    expect(review.phase).toBe('final')
    expect(review.presentation.header).toMatch(/^\*\*Hand-off:\*\* not done/m)
    expect(review.manualChecks).toMatchObject([{ id: 'M1' }])
  })

  it('settles a run of a closed PR at once, and of a moved PR when nothing of it runs', () => {
    const closed = delivered({ report: false })
    const moved = delivered({ prose: handoffPending(), handoff: 'done' })
    db.prepare("UPDATE runs SET waiting_for = NULL WHERE key = ?").run(moved.key)
    const busy = delivered({ report: false })
    stageStep(db, busy.key, 'begin', 'report')
    const kept = delivered({ report: false })
    const open = new Map([[moved.pr, 'f'.repeat(40)], [busy.pr, 'f'.repeat(40)], [kept.pr, head]])
    // No grace period (#158): no session may still be at work on it.
    expect(staleReason(db, closed, { open })).toBe(`PR #${closed.pr} is closed`)
    const settled = sweep({ open })
    expect(settled.map(({ run, outcome, reason }) => [run.id, outcome, reason])).toEqual([
      [closed.id, 'abandoned', `PR #${closed.pr} is closed`],
      [moved.id, 'finished', `finished as stale (PR #${moved.pr} moved on to ffffffffffff); left undone: hand-off pending`],
    ])
    expect(now(busy).state).toBe('active')
    expect(now(kept).state).toBe('active')
    // Without the open PRs, only age counts.
    expect(staleReason(db, now(busy))).toBeUndefined()
  })

  it('finishes a stale headless draft without a person, as no baseline, and leaves a launcher’s claim alone (#158)', () => {
    const draft = delivered({ mode: 'headless', coordinatorSession: SESSION })
    publishHeadlessReview(db, draft.key, () => undefined, SESSION)
    expect(now(draft)).toMatchObject({ waitingFor: 'reviewer', waitingReason: 'the headless draft is ready to finish' })
    // A draft waits for a person to read it: not finished on the next sweep.
    expect(sweep()).toEqual([])
    expect(finishRefusal(db, now(draft))).toBeUndefined()
    expect(sweep({ now: later(DEFAULT_UNFINISHED_DAYS) })).toMatchObject([{ run: { id: draft.id }, outcome: 'finished', reason: expect.stringMatching(/^finished as stale/) }])
    expect(now(draft).state).toBe('finished')
    const review = JSON.parse(readFileSync(join(repoDir, draft.workspace, 'review.json'), 'utf8'))
    expect(review).toMatchObject({ phase: 'final', mode: 'headless' })
    expect(review).not.toHaveProperty('confirmedBy')
    // No one confirmed it: the next review of the PR doesn't build on it.
    expect(lastFinished(db, repo, draft.pr)).toBeUndefined()
    const leased = delivered({ mode: 'headless', coordinatorSession: SESSION })
    expect(sweep({ now: later(30) })).toEqual([])
    expect(now(leased).state).toBe('active')
  })

  it('changes nothing in a dry run, and says what it would do', () => {
    const left = delivered()
    const confirm = delivered({ coordinatorSession: SESSION, waitingFor: 'confirmation' })
    const settled = sweep({ dryRun: true, now: later(DEFAULT_UNFINISHED_DAYS) })
    expect(settled.map((item) => describeSettled(item, true))).toEqual([
      `run ${left.id}: would finish: finished as stale (nothing happened to it for ${DEFAULT_UNFINISHED_DAYS} days)`,
      `run ${confirm.id}: would abandon as stale: its estimate waited ${DEFAULT_UNFINISHED_DAYS} days for confirmation`,
    ])
    expect(now(left).state).toBe('active')
    expect(now(confirm).state).toBe('active')
    expect(sweep({ dryRun: true, now: later(1) }).map((item) => describeSettled(item, true))).toEqual([`run ${left.id}: would finish: delivered`])
  })
})

describe('the sweep, around a session still at work', () => {
  it('never settles a closed or moved PR’s run while a stage of it runs, short of the day cutoff', () => {
    const run = delivered({ report: false })
    stageStep(db, run.key, 'begin', 'report')
    expect(sweep({ open: new Map(), now: idle() })).toEqual([])
    expect(sweep({ open: new Map([[run.pr, 'f'.repeat(40)]]), now: idle() })).toEqual([])
    expect(now(run).state).toBe('active')
  })

  it('doesn’t retry a finish the final render refused on every sweep', () => {
    const run = delivered()
    rmSync(join(repoDir, run.workspace, 'intent.md'))
    const first = sweep({ now: idle() })
    expect(first).toMatchObject([{ outcome: 'waiting', reason: expect.stringMatching(/^the final report does not render/) }])
    expect(sweep({ now: idle() })).toEqual([])
    expect(sweep({ now: idle(), dryRun: true })).toEqual([])
  })

  it('goes on to the next run when one can’t be settled, and says which', () => {
    const broken = delivered()
    const fine = delivered()
    // The database refuses to finish it, as a full disk would.
    db.exec(`CREATE TRIGGER refuse_broken BEFORE UPDATE ON runs WHEN OLD.key = ${broken.key} BEGIN SELECT RAISE(ABORT, 'disk on fire'); END`)
    const errors: string[] = []
    const settled = sweep({ now: idle(), onError: (run, error) => errors.push(`${run.id}: ${error.message}`) })
    expect(settled).toMatchObject([{ run: { id: fine.id }, outcome: 'finished' }])
    expect(errors).toEqual([expect.stringMatching(new RegExp(`^${broken.id}: `))])
    expect(now(broken).state).toBe('active')
  })

  it('lets run finish finish a run started with --post: the post is a task on the finished run (#158)', () => {
    const run = delivered({ post: true })
    expect(finishRefusal(db, run)).toBeUndefined()
  })
})

describe('the cutoff setting', () => {
  it('defaults to a week, takes whole days from one, and clears back to the default', () => {
    expect(unfinishedDays(mergeSettings({}))).toBe(7)
    expect(unfinishedDays(mergeSettings({ retention: { unfinishedDays: 3 } }))).toBe(3)
    expect(unfinishedDays(mergeSettings({ retention: { unfinishedDays: null } }))).toBe(7)
    expect(() => mergeSettings({ retention: { unfinishedDays: 0 } })).toThrow(/unfinishedDays/)
    expect(() => mergeSettings({ retention: { unfinishedDays: 1.5 } })).toThrow(/unfinishedDays/)
  })
})

it("keeps run finish's usage line equal to the command table's", () => {
  expect(COMMAND_REGISTRY.find((entry) => entry.name === 'run finish')?.usage).toBe(FINISH_USAGE)
})
