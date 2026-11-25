// The TUI's data source against a real state database: what it reads is what status and
// finding status read, and f/d record decisions exactly as finding file|dismiss do.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COMMAND_REGISTRY } from '../../../scripts/review/cli'
import { runStatus } from '../../../scripts/review/lifecycle'
import { getRun, openRepoDb } from '../../../scripts/review/state'
import { editorCommand } from '../../../scripts/tui/editor'
import { ACTIONS } from '../../../scripts/tui/screens/ReportBrowser'
import { initialRun, openSource } from '../../../scripts/tui/source'
import { codeReview, qaReview } from './fixtures'
import { makeRepo, seedRun } from './seed'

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
      expect(recent[1]).toMatchObject({ subject: 'PR #7', level: 'standard', qa: false, findings: 5 })
      expect(initialRun(recent)).toBe(second.id)
      expect(initialRun(recent, '7')).toBe(second.id)
      expect(initialRun(recent, 'pr-7')).toBe(second.id)
      expect(initialRun(recent, first.id)).toBe(first.id)
      expect(initialRun([])).toBeUndefined()
      expect(() => initialRun(recent, '8')).toThrow(/PR #8 has no finished review here/)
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
})

describe('the editor command', () => {
  it('opens path:line the way each editor takes it', () => {
    expect(editorCommand({}, '/r/a.ts', 12)).toEqual({ command: 'vi', args: ['+12', '/r/a.ts'] })
    expect(editorCommand({ EDITOR: 'nvim' }, '/r/a.ts', 3)).toEqual({ command: 'nvim', args: ['+3', '/r/a.ts'] })
    expect(editorCommand({ EDITOR: 'nano', VISUAL: 'code --wait' }, '/r/a.ts', 3)).toEqual({ command: 'code', args: ['--wait', '--goto', '/r/a.ts:3'] })
    expect(editorCommand({ EDITOR: '/usr/local/bin/subl' }, '/r/a.ts', 3)).toEqual({ command: '/usr/local/bin/subl', args: ['/r/a.ts:3'] })
  })
})
