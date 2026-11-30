import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentLaunch, ciVariable, headlessPromptLine, unattendedProblem, perStageSessions, runStages, sessionStages, stageSection } from '../../../scripts/review/headless'
import { guardPinned, status } from '../../../scripts/review/stage'
import { toolRoot } from '../../../scripts/review/cli'
import type { Stage } from '../../../scripts/review/runs'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import { stagesOf, type Run } from '../../../scripts/review/run-records'
import { Refused, stageStep, startRun } from '../../../scripts/review/run-lifecycle'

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

describe('credentials (#161)', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('never passes a plan token to either host, and keeps each host\'s own API key', () => {
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'plan-token')
    vi.stubEnv('ANTHROPIC_API_KEY', 'a-key')
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'gateway')
    vi.stubEnv('CODEX_API_KEY', 'c-key')
    vi.stubEnv('GH_TOKEN', 'gh')
    const claude = agentLaunch(run(), 'claude', join(dir, 'state.db'))
    const codex = agentLaunch(run(), 'codex', join(dir, 'state.db'))
    for (const { env, args } of [claude, codex]) {
      expect(env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
      expect(env).not.toHaveProperty('GH_TOKEN')
      expect(args.join(' ')).not.toContain('plan-token')
    }
    expect(claude.env).toMatchObject({ ANTHROPIC_API_KEY: 'a-key', ANTHROPIC_AUTH_TOKEN: 'gateway' })
    expect(claude.env).not.toHaveProperty('CODEX_API_KEY')
    expect(codex.env).toMatchObject({ CODEX_API_KEY: 'c-key' })
    expect(codex.env).not.toHaveProperty('ANTHROPIC_API_KEY')
    expect(codex.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
  })

  it('reads CI from the variables CI services set', () => {
    expect(ciVariable({})).toBeUndefined()
    expect(ciVariable({ CI: 'true' })).toBe('CI')
    expect(ciVariable({ CI: 'false' })).toBeUndefined()
    expect(ciVariable({ CI: '0', GITHUB_ACTIONS: 'true' })).toBe('GITHUB_ACTIONS')
    expect(ciVariable({ JENKINS_URL: 'https://ci' })).toBe('JENKINS_URL')
  })

  it('refuses a plan login in CI and in watch, and takes an API key', () => {
    expect(unattendedProblem('claude', {}, 'review --headless')).toBeUndefined()
    expect(unattendedProblem('claude', { CI: 'true' }, 'review --headless')).toMatch(/in CI \(CI is set\).*ANTHROPIC_API_KEY/)
    expect(unattendedProblem('claude', { CI: 'true', ANTHROPIC_API_KEY: 'k' }, 'review --headless')).toBeUndefined()
    expect(unattendedProblem('claude', { CI: 'true', CLAUDE_CODE_USE_BEDROCK: '1' }, 'review --headless')).toBeUndefined()
    // A plan token is not an API key.
    expect(unattendedProblem('claude', { CI: 'true', CLAUDE_CODE_OAUTH_TOKEN: 't' }, 'review --headless')).toBeDefined()
    expect(unattendedProblem('codex', { GITLAB_CI: 'true' }, 'review --headless')).toMatch(/CODEX_API_KEY/)
    expect(unattendedProblem('codex', { GITLAB_CI: 'true', OPENAI_API_KEY: 'k' }, 'review --headless')).toBeUndefined()
    expect(unattendedProblem('claude', {}, 'watch')).toMatch(/watch runs claude unattended/)
    expect(unattendedProblem('codex', { CODEX_API_KEY: 'k' }, 'watch')).toBeUndefined()
  })
})

it('lets headless Claude validate its report, but not run the other checks', () => {
  const { args } = agentLaunch(run(), 'claude', join(dir, 'state.db'))
  const allow: string[] = JSON.parse(args[args.indexOf('--settings') + 1]).permissions.allow
  expect(allow.some((rule) => / check review \*\)$/.test(rule))).toBe(true)
  expect(allow.some((rule) => / check report \*\)$/.test(rule))).toBe(true)
  expect(allow.some((rule) => / check (?:\*|trace|config)/.test(rule))).toBe(false)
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
  /** A fake agent session: claims each of its stages in order, does `act`, and completes it unless `act` says otherwise. */
  const agent = (run: Run, act: (stage: Stage) => 'done' | 'fail' | 'leave' | 'idle' = () => 'done') => {
    const launched: (Stage[] | undefined)[] = []
    const launch = async (stages?: Stage[]) => {
      launched.push(stages)
      for (const stage of stages ?? []) {
        const what = act(stage)
        if (what === 'idle') return 'codex exited with status 1'
        stageStep(db, run.key, 'begin', stage, undefined, { session: SESSION })
        // Standard's audit leaves nothing for execute, which then never gets a session.
        if (stage === 'audit') writeFileSync(join(run.root, run.workspace, 'audit.md'), '## Untested high-risk cases\n\nnone\n')
        if (what === 'done') stageStep(db, run.key, 'done', stage, undefined, { session: SESSION })
        if (what === 'fail') stageStep(db, run.key, 'fail', stage, 'could not read the diff', { session: SESSION })
        if (what !== 'done') return undefined
      }
      return undefined
    }
    return { launched, launch }
  }

  it('starts Standard\'s stages in claim order, explain and plan in one session, and skips an execute the audit left nothing for', async () => {
    const run = start()
    const { launched, launch } = agent(run)
    expect(await runStages(db, repo, run, 'claude', launch)).toBeUndefined()
    expect(launched).toEqual([['explain', 'plan'], ['audit'], ['report']])
    expect(state(run, 'execute')).toMatchObject({ state: 'skipped', reason: expect.stringContaining('no untested high-risk case') })
    expect(state(run, 'report').state).toBe('done')
  })

  it('stops at a failed stage and starts nothing after it', async () => {
    const run = start()
    const { launched, launch } = agent(run, (stage) => (stage === 'plan' ? 'fail' : 'done'))
    expect(await runStages(db, repo, run, 'codex', launch)).toBe('plan failed: could not read the diff')
    expect(launched).toEqual([['explain', 'plan']])
    expect(state(run, 'audit').state).toBe('pending')
  })

  it('fails a stage its session left running, with the reason, and stops', async () => {
    const run = start()
    const { launched, launch } = agent(run, (stage) => (stage === 'explain' ? 'leave' : 'done'))
    expect(await runStages(db, repo, run, 'claude', launch)).toBe('the explain and plan session ended without submitting explain')
    expect(launched).toEqual([['explain', 'plan']])
    expect(state(run, 'explain')).toMatchObject({ state: 'failed', reason: 'the explain and plan session ended without submitting explain' })
  })

  it('fails the stage a shared session left running after submitting the first, and never relaunches it alone', async () => {
    const run = start()
    const { launched, launch } = agent(run, (stage) => (stage === 'plan' ? 'leave' : 'done'))
    expect(await runStages(db, repo, run, 'codex', launch)).toBe('the explain and plan session ended without submitting plan')
    expect(launched).toEqual([['explain', 'plan']])
    expect(state(run, 'explain').state).toBe('done')
    expect(state(run, 'plan')).toMatchObject({ state: 'failed', reason: 'the explain and plan session ended without submitting plan' })
  })

  it('shares a session only between Standard\'s explain and plan, in the order they come up', () => {
    const rows = (done: Stage[] = []) => (['plan', 'explain', 'audit', 'report'] as const).map((stage) => ({ stage, state: done.includes(stage) ? 'done' as const : 'pending' as const }))
    expect(sessionStages({ level: 'standard' }, 'explain', rows())).toEqual(['explain', 'plan'])
    // A trivial candidate plans first, and its plan may skip explain.
    expect(sessionStages({ level: 'standard' }, 'plan', rows())).toEqual(['plan', 'explain'])
    expect(sessionStages({ level: 'standard' }, 'plan', rows(['explain']))).toEqual(['plan'])
    expect(sessionStages({ level: 'standard' }, 'audit', rows(['explain', 'plan']))).toEqual(['audit'])
    expect(sessionStages({ level: 'lite' }, 'plan', rows())).toEqual(['plan'])
  })

  it('stops when a session never claims its stage', async () => {
    const run = start()
    const { launched, launch } = agent(run, () => 'idle')
    expect(await runStages(db, repo, run, 'codex', launch)).toBe('the explain and plan session ended without submitting explain: codex exited with status 1')
    expect(launched).toEqual([['explain', 'plan']])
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
    expect(launched).toEqual([['audit'], ['report']])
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
    const counted = async (stages?: Stage[]) => {
      const error = await launch(stages)
      if (stages?.includes('audit')) writeFileSync(join(run.root, run.workspace, 'audit.md'), '## Untested high-risk cases\n\n- a retry\n')
      used += 600
      return error
    }
    expect(await runStages(db, repo, run, 'claude', counted, undefined, () => ({ used, gaps: [] }))).toBeUndefined()
    expect(launched).toEqual([['explain', 'plan'], ['audit'], ['report']])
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
      // Standard's shared session: the same, pinned to both stages, and told the order.
      const shared = agentLaunch(r, host, join(dir, 'state.db'), ['explain', 'plan'])
      expect(shared.args.slice(0, promptAt)).toEqual(whole.args.slice(0, promptAt))
      expect(shared.args[promptAt]).toContain(headlessPromptLine(r, 'explain'))
      expect(shared.args[promptAt]).toContain('This session runs explain, then plan. Each submit claims the next of them')
      expect(shared.args[promptAt]).toContain('Stop after submit for plan succeeds.')
      expect(shared.env.REVIEWKIT_HEADLESS_STAGE).toBe('explain,plan')
      // The coordination text comes in the prompt, so no session spends calls finding and reading it.
      const section = stageSection(join(toolRoot(), 'skills', 'review', 'references', 'headless.md'))
      expect(section).toMatch(/^For a Standard or Lite review/)
      expect(section).not.toContain('## ')
      expect(shared.args[promptAt]).toContain(section)
      expect(shared.args[promptAt]).not.toMatch(/Read only the "One stage per session"|output-rules\.md/)
      expect(whole.args[promptAt]).toContain('Read only the "Headless Phase A" section')
    }
  })

  it('guards every headless Claude session\'s Bash calls: no redirect, chain or substitution after an allowlisted command (#105)', () => {
    const r = run()
    const cli = JSON.stringify(join(toolRoot(), 'bin', 'reviewkit'))
    const settings = (only?: Stage | Stage[]) => {
      const { args } = agentLaunch(r, 'claude', join(dir, 'state.db'), only)
      return JSON.parse(args[args.indexOf('--settings') + 1])
    }
    const whole = settings()
    for (const only of ['explain', 'audit', 'report', ['explain', 'plan']] as const) expect(settings(only as Stage | Stage[]).hooks).toEqual(whole.hooks)
    expect(whole.disableAllHooks).toBe(false)
    const [entry] = whole.hooks.PreToolUse
    expect(entry.matcher).toBe('Bash')
    const { command } = entry.hooks[0]
    // The hook as Claude Code runs it: a shell command, the event on stdin. Exit 2 refuses the call.
    const { cwd, env } = agentLaunch(r, 'claude', join(dir, 'state.db'))
    const hook = (input: string, line = command) => spawnSync('sh', ['-c', line], { cwd, env, input, encoding: 'utf8' })
    const bash = (cmd: string) => hook(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: cmd } }))
    for (const attempt of ['> ../x.json', '>> ../x.json', '| tee ../x.json', '; touch ../x', '--attempt $(touch ../x)']) {
      const { status, stderr } = bash(`${cli} submit 42-1 explain --attempt 3 ${attempt}`)
      expect(status, attempt).toBe(2)
      expect(stderr, attempt).toMatch(/^ReviewKit refused this command in a headless review: .+ write files in the workspace with Write or Edit/)
    }
    // The stage's normal path still runs.
    expect(bash(`${cli} submit 42-1 explain --attempt 3 --host claude`).status).toBe(0)
    expect(bash(`printf '%s' '[]' | ${cli} finding add 42-1 --json`).status).toBe(0)
    expect(hook(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/etc/hosts' } })).status).toBe(0)
    // It fails closed: an unreadable event, or a guard that can't start, refuses the call.
    expect(hook('not json').status).toBe(2)
    expect(command).toContain(cli)
    expect(hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git show a:b' } }), command.replace(cli, '"/nonexistent/reviewkit"')).status).toBe(2)
  })

  it('refuses status --out, --open and --html in a headless session (#105)', () => {
    vi.stubEnv('REVIEWKIT_HEADLESS_RUN', '42-1')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`) }) as never)
    try {
      for (const flag of ['out', 'open', 'html']) {
        expect(() => status({ positionals: [], values: { [flag]: flag === 'out' ? '../x.html' : true } }), flag).toThrow('exit 2')
        expect(console.error).toHaveBeenLastCalledWith(`reviewkit status: --${flag} writes or opens a file, which a headless review doesn't do`)
      }
    } finally {
      exit.mockRestore()
      vi.mocked(console.error).mockRestore()
    }
  })

  // Codex has no hook: its workspace-write sandbox is what keeps the session's writes in the workspace and the database folder.
  const codex = spawnSync('sh', ['-c', 'command -v codex'], { encoding: 'utf8' }).status === 0
  it.skipIf(!codex)('blocks a headless Codex session\'s write outside the workspace (#105)', () => {
    // Not under the temporary folder: Codex's sandbox leaves /tmp writable, so ../ from a mkdtemp folder would be.
    const base = mkdtempSync(join(toolRoot(), '.review-sandbox-'))
    try {
      const workspace = join(base, 'ws')
      mkdirSync(join(base, 'db'), { recursive: true })
      mkdirSync(workspace)
      const { args, cwd } = agentLaunch({ ...run(), root: base, workspace: 'ws' }, 'codex', join(base, 'db', 'state.db'))
      expect(cwd).toBe(realpathSync(workspace))
      // The launch's own sandbox flags, applied to a plain shell command.
      const config = args.flatMap((arg, i) => (args[i - 1] === '-c' ? ['-c', arg] : []))
      const mode = args[args.indexOf('--sandbox') + 1]
      const writable = args[args.indexOf('--add-dir') + 1]
      const { stderr } = spawnSync('codex', [
        'sandbox', '-c', `sandbox_mode="${mode}"`, '-c', `sandbox_workspace_write.writable_roots=[${JSON.stringify(writable)}]`, ...config, '--',
        'sh', '-c', `printf a > ok.txt; printf b > ../escape.json; printf c >> "$HOME/.reviewkit-sandbox-escape"; printf d > ${JSON.stringify(join(writable, 'db-ok'))}`,
      ], { cwd, encoding: 'utf8' })
      expect(stderr).toMatch(/\.\.\/escape\.json/)
      expect(existsSync(join(workspace, 'ok.txt'))).toBe(true)
      expect(existsSync(join(writable, 'db-ok'))).toBe(true)
      expect(existsSync(join(base, 'escape.json'))).toBe(false)
      expect(existsSync(join(homedir(), '.reviewkit-sandbox-escape'))).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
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
    // Standard's shared session runs both of its stages, and still no other.
    vi.stubEnv('REVIEWKIT_HEADLESS_STAGE', 'explain,plan')
    expect(() => guardPinned(r, 'explain', 'done')).not.toThrow()
    expect(() => guardPinned(r, 'plan', 'begin')).not.toThrow()
    expect(() => guardPinned(r, 'audit', 'begin')).toThrow(/runs only explain and plan/)
  })
})
