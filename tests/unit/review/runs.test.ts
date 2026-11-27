import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import type { Run } from '../../../scripts/review/run-records'
import { startRun } from '../../../scripts/review/run-lifecycle'
import { claim } from '../../../scripts/review/work'
import { hasParaphrase, isOptInStage, nextStages, parseRunId, runId, plannedSkips as planned, refusal, STAGES, workspaceOf, type Stage, type StageRow, type StageState } from '../../../scripts/review/runs'
import { resolveProfile, STANDARD_NEARBY } from '../../../scripts/review/profiles'

/** The skips a code review at `level` starts with: the stages its profile doesn't have, and the settings'. */
const plannedSkips = (level: string, settings: Parameters<typeof planned>[1]) => planned(resolveProfile('review', level), settings)

const run = (states: Partial<Record<Stage, StageState>>): StageRow[] =>
  STAGES.filter((stage) => !isOptInStage(stage) || stage in states)
    .map((stage) => ({ stage, state: states[stage] ?? 'pending' }))

const allDone = Object.fromEntries(STAGES.map((s) => [s, 'done'])) as Record<Stage, StageState>

describe('stage transitions', () => {
  // [stage states, action, stage, refused?] — every allowed and refused step.
  const cases: [string, Partial<Record<Stage, StageState>>, Parameters<typeof refusal>[2], Stage, RegExp | null][] = [
    ['plan begins first', {}, 'begin', 'plan', null],
    ['explain begins before the plan, for a background explainer', {}, 'begin', 'explain', null],
    ['the audit waits for the plan', {}, 'begin', 'audit', /needs plan/],
    ['the audit begins once the plan is done', { plan: 'done' }, 'begin', 'audit', null],
    ['a failed plan does not satisfy the audit', { plan: 'failed' }, 'begin', 'audit', /needs plan/],
    ['execute waits for the audit', { plan: 'done' }, 'begin', 'execute', /needs audit/],
    ['nearby waits for a running explanation', { plan: 'done', explain: 'running', audit: 'done', execute: 'skipped' }, 'begin', 'nearby', /needs explain/],
    ['nearby waits for the audit', { plan: 'done', explain: 'done', execute: 'skipped' }, 'begin', 'nearby', /needs audit/],
    ['nearby waits for execute', { plan: 'done', explain: 'done', audit: 'done' }, 'begin', 'nearby', /needs execute/],
    ['nearby begins when execute was skipped', { plan: 'done', explain: 'done', audit: 'done', execute: 'skipped' }, 'begin', 'nearby', null],
    ['the report waits for the explanation', { plan: 'done', audit: 'done', execute: 'done', nearby: 'done' }, 'begin', 'report', /needs explain/],
    ['the report waits for a running stage', { plan: 'done', explain: 'running', audit: 'done', execute: 'skipped', nearby: 'skipped' }, 'begin', 'report', /needs explain/],
    ['the second explanation waits for the primary', { explain: 'running', 'second-explain': 'pending' }, 'begin', 'second-explain', /needs explain/],
    ['the report waits for an enabled second explanation', { plan: 'done', explain: 'done', 'second-explain': 'pending', audit: 'done', execute: 'done', nearby: 'done' }, 'begin', 'report', /needs second-explain/],
    ['lenses wait for the audit', { explain: 'done', lenses: 'pending' }, 'begin', 'lenses', /needs audit/],
    ['the report waits for configured lenses', { plan: 'done', explain: 'done', audit: 'done', execute: 'done', nearby: 'done', lenses: 'pending' }, 'begin', 'report', /needs lenses/],
    ['the report begins once every earlier stage is settled', { plan: 'done', explain: 'done', audit: 'done', execute: 'skipped', nearby: 'done' }, 'begin', 'report', null],
    ['handoff waits for the report', { plan: 'done', explain: 'done', audit: 'done', execute: 'done', nearby: 'done' }, 'begin', 'handoff', /needs report/],
    ['finish waits for the hand-off', { plan: 'done', explain: 'done', audit: 'done', execute: 'done', nearby: 'done', report: 'done' }, 'begin', 'finish', /needs handoff/],
    ['finish begins when the hand-off was skipped', { plan: 'done', explain: 'done', audit: 'done', execute: 'done', nearby: 'done', report: 'done', handoff: 'skipped' }, 'begin', 'finish', null],
    ['a running stage can not begin again', { plan: 'running' }, 'begin', 'plan', /already running/],
    ['a done stage can not begin again', { plan: 'done' }, 'begin', 'plan', /already done/],
    ['a skipped stage can not begin', { plan: 'done', audit: 'done', execute: 'skipped' }, 'begin', 'execute', /was skipped/],
    ['a failed stage can begin again', { plan: 'failed' }, 'begin', 'plan', null],
    ['a running stage can be done', { plan: 'running' }, 'done', 'plan', null],
    ['a pending stage can not be done', {}, 'done', 'plan', /pending, not running/],
    ['a done stage can not be done again', { plan: 'done' }, 'done', 'plan', /done, not running/],
    ['a running stage can fail', { plan: 'running' }, 'fail', 'plan', null],
    ['a pending stage can not fail', {}, 'fail', 'plan', /pending, not running/],
    ['a pending optional stage can be skipped', {}, 'skip', 'nearby', null],
    ['a failed optional stage can be skipped', { execute: 'failed' }, 'skip', 'execute', null],
    ['a running stage can not be skipped', { explain: 'running' }, 'skip', 'explain', /only a pending or failed/],
    ['a done stage can not be skipped', { audit: 'done' }, 'skip', 'audit', /only a pending or failed/],
    ['a skipped stage can be skipped again, which changes nothing', { nearby: 'skipped' }, 'skip', 'nearby', null],
    ['the plan can not be skipped', {}, 'skip', 'plan', /can't be skipped/],
    ['the report can not be skipped', {}, 'skip', 'report', /can't be skipped/],
    ['finish can not be skipped', {}, 'skip', 'finish', /can't be skipped/],
  ]
  it.each(cases)('%s', (_, states, action, stage, refused) => {
    const why = refusal('active', run(states), action, stage)
    if (refused) expect(why).toMatch(refused)
    else expect(why).toBeNull()
  })

  it.each(['begin', 'done', 'fail', 'skip'] as const)('refuses %s on a finished or replaced run', (action) => {
    expect(refusal('finished', run({}), action, 'plan')).toMatch(/finished/)
    expect(refusal('abandoned', run({}), action, 'plan')).toMatch(/abandoned/)
  })
})

describe('the next stage', () => {
  it('offers the plan and the explanation first', () => {
    expect(nextStages('active', run({}))).toEqual({ ready: ['plan', 'explain'], running: [], done: false })
  })

  it('names what is running and what can start beside it', () => {
    expect(nextStages('active', run({ plan: 'done', explain: 'running' }))).toEqual({ ready: ['audit'], running: ['explain'], done: false })
  })

  it('is done once every stage is done or skipped', () => {
    expect(nextStages('finished', run({ ...allDone, handoff: 'skipped' }))).toEqual({ ready: [], running: [], done: true })
  })
})

describe('run ids', () => {
  it('carry the PR, and name the workspace', () => {
    expect(parseRunId('42-3')).toEqual({ target: 'pr-42', pr: 42, seq: 3 })
    expect(runId('pr-42', 3)).toBe('42-3')
    expect(workspaceOf('pr-42', 3)).toBe('.review/pr-42/runs/3')
    for (const bad of ['42', '42-0', '0-1', '42-3-1', 'pr-42', 'pr-42-1', 'commit-0123456789ab', 'commit-0123-1', '']) expect(parseRunId(bad)).toBeNull()
  })

  it('carry the target key of a commit, range or uncommitted review', () => {
    for (const key of ['commit-0123456789ab', 'range-0123456789ab-fedcba987654', 'uncommitted-0123456789ab']) {
      expect(runId(key, 2)).toBe(`${key}-2`)
      expect(parseRunId(`${key}-2`)).toEqual({ target: key, seq: 2 })
      expect(workspaceOf(key, 2)).toBe(`.review/${key}/runs/2`)
    }
  })
})

describe('stages skipped up front', () => {
  const on = { run: true }
  const all = { nearby: on, execute: on, handoff: on }
  it('skips nothing at Deep or Ultra with everything on', () => {
    expect(plannedSkips('deep', all)).toEqual({})
    expect(plannedSkips('ultra', all)).toEqual({})
  })
  it('skips every stage but the report and closeout at Lite, whatever the settings say', () => {
    const lite = { plan: 'Lite', explain: 'Lite', audit: 'Lite', execute: 'Lite', nearby: 'Lite', handoff: 'Lite' }
    expect(plannedSkips('lite', all)).toEqual(lite)
    expect(plannedSkips('lite', { nearby: { run: false, reason: 'off' }, execute: on, handoff: on })).toEqual(lite)
  })
  it('skips nearby at Standard, giving the settings\' reason first', () => {
    expect(plannedSkips('standard', all)).toEqual({ nearby: STANDARD_NEARBY })
    expect(plannedSkips('standard', { ...all, nearby: { run: false, reason: 'off' } })).toEqual({ nearby: 'off' })
    expect(plannedSkips('standard', { ...all, execute: { run: false, reason: 'no app' } })).toEqual({ nearby: STANDARD_NEARBY, execute: 'no app' })
  })
  it('keeps the old skips for a Quick run: nearby and execute, but not the hand-off', () => {
    expect(plannedSkips('quick', all)).toEqual({ nearby: 'Quick', execute: 'Quick' })
  })
  it("gives the settings' reason before Quick's", () => {
    const noApp = { run: false, reason: 'no "Running the app" section' }
    expect(plannedSkips('quick', { nearby: on, execute: noApp, handoff: noApp })).toEqual({
      nearby: 'Quick',
      execute: 'no "Running the app" section',
      handoff: 'no "Running the app" section',
    })
  })
})


describe('hasParaphrase', () => {
  it('needs a description under the heading, not only the heading', () => {
    expect(hasParaphrase('## What the diff does\nSaving a task retries once.\n')).toBe(true)
    expect(hasParaphrase('## What the diff does\n_Written after the intent was read._\n\n- Retries a save: src/task.ts:12\n')).toBe(true)
    expect(hasParaphrase('## What the diff does\n')).toBe(false)
    expect(hasParaphrase('## What the diff does\n\n## Removed behaviour\n| a | b |\n')).toBe(false)
    expect(hasParaphrase('## What the diff does\n_none_\nTBD\n...\n')).toBe(false)
    expect(hasParaphrase('## What the diff does\n_Written after the intent was read._\n')).toBe(false)
    expect(hasParaphrase('Saves a task.')).toBe(false)
  })
  it('reads logged tool calls: JSON arguments and patches', () => {
    expect(hasParaphrase(JSON.stringify({ file_path: 'explain.md', content: '## What the diff does\nSaves a task.\n' }))).toBe(true)
    expect(hasParaphrase(JSON.stringify({ file_path: 'explain.md', content: '## What the diff does\n' }))).toBe(false)
    expect(hasParaphrase('*** Begin Patch\n*** Add File: explain.md\n+## What the diff does\n+Saves a task.\n*** End Patch')).toBe(true)
    expect(hasParaphrase('*** Begin Patch\n*** Add File: explain.md\n+## What the diff does\n*** End Patch')).toBe(false)
  })
})

describe('claim order (#86)', () => {
  let dir: string
  let db: Db
  let repo: number
  let oldConfig: string | undefined
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reviewkit-order-'))
    oldConfig = process.env.REVIEWKIT_CONFIG_DIR
    process.env.REVIEWKIT_CONFIG_DIR = join(dir, 'config')
    db = openDb(join(dir, 'state.db'))
    repo = ensureRepo(db, 'example.com/o/r')
  })
  afterEach(() => {
    db.close()
    if (oldConfig === undefined) delete process.env.REVIEWKIT_CONFIG_DIR
    else process.env.REVIEWKIT_CONFIG_DIR = oldConfig
    rmSync(dir, { recursive: true, force: true })
  })
  const start = (level: string, meta: Record<string, unknown> = {}, mode: 'interactive' | 'headless' = 'interactive'): Run => {
    const result = startRun(db, { repo, pr: 42, root: dir, base: 'b', mergeBase: 'b', head: 'h', level, incremental: false, previous: null, skip: {}, mode })
    if (!('started' in result)) throw new Error('expected a new run')
    const run = result.started
    mkdirSync(join(dir, run.workspace), { recursive: true })
    writeFileSync(join(dir, run.workspace, 'meta.json'), JSON.stringify({ run: run.id, head: 'h', base: 'b', diffBytes: 10, ...meta }))
    writeFileSync(join(dir, run.workspace, 'intent.md'), '# PR #42: x\n')
    return run
  }
  const first = (run: Run, host: 'claude' | 'codex' = 'claude') => claim(db, repo, dir, run.id, { host })

  it('claims an inline Standard explain before plan, with a blind paraphrase', () => {
    const result = first(start('standard'))
    expect(result).toMatchObject({ status: 'claimed', began: 'explain', spec: { execution: { mode: 'inline' }, paraphrase: { blind: true } } })
  })

  it('claims a Deep explainer subagent first, and headless Codex inline explain still before plan', () => {
    expect(first(start('deep'))).toMatchObject({ began: 'explain', spec: { execution: { mode: 'subagent' } } })
    db.prepare('DELETE FROM runs').run()
    expect(first(start('deep', {}, 'headless'), 'codex')).toMatchObject({ began: 'explain', spec: { execution: { mode: 'inline', reason: expect.stringMatching(/headless codex/) }, paraphrase: { blind: true } } })
  })

  it('plans first for a trivial candidate, whose plan may skip explain', () => {
    expect(first(start('standard', { trivialTicked: true, intentBoundary: 'x' }))).toMatchObject({ began: 'plan' })
  })
})
