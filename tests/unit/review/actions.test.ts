// The action log (#158): where each person-facing action on a run came from, and the run_actions table.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actionOrigin, actionsOf, actionText, originText, recordAction } from '../../../scripts/review/actions'
import { ensureRepo, openDb, SCHEMA_VERSION, type Db } from '../../../scripts/review/db'
import { startRun } from '../../../scripts/review/run-lifecycle'
import type { Run } from '../../../scripts/review/run-records'

let dir: string
let db: Db
let repo: number
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-actions-'))
  db = openDb(join(dir, 'state.db'))
  repo = ensureRepo(db, 'example.com/o/r')
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const start = (): Run => {
  const result = startRun(db, { repo, pr: 42, root: dir, base: 'b', mergeBase: 'b', head: 'h1', level: 'standard', incremental: false, previous: null, skip: {} })
  if (!('started' in result)) throw new Error('expected a new run')
  return result.started
}

describe('where an action came from', () => {
  it.each([
    [{}, { origin: 'cli' }],
    [{ REVIEWKIT_ORIGIN: 'tui' }, { origin: 'tui' }],
    // The TUI's own children win over the host they happen to run under.
    [{ REVIEWKIT_ORIGIN: 'tui', CLAUDECODE: '1', REVIEWKIT_SESSION: 's' }, { origin: 'tui' }],
    // Any other value is no claim at all.
    [{ REVIEWKIT_ORIGIN: 'agent' }, { origin: 'cli' }],
    [{ CLAUDECODE: '1' }, { origin: 'agent', host: 'claude' }],
    [{ CLAUDECODE: '0' }, { origin: 'cli' }],
    [{ CLAUDECODE: '' }, { origin: 'cli' }],
    [{ CODEX_SANDBOX: 'seatbelt' }, { origin: 'agent', host: 'codex' }],
    [{ CODEX_SANDBOX_NETWORK_DISABLED: '1' }, { origin: 'agent', host: 'codex' }],
    [{ CODEX_THREAD_ID: 't' }, { origin: 'agent', host: 'codex' }],
    [{ REVIEWKIT_SESSION: ' uuid ' }, { origin: 'agent', session: 'uuid' }],
    [{ REVIEWKIT_SESSION: 'uuid', CLAUDECODE: '1' }, { origin: 'agent', host: 'claude', session: 'uuid' }],
    [{ REVIEWKIT_HEADLESS_RUN: '42-1' }, { origin: 'agent' }],
  ])('%o reads as %o', (env, expected) => {
    expect(actionOrigin(env as NodeJS.ProcessEnv)).toEqual(expected)
  })

  it('says it in words', () => {
    expect(originText({ origin: 'tui' })).toBe('the TUI')
    expect(originText({ origin: 'cli' })).toBe('the CLI')
    expect(originText({ origin: 'agent', host: 'claude' })).toBe('Claude Code')
    expect(originText({ origin: 'agent', host: 'codex' })).toBe('Codex')
    expect(originText({ origin: 'agent' })).toBe('an agent')
  })
})

describe('the run_actions table', () => {
  it('keeps actions oldest first, with their detail, and deletes them with their run', () => {
    const run = start()
    recordAction(db, run, 'dismiss', 'F1', { dismissalKind: 'decided', reason: 'ADR 4' }, { origin: 'agent', host: 'codex', session: 's' })
    recordAction(db, run, 'manual', 'M1', { status: 'pass', note: 'works' }, { origin: 'tui' })
    const actions = actionsOf(db, run)
    expect(actions).toMatchObject([
      { run: run.id, kind: 'dismiss', subject: 'F1', origin: 'agent', host: 'codex', session: 's', detail: { dismissalKind: 'decided', reason: 'ADR 4' } },
      { run: run.id, kind: 'manual', subject: 'M1', origin: 'tui', detail: { status: 'pass', note: 'works' } },
    ])
    expect(actions[1]).not.toHaveProperty('host')
    expect(actionsOf(db, run, ['manual'])).toHaveLength(1)
    expect(actions.map(actionText)).toEqual(['dismissed F1 (decided)', 'M1: pass (works)'])
    db.prepare('DELETE FROM runs WHERE key = ?').run(run.key)
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_actions').get()).toEqual({ n: 0 })
  })

  it('upgrades a schema 25 database, keeping its runs, which have no actions', () => {
    const run = start()
    db.exec('DROP TABLE run_actions; PRAGMA user_version = 25;')
    db.close()
    db = openDb(join(dir, 'state.db'))
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
    expect(SCHEMA_VERSION).toBe(26)
    expect(actionsOf(db, run)).toEqual([])
    recordAction(db, run, 'reopen', 'F1', { was: 'filed' }, { origin: 'cli' })
    expect(actionsOf(db, run)).toHaveLength(1)
  })

  it('refuses an origin or host it does not know', () => {
    const run = start()
    expect(() => recordAction(db, run, 'file', 'F1', {}, { origin: 'robot' as never })).toThrow(/CHECK/)
    expect(() => recordAction(db, run, 'file', 'F1', {}, { origin: 'agent', host: 'gemini' as never })).toThrow(/CHECK/)
  })
})
