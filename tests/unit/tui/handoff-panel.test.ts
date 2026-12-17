// The hand-off panel's reading of a preparation (handoffStatusOf) and its phase and lines (HandoffPanel).
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handoffStatusOf } from '../../../scripts/tui/source'
import { handoffCopy, handoffLines, phaseOf } from '../../../scripts/tui/components/HandoffPanel'

let root: string
const run = () => ({ root, workspace: 'ws' })
const write = (name: string, text: string) => writeFileSync(join(root, 'ws', name), text)
const record = (value: object) => write('handoff.json', JSON.stringify(value))

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'reviewkit-handoff-panel-'))
  mkdirSync(join(root, 'ws'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('handoffStatusOf', () => {
  it('is none with no record, with what the logs say', () => {
    write('handoff.log', 'reviewkit run handoff refused: no checklist\n')
    expect(handoffStatusOf(run())).toEqual({ state: 'none', log: ['reviewkit run handoff refused: no checklist'] })
  })

  it('is preparing while its launcher lives, with the last lines of both logs, cleaned', () => {
    record({ state: 'preparing', pid: process.pid, startedAt: '2026-12-16T10:00:00.000Z' })
    write('handoff.log', Array.from({ length: 10 }, (_, i) => `launcher ${i}`).join('\n'))
    write('agent.log', 'Warning: this sign-in can end at any time\n\nstarting \u001b[31mthe app\u001b[0m\n')
    const status = handoffStatusOf(run())
    expect(status.state).toBe('preparing')
    expect(status.log).toEqual(['launcher 6', 'launcher 7', 'launcher 8', 'launcher 9', 'starting the app'])
  })

  it('leaves out a log older than the preparation: the review\'s own sessions write agent.log too', () => {
    const startedAt = new Date().toISOString()
    record({ state: 'failed', pid: 1, startedAt, reason: 'the app worktree could not be made' })
    write('agent.log', 'the review session said this\n')
    const before = new Date(Date.parse(startedAt) - 60_000)
    utimesSync(join(root, 'ws', 'agent.log'), before, before)
    write('handoff.log', 'reviewkit run handoff: the app worktree could not be made\n')
    expect(handoffStatusOf(run()).log).toEqual(['reviewkit run handoff: the app worktree could not be made'])
    // H and the palette read it without the logs.
    expect(handoffStatusOf(run(), { logs: false }).log).toEqual([])
  })

  it('is failed when its launcher died mid-way, and says so', () => {
    const gone = spawnSync(process.execPath, ['-e', '']).pid
    record({ state: 'preparing', pid: gone, startedAt: '2026-12-16T10:00:00.000Z' })
    expect(handoffStatusOf(run())).toMatchObject({ state: 'failed', reason: 'its launcher stopped before the app was ready' })
  })

  it('is failed with the recorded reason, and ready with the Prepared environment', () => {
    record({ state: 'failed', pid: 1, startedAt: '2026-12-16T10:00:00.000Z', endedAt: '2026-12-16T10:02:00.000Z', reason: 'port in use' })
    expect(handoffStatusOf(run())).toMatchObject({ state: 'failed', reason: 'port in use', endedAt: '2026-12-16T10:02:00.000Z' })
    record({ state: 'ready', pid: 1, startedAt: '2026-12-16T10:00:00.000Z', endedAt: '2026-12-16T10:02:00.000Z' })
    write('checklist.md', '# Checklist\n\n- [ ] M1\n\n## Prepared environment\n\nApp: http://localhost:4100\n')
    expect(handoffStatusOf(run())).toMatchObject({ state: 'ready', environment: '## Prepared environment\nApp: http://localhost:4100' })
  })
})

describe('the panel', () => {
  const status = { state: 'failed' as const, startedAt: '2026-12-16T10:00:00.000Z', reason: 'old failure', log: [] }

  it('says starting until the new preparation writes its own record', () => {
    const since = Date.parse('2026-12-16T11:00:00.000Z')
    expect(phaseOf(status, { since })).toBe('starting')
    expect(phaseOf({ ...status, state: 'preparing', startedAt: '2026-12-16T11:00:01.000Z' }, { since })).toBe('preparing')
    expect(phaseOf(status)).toBe('failed')
    expect(phaseOf({ state: 'none', log: [] }, { since, error: 'refused' })).toBe('failed')
  })

  it('times a preparation going, and copies what it says', () => {
    const view = { id: '7-1', phase: 'preparing' as const, status: { state: 'preparing' as const, startedAt: '2026-12-16T10:00:00.000Z', log: ['installing'] } }
    const lines = handoffLines(view, 60, Date.parse('2026-12-16T10:01:05.000Z')).map((line) => line.text)
    expect(lines[0]).toBe('▶ Preparing the app · 1m 05s')
    expect(lines).toContain('installing')
    expect(handoffCopy({ ...view, phase: 'failed', error: 'refused: CI' })).toContain('refused: CI')
  })
})
