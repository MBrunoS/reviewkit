// The TUI's data source against a real state database: what it reads is what status and
// finding status read, and f/d record decisions exactly as finding file|dismiss do.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COMMAND_REGISTRY } from '../../../scripts/review/cli'
import { runStatus } from '../../../scripts/review/lifecycle'
import { getRun, openDb, openRepoDb, saveUsageCollection } from '../../../scripts/review/state'
import { checkoutFile, editorCommand } from '../../../scripts/tui/editor'
import { ACTIONS } from '../../../scripts/tui/screens/ReportBrowser'
import { initialRun, openSource } from '../../../scripts/tui/source'
import { codeReview, qaReview } from './fixtures'
import { makeRepo, seedActive, seedRun } from './seed'

let dir: string
let root: string
const saved = process.env.REVIEWKIT_STATE_DB
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-tui-'))
  root = makeRepo(join(dir, 'repo'))
  process.env.REVIEWKIT_STATE_DB = join(dir, 'state.db')
})
afterEach(() => {
  if (saved === undefined) delete process.env.REVIEWKIT_STATE_DB
  else process.env.REVIEWKIT_STATE_DB = saved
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
      expect([...source.open(run.id).marks]).toEqual([
        [BLOCKER, { decision: 'filed', reason: 'https://example.com/issues/1' }],
        ['11111111-1111-4111-8111-111111111111', { decision: 'dismissed', kind: 'contradicted', reason: 'Handled in src/task.ts:20' }],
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
    } finally {
      db.close()
    }
  })

  it('offers only commands a person types (#123)', () => {
    const user = COMMAND_REGISTRY.filter((entry) => entry.audience === 'user').map((entry) => entry.name)
    for (const action of ACTIONS) expect(user, action.command).toContain(action.command)
    expect(user).toContain('ui')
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
