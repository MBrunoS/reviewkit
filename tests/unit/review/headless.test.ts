import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentLaunch, AGENT_LOG, ciVariable, driveRun, executeEnv, launcherRevert, prepareForExecute, headlessPromptLine, launchAgent, logTail, unattendedProblem, perStageSessions, runRevertCheck, runStages, sessionStages, stageSection, withoutSecrets, type RevertOutcome } from '../../../scripts/review/headless'
import { headlessLaunch } from '../../../scripts/review/attribution'
import { pinnedStages } from '../../../scripts/review/runs'
import { guardPinned } from '../../../scripts/review/stage'
import { toolRoot } from '../../../scripts/review/cli'
import type { Stage } from '../../../scripts/review/runs'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import { acknowledgePrCode } from '../../../scripts/review/pr-code-consent'
import { pidAlive, runsPrCode } from '../../../scripts/review/revert-job'
import { KILL_GRACE_MS } from '../../../scripts/review/process-group'
import { HANDOFF_HELD, standing, withRevertCheck } from '../../../scripts/review/work'
import { waitingLineOf } from '../../../scripts/review/delivery'
import { closeoutLeft, guardHandoff, leftUndone } from '../../../scripts/review/finish-refusal'
import { getRun, launched, stagesOf, type Run, type RunConfig } from '../../../scripts/review/run-records'
import { BUDGET_WAIT, claimDrive, handOffDrive, Refused, releaseDrive, releaseHeadlessClaim, stageStep, startRun } from '../../../scripts/review/run-lifecycle'
import { checkpoint, continueBudget, finishBudget, type Measure } from '../../../scripts/review/budget'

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

it('tells every session how to search the code, and the execute session never to kill by name', () => {
  const stage = agentLaunch(run(), 'claude', join(dir, 'state.db'), 'audit').args.at(-1)!
  expect(stage).toContain("git grep -n -e PATTERN <sha> -- ':/'")
  expect(stage).toContain('Grep and Glob tools find nothing of the code')
  expect(stage).not.toContain('pkill')
  const execute = agentLaunch(run(), 'claude', join(dir, 'state.db'), 'execute').args.at(-1)!
  expect(execute).toContain('never pkill, killall or kill by name or pattern')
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

  it('refuses a plan login in CI, and takes an API key', () => {
    expect(unattendedProblem('claude', {})).toBeUndefined()
    expect(unattendedProblem('claude', { CI: 'true' })).toMatch(/run drive runs claude in CI \(CI is set\).*ANTHROPIC_API_KEY/)
    expect(unattendedProblem('claude', { CI: 'true', ANTHROPIC_API_KEY: 'k' })).toBeUndefined()
    expect(unattendedProblem('claude', { CI: 'true', CLAUDE_CODE_USE_BEDROCK: '1' })).toBeUndefined()
    // A plan token is not an API key.
    expect(unattendedProblem('claude', { CI: 'true', CLAUDE_CODE_OAUTH_TOKEN: 't' })).toBeDefined()
    expect(unattendedProblem('codex', { GITLAB_CI: 'true' })).toMatch(/CODEX_API_KEY/)
    expect(unattendedProblem('codex', { GITLAB_CI: 'true', OPENAI_API_KEY: 'k' })).toBeUndefined()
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

  it('runs Lite as one stage session and keeps Deep in one session for the whole review', async () => {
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
      const section = stageSection(join(toolRoot(), 'skills', 'review-pr', 'headless.md'))
      expect(section).toMatch(/^For a Standard or Lite review/)
      expect(section).not.toContain('## ')
      expect(shared.args[promptAt]).toContain(section)
      expect(shared.args[promptAt]).not.toMatch(/Read only the "One stage per session"|output-rules\.md/)
      expect(whole.args[promptAt]).toContain('Read only the "Headless Phase A" section')
      expect(whole.args[promptAt]).toMatch(/Your host is (claude|codex): wherever the reference writes <host>, use \1\./)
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

describe('the launch line names any target (#161)', () => {
  it('names a PR by number and another target by its key, and attribution reads both back', () => {
    const pr = headlessPromptLine({ id: '42-1', pr: 42, target: 'pr-42', createdAt: '2026-11-30T10:00:00.000Z' }, 'audit')
    expect(pr).toBe('Run ReviewKit headless Phase A stage audit for existing run 42-1 of PR #42 (created 2026-11-30T10:00:00.000Z).')
    expect(headlessLaunch(pr)).toEqual({ run: '42-1', stage: 'audit', created: '2026-11-30T10:00:00.000Z' })
    const commit = headlessPromptLine({ id: 'commit-0123456789ab-2', pr: -3, target: 'commit-0123456789ab', createdAt: '2026-11-30T10:00:00.000Z' })
    expect(commit).toBe('Run ReviewKit headless Phase A for existing run commit-0123456789ab-2 of commit-0123456789ab (created 2026-11-30T10:00:00.000Z).')
    expect(headlessLaunch(commit)).toEqual({ run: 'commit-0123456789ab-2', created: '2026-11-30T10:00:00.000Z' })
    const range = headlessPromptLine({ id: 'range-0123456789ab-ba9876543210-1', pr: -4, target: 'range-0123456789ab-ba9876543210', createdAt: undefined } as never, 'nearby')
    expect(headlessLaunch(range)).toEqual({ run: 'range-0123456789ab-ba9876543210-1', stage: 'nearby' })
  })

  it('reads lines older launchers wrote, and refuses a run that belongs to another PR or target', () => {
    expect(headlessLaunch('Run ReviewKit headless Phase A for existing run 7-3 of PR #7.')).toEqual({ run: '7-3' })
    expect(headlessLaunch('Run ReviewKit headless Phase A for existing run 7-3 of PR #8.')).toBeUndefined()
    expect(headlessLaunch('Run ReviewKit headless Phase A for existing run commit-0123456789ab-1 of commit-ba9876543210.')).toBeUndefined()
  })
})

describe('run drive (#161)', () => {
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

  const config: RunConfig = {
    schema: 1, version: 'test', host: null, diffBytes: 10, subagents: true,
    stages: { ...DEFAULT_SETTINGS.stages }, models: DEFAULT_SETTINGS.models,
  } as RunConfig
  /** An interactive Standard run as `run start` sets one up: no owner, no lease. `tokens` gives it a soft budget; `skip` replaces nearby's skip. */
  const setUp = (extra: { waitingFor?: 'confirmation'; level?: string; head?: string; tokens?: number; skip?: Partial<Record<Stage, string>> } = {}): Run => {
    const result = startRun(db, {
      repo, pr: -1, target: 'commit-0123456789ab', root: dir, base: 'b', mergeBase: 'b', head: extra.head ?? 'h', level: extra.level ?? 'standard',
      incremental: false, previous: null, mode: 'interactive',
      config: extra.tokens === undefined ? config : { ...config, budget: { tokens: extra.tokens, limits: DEFAULT_SETTINGS.budget.limits, headless: 'skip-optional' } },
      skip: extra.skip ?? { nearby: 'off in settings' }, ...(extra.waitingFor ? { waitingFor: extra.waitingFor } : {}),
    })
    if (!('started' in result)) throw new Error('expected a new run')
    const run = result.started
    const ws = join(run.root, run.workspace)
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'meta.json'), JSON.stringify({ run: run.id, head: 'h', base: 'b', diffBytes: 10 }))
    return run
  }
  const state = (run: Run, stage: Stage) => stagesOf(db, run.key).find((row) => row.stage === stage)!

  it('claims a run nobody works on: the launcher holds it, the host drives it, execute is left to run and the hand-off to the launcher', () => {
    const run = setUp()
    expect(launched(run)).toBe(false)
    const claimed = claimDrive(db, repo, run.id, 'codex', 'drive-1')
    expect(claimed).toMatchObject({ mode: 'interactive', state: 'active', coordinatorSession: 'drive-1' })
    expect(claimed.headlessLeaseUntil).toBeGreaterThan(Date.now())
    expect(claimed.config).toMatchObject({ driver: 'codex', host: 'codex' })
    // A run set up for one host and driven with another follows the driver (the verifier and explainers read config.host).
    expect(launched(claimed)).toBe(true)
    // Execute at Standard is no longer skipped at the claim (#185): the launcher decides when it gets there.
    expect(state(run, 'execute')).toMatchObject({ state: 'pending' })
    // The launcher records the hand-off after the report (#185): no session claims it.
    expect(state(run, 'handoff')).toMatchObject({ state: 'pending' })
    expect(() => claimDrive(db, repo, run.id, 'codex', 'drive-2')).toThrow(/a launcher already drives run/)
  })

  it('skips execute at Deep at the claim, where its single session has none, and says execute runs at Standard in v1 (#185)', () => {
    const run = claimDrive(db, repo, setUp({ level: 'deep' }).id, 'claude', 'drive-deep')
    expect(state(run, 'execute')).toMatchObject({ state: 'skipped', reason: 'execute runs at Standard in v1, not at Deep' })
  })

  it("holds a driven run's hand-off from its sessions once the report is done, and records it only under its own claim after the report (#185)", () => {
    const run = claimDrive(db, repo, setUp().id, 'claude', 'd')
    expect(() => handOffDrive(db, run.key, 'd')).toThrow(/ended without completing the report/)
    // Before the report, the plan's trivial claim may skip it; nothing may begin it.
    expect(() => guardHandoff(db, getRun(db, repo, run.id)!, 'skip')).not.toThrow()
    expect(() => guardHandoff(db, getRun(db, repo, run.id)!, 'begin')).toThrow(/its launcher records the hand-off once the report is done/)
    stageStep(db, run.key, 'skip', 'execute', 'not under test', { session: 'd' })
    for (const stage of ['explain', 'plan', 'audit', 'report'] as const) {
      stageStep(db, run.key, 'begin', stage, undefined, { session: 'd' })
      stageStep(db, run.key, 'done', stage, undefined, { session: 'd' })
    }
    const where = standing(getRun(db, repo, run.id)!, stagesOf(db, run.key))
    expect(where.claimable).toEqual([])
    expect(where.held).toEqual(expect.arrayContaining([{ stage: 'handoff', reason: HANDOFF_HELD }]))
    // A run nobody drives still hands its hand-off out.
    expect(standing({ state: 'active', mode: 'interactive' }, stagesOf(db, run.key)).claimable).toEqual(['handoff'])
    // The same rule for `stage`, in a session or not: after the report not even a skip.
    for (const action of ['begin', 'done', 'fail', 'skip'] as const) {
      expect(() => guardHandoff(db, getRun(db, repo, run.id)!, action)).toThrow(/its launcher records the hand-off once the report is done/)
    }
    // The person's own review, never driven, is unaffected.
    const own = setUp({ head: 'h-own' })
    expect(() => guardHandoff(db, own, 'begin')).not.toThrow()
    expect(() => handOffDrive(db, run.key, 'other')).toThrow(/lost its launcher's claim/)
    expect(state(run, 'handoff').state).toBe('pending')
    handOffDrive(db, run.key, 'd')
    expect(state(run, 'handoff')).toMatchObject({ state: 'done', reason: null })
    expect(state(run, 'handoff').startedAt).toBeTruthy()
    // An instant at the report's end.
    expect(state(run, 'handoff').startedAt).toBe(state(run, 'report').endedAt)
    expect(state(run, 'handoff').endedAt).toBe(state(run, 'report').endedAt)
    // Again: nothing changes.
    const ended = state(run, 'handoff').endedAt
    handOffDrive(db, run.key, 'd')
    expect(state(run, 'handoff').endedAt).toBe(ended)
  })

  /** A driven run claimed by `session` with its report done at `reportAt`. */
  const reportedAt = (session: string, reportAt: string, head = 'h') => {
    const run = claimDrive(db, repo, setUp({ head }).id, 'claude', session)
    stageStep(db, run.key, 'skip', 'execute', 'not under test', { session: session })
    for (const stage of ['explain', 'plan', 'audit', 'report'] as const) {
      stageStep(db, run.key, 'begin', stage, undefined, { session })
      stageStep(db, run.key, 'done', stage, undefined, { session })
    }
    db.prepare('UPDATE stages SET started_at = ?, ended_at = ? WHERE run = ?').run(reportAt, reportAt, run.key)
    db.prepare('UPDATE runs SET created_at = ? WHERE key = ?').run(reportAt, run.key)
    return run
  }

  it("stamps a late re-drive's hand-off at the report's end: the delivery and the last activity stay there (#185)", async () => {
    const monday = '2026-12-07T10:00:00.000Z'
    const run = reportedAt('d', monday)
    // The launcher was killed after the report; R three days later.
    db.prepare('UPDATE runs SET headless_lease_until = ? WHERE key = ?').run(Date.now() - 1, run.key)
    expect(await driveRun(db, repo, join(dir, 'state.db'), run.id, 'claude', new AbortController().signal, {
      launch: async () => { throw new Error('a done report needs no session') },
    })).toMatchObject({ status: 'waiting' })
    expect(state(run, 'handoff')).toMatchObject({ state: 'done', startedAt: monday, endedAt: monday })
    expect(db.prepare("SELECT started_at, ended_at FROM run_timings WHERE run = ? AND name = 'stage' AND stage = 'handoff'").all(run.key))
      .toEqual([{ started_at: monday, ended_at: monday }])
    const { lastActivityAt } = await import('../../../scripts/review/run-records')
    // Only the delivered run's wait, which starts now, is later than the report.
    db.prepare('UPDATE runs SET waiting_since = NULL WHERE key = ?').run(run.key)
    expect(lastActivityAt(db, run.key)).toBe(monday)
  })

  it('records a hand-off that failed, and nothing for a run cancelled between its report and the hand-off (#185)', async () => {
    const failed = reportedAt('d', '2026-12-07T10:00:00.000Z')
    stageStep(db, failed.key, 'begin', 'handoff', undefined, { session: 'd' })
    stageStep(db, failed.key, 'fail', 'handoff', 'an older agent hand-off failed', { session: 'd' })
    handOffDrive(db, failed.key, 'd')
    expect(state(failed, 'handoff')).toMatchObject({ state: 'done', reason: null, endedAt: '2026-12-07T10:00:00.000Z' })

    const { cancelRun } = await import('../../../scripts/review/run-lifecycle')
    const cancelled = reportedAt('e', '2026-12-07T10:00:00.000Z', 'h2')
    cancelRun(db, cancelled.key)
    expect(() => handOffDrive(db, cancelled.key, 'e')).toThrow(/lost its launcher's claim/)
    expect(state(cancelled, 'handoff').state).toBe('pending')
    expect(getRun(db, repo, cancelled.id)!.state).toBe('abandoned')
  })

  it('leaves a hand-off the plan or settings skipped as it is', () => {
    const run = claimDrive(db, repo, setUp({ skip: { nearby: 'off in settings', handoff: 'turned off in your reviewkit settings' } }).id, 'claude', 'd')
    stageStep(db, run.key, 'skip', 'execute', 'not under test', { session: 'd' })
    for (const stage of ['explain', 'plan', 'audit', 'report'] as const) {
      stageStep(db, run.key, 'begin', stage, undefined, { session: 'd' })
      stageStep(db, run.key, 'done', stage, undefined, { session: 'd' })
    }
    handOffDrive(db, run.key, 'd')
    expect(state(run, 'handoff')).toMatchObject({ state: 'skipped', reason: 'turned off in your reviewkit settings' })
  })

  it('refuses a headless draft, a run with its report, an unconfirmed estimate without --confirm, and a run nobody can drive', () => {
    const headless = startRun(db, { repo, pr: 9, root: dir, base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, previous: null, mode: 'headless', coordinatorSession: 's', config, skip: {} })
    if (!('started' in headless)) throw new Error('expected a new run')
    expect(() => claimDrive(db, repo, headless.started.id, 'claude', 'd')).toThrow(/headless draft from an older ReviewKit: cancel it with `reviewkit run cancel 9-1`/)
    expect(() => claimDrive(db, repo, 'commit-0123456789ab-9', 'claude', 'd')).toThrow(/no run/)

    // QA needs execute, which runs at Standard in v1 (#185): refused at Deep, driven at Standard.
    const qa = startRun(db, { repo, pr: -1, target: 'commit-0123456789ab', root: dir, base: 'b', mergeBase: 'b', head: 'h2', level: 'deep', incremental: false, previous: null, mode: 'interactive', config: { ...config, purpose: 'testing' }, skip: {} })
    if (!('started' in qa)) throw new Error('expected a new run')
    expect(() => claimDrive(db, repo, qa.started.id, 'claude', 'd')).toThrow(/QA run at Deep: it needs execute, which runs at Standard in v1/)
    const qaStandard = startRun(db, { repo, pr: -1, target: 'commit-0123456789ac', root: dir, base: 'b', mergeBase: 'b', head: 'h3', level: 'standard', incremental: false, previous: null, mode: 'interactive', config: { ...config, purpose: 'testing' }, skip: {} })
    if (!('started' in qaStandard)) throw new Error('expected a new run')
    expect(claimDrive(db, repo, qaStandard.started.id, 'claude', 'd2')).toMatchObject({ state: 'active' })
    expect(state(qaStandard.started, 'execute').state).toBe('pending')

    const waiting = setUp({ waitingFor: 'confirmation', level: 'ultra' })
    expect(() => claimDrive(db, repo, waiting.id, 'claude', 'd')).toThrow(/waits for its estimate to be confirmed: pass --confirm/)
    expect(claimDrive(db, repo, waiting.id, 'claude', 'd', { confirm: true }).waitingFor).toBeUndefined()
  })

  it('pins its stage sessions and lets nobody in them finish, as in a headless run', () => {
    const run = claimDrive(db, repo, setUp().id, 'claude', 'd')
    vi.stubEnv('REVIEWKIT_HEADLESS_RUN', run.id)
    vi.stubEnv('REVIEWKIT_HEADLESS_STAGE', 'audit')
    expect(pinnedStages(run)).toEqual(['audit'])
    expect(pinnedStages({ ...run, config: { ...run.config!, driver: undefined } })).toBeUndefined()
  })

  it('drops its claim only once the report is done', () => {
    const run = claimDrive(db, repo, setUp().id, 'claude', 'd')
    expect(() => releaseDrive(db, run.key, 'd')).toThrow(/ended without completing the report/)
    expect(() => releaseDrive(db, run.key, 'other')).toThrow(/lost its launcher's claim/)
    stageStep(db, run.key, 'skip', 'execute', 'not under test', { session: 'd' })
    for (const stage of ['explain', 'plan', 'audit', 'report'] as const) {
      stageStep(db, run.key, 'begin', stage, undefined, { session: 'd' })
      stageStep(db, run.key, 'done', stage, undefined, { session: 'd' })
    }
    const released = releaseDrive(db, run.key, 'd')
    expect(released.headlessLeaseUntil).toBeUndefined()
    expect(released.coordinatorSession).toBeUndefined()
    expect(released).toMatchObject({ state: 'active', mode: 'interactive' })
  })

  it('runs every session under its own claim and interrupts a run that never reaches its report, with what the agent said last', async () => {
    const run = setUp()
    const log = join(run.root, run.workspace, AGENT_LOG)
    const seen: (Stage[] | undefined)[] = []
    const stop = new AbortController()
    await expect(driveRun(db, repo, join(dir, 'state.db'), run.id, 'claude', stop.signal, {
      launch: async (driven, _signal, stages) => {
        seen.push(stages)
        expect(driven.coordinatorSession).toBeDefined()
        const session = getRun(db, repo, run.id)!.coordinatorSession
        expect(session).toBe(driven.coordinatorSession)
        for (const stage of stages ?? []) {
          stageStep(db, run.key, 'begin', stage, undefined, { session })
          if (stage === 'audit') {
            writeFileSync(log, 'working\nYou\u001b[31m\'ve hit your limit · resets 5pm\n')
            return `claude exited with status 1: ${logTail(log)}`
          }
          stageStep(db, run.key, 'done', stage, undefined, { session })
        }
        return undefined
      },
    })).rejects.toThrow(/ended without completing the report: the audit session ended without submitting it: claude exited with status 1/)
    expect(seen).toEqual([['explain', 'plan'], ['audit']])
    expect(state(run, 'audit')).toMatchObject({ state: 'failed' })
    const after = getRun(db, repo, run.id)!
    expect(after).toMatchObject({ state: 'interrupted', disposition: 'failed' })
    expect(after.dispositionDetail).toContain("You've hit your limit · resets 5pm")
    // It picks up where it stopped.
    expect(claimDrive(db, repo, run.id, 'claude', 'again')).toMatchObject({ state: 'active', coordinatorSession: 'again' })
  })

  it('drives a run to its report and hands the delivery to settling, as a submitted report would be', async () => {
    const run = setUp()
    const result = await driveRun(db, repo, join(dir, 'state.db'), run.id, 'claude', new AbortController().signal, {
      launch: async (driven, _signal, stages) => {
        for (const stage of stages ?? []) {
          stageStep(db, run.key, 'begin', stage, undefined, { session: driven.coordinatorSession })
          if (stage === 'audit') writeFileSync(join(run.root, run.workspace, 'audit.md'), '## Untested high-risk cases\n\nnone\n')
          stageStep(db, run.key, 'done', stage, undefined, { session: driven.coordinatorSession })
        }
        return undefined
      },
    })
    expect(result).toMatchObject({ run: run.id, report: join(run.root, run.workspace, 'report.md') })
    const after = getRun(db, repo, run.id)!
    expect(after.headlessLeaseUntil).toBeUndefined()
    expect(after.mode).toBe('interactive')
    expect(state(run, 'report').state).toBe('done')
    // Finish is never a launched session's: settling does it. This fixture's report can't render
    // a final review, so the delivered run waits for the person, saying why.
    expect(result).toMatchObject({ status: 'waiting', reason: expect.stringMatching(/^the final report does not render/) })
    expect(after.state).toBe('active')
    // The launcher recorded the hand-off (#185): delivered, with nothing left undone and no check waiting.
    expect(state(run, 'handoff')).toMatchObject({ state: 'done' })
    expect(closeoutLeft(db, after)).toBe(true)
    expect(leftUndone(db, after)).toBeUndefined()
    expect(waitingLineOf(db, after)).toBeUndefined()
  })

  it('records the hand-off done with manual checks pending, and says they wait for the person as closeout does (#185)', async () => {
    const run = setUp()
    const check = {
      id: 'M1', title: 'Offline retry', risk: 'H', kind: 'web', startingState: 'Signed in.', steps: ['Save offline'], expected: 'One task.',
      breakCondition: { notApplicable: 'No other path.' },
    }
    writeFileSync(join(run.root, run.workspace, 'report-prose.json'), JSON.stringify({ trivial: 'Trivial.', manualChecks: [check] }))
    const result = await driveRun(db, repo, join(dir, 'state.db'), run.id, 'claude', new AbortController().signal, {
      launch: async (driven, _signal, stages) => {
        for (const stage of stages ?? []) {
          stageStep(db, run.key, 'begin', stage, undefined, { session: driven.coordinatorSession })
          if (stage === 'audit') writeFileSync(join(run.root, run.workspace, 'audit.md'), '## Untested high-risk cases\n\nnone\n')
          stageStep(db, run.key, 'done', stage, undefined, { session: driven.coordinatorSession })
        }
        return undefined
      },
    })
    expect(result.status).toBe('waiting')
    expect(state(run, 'handoff')).toMatchObject({ state: 'done' })
    const after = getRun(db, repo, run.id)!
    expect(leftUndone(db, after)).toBeUndefined()
    expect(waitingLineOf(db, after)).toBe(`Waiting for you: 1 manual check (M1). \`reviewkit manual ${run.id}\` does it; the run doesn't wait for them.`)
  })

  it('settles a report an earlier drive completed but never released, whether its lease ran out or it was interrupted', async () => {
    const reported = (session: string | undefined) => (run: Run) => {
      stageStep(db, run.key, 'skip', 'execute', 'not under test', { session: session })
      for (const stage of ['explain', 'plan', 'audit', 'report'] as const) {
        stageStep(db, run.key, 'begin', stage, undefined, { session })
        if (stage === 'audit') writeFileSync(join(run.root, run.workspace, 'audit.md'), '## Untested high-risk cases\n\nnone\n')
        stageStep(db, run.key, 'done', stage, undefined, { session })
      }
    }
    const noSession = async (): Promise<string | undefined> => { throw new Error('a done report needs no session') }
    const drive = (run: Run) => driveRun(db, repo, join(dir, 'state.db'), run.id, 'claude', new AbortController().signal, { launch: noSession })

    // The launcher died after the report: its lease ran out while the run was still active.
    const expired = setUp()
    reported('d')(claimDrive(db, repo, expired.id, 'claude', 'd'))
    db.prepare('UPDATE runs SET headless_lease_until = ? WHERE key = ?').run(Date.now() - 1, expired.key)
    expect(state(expired, 'handoff').state).toBe('pending')
    expect(await drive(expired)).toMatchObject({ run: expired.id, status: 'waiting' })
    expect(getRun(db, repo, expired.id)).toMatchObject({ state: 'active', mode: 'interactive' })
    expect(getRun(db, repo, expired.id)!.headlessLeaseUntil).toBeUndefined()
    // It skipped runStages, and still recorded the hand-off (#185).
    expect(state(expired, 'handoff').state).toBe('done')
    expect(closeoutLeft(db, getRun(db, repo, expired.id)!)).toBe(true)

    // It lost its claim after the report, and interrupted the run on its way out.
    const interrupted = setUp({ head: 'h2' })
    reported('e')(claimDrive(db, repo, interrupted.id, 'claude', 'e'))
    releaseHeadlessClaim(db, interrupted.key, 'e', 'interrupted', 'The launcher was stopped')
    expect(getRun(db, repo, interrupted.id)!.state).toBe('interrupted')
    expect(await drive(interrupted)).toMatchObject({ run: interrupted.id, status: 'waiting' })
    expect(getRun(db, repo, interrupted.id)!.headlessLeaseUntil).toBeUndefined()
    expect(state(interrupted, 'handoff').state).toBe('done')

    // It died after recording the hand-off, before letting go: the re-drive neither fails nor records it again.
    const handedOff = setUp({ head: 'h4' })
    reported('g')(claimDrive(db, repo, handedOff.id, 'claude', 'g'))
    handOffDrive(db, handedOff.key, 'g')
    const first = state(handedOff, 'handoff')
    db.prepare('UPDATE runs SET headless_lease_until = ? WHERE key = ?').run(Date.now() - 1, handedOff.key)
    expect(await drive(handedOff)).toMatchObject({ run: handedOff.id, status: 'waiting' })
    expect(state(handedOff, 'handoff')).toEqual(first)
    expect(db.prepare("SELECT COUNT(*) AS n FROM run_timings WHERE run = ? AND stage = 'handoff'").get(handedOff.key)).toEqual({ n: 1 })

    // A report nobody drove is the person's to finish.
    const own = setUp({ head: 'h3' })
    stageStep(db, own.key, 'skip', 'execute', 'off')
    reported(undefined)(own)
    expect(() => claimDrive(db, repo, own.id, 'claude', 'f')).toThrow(/already has its report: finish it with `reviewkit run finish/)
  })

  /** Agent sessions that do their stages (an audit with nothing untested), each adding `per` input tokens to what `measure` reads. */
  const spending = (run: Run, per: number) => {
    let used = 0
    const sessions: (Stage[] | undefined)[] = []
    const launch = async (driven: Run, _signal: AbortSignal, stages?: Stage[]) => {
      sessions.push(stages)
      for (const stage of stages ?? []) {
        stageStep(db, run.key, 'begin', stage, undefined, { session: driven.coordinatorSession })
        if (stage === 'audit') writeFileSync(join(run.root, run.workspace, 'audit.md'), '## Untested high-risk cases\n\nnone\n')
        stageStep(db, run.key, 'done', stage, undefined, { session: driven.coordinatorSession })
      }
      used += per
      return undefined
    }
    const measure: Measure = () => ({ used, gaps: [] })
    return { launch, measure, sessions, used: () => used }
  }

  it('stops at a spent budget with optional work left and leaves the run waiting for the person, not interrupted (#161, e)', async () => {
    const run = setUp({ tokens: 200_000, skip: {} })
    const agent = spending(run, 210_000)
    const drive = () => driveRun(db, repo, join(dir, 'state.db'), run.id, 'claude', new AbortController().signal, { launch: agent.launch, measure: agent.measure })
    expect(await drive()).toMatchObject({ run: run.id, status: 'budget', reason: '~210k of 200k input tokens; execute, nearby left' })
    // One session, then the checkpoint at the next stage boundary: nearby gets no session.
    expect(agent.sessions).toEqual([['explain', 'plan']])
    expect(state(run, 'nearby').state).toBe('pending')
    const parked = getRun(db, repo, run.id)!
    expect(parked).toMatchObject({ state: 'active', mode: 'interactive', waitingFor: 'budget', waitingReason: BUDGET_WAIT })
    expect(parked.headlessLeaseUntil).toBeUndefined()
    expect(parked.coordinatorSession).toBeUndefined()

    // Driving it again before the person answers would only stop there again.
    expect(() => claimDrive(db, repo, run.id, 'claude', 'again')).toThrow(/spent its budget with optional work left: raise it with `reviewkit budget .* --continue <tokens>`, or stop optional work with `reviewkit budget .* --finish`/)

    // Stopping optional work answers it: nearby is skipped for the budget, and the run goes on to its report.
    finishBudget(db, parked, agent.used())
    expect(getRun(db, repo, run.id)!.waitingFor).toBeUndefined()
    expect(state(run, 'nearby')).toMatchObject({ state: 'skipped', reason: expect.stringContaining('budget') })
    expect(await drive()).toMatchObject({ run: run.id, status: 'waiting' })
    expect(agent.sessions).toEqual([['explain', 'plan'], ['audit'], ['report']])
  })

  it('stops when a session\'s own work met the checkpoint, and runs on past a raised budget (#161, e)', async () => {
    // Deep is one session: its agent's `work` meets the checkpoint and the session ends short of the report.
    const run = setUp({ tokens: 200_000, skip: {}, level: 'deep' })
    const asWork = async (driven: Run) => {
      for (const stage of ['explain', 'plan'] as const) {
        stageStep(db, run.key, 'begin', stage, undefined, { session: driven.coordinatorSession })
        stageStep(db, run.key, 'done', stage, undefined, { session: driven.coordinatorSession })
      }
      vi.stubEnv('REVIEWKIT_SESSION', driven.coordinatorSession!)
      expect(checkpoint(db, getRun(db, repo, run.id)!, () => ({ used: 250_000, gaps: [] })).decisionRequired).toBe(true)
      return undefined
    }
    const drive = (launch: (run: Run) => Promise<string | undefined>) => driveRun(db, repo, join(dir, 'state.db'), run.id, 'claude', new AbortController().signal, { launch })
    expect(await drive(asWork)).toMatchObject({ status: 'budget', reason: '~250k of 200k input tokens; nearby left' })
    expect(getRun(db, repo, run.id)).toMatchObject({ state: 'active', waitingFor: 'budget' })

    expect(() => continueBudget(db, getRun(db, repo, run.id)!, 240_000, 250_000)).toThrow(/already used ~250k input tokens; choose a budget above that/)
    expect(getRun(db, repo, run.id)!.waitingFor).toBe('budget')
    continueBudget(db, getRun(db, repo, run.id)!, 500_000, 250_000)
    expect(getRun(db, repo, run.id)!.waitingFor).toBeUndefined()
    expect(claimDrive(db, repo, run.id, 'claude', 'again')).toMatchObject({ state: 'active', coordinatorSession: 'again' })
  })

  it('interrupts, rather than leaves waiting, a run whose session stopped at the checkpoint with a stage still running', async () => {
    const run = setUp({ tokens: 200_000, skip: {}, level: 'deep' })
    await expect(driveRun(db, repo, join(dir, 'state.db'), run.id, 'claude', new AbortController().signal, {
      launch: async (driven) => {
        // A background subagent's stage the session left running when it stopped.
        stageStep(db, run.key, 'begin', 'explain', undefined, { session: driven.coordinatorSession })
        db.prepare('INSERT INTO run_budgets (run, tokens, decision, used, updated_at) VALUES (?, ?, NULL, ?, ?)').run(run.key, 200_000, 250_000, new Date().toISOString())
        return undefined
      },
    })).rejects.toThrow(/ended without completing the report/)
    expect(getRun(db, repo, run.id)!.state).toBe('interrupted')
  })

  it('takes a run a person is partway through in their own session only with --take-over', () => {
    const mine = setUp()
    stageStep(db, mine.key, 'begin', 'explain', undefined, { session: 'person' })
    stageStep(db, mine.key, 'done', 'explain', undefined, { session: 'person' })
    expect(() => claimDrive(db, repo, mine.id, 'claude', 'd')).toThrow(/being reviewed in an agent session \(explain done\).*--take-over/)
    expect(getRun(db, repo, mine.id)!.headlessLeaseUntil).toBeUndefined()
    const taken = claimDrive(db, repo, mine.id, 'claude', 'd', { takeOver: true })
    expect(taken.headlessLeaseUntil).toBeDefined()
    expect(launched(taken)).toBe(true)
  })

  it('reads the last lines of an agent log, cleaned, from where this session began', () => {
    const log = join(dir, 'agent.log')
    writeFileSync(log, 'an earlier session\n')
    const from = 'an earlier session\n'.length
    writeFileSync(log, 'an earlier session\none\n\ntwo\u001b]8;;x\u0007\nthree\nfour\n')
    expect(logTail(log, from)).toBe('two / three / four')
    expect(logTail(join(dir, 'missing.log'))).toBeUndefined()
  })

  it('leaves the host\'s sign-in notice out of why a session stopped', () => {
    const log = join(dir, 'agent.log')
    writeFileSync(log, 'Warning: this sign-in can end at any time from now until 2026-12-16. Renewing it does not move that date.\nrate limit reached\n')
    expect(logTail(log)).toBe('rate limit reached')
  })
})

describe("the launcher's revert check (#185)", () => {
  let db: Db
  let repo: number
  /** The variables CI services set (ciVariable), unset: this suite may itself run in CI. */
  const CI = ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'CIRCLECI', 'JENKINS_URL', 'TF_BUILD', 'TEAMCITY_VERSION', 'BITBUCKET_BUILD_NUMBER', 'CODEBUILD_BUILD_ID']
  beforeEach(() => {
    vi.stubEnv('REVIEWKIT_CONFIG_DIR', join(dir, 'config'))
    for (const name of CI) vi.stubEnv(name, '')
    db = openDb(join(dir, 'state.db'))
    repo = ensureRepo(db, 'example.com/o/r')
  })
  afterEach(() => {
    db.close()
    vi.unstubAllEnvs()
  })

  const config = { schema: 1, version: 'test', host: null, diffBytes: 10, subagents: true, stages: { ...DEFAULT_SETTINGS.stages }, models: DEFAULT_SETTINGS.models } as RunConfig
  const setUp = (level = 'standard'): Run => {
    const result = startRun(db, {
      repo, pr: -1, target: 'commit-0123456789ab', root: dir, base: 'b', mergeBase: 'b', head: 'h', level,
      incremental: false, previous: null, mode: 'interactive', config, skip: { nearby: 'off in settings' },
    })
    if (!('started' in result)) throw new Error('expected a new run')
    const run = result.started
    mkdirSync(join(run.root, run.workspace), { recursive: true })
    writeFileSync(join(run.root, run.workspace, 'meta.json'), JSON.stringify({ run: run.id, head: 'h', base: 'b', diffBytes: 10 }))
    return run
  }
  const ws = (run: Run) => join(run.root, run.workspace)
  const result = (run: Run) => JSON.parse(readFileSync(join(ws(run), 'revert-check.json'), 'utf8'))

  /** A drive whose sessions complete their stages and whose check takes `ms`, recording what happened in order. */
  const drive = async (run: Run, { ms = 50, outcome = { status: 'done' } as RevertOutcome, saves = true } = {}) => {
    const events: string[] = []
    const revertCheck = (driven: Run) => {
      events.push('check started')
      return new Promise<RevertOutcome>((done) => setTimeout(() => {
        if (saves) writeFileSync(join(ws(driven), 'revert-check.json'), JSON.stringify({ base: 'b', head: 'h', applicable: true, summary: {} }))
        events.push('check done')
        done(outcome)
      }, ms))
    }
    const launch = async (driven: Run, _signal: AbortSignal, stages?: Stage[]) => {
      events.push(`session ${stages?.join(',') ?? 'all'}`)
      for (const stage of stages ?? ['explain', 'plan', 'audit', 'report'] as Stage[]) {
        stageStep(db, run.key, 'begin', stage, undefined, { session: driven.coordinatorSession })
        if (stage === 'audit') writeFileSync(join(ws(run), 'audit.md'), '## Untested high-risk cases\n\nnone\n')
        stageStep(db, run.key, 'done', stage, undefined, { session: driven.coordinatorSession })
      }
      return undefined
    }
    await driveRun(db, repo, join(dir, 'state.db'), run.id, 'claude', new AbortController().signal, { launch, revertCheck })
    return events
  }

  it('at Standard starts beside the explain and plan session, and the audit session waits for it', async () => {
    acknowledgePrCode(dir)
    expect(await drive(setUp())).toEqual(['check started', 'session explain,plan', 'check done', 'session audit', 'session report'])
  })

  it('at Deep runs before the single session', async () => {
    acknowledgePrCode(dir)
    expect(await drive(setUp('deep'))).toEqual(['check started', 'check done', 'session all'])
  })

  it('without the repository\'s acknowledgement, never starts, and records PR_CODE_NOT_ACKNOWLEDGED as the result', async () => {
    const run = setUp()
    expect(await drive(run)).toEqual(['session explain,plan', 'session audit', 'session report'])
    expect(result(run)).toMatchObject({ base: 'b', head: 'h', applicable: false, skipped: true, reason: expect.stringMatching(/^not allowed in this repository yet: answer y when the TUI/) })
    expect(readFileSync(join(ws(run), 'revert-check.md'), 'utf8')).toMatch(/^# Revert check\n\nNot run: not allowed in this repository yet/)
  })

  it('never runs in CI, acknowledged or not, and says so', async () => {
    acknowledgePrCode(dir)
    vi.stubEnv('GITHUB_ACTIONS', 'true')
    const run = setUp()
    expect(await drive(run)).not.toContain('check started')
    expect(result(run)).toMatchObject({ skipped: true, reason: 'a review ReviewKit runs does not run PR code in CI' })
  })

  it('records a check that timed out as unavailable evidence, and one that failed with what it said', async () => {
    acknowledgePrCode(dir)
    const timedOut = setUp()
    await drive(timedOut, { outcome: { status: 'timed out' }, saves: false })
    expect(result(timedOut)).toMatchObject({ skipped: true, reason: 'timed out after 15 minutes, which leaves its evidence unavailable, not failed' })
  })

  it('kills a hung check, its grandchild with it, at the ceiling, and removes the worktree it named', async () => {
    const run = setUp()
    const worktree = join(dir, 'tmp', 'reviewkit-revert-0123456789-x')
    mkdirSync(worktree, { recursive: true })
    const grandchild = join(dir, 'grandchild.pid')
    const script = `echo "worktree: ${worktree}"; sleep 30 & echo $! > "${grandchild}"; wait`
    const began = Date.now()
    expect(await runRevertCheck(run, { command: ['sh', ['-c', script]], ceilingMs: 400, env: process.env })).toEqual({ status: 'timed out' })
    expect(Date.now() - began).toBeLessThan(10_000)
    const pid = Number(readFileSync(grandchild, 'utf8'))
    for (let i = 0; i < 50 && pidAlive(pid); i++) await new Promise((done) => setTimeout(done, 20))
    expect(pidAlive(pid)).toBe(false)
    expect(existsSync(worktree)).toBe(false)
    expect(readFileSync(join(ws(run), 'revert-check.log'), 'utf8')).toContain(`worktree: ${worktree}`)
  })

  it('stops the check when the drive is stopped, and reports a failed one with the end of its log', async () => {
    const run = setUp()
    const stop = new AbortController()
    const running = runRevertCheck(run, { command: ['sh', ['-c', 'sleep 30']], signal: stop.signal, env: process.env })
    setTimeout(() => stop.abort(), 100)
    expect(await running).toEqual({ status: 'stopped' })
    expect(await runRevertCheck(run, { command: ['sh', ['-c', 'echo "no lockfile"; exit 1']], env: process.env })).toEqual({ status: 'failed', detail: 'no lockfile' })
  })

  it('takes the check away from agents: work offers it to a person\'s session, never to a driven run\'s', () => {
    const run = setUp()
    expect(withRevertCheck(db, repo, run.id, { status: 'running' as const })).toMatchObject({ revertCheck: { command: expect.stringContaining(`revert-check ${run.id}`) } })
    claimDrive(db, repo, run.id, 'claude', 'drive-1')
    expect(withRevertCheck(db, repo, run.id, { status: 'running' as const })).not.toHaveProperty('revertCheck')
  })

  /** A launcher's revert check for `run`, with a fake check that writes `saves` (or nothing) and ends with `outcome`. */
  const launcher = (run: Run, outcome: RevertOutcome, saves?: object, ceilingMs?: number) => {
    const started: string[] = []
    const check = (driven: Run) => {
      started.push(driven.id)
      if (saves) writeFileSync(join(ws(driven), 'revert-check.json'), JSON.stringify(saves))
      return Promise.resolve(outcome)
    }
    return { started, revert: launcherRevert(db, repo, run.id, { signal: new AbortController().signal, run: check, ...(ceilingMs ? { ceilingMs } : {}) }) }
  }

  it('runs the check again on the next drive after a skip, once the repository allows it', async () => {
    const run = setUp()
    const first = launcher(run, { status: 'done' })
    await first.revert.ready()
    expect(first.started).toEqual([])
    expect(result(run)).toMatchObject({ skipped: true })
    acknowledgePrCode(dir)
    const again = launcher(run, { status: 'done' }, { base: 'b', head: 'h', applicable: true, summary: { 'still-passes': 1 } })
    await again.revert.ready()
    expect(again.started).toEqual([run.id])
    expect(result(run)).toEqual({ base: 'b', head: 'h', applicable: true, summary: { 'still-passes': 1 } })
  })

  it('keeps a result the check wrote before it failed or was killed, and records why when it wrote none', async () => {
    acknowledgePrCode(dir)
    const run = setUp()
    const saved = { base: 'b', head: 'h', applicable: true, summary: { 'fails-reverted': 2 } }
    await launcher(run, { status: 'failed', detail: 'exit 1 after writing' }, saved).revert.ready()
    expect(result(run)).toEqual(saved)
    rmSync(join(ws(run), 'revert-check.json'))
    await launcher(run, { status: 'failed', detail: 'no lockfile' }).revert.ready()
    expect(result(run)).toMatchObject({ skipped: true, reason: 'the check failed: no lockfile' })
  })

  it('never fails the drive when it cannot record why there is no result', async () => {
    const run = setUp()
    // A directory where the result goes: writing it throws.
    mkdirSync(join(ws(run), 'revert-check.json'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { revert } = launcher(run, { status: 'done' })
      await expect(revert.ready()).resolves.toBeUndefined()
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('could not record why the revert check has no result'))
    } finally { errors.mockRestore() }
  })

  /** A lock in `run`'s workspace naming `pid`, started `ago` ms back, as a check another launcher started leaves it. */
  const lockFor = (run: Run, pid: number, ago: number) => {
    mkdirSync(join(ws(run), 'revert-check.lock'), { recursive: true })
    writeFileSync(join(ws(run), 'revert-check.lock', '1'), JSON.stringify({ pid, base: 'b', head: 'h', startedAt: new Date(Date.now() - ago).toISOString() }))
  }

  it('waits for a check a launcher that died left running, and at its ceiling kills its group and records the time-out', async () => {
    acknowledgePrCode(dir)
    const run = setUp()
    const grandchild = join(dir, 'left.pid')
    // Looks like `reviewkit revert-check <run>` leading its own group, with a grandchild in it.
    const orphan = spawn(process.execPath, ['-e', `require('child_process').spawn('sleep', ['30'], { stdio: 'ignore' }); require('fs').writeFileSync(${JSON.stringify(grandchild)}, 'x'); setTimeout(() => {}, 30000)`, 'revert-check', run.id], { detached: true, stdio: 'ignore' })
    try {
      for (let i = 0; i < 100 && !existsSync(grandchild); i++) await new Promise((done) => setTimeout(done, 20))
      lockFor(run, orphan.pid!, 60_000)
      const { started, revert } = launcher(run, { status: 'done' }, undefined, 60_400)
      const began = Date.now()
      await revert.ready()
      expect(Date.now() - began).toBeLessThan(5_000)
      expect(started).toEqual([])
      for (let i = 0; i < 100 && pidAlive(orphan.pid!); i++) await new Promise((done) => setTimeout(done, 20))
      expect(pidAlive(orphan.pid!)).toBe(false)
      expect(result(run)).toMatchObject({ skipped: true, reason: expect.stringMatching(/^timed out after 1 minutes/) })
    } finally {
      try { process.kill(-orphan.pid!, 'SIGKILL') } catch { /* Gone. */ }
    }
  })

  it('never signals a process the lock names that is not that run\'s check, though it records the time-out', async () => {
    acknowledgePrCode(dir)
    const run = setUp()
    const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' })
    try {
      lockFor(run, other.pid!, 60_000)
      await launcher(run, { status: 'done' }, undefined, 60_200).revert.ready()
      expect(pidAlive(other.pid!)).toBe(true)
      expect(result(run)).toMatchObject({ skipped: true, reason: expect.stringMatching(/^timed out/) })
    } finally {
      other.kill('SIGKILL')
    }
  })

  it('gives the check none of the GitHub, API-key or generic secret variables', () => {
    const env = withoutSecrets({
      PATH: '/bin', HOME: '/home/me', REVIEWKIT_STATE_DB: '/db', GH_TOKEN: 'x', GITHUB_TOKEN: 'x', SSH_AUTH_SOCK: 'x', ACTIONS_RUNTIME_TOKEN: 'x',
      ANTHROPIC_API_KEY: 'x', ANTHROPIC_AUTH_TOKEN: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'x', CODEX_API_KEY: 'x', OPENAI_API_KEY: 'x',
      SERVICE_PASSWORD: 'x', SERVICE_SECRET: 'x', SERVICE_TOKEN_FILE: 'x', stripe_api_key: 'x', REVIEWKIT_SESSION: 's', REVIEWKIT_HEADLESS_RUN: 'r',
    })
    expect(Object.keys(env).sort()).toEqual(['HOME', 'PATH', 'REVIEWKIT_STATE_DB'])
  })

  it('gives the check no key, credential, password, connection string, cloud or npm credential, nor a URL with a password in it', () => {
    const kept = { PATH: '/bin', HOME: '/home/me', PWD: '/repo', OLDPWD: '/', XAUTHORITY: '/x', KEYBOARD: 'us', NODE_ENV: 'test', npm_config_registry: 'https://registry.npmjs.org/',
      HTTPS_PROXY: 'http://proxy:3128', DATABASE_URL: 'postgres://me@localhost/db', SITE: 'https://example.com/a:b@c' }
    const dropped = { SIGNING_KEY: 'x', GOOGLE_APPLICATION_CREDENTIALS: '/c.json', DB_PASS: 'x', DB_PASSPHRASE: 'x', MYSQL_PWD: 'x', SENTRY_DSN: 'x',
      BASIC_AUTH_USER: 'x', NPM_AUTH: 'x', AWS_ACCESS_KEY_ID: 'x', AWS_PROFILE: 'p', npm_config__auth: 'x', npm_config__authToken: 'x',
      HTTP_PROXY: 'http://user:pass@proxy:3128', REDIS: 'redis://:secret@cache:6379' }
    expect(withoutSecrets({ ...kept, ...dropped })).toEqual(kept)
  })
})

describe('an agent session\'s processes (#185)', () => {
  afterEach(() => vi.unstubAllEnvs())

  /**
   * A launcher in its own process, under launcherSignals, running one agent
   * session: the fake agent on PATH runs `agent`, and its leftover writes
   * its pid to left.pid. Resolves with the launcher's process once left.pid is there.
   */
  const launcherProcess = async (agent: string) => {
    const bin = join(dir, 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nLEFT="${join(dir, 'left.pid')}"\n${agent}\n`, { mode: 0o755 })
    const script = join(dir, 'launcher.mts')
    writeFileSync(script, [
      `import { launcherSignals, launchAgent } from ${JSON.stringify(join(toolRoot(), 'scripts', 'review', 'headless.ts'))}`,
      `import { openDb } from ${JSON.stringify(join(toolRoot(), 'scripts', 'review', 'db.ts'))}`,
      `const run = { key: 1, repo: 1, id: '42-1', pr: 42, seq: 1, root: ${JSON.stringify(dir)}, workspace: '.review/pr-42/runs/1', base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, mode: 'headless', previous: null, state: 'active', coordinatorSession: 's' }`,
      `const db = openDb(${JSON.stringify(join(dir, 'state.db'))})`,
      `await launcherSignals((signal) => launchAgent(db, run as never, 'claude', ${JSON.stringify(join(dir, 'state.db'))}, signal))`,
    ].join('\n'))
    // The loader in this process, not tsx's CLI, which would take the signal itself.
    const child = spawn(process.execPath, ['--import', pathToFileURL(join(toolRoot(), 'node_modules', 'tsx', 'dist', 'loader.mjs')).href, script], { cwd: dir, stdio: 'ignore', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })
    const exited = new Promise<void>((done) => child.once('close', () => done()))
    const left = join(dir, 'left.pid')
    for (let i = 0; i < 400 && !existsSync(left); i++) await new Promise((done) => setTimeout(done, 25))
    await new Promise((done) => setTimeout(done, 50))
    return { child, exited, left: Number(readFileSync(left, 'utf8')) }
  }
  const dies = async (pid: number) => {
    for (let i = 0; i < 200 && pidAlive(pid); i++) await new Promise((done) => setTimeout(done, 25))
    return !pidAlive(pid)
  }

  it('stops the sessions it started when the terminal closes (SIGHUP), though they lead their own groups', async () => {
    const { child, exited, left } = await launcherProcess('sleep 30 & echo $! > "$LEFT"; wait')
    try {
      child.kill('SIGHUP')
      await exited
      expect(await dies(left)).toBe(true)
    } finally {
      try { process.kill(left, 'SIGKILL') } catch { /* Gone. */ }
    }
  }, 30_000)

  it('kills what a session left that ignores SIGTERM when the launcher exits right after it, before the grace period', async () => {
    const { exited, left } = await launcherProcess(`LEFT="$LEFT" sh -c 'trap "" TERM; echo $$ > "$LEFT"; sleep 30' &\nsleep 0.3`)
    try {
      const began = Date.now()
      await exited
      expect(await dies(left)).toBe(true)
      expect(Date.now() - began).toBeLessThan(KILL_GRACE_MS + 1_500)
    } finally {
      try { process.kill(left, 'SIGKILL') } catch { /* Gone. */ }
    }
  }, 30_000)

  it('calls a session the person stopped stopped, not a failure carrying the log\'s last lines', async () => {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "Warning: this sign-in can end at any time"\nsleep 30\n', { mode: 0o755 })
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
    const db = openDb(join(dir, 'state.db'))
    try {
      const stop = new AbortController()
      const launched = launchAgent(db, run(), 'claude', join(dir, 'state.db'), stop.signal, undefined, join(dir, 'agent.log'))
      await new Promise((done) => setTimeout(done, 300))
      stop.abort()
      expect(await launched).toBe('stopped')
    } finally { db.close() }
  })

  it('at session end stops the session\'s process group, signals no pid listed outside it, and deletes app.pids', async () => {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    const left = join(dir, 'left.pid')
    // A fake agent that leaves a server behind and forges app.pids with another process of the user's.
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nsleep 30 &\necho $! > "${left}"\necho "$REVIEWKIT_TEST_OUTSIDE" > app.pids\necho 1 >> app.pids\n`, { mode: 0o755 })
    const outside = spawn('sleep', ['30'], { stdio: 'ignore' })
    try {
      vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
      vi.stubEnv('REVIEWKIT_TEST_OUTSIDE', String(outside.pid))
      const db = openDb(join(dir, 'state.db'))
      try {
        expect(await launchAgent(db, run(), 'claude', join(dir, 'state.db'), new AbortController().signal)).toBeUndefined()
      } finally { db.close() }
      expect(existsSync(join(dir, '.review', 'pr-42', 'runs', '1', 'app.pids'))).toBe(false)
      const server = Number(readFileSync(left, 'utf8'))
      for (let i = 0; i < 50 && pidAlive(server); i++) await new Promise((done) => setTimeout(done, 20))
      expect(pidAlive(server)).toBe(false)
      expect(pidAlive(outside.pid!)).toBe(true)
    } finally {
      outside.kill('SIGKILL')
    }
  })
})


describe('execute in a driven run (#185, step 4)', () => {
  let db: Db
  let repo: number
  const CI = ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'CIRCLECI', 'JENKINS_URL', 'TF_BUILD', 'TEAMCITY_VERSION', 'BITBUCKET_BUILD_NUMBER', 'CODEBUILD_BUILD_ID']
  beforeEach(() => {
    vi.stubEnv('REVIEWKIT_CONFIG_DIR', join(dir, 'config'))
    for (const name of CI) vi.stubEnv(name, '')
    db = openDb(join(dir, 'state.db'))
    repo = ensureRepo(db, 'example.com/o/r')
  })
  afterEach(() => {
    db.close()
    vi.unstubAllEnvs()
  })

  const config = { schema: 1, version: 'test', host: null, diffBytes: 10, subagents: true, stages: { ...DEFAULT_SETTINGS.stages }, models: DEFAULT_SETTINGS.models } as RunConfig
  const setUp = (level = 'standard', head = 'h', runConfig: RunConfig = config): Run => {
    const result = startRun(db, {
      repo, pr: -1, target: `commit-${head.padEnd(12, '0')}`, root: dir, base: 'b', mergeBase: 'b', head, level,
      incremental: false, previous: null, mode: 'interactive', config: runConfig, skip: { nearby: 'off in settings' },
    })
    if (!('started' in result)) throw new Error('expected a new run')
    const started = result.started
    mkdirSync(join(started.root, started.workspace), { recursive: true })
    writeFileSync(join(started.root, started.workspace, 'meta.json'), JSON.stringify({ run: started.id, head: 'h', base: 'b', diffBytes: 10 }))
    return started
  }
  const row = (run: Run, stage: Stage) => stagesOf(db, run.key).find((r) => r.stage === stage)!
  const UNTESTED = '## Untested high-risk cases\n\n- discounts round the wrong way\n'

  /** A drive whose sessions complete their stages, recording what the launcher and its sessions did, in order. */
  const drive = async (run: Run, { audit = UNTESTED, prepare }: { audit?: string; prepare?: (run: Pick<Run, 'id' | 'head'>) => Promise<unknown> } = {}) => {
    const events: string[] = []
    const launch = async (driven: Run, _signal: AbortSignal, stages?: Stage[]) => {
      events.push(`session ${stages?.join(',') ?? 'all'}`)
      for (const stage of stages ?? ['explain', 'plan', 'audit', 'report'] as Stage[]) {
        stageStep(db, run.key, 'begin', stage, undefined, { session: driven.coordinatorSession })
        const ws = join(run.root, run.workspace)
        if (stage === 'audit') writeFileSync(join(ws, 'audit.md'), audit)
        if (stage === 'execute') writeFileSync(join(ws, 'execute.md'), '# Execute\n\nNo probes.\n')
        stageStep(db, run.key, 'done', stage, undefined, { session: driven.coordinatorSession })
      }
      return undefined
    }
    const fake = async (driven: Pick<Run, 'id' | 'head'>) => {
      events.push(`prepare ${driven.head}`)
      return prepare ? prepare(driven) : { run: driven.id }
    }
    await driveRun(db, repo, join(dir, 'state.db'), run.id, 'claude', new AbortController().signal, {
      launch, revertCheck: async () => ({ status: 'done' }), prepare: fake as never,
    })
    return events
  }

  it("prepares the app after the audit and before execute's session, which runs alone", async () => {
    acknowledgePrCode(dir)
    const run = setUp()
    expect(await drive(run)).toEqual(['session explain,plan', 'session audit', 'prepare h', 'session execute', 'session report'])
    expect(row(run, 'execute')).toMatchObject({ state: 'done' })
  })

  it('skips execute when the audit left no untested high-risk case, without preparing anything', async () => {
    acknowledgePrCode(dir)
    const run = setUp()
    expect(await drive(run, { audit: '## Untested high-risk cases\n\nnone\n' })).toEqual(['session explain,plan', 'session audit', 'session report'])
    expect(row(run, 'execute')).toMatchObject({ state: 'skipped', reason: 'Standard: the audit left no untested high-risk case' })
  })

  it('at Deep, never prepares or runs it', async () => {
    acknowledgePrCode(dir)
    const run = setUp('deep')
    expect(await drive(run)).toEqual(['session all'])
    expect(row(run, 'execute')).toMatchObject({ state: 'skipped', reason: 'execute runs at Standard in v1, not at Deep' })
  })

  it("in a repository nobody allowed PR code in, skips execute with the reason and runs no session for it", async () => {
    const run = setUp()
    expect(await drive(run)).toEqual(['session explain,plan', 'session audit', 'session report'])
    expect(row(run, 'execute')).toMatchObject({ state: 'skipped', reason: expect.stringMatching(/^not allowed in this repository yet/) })
  })

  it("stops a QA run whose execute can't run, instead of reporting a change nobody tried", async () => {
    const run = setUp('standard', 'h', { ...config, purpose: 'testing' } as RunConfig)
    await expect(drive(run)).rejects.toThrow(/the run needs execute and it can't run: not allowed in this repository yet/)
    expect(row(run, 'execute').state).not.toBe('done')
    expect(row(run, 'report').state).not.toBe('done')
  })

  it('in CI, skips execute even when the repository allowed it', async () => {
    acknowledgePrCode(dir)
    vi.stubEnv('GITHUB_ACTIONS', 'true')
    const run = setUp()
    expect(await drive(run)).toEqual(['session explain,plan', 'session audit', 'session report'])
    expect(row(run, 'execute')).toMatchObject({ state: 'skipped', reason: 'a review ReviewKit runs does not run PR code in CI' })
  })

  it("skips execute, with why, when the app worktree can't be made, and the review goes on to its report", async () => {
    acknowledgePrCode(dir)
    const run = setUp()
    const events = await drive(run, { prepare: async () => { throw new Error('refusing to reuse /tmp/x') } })
    expect(events).toEqual(['session explain,plan', 'session audit', 'prepare h', 'session report'])
    expect(row(run, 'execute')).toMatchObject({ state: 'skipped', reason: 'ReviewKit could not prepare the app worktree: refusing to reuse /tmp/x' })
    expect(row(run, 'report')).toMatchObject({ state: 'done' })
  })

  it('prepareForExecute says why in each case, and hands the install the environment without secrets', async () => {
    const run = { id: '1-1', root: dir, workspace: 'ws', head: 'h' }
    const seen: NodeJS.ProcessEnv[] = []
    const prepare = (async (_run: unknown, options: { env: NodeJS.ProcessEnv }) => { seen.push(options.env); return {} }) as never
    expect(await prepareForExecute(run, { env: { CI: 'true' }, prepare })).toBe('a review ReviewKit runs does not run PR code in CI')
    expect(await prepareForExecute(run, { env: {}, prepare })).toMatch(/^not allowed in this repository yet/)
    expect(seen).toEqual([])
    acknowledgePrCode(dir)
    expect(await prepareForExecute(run, { env: { PATH: '/bin', GH_TOKEN: 't', SERVICE_PASSWORD: 'p' }, prepare })).toBeUndefined()
    expect(seen).toEqual([{ PATH: '/bin' }])
  })

  it('asks before a run that would run PR code: the revert check, or execute still to come; not Lite', () => {
    // Standard with everything on.
    expect(runsPrCode(db, setUp())).toBe(true)
    // The revert check off in the run's settings: execute alone still asks while it is to come, and stops when it is skipped.
    const noRevert = setUp('standard', 'h2', { ...config, stages: { ...config.stages, revertCheck: false } })
    expect(runsPrCode(db, noRevert)).toBe(true)
    stageStep(db, noRevert.key, 'skip', 'execute', 'off in settings')
    expect(runsPrCode(db, noRevert)).toBe(false)
    // Lite runs none: its revert check is off, and `run start` skips its execute from the start.
    const lite = setUp('lite', 'h3')
    stageStep(db, lite.key, 'skip', 'execute', 'Lite')
    expect(runsPrCode(db, lite)).toBe(false)
  })
})

describe("an execute session's launch (#185, step 4)", () => {
  const driven = (): Run => ({ ...run(), mode: 'interactive', config: { driver: 'claude', host: 'claude' } } as unknown as Run)

  it("runs Claude with any command allowed, no Bash guard and Claude's own sandbox off, only for execute", () => {
    const execute = agentLaunch(driven(), 'claude', join(dir, 'state.db'), ['execute'])
    const settings = JSON.parse(execute.args[execute.args.indexOf('--settings') + 1])
    expect(settings.permissions.allow).toContain('Bash')
    expect(settings.sandbox).toEqual({ enabled: false })
    expect(settings.hooks).toBeUndefined()
    expect(execute.env.REVIEWKIT_HEADLESS_STAGE).toBe('execute')
    expect(execute.args.at(-1)).toContain('This session runs the PR\'s app, as the person')
    // Every other stage keeps the guard and the listed commands.
    for (const stages of [['audit'], ['explain', 'plan'], ['report']] as Stage[][]) {
      const other = JSON.parse(agentLaunch(driven(), 'claude', join(dir, 'state.db'), stages).args.flatMap((a, i, all) => all[i - 1] === '--settings' ? [a] : [])[0])
      expect(other.permissions.allow).not.toContain('Bash')
      expect(JSON.stringify(other.hooks)).toContain('headless-guard')
      expect(other.sandbox).toBeUndefined()
    }
  })

  it('runs Codex without its sandbox only for execute, and keeps secrets out of its shell', () => {
    const execute = agentLaunch(driven(), 'codex', join(dir, 'state.db'), ['execute'])
    expect(execute.args).toEqual(expect.arrayContaining(['--sandbox', 'danger-full-access']))
    expect(execute.args.join(' ')).not.toContain('workspace-write')
    const exclude = execute.args.find((a) => a.startsWith('shell_environment_policy.exclude='))!
    expect(exclude).toContain('*API_KEY')
    expect(exclude).toContain('SSH_AUTH_SOCK')
    const other = agentLaunch(driven(), 'codex', join(dir, 'state.db'), ['audit'])
    expect(other.args).toEqual(expect.arrayContaining(['--sandbox', 'workspace-write']))
    expect(other.args).toContain('sandbox_workspace_write.network_access=false')
  })

  it("gives execute the agent's environment minus generic secrets, the database URL and the other host's keys, but its own login and proxy", () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant')
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai')
    vi.stubEnv('GH_TOKEN', 'gh')
    vi.stubEnv('SERVICE_PASSWORD', 'p')
    vi.stubEnv('DATABASE_URL', 'postgres://localhost/dev')
    vi.stubEnv('HTTPS_PROXY', 'http://user:pw@proxy:3128')
    try {
      const env = agentLaunch(driven(), 'claude', join(dir, 'state.db'), ['execute']).env
      expect(env.ANTHROPIC_API_KEY).toBe('sk-ant')
      expect(env.HTTPS_PROXY).toBe('http://user:pw@proxy:3128')
      for (const name of ['OPENAI_API_KEY', 'GH_TOKEN', 'SERVICE_PASSWORD', 'DATABASE_URL']) expect(env[name], name).toBeUndefined()
      // Another stage's session keeps the generic ones, as before.
      expect(agentLaunch(driven(), 'claude', join(dir, 'state.db'), ['audit']).env.SERVICE_PASSWORD).toBe('p')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("keeps a cloud login's variables for Claude when the cloud provider is its login", () => {
    const env = executeEnv({ CLAUDE_CODE_USE_BEDROCK: '1', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 's', STRIPE_SECRET: 'x' }, 'claude')
    expect(env).toMatchObject({ AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 's' })
    expect(env.STRIPE_SECRET).toBeUndefined()
    expect(executeEnv({ AWS_ACCESS_KEY_ID: 'a' }, 'claude').AWS_ACCESS_KEY_ID).toBeUndefined()
    expect(executeEnv({ CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_FOUNDRY_API_KEY: 'f' }, 'claude').ANTHROPIC_FOUNDRY_API_KEY).toBe('f')
  })

  it("drops the person's database settings and an unrelated *proxy* variable, keeping the session's proxy", () => {
    const env = executeEnv({ DATABASE_URL: 'postgres://h/db', TEST_DATABASE_URL: 'postgres://h/t', POSTGRES_URL: 'postgres://h/p', PGHOST: 'h', REDIS_URL: 'redis://h', MONGODB_URI: 'mongodb://h', HTTPS_PROXY: 'http://p', NO_PROXY: 'x', NO_PROXY_TOKEN: 't', PATH: '/bin' }, 'claude')
    expect(Object.keys(env).sort()).toEqual(['HTTPS_PROXY', 'NO_PROXY', 'PATH'])
  })
})
