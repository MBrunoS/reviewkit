// The TUI's data source against a real state database: what it reads is what status and
// finding status read, and f/d record decisions exactly as finding file|dismiss do.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COMMAND_REGISTRY } from '../../../scripts/review/cli'
import { recordDecision, runStatus } from '../../../scripts/review/lifecycle'
import { actionOrigin, actionsOf } from '../../../scripts/review/actions'
import { openDb, openRepoDb } from '../../../scripts/review/db'
import { getRun } from '../../../scripts/review/run-records'
import { postPreview } from '../../../scripts/review/post'
import { saveUsageCollection } from '../../../scripts/review/history'
import { keptCommands, waitingMessage } from '../../../scripts/review/process-group'
import { checkoutFile, editorCommand } from '../../../scripts/tui/editor'
import { RUN_ACTIONS } from '../../../scripts/tui/run-commands'
import { initialRun, openSource, progressOf, type SendRequest } from '../../../scripts/tui/source'
import { codeReview, qaReview } from './fixtures'
import { makeRepo, seedActive, seedRun } from './seed'

let dir: string
let root: string
const saved = { db: process.env.REVIEWKIT_STATE_DB, config: process.env.REVIEWKIT_CONFIG_DIR }
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-tui-'))
  root = makeRepo(join(dir, 'repo'))
  process.env.REVIEWKIT_STATE_DB = join(dir, 'state.db')
  // Settings and the PR code acknowledgement (#185): never the person's own.
  process.env.REVIEWKIT_CONFIG_DIR = join(dir, 'config')
})
afterEach(() => {
  if (saved.db === undefined) delete process.env.REVIEWKIT_STATE_DB
  else process.env.REVIEWKIT_STATE_DB = saved.db
  if (saved.config === undefined) delete process.env.REVIEWKIT_CONFIG_DIR
  else process.env.REVIEWKIT_CONFIG_DIR = saved.config
  rmSync(dir, { recursive: true, force: true })
})

const BLOCKER = '22222222-1111-4111-8111-222222222222'

describe('the TUI data source', () => {
  it('lists finished runs newest first and opens the latest, a PR, a target or a run', () => {
    const first = seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview(), { head: 'h1' })
    const second = seedRun(process.env.REVIEWKIT_STATE_DB!, root, qaReview(), { head: 'h2' })
    seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview(), { head: 'h3', finish: false })
    const source = openSource(root)
    try {
      const recent = source.recent()
      expect(recent.map((run) => run.id)).toEqual([second.id, first.id])
      expect(recent[1]).toMatchObject({ subject: 'PR #7', level: 'standard', codeFindings: true, findings: 5 })
      expect(initialRun(recent)).toBe(second.id)
      expect(initialRun(recent, '7')).toBe(second.id)
      expect(initialRun(recent, 'pr-7')).toBe(second.id)
      expect(initialRun(recent, first.id)).toBe(first.id)
      expect(initialRun([])).toBeUndefined()
      expect(() => initialRun(recent, '8')).toThrow(/PR #8 has no review here/)
      expect(() => initialRun(recent, 'nope')).toThrow(/not a run, PR or target: nope/)
      const opened = source.open(first.id)
      expect(opened.review?.findings).toHaveLength(5)
      expect(opened.marks.size).toBe(0)
      expect(() => source.open('7-3')).toThrow(/run 7-3 is active; the report browser opens finished reviews/)
      expect(() => source.open('7-9')).toThrow(/no run 7-9 in this repository/)
    } finally {
      source.close()
    }
  })

  it('files and dismisses through finding file|dismiss, and refuses what they refuse', async () => {
    const run = seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview())
    const source = openSource(root)
    try {
      expect(await source.decide(run.id, [BLOCKER], 'file', 'https://example.com/issues/1')).toEqual([`run ${run.id}: 1 finding filed`])
      await expect(source.decide(run.id, ['11111111-1111-4111-8111-111111111111'], 'dismiss', 'no', 'contradicted'))
        .rejects.toThrow(/--kind contradicted needs a --reason that cites the code/)
      await expect(source.decide(run.id, ['nope'], 'file')).rejects.toThrow(/no finding nope/)
      expect(await source.decide(run.id, ['11111111-1111-4111-8111-111111111111'], 'dismiss', 'Handled in src/task.ts:20', 'contradicted'))
        .toEqual([`run ${run.id}: 1 finding dismissed (contradicted)`])
      // Each says it came from the TUI (#158).
      const by = { via: 'the TUI', at: expect.stringMatching(/^\d{4}-/) }
      expect([...source.open(run.id).marks]).toEqual([
        [BLOCKER, { decision: 'filed', reason: 'https://example.com/issues/1', by }],
        ['11111111-1111-4111-8111-111111111111', { decision: 'dismissed', kind: 'contradicted', reason: 'Handled in src/task.ts:20', by }],
      ])
    } finally {
      source.close()
    }
    // The same rows `reviewkit finding status` reads.
    const { db, repo } = openRepoDb(root)
    try {
      const status = runStatus(db, getRun(db, repo, run.id)!)
      expect(status.findings.filter((f) => f.decision).map((f) => [f.findingId, f.decision, f.dismissalKind ?? null]))
        .toEqual([[BLOCKER, 'filed', null], ['11111111-1111-4111-8111-111111111111', 'dismissed', 'contradicted']])
      expect(actionsOf(db, getRun(db, repo, run.id)!).map((a) => [a.kind, a.origin])).toEqual([['file', 'tui'], ['dismiss', 'tui']])
    } finally {
      db.close()
    }
  })

  it('reopens through finding reopen, on the run that holds the decision, and refuses a finding with none (#158)', async () => {
    const run = seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview())
    const source = openSource(root)
    try {
      await expect(source.decide(run.id, [BLOCKER], 'reopen')).rejects.toThrow(/no decision on .* to undo/)
      await source.decide(run.id, [BLOCKER], 'dismiss', undefined, 'not-worth-it')
      expect(source.openTarget(run.pr).findings.find((f) => f.findingId === BLOCKER)?.decision)
        .toMatchObject({ status: 'dismissed', run: run.id, findingId: BLOCKER, by: { via: 'the TUI' } })
      expect(await source.decide(run.id, [BLOCKER], 'reopen')).toEqual([`run ${run.id}: 1 finding reopened: open again, as if never decided`])
      const reopened = source.openTarget(run.pr)
      expect(reopened.findings.find((f) => f.findingId === BLOCKER)).not.toHaveProperty('decision')
      expect(source.open(run.id).marks.size).toBe(0)
      // The Runs tab lists what was done to the run, and where from.
      expect(reopened.runs.at(-1)?.activity?.map(({ text, via }) => [text, via])).toEqual([
        [`dismissed ${BLOCKER} (not-worth-it)`, 'the TUI'], [`reopened ${BLOCKER}`, 'the TUI'],
      ])
    } finally {
      source.close()
    }
  })

  it('records a manual check\'s result through reviewkit manual\'s code, as the TUI, and shows it in the report (#158)', async () => {
    const run = seedRun(process.env.REVIEWKIT_STATE_DB!, root, qaReview())
    const source = openSource(root)
    try {
      // A failed check is an outcome, not a task: the review's verdict says it, and nothing is left to do (#158).
      expect(source.open(run.id).tasks).toBeUndefined()
      expect(source.openTarget(run.pr).latest?.tasks).toBeUndefined()
      expect(source.open(run.id).review?.manualChecks?.[0].result?.status).toBe('fail')
      expect(await source.recordCheck(run.id, 'M1', 'pass', 'Retested.')).toEqual([`run ${run.id}: M1 recorded as pass (Retested.)`])
      expect(source.open(run.id).tasks).toBeUndefined()
      await expect(source.recordCheck(run.id, 'M9', 'pass')).rejects.toThrow(/has no manual check M9/)
      await expect(source.recordCheck(run.id, 'M2', 'fail')).rejects.toThrow(/a fail needs --note/)
      expect(source.open(run.id).review?.manualChecks?.map((check) => [check.id, check.result])).toEqual([
        ['M1', { status: 'pass', notes: 'Retested.', checkedBy: 'via the TUI' }],
        ['M2', { status: 'pass', notes: 'Banner says Saved.', checkedBy: 'Tester' }],
      ])
      expect(source.openTarget(run.pr).runs.at(-1)?.activity?.map(({ text, via }) => [text, via])).toEqual([['M1: pass (Retested.)', 'the TUI']])
    } finally {
      source.close()
    }
  })

  it('has a change mark that moves when another connection writes, and not for its own writes (#158)', async () => {
    const run = seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview())
    const source = openSource(root)
    try {
      const before = source.changeMark!()
      await source.decide(run.id, [BLOCKER], 'file')
      expect(source.changeMark!()).toBe(before)
      const { db, repo } = openRepoDb(root)
      try {
        recordDecision(db, getRun(db, repo, run.id)!, [BLOCKER], 'dismissed', undefined, 'not-worth-it', actionOrigin({ CLAUDECODE: '1' }))
      } finally {
        db.close()
      }
      expect(source.changeMark!()).not.toBe(before)
      expect(source.open(run.id).marks.get(BLOCKER)).toMatchObject({ decision: 'dismissed', by: { via: 'Claude Code' } })
    } finally {
      source.close()
    }
  })

  it('offers only commands a person types (#123)', () => {
    const user = COMMAND_REGISTRY.filter((entry) => entry.audience === 'user').map((entry) => entry.name)
    for (const action of RUN_ACTIONS) expect(user, action.command).toContain(action.command)
    expect(user).toContain('ui')
  })

  it('merges the runs of a target into one review: its timeline, its findings with their details, and the newest finished run\'s report', () => {
    const first = seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview(), { head: 'h1' })
    const going = seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview(), { head: 'h3', finish: false })
    const source = openSource(root)
    try {
      expect(source.targets()).toHaveLength(1)
      const [target] = source.targets()
      expect(target).toMatchObject({ pr: 7, target: 'pr-7', subject: 'PR #7', findings: { open: 5, resolved: 0 } })
      // Newest first: the run still going, then the code review.
      expect(target.runs.map((run) => [run.id, run.state])).toEqual([[going.id, 'active'], [first.id, 'finished']])
      const opened = source.openTarget(7)
      expect(opened.runs.map((run) => [run.id, run.findings])).toEqual([[first.id, 5], [going.id, 0]])
      expect(opened.codeReview).toBe(true)
      // The newest finished run gives the verdict and the report's other tabs.
      expect(opened.latest?.run.id).toBe(first.id)
      // Each finding once, raised by the code review, with its details from that run's review and where a decision goes.
      expect(opened.findings).toHaveLength(5)
      expect(opened.findings[0]).toMatchObject({ firstRaised: { id: first.id, head: 'h1' }, lastRaised: { id: first.id }, decideOn: { run: first.id } })
      expect(opened.findings.find((f) => f.findingId === BLOCKER)?.detail?.title).toBe('Tenant check is skipped on the retry path')
      expect(() => source.openTarget(8)).toThrow(/no review of PR #8 here/)
      // Finish refuses a run with no report, and says why.
      expect(source.finishRefusal(going.id)).toMatch(/has no finished report yet/)
      expect(source.finishRefusal(first.id)).toMatch(/already finished/)
    } finally {
      source.close()
    }
  })

  it('lists every target with a run: one only interrupted, or only cancelled, too', () => {
    const file = process.env.REVIEWKIT_STATE_DB!
    seedRun(file, root, codeReview(), { head: 'h1' })
    // PR 8's only run was cancelled; PR 9's only run is interrupted, its headless lease run out.
    const cancelled = seedActive(file, root, { head: 'h8' })
    const db = openDb(file)
    db.prepare("UPDATE runs SET pr = 8, state = 'abandoned', disposition = 'cancelled' WHERE key = ?").run(cancelled.key)
    db.close()
    const interrupted = seedActive(file, root, { head: 'h9', mode: 'headless' })
    const again = openDb(file)
    again.prepare("UPDATE runs SET pr = 9, state = 'interrupted', disposition = 'interrupted' WHERE key = ?").run(interrupted.key)
    again.close()
    const source = openSource(root)
    try {
      const targets = source.targets()
      expect(targets.map((target) => [target.pr, target.runs.map((run) => run.state)]).sort()).toEqual([[7, ['finished']], [8, ['abandoned']], [9, ['interrupted']]])
      expect(targets.find((target) => target.pr === 7)?.findings).toEqual({ open: 5, dismissed: 0, resolved: 0 })
      expect(targets.find((target) => target.pr === 8)?.findings).toBeUndefined()
    } finally {
      source.close()
    }
  })

  it('counts a dismissed finding as dismissed in history and off the Findings tab\'s count', async () => {
    const run = seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview())
    const source = openSource(root)
    try {
      await source.decide(run.id, [BLOCKER], 'dismiss', 'not worth it', 'not-worth-it')
      expect(source.targets()[0].findings).toEqual({ open: 4, dismissed: 1, resolved: 0 })
      // History shows the newest thing done to each run, and through what (#158).
      expect(source.targets()[0].runs[0].lastAction).toMatchObject({ text: `dismissed ${BLOCKER} (not-worth-it)`, via: 'the TUI' })
    } finally {
      source.close()
    }
  })

  it('cancels and finishes a run as `reviewkit run cancel|finish` do, in a child process, and passes on their refusal', async () => {
    const first = seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview(), { head: 'h1' })
    const going = seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview(), { head: 'h2', finish: false })
    const source = openSource(root)
    try {
      await expect(source.act(going.id, 'finish')).rejects.toThrow(/has no finished report yet/)
      let ticks = 0
      const timer = setInterval(() => { ticks++ }, 5)
      const cancelling = source.act(going.id, 'cancel')
      // Kept on exit, and named: quitting now says run cancel is still running, not run start.
      expect(keptCommands()).toEqual(['run cancel'])
      expect(waitingMessage(keptCommands())).toBe('reviewkit ui: run cancel is still running; waiting for it to finish (ctrl-c stops it)')
      expect(await cancelling).toEqual([`run ${going.id}: cancelled`])
      expect(keptCommands()).toEqual([])
      clearInterval(timer)
      expect(ticks).toBeGreaterThan(0)
      expect(source.openTarget(7).runs.at(-1)).toMatchObject({ id: going.id, state: 'abandoned' })
      await expect(source.act(first.id, 'cancel')).rejects.toThrow(/only an active, preparing or interrupted run can be cancelled/)
    } finally {
      source.close()
    }
  })

  it('deletes a target for good as `reviewkit cleanup <pr> --history` does, in a child process, and never while a run of it is going', async () => {
    const done = seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview(), { head: 'h1' })
    seedRun(process.env.REVIEWKIT_STATE_DB!, root, qaReview(), { head: 'h2' })
    const going = seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview(), { head: 'h3', finish: false })
    const source = openSource(root)
    try {
      expect(source.targets().map((one) => one.pr)).toEqual([7])
      // Refused before any child starts: a run of the target is still going.
      await expect(source.remove!(7)).rejects.toThrow(`run ${going.id} is still going`)
      expect(source.targets()).toHaveLength(1)
      await source.act(going.id, 'cancel')
      await source.remove!(7)
      expect(source.targets()).toEqual([])
      expect(() => source.openTarget(7)).toThrow(/no review of PR #7/)
      expect(source.recent().map((run) => run.id)).not.toContain(done.id)
      await expect(source.remove!(7)).rejects.toThrow(/already gone/)
    } finally {
      source.close()
    }
  })

  it('will not delete what `cleanup <pr>` would take along from elsewhere: another checkout\'s runs, or a workspace another state database owns', async () => {
    seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview(), { head: 'h1' })
    const other = makeRepo(join(dir, 'other'))
    seedRun(process.env.REVIEWKIT_STATE_DB!, other, codeReview(), { head: 'h2' })
    const source = openSource(root)
    try {
      // Same repository, a second worktree: its run is not this checkout's to remove.
      await expect(source.remove!(7)).rejects.toThrow(/also has runs in another checkout/)
      expect(source.targets()).toHaveLength(1)
    } finally {
      source.close()
    }
  })

  it('will not delete a review whose workspace another state database owns', async () => {
    seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview(), { head: 'h1' })
    mkdirSync(join(root, '.review', 'pr-7'), { recursive: true })
    writeFileSync(join(root, '.review', 'pr-7', '.state-db'), join(dir, 'someone-elses.db') + '\n')
    const source = openSource(root)
    try {
      await expect(source.remove!(7)).rejects.toThrow(/workspace belongs to another state database/)
      expect(source.targets()).toHaveLength(1)
    } finally {
      source.close()
    }
  })

  it('previews and sends your own text with a verdict through --body-file and --event, as one review on the PR', async () => {
    const run = seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview())
    mkdirSync(join(dir, 'tools'))
    writeFileSync(join(dir, 'tools', 'gh'), `#!/bin/sh\ncat > "${join(dir, 'gh.stdin')}"\necho "$@" > "${join(dir, 'gh.args')}"\necho '{"html_url":"https://github.com/example/tasks/pull/7#pullrequestreview-4"}'\n`, { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${join(dir, 'tools')}:${path}`
    const source = openSource(root)
    try {
      const request: SendRequest = { kind: 'post', run: run.id, findingIds: [], event: 'approve', text: 'Looks good to me.\n' }
      const preview = await source.preview!(request)
      expect(preview).toMatchObject({ kind: 'post', pr: 7, body: 'Looks good to me.', event: 'approve', files: [] })
      const lines = await source.send!(request, preview.token)
      expect(lines[0]).toBe(`run ${run.id}: posted on PR #7: https://github.com/example/tasks/pull/7#pullrequestreview-4`)
      expect(JSON.parse(readFileSync(join(dir, 'gh.stdin'), 'utf8'))).toEqual({ event: 'APPROVE', body: 'Looks good to me.' })
      expect(readFileSync(join(dir, 'gh.args'), 'utf8')).toContain('repos/example/tasks/pulls/7/reviews')
    } finally {
      process.env.PATH = path
      source.close()
    }
  })

  it('previews a post as `post --json` does, sends it only with that token, and passes on the refusal, as the TUI (#158)', async () => {
    const run = seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview())
    const db = openDb(process.env.REVIEWKIT_STATE_DB!)
    const expected = postPreview(db, getRun(db, run.repo, run.id)!, [BLOCKER])
    db.close()
    // A stand-in for gh on PATH, so nothing here reaches GitHub.
    mkdirSync(join(dir, 'tools'))
    writeFileSync(join(dir, 'tools', 'gh'), `#!/bin/sh\ncat > "${join(dir, 'gh.stdin')}"\necho '{"html_url":"https://github.com/example/tasks/pull/7#issuecomment-3"}'\n`, { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${join(dir, 'tools')}:${path}`
    const source = openSource(root)
    try {
      const request: SendRequest = { kind: 'post', run: run.id, findingIds: [BLOCKER] }
      const preview = await source.preview!(request)
      expect(preview).toEqual({ kind: 'post', run: run.id, pr: 7, repository: 'example/tasks', body: expected.body, files: [BLOCKER], event: 'comment', token: expected.token })
      await expect(source.send!(request, '0000000000')).rejects.toThrow(/^the comment, where it goes or what it records changed since that token was printed/)
      expect(await source.send!(request, preview.token)).toEqual([`run ${run.id}: posted on PR #7: https://github.com/example/tasks/pull/7#issuecomment-3`, `recorded ${BLOCKER} as filed`])
      expect(JSON.parse(readFileSync(join(dir, 'gh.stdin'), 'utf8'))).toEqual({ body: expected.body })
      // Recorded as the TUI's.
      const check = openDb(process.env.REVIEWKIT_STATE_DB!)
      try {
        expect(actionsOf(check, getRun(check, run.repo, run.id)!, ['post'])[0]).toMatchObject({ origin: 'tui', detail: { status: 'sent', token: preview.token } })
      } finally { check.close() }
    } finally {
      process.env.PATH = path
      source.close()
    }
  })

  it("measures a run's tokens in a child process, as status --verbose --json reports them, without blocking", async () => {
    const run = seedActive(process.env.REVIEWKIT_STATE_DB!, root)
    const home = process.env.HOME
    // No host logs for this repository: the measurement says so instead of a number.
    process.env.HOME = dir
    const source = openSource(root)
    try {
      let ticks = 0
      const timer = setInterval(() => { ticks++ }, 5)
      const measuring = source.measure(run.id)
      expect(measuring).toBeInstanceOf(Promise)
      const usage = await measuring
      clearInterval(timer)
      expect(usage).toEqual({ used: null, gaps: ['No attributable host token records were found.'], stages: {} })
      // The event loop ran while the logs were read: the child process did the work.
      expect(ticks).toBeGreaterThan(0)
      const abort = new AbortController()
      const stopped = source.measure(run.id, abort.signal)
      abort.abort()
      await expect(stopped).rejects.toThrow()
      await expect(source.measure('7-9')).rejects.toThrow(/no run 7-9/)
    } finally {
      process.env.HOME = home
      source.close()
    }
  })

  it("counts a saved usage record as no measurement while the run goes on, as checkpoint() reads only the live logs", async () => {
    const run = seedActive(process.env.REVIEWKIT_STATE_DB!, root, { tokens: 1000 })
    // What `status <run> --verbose --record` saves; the logs it read are gone since.
    const db = openDb(process.env.REVIEWKIT_STATE_DB!)
    try {
      saveUsageCollection(db, run.key, {
        schema: 1, collectedAt: new Date().toISOString(), phase: 'draft', gaps: [],
        summary: { pr: 7, start: run.createdAt, sessions: { claude: 1, codex: 0 }, rows: [], total: { calls: 1, tokens: { input: 5000, cacheWrite: 0, cacheRead: 0, output: 10 } } },
      })
    } finally {
      db.close()
    }
    const home = process.env.HOME
    process.env.HOME = dir
    const source = openSource(root)
    try {
      const usage = await source.measure(run.id)
      expect(usage.used).toBeNull()
      expect(usage.gaps[0]).toMatch(/Only a saved usage record was found/)
      // With a 1k budget, that is "unmeasured", as `reviewkit budget` says, not spent.
      expect(source.progress(run.id, usage.used).budget.state).toBe('unmeasured')
    } finally {
      process.env.HOME = home
      source.close()
    }
  })
})

describe('the editor command', () => {
  it('opens path:line the way each editor takes it', () => {
    expect(editorCommand({}, '/r/a.ts', 12)).toEqual({ command: 'vi', args: ['+12', '/r/a.ts'] })
    expect(editorCommand({ EDITOR: 'nvim' }, '/r/a.ts', 3)).toEqual({ command: 'nvim', args: ['+3', '/r/a.ts'] })
    expect(editorCommand({ EDITOR: 'nano', VISUAL: 'code --wait' }, '/r/a.ts', 3)).toEqual({ command: 'code', args: ['--wait', '--goto', '/r/a.ts:3'] })
    expect(editorCommand({ EDITOR: '/usr/local/bin/subl' }, '/r/a.ts', 3)).toEqual({ command: '/usr/local/bin/subl', args: ['/r/a.ts:3'] })
  })

  it('passes only a positive whole line number: vi runs +<text> as an Ex command', () => {
    for (const line of ['1|!touch PWNED', '12', 0, -3, 2.5, Number.NaN, undefined, null]) {
      expect(editorCommand({ EDITOR: 'vim' }, '/r/a.ts', line).args, String(line)).toEqual(['+1', '/r/a.ts'])
    }
  })

  it('opens only files inside the repository', () => {
    const outside = join(dir, 'outside.txt')
    writeFileSync(outside, 'secret\n')
    mkdirSync(join(root, 'docs'))
    symlinkSync(outside, join(root, 'docs', 'link.txt'))
    expect(checkoutFile(root, 'src/task.ts')).toEqual({ file: join(root, 'src', 'task.ts') })
    expect(checkoutFile(root, '../outside.txt')).toEqual({ problem: '../outside.txt is outside this repository; not opening it.' })
    expect(checkoutFile(root, '../../../../etc/passwd')).toMatchObject({ problem: expect.stringMatching(/outside this repository/) })
    expect(checkoutFile(root, '/etc/passwd')).toMatchObject({ problem: expect.stringMatching(/outside this repository/) })
    expect(checkoutFile(root, 'docs/link.txt')).toEqual({ problem: 'docs/link.txt leads outside this repository; not opening it.' })
    expect(checkoutFile(root, 'src/gone.ts')).toMatchObject({ problem: expect.stringMatching(/isn't in this checkout/) })
  })
})

describe("a run's workspace review.json", () => {
  /** A finished run whose database copy of the review is gone, leaving the workspace file. */
  function workspaceOnly(review: unknown) {
    const run = seedRun(process.env.REVIEWKIT_STATE_DB!, root, codeReview())
    const db = openDb(process.env.REVIEWKIT_STATE_DB!)
    try {
      db.prepare('DELETE FROM review_records WHERE run = ?').run(run.key)
    } finally {
      db.close()
    }
    mkdirSync(join(root, run.workspace), { recursive: true })
    writeFileSync(join(root, run.workspace, 'review.json'), typeof review === 'string' ? review : JSON.stringify(review))
    return run
  }

  it('is read when it is a valid review', () => {
    const run = workspaceOnly({ ...codeReview(), reviewId: '7-1' })
    const source = openSource(root)
    try {
      expect(source.open(run.id).review?.findings).toHaveLength(5)
    } finally {
      source.close()
    }
  })

  it('is refused when it fails the review schema, or is not JSON', () => {
    const bad = codeReview()
    Object.assign(bad.findings[0], { startLine: '1|!touch PWNED' })
    const run = workspaceOnly(bad)
    const source = openSource(root)
    try {
      expect(() => source.open(run.id)).toThrow(/review\.json isn't a valid review/)
      writeFileSync(join(root, run.workspace, 'review.json'), '{ nope')
      expect(() => source.open(run.id)).toThrow(/review\.json isn't JSON/)
    } finally {
      source.close()
    }
  })
})

describe('a delivered run, as the source reads it (#153)', () => {
  it('sets deliveredAt only once closeout is all that is left, with the wait and its reason, and reads a stale run as such', async () => {
    const { ensureRepo, openDb } = await import('../../../scripts/review/db')
    const { abandonRun, markDeliveredWaiting, stageStep, startRun } = await import('../../../scripts/review/run-lifecycle')
    const { repoKey } = await import('../../../scripts/review/repo')
    const db = openDb(process.env.REVIEWKIT_STATE_DB!)
    let key: number
    let staleKey: number
    try {
      const repo = ensureRepo(db, repoKey(root))
      const begun = startRun(db, { repo, pr: 7, root, base: 'b', mergeBase: 'b', head: 'h1', level: 'standard', incremental: false, previous: null, skip: { execute: 'off', nearby: 'off' } })
      if (!('started' in begun)) throw new Error('expected a run')
      key = begun.started.key
      for (const stage of ['plan', 'explain', 'audit', 'report'] as const) {
        stageStep(db, key, 'begin', stage)
        stageStep(db, key, 'done', stage)
      }
      const other = startRun(db, { repo, pr: 8, root, base: 'b', mergeBase: 'b', head: 'h2', level: 'standard', incremental: false, previous: null, skip: {} })
      if (!('started' in other)) throw new Error('expected a run')
      staleKey = other.started.key
      abandonRun(db, staleKey, 'stale', 'PR #8 is closed')
    } finally { db.close() }
    const read = () => { const source = openSource(root); try { return { active: source.active(), targets: source.targets() } } finally { source.close() } }
    // The hand-off is still to run: not delivered yet.
    expect(read().active[0]).not.toHaveProperty('deliveredAt')
    const again = openDb(process.env.REVIEWKIT_STATE_DB!)
    try {
      stageStep(again, key!, 'skip', 'handoff', 'off')
      markDeliveredWaiting(again, key!, '2 issue drafts')
    } finally { again.close() }
    const { active, targets } = read()
    expect(active[0]).toMatchObject({ id: '7-1', deliveredAt: expect.any(String), waitingFor: 'reviewer', waitingReason: '2 issue drafts' })
    expect(targets.find((t) => t.pr === 8)?.runs[0]).toMatchObject({ state: 'abandoned', disposition: 'stale' })
  })
})

describe('a driven run the launcher handed off, as the source reads it (#185)', () => {
  it('reads it as delivered once its launcher let go, at the hand-off it recorded, with the hand-off done', async () => {
    const { claimDrive, handOffDrive, releaseDrive, stageStep } = await import('../../../scripts/review/run-lifecycle')
    const run = seedActive(process.env.REVIEWKIT_STATE_DB!, root, { skip: { nearby: 'off' } })
    const db = openDb(process.env.REVIEWKIT_STATE_DB!)
    try {
      claimDrive(db, run.repo, run.id, 'claude', 'drive-1')
      stageStep(db, run.key, 'skip', 'execute', 'not under test', { session: 'drive-1' })
      for (const stage of ['explain', 'plan', 'audit', 'report'] as const) {
        stageStep(db, run.key, 'begin', stage, undefined, { session: 'drive-1' })
        stageStep(db, run.key, 'done', stage, undefined, { session: 'drive-1' })
      }
      handOffDrive(db, run.key, 'drive-1')
    } finally { db.close() }
    const read = () => { const source = openSource(root); try { return source.active() } finally { source.close() } }
    // Still held by the launcher: not delivered yet.
    expect(read()[0]).not.toHaveProperty('deliveredAt')
    const again = openDb(process.env.REVIEWKIT_STATE_DB!)
    try {
      releaseDrive(again, run.key, 'drive-1')
      const handoff = again.prepare("SELECT state, ended_at FROM stages WHERE run = ? AND stage = 'handoff'").get(run.key) as { state: string; ended_at: string }
      expect(handoff.state).toBe('done')
      // An instant at the report's end: the delivery is the report's.
      const report = again.prepare("SELECT ended_at FROM stages WHERE run = ? AND stage = 'report'").get(run.key) as { ended_at: string }
      expect(handoff.ended_at).toBe(report.ended_at)
      expect(read()[0]).toMatchObject({ id: run.id, deliveredAt: handoff.ended_at })
      const progress = progressOf(again, getRun(again, run.repo, run.id)!, null, true)
      expect(progress.stages.find((s) => s.stage === 'handoff')).toMatchObject({ state: 'done' })
    } finally { again.close() }
  })
})

describe('a run nothing runs yet, as the source reads it (#161)', () => {
  it('is unclaimed once set up, and no longer once `run drive` holds it, before its first stage begins', async () => {
    const { claimDrive } = await import('../../../scripts/review/run-lifecycle')
    const run = seedActive(process.env.REVIEWKIT_STATE_DB!, root)
    const db = openDb(process.env.REVIEWKIT_STATE_DB!)
    try {
      expect(progressOf(db, getRun(db, run.repo, run.id)!, null, true).unclaimed).toBe(true)
      const driven = claimDrive(db, run.repo, run.id, 'claude', 'drive-1')
      expect(progressOf(db, driven, null, true).unclaimed).toBeUndefined()
    } finally { db.close() }
  })
})

describe("a driven run's revert check, as the source reads it (#185)", () => {
  /** A Standard run `run drive` took and ran to its report, then finished, as a driven run before #185 left it. */
  const driven = async () => {
    const { claimDrive, stageStep } = await import('../../../scripts/review/run-lifecycle')
    const run = seedActive(process.env.REVIEWKIT_STATE_DB!, root, { skip: { nearby: 'off' } })
    const db = openDb(process.env.REVIEWKIT_STATE_DB!)
    const claimed = claimDrive(db, run.repo, run.id, 'claude', 'drive-1')
    stageStep(db, run.key, 'skip', 'execute', 'not under test', { session: 'drive-1' })
    for (const stage of ['explain', 'plan', 'audit', 'report'] as const) {
      stageStep(db, run.key, 'begin', stage, undefined, { session: 'drive-1' })
      stageStep(db, run.key, 'done', stage, undefined, { session: 'drive-1' })
    }
    // Before #185 the claim skipped the hand-off too; now the launcher records it done.
    stageStep(db, run.key, 'skip', 'handoff', 'a review ReviewKit runs does not run PR code yet', { session: 'drive-1' })
    db.prepare("UPDATE runs SET state = 'finished', finished_at = ?, headless_lease_until = NULL, coordinator_session = NULL WHERE key = ?").run(new Date().toISOString(), run.key)
    mkdirSync(join(root, run.workspace), { recursive: true })
    return { db, run: claimed }
  }

  it('still shows an old driven run\'s reason, from its execute and hand-off, when the launcher left no result', async () => {
    const { db, run } = await driven()
    try {
      const read = () => progressOf(db, getRun(db, run.repo, run.id)!, null, true).revert
      expect(read()).toEqual({ state: 'off', text: 'a review ReviewKit runs does not run PR code yet' })
      // Either row says it: an old run whose execute was skipped for another reason still shows it from its hand-off.
      db.prepare("UPDATE stages SET reason = 'no leads' WHERE run = ? AND stage = 'execute'").run(run.key)
      expect(read()).toEqual({ state: 'off', text: 'a review ReviewKit runs does not run PR code yet' })
      // A result in the workspace wins: the launcher ran it.
      writeFileSync(join(root, run.workspace, 'revert-check.json'), JSON.stringify({ base: 'b', head: 'h9', applicable: true, summary: { 'detects-change': 2 } }))
      expect(read()).toEqual({ state: 'done', text: '2 detects-change' })
      // Or the launcher's record of why it ran none.
      writeFileSync(join(root, run.workspace, 'revert-check.json'), JSON.stringify({ base: 'b', head: 'h9', applicable: false, skipped: true, reason: 'a review ReviewKit runs does not run PR code in CI' }))
      expect(read()).toEqual({ state: 'off', text: 'a review ReviewKit runs does not run PR code in CI' })
    } finally { db.close() }
  })

  it('shows it for an old driven run still active, delivered and waiting for the person, but not for a new one before its audit', async () => {
    const { db, run } = await driven()
    try {
      db.prepare("UPDATE runs SET state = 'active', finished_at = NULL, waiting_for = 'finish' WHERE key = ?").run(run.key)
      const read = () => progressOf(db, getRun(db, run.repo, run.id)!, null, true).revert
      expect(read()).toEqual({ state: 'off', text: 'a review ReviewKit runs does not run PR code yet' })
      // A run claimed after the change records the same reason on execute, but its audit waits for the check.
      db.prepare("UPDATE stages SET state = 'pending', ended_at = NULL WHERE run = ? AND stage = 'audit'").run(run.key)
      expect(read()).toEqual({ state: 'waiting', text: 'starts before the audit' })
    } finally { db.close() }
  })

  it('asks once per repository before a review here runs PR code, and not for a run that runs none', () => {
    const run = seedActive(process.env.REVIEWKIT_STATE_DB!, root)
    const lite = seedActive(process.env.REVIEWKIT_STATE_DB!, root, { head: 'h10', level: 'lite', skip: { execute: 'Lite' } })
    const source = openSource(root)
    try {
      expect(source.prCodeQuestion!()).toMatch(/^Reviews in repo will install the PR's dependencies, run its tests and, where the project says how, start its app on your machine, outside any sandbox\. Allow for this repository\?$/)
      expect(source.prCodeQuestion!(run.id)).toBeDefined()
      expect(source.prCodeQuestion!(lite.id)).toBeUndefined()
      source.allowPrCode!()
      expect(source.prCodeQuestion!()).toBeUndefined()
      expect(source.prCodeQuestion!(run.id)).toBeUndefined()
    } finally { source.close() }
  })
})
