import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentLaunch, headlessPromptLine, perStageSessions, runStages } from '../../../scripts/review/headless'
import { guardPinned } from '../../../scripts/review/stage'
import { toolRoot } from '../../../scripts/review/cli'
import type { Stage } from '../../../scripts/review/runs'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { ensureRepo, openDb, Refused, stagesOf, stageStep, startRun, type Db, type Run } from '../../../scripts/review/state'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-headless-'))
  mkdirSync(join(dir, '.review', 'pr-42', 'runs', '1'), { recursive: true })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const run = (): Run => ({
  key: 1, repo: 1, id: '42-1', pr: 42, seq: 1, root: dir, workspace: '.review/pr-42/runs/1', base: 'b', mergeBase: 'b', head: 'h',
  level: 'standard', incremental: false, mode: 'headless', previous: null, state: 'active', coordinatorSession: 's',
} as Run)

it('launches headless Claude with user settings but without the advisor tool (#86)', () => {
  const { args, env } = agentLaunch(run(), 'claude', join(dir, 'state.db'))
  expect(args).toEqual(expect.arrayContaining(['--print', '--setting-sources', 'user', '--strict-mcp-config']))
  expect(args[args.indexOf('--tools') + 1]).toBe('Bash,Read,Glob,Grep,Write,Edit,Agent')
  // Documented: "Set to 1 to disable the advisor tool ... any configured advisorModel is ignored."
  expect(env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe('1')
  expect(env.REVIEWKIT_HEADLESS_RUN).toBe('42-1')
})

it('leaves the Codex launch alone', () => {
  const { args, env } = agentLaunch(run(), 'codex', join(dir, 'state.db'))
  expect(args.slice(0, 3)).toEqual(['-a', 'never', 'exec'])
  expect(env).not.toHaveProperty('CLAUDE_CODE_DISABLE_ADVISOR_TOOL')
})

it('runs headless Claude at medium effort for Standard and keeps the user\'s effort otherwise (#86)', () => {
  const effort = (level: string) => {
    const { args } = agentLaunch({ ...run(), level }, 'claude', join(dir, 'state.db'))
    return args.includes('--effort') ? args[args.indexOf('--effort') + 1] : undefined
  }
  expect(effort('standard')).toBe('medium')
  for (const level of ['lite', 'deep', 'ultra']) expect(effort(level), level).toBeUndefined()
  // The prompt stays last, after `--`.
  const { args } = agentLaunch(run(), 'claude', join(dir, 'state.db'))
  expect(args.at(-2)).toBe('--')
  expect(agentLaunch(run(), 'codex', join(dir, 'state.db')).args).not.toContain('--effort')
})

describe('one agent session per stage (#91)', () => {
  let db: Db
  let repo: number
  beforeEach(() => {
    vi.stubEnv('REVIEWKIT_CONFIG_DIR', join(dir, 'config'))
    db = openDb(join(dir, 'state.db'))
    repo = ensureRepo(db, 'example.com/o/r')
  })
  afterEach(() => {
    db.close()
    vi.unstubAllEnvs()
  })

  const SESSION = '0b6c8f1e-1d1e-4f43-9d0a-3c7f1b2a9e10'
  const start = (level = 'standard'): Run => {
    const result = startRun(db, {
      repo, pr: 42, root: dir, base: 'b', mergeBase: 'b', head: 'h', level, incremental: false, previous: null, mode: 'headless',
      coordinatorSession: SESSION, skip: { nearby: 'off in settings', handoff: 'headless' },
    })
    if (!('started' in result)) throw new Error('expected a new run')
    const run = result.started
    const ws = join(run.root, run.workspace)
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'meta.json'), JSON.stringify({ run: run.id, head: 'h', base: 'b', diffBytes: 10 }))
    return run
  }
  const state = (run: Run, stage: Stage) => stagesOf(db, run.key).find((row) => row.stage === stage)!
  /** A fake agent session: claims its stage, does `act`, and completes it unless `act` says otherwise. */
  const agent = (run: Run, act: (stage: Stage) => 'done' | 'fail' | 'leave' | 'idle' = () => 'done') => {
    const launched: (Stage | undefined)[] = []
    const launch = async (stage?: Stage) => {
      launched.push(stage)
      if (!stage) return undefined
      const what = act(stage)
      if (what === 'idle') return 'codex exited with status 1'
      stageStep(db, run.key, 'begin', stage, undefined, { session: SESSION })
      // Standard's audit leaves nothing for execute, which then never gets a session.
      if (stage === 'audit') writeFileSync(join(run.root, run.workspace, 'audit.md'), '## Untested high-risk cases\n\nnone\n')
      if (what === 'done') stageStep(db, run.key, 'done', stage, undefined, { session: SESSION })
      if (what === 'fail') stageStep(db, run.key, 'fail', stage, 'could not read the diff', { session: SESSION })
      return undefined
    }
    return { launched, launch }
  }

  it('starts Standard\'s stages in claim order, one session each, and skips an execute the audit left nothing for', async () => {
    const run = start()
    const { launched, launch } = agent(run)
    expect(await runStages(db, repo, run, 'claude', launch)).toBeUndefined()
    expect(launched).toEqual(['explain', 'plan', 'audit', 'report'])
    expect(state(run, 'execute')).toMatchObject({ state: 'skipped', reason: expect.stringContaining('no untested high-risk case') })
    expect(state(run, 'report').state).toBe('done')
  })

  it('stops at a failed stage and starts nothing after it', async () => {
    const run = start()
    const { launched, launch } = agent(run, (stage) => (stage === 'plan' ? 'fail' : 'done'))
    expect(await runStages(db, repo, run, 'codex', launch)).toBe('plan failed: could not read the diff')
    expect(launched).toEqual(['explain', 'plan'])
    expect(state(run, 'audit').state).toBe('pending')
  })

  it('fails a stage its session left running, with the reason, and stops', async () => {
    const run = start()
    const { launched, launch } = agent(run, (stage) => (stage === 'explain' ? 'leave' : 'done'))
    expect(await runStages(db, repo, run, 'claude', launch)).toBe('the explain session ended without submitting it')
    expect(launched).toEqual(['explain'])
    expect(state(run, 'explain')).toMatchObject({ state: 'failed', reason: 'the explain session ended without submitting it' })
  })

  it('stops when a session never claims its stage', async () => {
    const run = start()
    const { launched, launch } = agent(run, () => 'idle')
    expect(await runStages(db, repo, run, 'codex', launch)).toBe('the explain session ended without submitting it: codex exited with status 1')
    expect(launched).toEqual(['explain'])
    expect(state(run, 'explain').state).toBe('pending')
  })

  it('claims the stages an interruption failed first on a resume, then carries on', async () => {
    const run = start()
    for (const stage of ['explain', 'plan'] as const) {
      stageStep(db, run.key, 'begin', stage, undefined, { session: SESSION })
      stageStep(db, run.key, 'done', stage, undefined, { session: SESSION })
    }
    stageStep(db, run.key, 'begin', 'audit', undefined, { session: SESSION })
    stageStep(db, run.key, 'fail', 'audit', 'Headless launcher stopped by a signal', { session: SESSION })
    const { launched, launch } = agent(run)
    expect(await runStages(db, repo, run, 'claude', launch)).toBeUndefined()
    expect(launched).toEqual(['audit', 'report'])
  })

  it('applies the headless budget policy before naming a stage, so a stage it skips gets no session', async () => {
    const result = startRun(db, {
      repo, pr: 42, root: dir, base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, previous: null, mode: 'headless',
      coordinatorSession: SESSION, skip: { nearby: 'off in settings', handoff: 'headless' },
      config: { schema: 1, version: '0', host: 'claude', diffBytes: 1, subagents: true, stages: DEFAULT_SETTINGS.stages, models: DEFAULT_SETTINGS.models,
        budget: { tokens: 1000, limits: DEFAULT_SETTINGS.budget.limits, headless: 'skip-optional' } },
    })
    if (!('started' in result)) throw new Error('expected a new run')
    const run = result.started
    mkdirSync(join(run.root, run.workspace), { recursive: true })
    writeFileSync(join(run.root, run.workspace, 'meta.json'), JSON.stringify({ run: run.id, head: 'h', base: 'b', diffBytes: 10 }))
    // The audit leaves an untested case, so execute would run; the budget is spent by then.
    let used = 0
    const { launched, launch } = agent(run)
    const counted = async (stage?: Stage) => {
      const error = await launch(stage)
      if (stage === 'audit') writeFileSync(join(run.root, run.workspace, 'audit.md'), '## Untested high-risk cases\n\n- a retry\n')
      used += 600
      return error
    }
    expect(await runStages(db, repo, run, 'claude', counted, undefined, () => ({ used, gaps: [] }))).toBeUndefined()
    expect(launched).toEqual(['explain', 'plan', 'audit', 'report'])
    expect(state(run, 'execute')).toMatchObject({ state: 'skipped', reason: expect.stringContaining('review budget spent') })
  })

  it('runs Lite as one stage session and keeps Deep and Ultra in one session for the whole review', async () => {
    expect(perStageSessions({ level: 'standard' })).toBe(true)
    expect(perStageSessions({ level: 'lite' })).toBe(true)
    for (const level of ['deep', 'ultra']) {
      expect(perStageSessions({ level })).toBe(false)
      const { launched, launch } = agent({ key: 0 } as Run)
      expect(await runStages(db, repo, { level } as Run, 'claude', launch)).toBeUndefined()
      expect(launched).toEqual([undefined])
    }
  })

  it('gives every stage session the same restrictions: only the prompt and the stage pin differ', () => {
    const r = run()
    for (const host of ['claude', 'codex'] as const) {
      const whole = agentLaunch(r, host, join(dir, 'state.db'))
      const sessions = (['explain', 'plan', 'audit', 'report'] as const).map((stage) => ({ stage, ...agentLaunch(r, host, join(dir, 'state.db'), stage) }))
      const promptAt = whole.args.length - 1
      for (const { stage, args, env, cwd } of sessions) {
        expect(args.slice(0, promptAt), `${host} ${stage}`).toEqual(whole.args.slice(0, promptAt))
        expect(args[promptAt]).toContain(headlessPromptLine(r, stage))
        // The launcher's own CLI, by absolute path, whatever a login shell puts first on PATH.
        expect(args[promptAt]).toContain(`${JSON.stringify(join(toolRoot(), 'bin', 'reviewkit'))} work 42-1 --host ${host} --stage ${stage}`)
        const { REVIEWKIT_HEADLESS_STAGE, ...rest } = env
        expect(REVIEWKIT_HEADLESS_STAGE).toBe(stage)
        expect(rest).toEqual(whole.env)
        expect(cwd).toBe(whole.cwd)
      }
      expect(whole.env).not.toHaveProperty('REVIEWKIT_HEADLESS_STAGE')
    }
  })

  it('refuses another stage in a pinned session, but lets a trivial plan skip stages', () => {
    const r = { id: '42-1', mode: 'headless' as const }
    vi.stubEnv('REVIEWKIT_HEADLESS_RUN', '42-1')
    vi.stubEnv('REVIEWKIT_HEADLESS_STAGE', 'plan')
    expect(() => guardPinned(r, 'plan', 'begin')).not.toThrow()
    expect(() => guardPinned(r, 'audit', 'begin')).toThrow(Refused)
    expect(() => guardPinned(r, 'audit', 'done')).toThrow(/runs only plan/)
    expect(() => guardPinned(r, 'audit', 'skip')).not.toThrow()
    // Another run, or an interactive one, isn't pinned.
    expect(() => guardPinned({ id: '42-2', mode: 'headless' }, 'audit', 'begin')).not.toThrow()
    expect(() => guardPinned({ id: '42-1', mode: 'interactive' }, 'audit', 'begin')).not.toThrow()
  })
})
