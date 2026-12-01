import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import type { RunConfig } from '../../../scripts/review/run-records'
import { describe, expect, it, vi } from 'vitest'

// Records what logs.ts reads, to show findLogs reads only the start of each log.
const reads = vi.hoisted(() => ({ files: [] as string[], bytes: 0 }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  const readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) => {
    reads.files.push(String(path))
    return (fs.readFileSync as (...args: unknown[]) => unknown)(path, ...rest)
  }) as typeof fs.readFileSync
  const readSync = ((...args: Parameters<typeof fs.readSync>) => {
    const n = (fs.readSync as (...args: unknown[]) => number)(...args)
    reads.bytes += n
    return n
  }) as typeof fs.readSync
  return { ...fs, default: { ...fs, readFileSync, readSync }, readFileSync, readSync }
})
import { claudeLogCwd, claudeProjectDir, findLogs, inputOf, parseClaudeLog, parseCodexLog, keptOutput, readHead, type LogStream } from '../../../scripts/review/logs'
import { stageMarker, claimedStage, claimedStages, summarize } from '../../../scripts/review/attribution'
import { formatLine, formatTable, formatTokens } from '../../../scripts/review/usage-format'
import { preferStored } from '../../../scripts/review/usage'

const jsonl = (xs: object[]) => xs.map((x) => JSON.stringify(x)).join('\n')
let clock = 0
const ts = () => new Date(Date.UTC(2026, 10, 10, 12, 0, clock++)).toISOString()

// Claude Code log entries
const prompt = (text: string, extra: object = {}) => ({ type: 'user', timestamp: ts(), message: { role: 'user', content: text }, ...extra })
const toolResult = () => ({ type: 'user', timestamp: ts(), message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } })
let msg = 0
const reply = (cmd: string | null, usage: { in?: number; write?: number; read?: number; out?: number } = {}, extra: object = {}) => ({
  type: 'assistant',
  timestamp: ts(),
  ...extra,
  message: {
    id: `msg_${msg++}`,
    model: 'claude-test',
    usage: { input_tokens: usage.in ?? 10, cache_creation_input_tokens: usage.write ?? 0, cache_read_input_tokens: usage.read ?? 100, output_tokens: usage.out ?? 5 },
    content: cmd === null ? [{ type: 'text', text: 'thinking' }] : [{ type: 'tool_use', name: 'Bash', input: { command: cmd } }],
  },
})
const read = (path: string) => `cat /opt/reviewkit/${path}`

describe('parseClaudeLog', () => {
  it('counts a streamed reply once, with its last usage', () => {
    const a = reply('ls', { in: 1, read: 10, out: 1 })
    const b = { ...a, message: { ...a.message, usage: { ...a.message.usage, output_tokens: 7 }, content: [{ type: 'text', text: 'x' }] } }
    const [s] = parseClaudeLog(jsonl([a, b]), 'main.jsonl')
    const usage = s.events.filter((e) => e.kind === 'usage')
    expect(usage).toHaveLength(1)
    expect(usage[0]).toMatchObject({ tokens: { input: 1, cacheRead: 10, output: 7 } })
  })

  it('counts a server tool\'s iteration, such as the advisor\'s, as its own call with its own model (#86)', () => {
    // The top-level usage adds up the "message" iterations; the advisor's is left out of it.
    const iterations = [
      { type: 'message', input_tokens: 2, output_tokens: 105, cache_read_input_tokens: 154794, cache_creation_input_tokens: 318 },
      { type: 'advisor_message', model: 'claude-opus-5-5', input_tokens: 139990, output_tokens: 6751, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      { type: 'message', input_tokens: 2, output_tokens: 2443, cache_read_input_tokens: 155112, cache_creation_input_tokens: 830 },
    ]
    const a = reply(null, { in: 4, write: 1148, read: 309906, out: 2548 })
    const withAdvisor = { ...a, message: { ...a.message, usage: { ...a.message.usage, iterations } } }
    // Streamed: the same message logged twice, the first time before the advisor's round.
    const early = { ...a, message: { ...a.message, usage: { ...a.message.usage, output_tokens: 100, iterations: iterations.slice(0, 1) } } }
    const [s] = parseClaudeLog(jsonl([early, withAdvisor]), 'main.jsonl')
    const usage = s.events.filter((e) => e.kind === 'usage')
    expect(usage).toEqual([
      expect.objectContaining({ model: 'claude-test', tokens: { input: 4, cacheWrite: 1148, cacheRead: 309906, output: 2548 } }),
      expect.objectContaining({ model: 'claude-opus-5-5', role: 'advisor', tokens: { input: 139990, cacheWrite: 0, cacheRead: 0, output: 6751 } }),
    ])
    expect(usage[0]).not.toHaveProperty('role')

    const review = parseClaudeLog(jsonl([prompt('/review-pr 7'), reply('reviewkit run start 7', { in: 10 }), withAdvisor]), 'review.jsonl')
    const summary = summarize(review, 7)!
    expect(summary.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'setup', agent: 'claude', role: 'advisor', model: 'claude-opus-5-5', calls: 1, tokens: { input: 139990, cacheWrite: 0, cacheRead: 0, output: 6751 } }),
    ]))
    expect(summary.total.tokens.input).toBe(10 + 4 + 139990)
    expect(summary.total.tokens.output).toBe(5 + 2548 + 6751)
    const table = formatTable(summary)
    expect(table).toMatch(/setup\s+claude advisor\s+claude-opus-5-5\s+1\s+140k/)
    expect(table).toContain('Claude advisor (server tool): 1 calls, 140k input, 7k output, 31% of input')
  })

  it('keeps prompts, drops tool results and injected text', () => {
    const [s] = parseClaudeLog(jsonl([prompt('/review-pr 7'), toolResult(), prompt('skill text', { isMeta: true }), prompt('<system-reminder>x')]), 'm.jsonl')
    expect(s.events.map((e) => e.kind)).toEqual(['prompt'])
  })

  it('splits subagent entries logged inline into their own stream', () => {
    const streams = parseClaudeLog(jsonl([reply('ls'), reply('ls', {}, { isSidechain: true, agentId: 'a1' })]), 'm.jsonl')
    expect(streams.map((s) => s.id)).toEqual(['m.jsonl', 'm.jsonl#a1'])
  })

  it('keeps a subagent file whole', () => {
    const streams = parseClaudeLog(jsonl([reply('ls', {}, { isSidechain: true, agentId: 'a1' })]), 's/subagents/agent-a1.jsonl')
    expect(streams.map((s) => s.id)).toEqual(['s/subagents/agent-a1.jsonl'])
  })
})

describe('parseCodexLog', () => {
  const tc = (input: number, cached: number, output: number) => ({
    timestamp: ts(),
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } },
  })
  it('attributes an exact recorded run when its launch result arrives through repeated shell polls', () => {
    const call = (call_id: string, input: string) => ({ timestamp: ts(), type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id, input } })
    const result = (call_id: string, output: object) => ({ timestamp: ts(), type: 'response_item', payload: {
      type: 'custom_tool_call_output', call_id, output: [
        { type: 'input_text', text: 'Script completed\nOutput:\n' },
        { type: 'input_text', text: JSON.stringify({ wall_time_seconds: 1, ...output }) },
      ],
    } })
    const launch = call('start', 'text(await tools.exec_command({cmd:"reviewkit run start 7"}));')
    const stream = parseCodexLog(jsonl([
      { timestamp: ts(), type: 'turn_context', payload: { model: 'gpt-test' } },
      { timestamp: ts(), type: 'event_msg', payload: { type: 'user_message', message: 'review 7' } },
      launch,
      tc(100, 20, 10),
      result('start', { session_id: 321, output: '' }),
      call('unrelated', 'text(await tools.exec_command({cmd:"echo other"}));'),
      result('unrelated', { session_id: 999, output: '' }),
      call('poll1', 'text(await tools.write_stdin({session_id:321,chars:""}));'),
      result('poll1', { session_id: 321, output: 'Preparing workspace\n' }),
      call('poll2', 'text(await tools.write_stdin({session_id:321,chars:""}));'),
      result('poll2', { exit_code: 0, output: 'PR #7 → run 7-2, workspace .review/pr-7/runs/2\n' }),
      call('stage', 'text(await tools.exec_command({cmd:"reviewkit stage begin 7-2 plan"}));'),
      tc(250, 50, 30),
    ]), 'rollout-async.jsonl')
    const config = { schema: 1 as const, version: 'test', host: 'codex' as const, diffBytes: 1,
      subagents: true, stages: DEFAULT_SETTINGS.stages, models: DEFAULT_SETTINGS.models }
    const summary = summarize([stream], 7, launch.timestamp, { id: '7-2', mode: 'interactive', config })
    expect(summary?.rows.map(({ stage, tokens }) => [stage, tokens])).toEqual([
      ['setup', { input: 80, cacheWrite: 0, cacheRead: 20, output: 10 }],
      ['plan', { input: 120, cacheWrite: 0, cacheRead: 30, output: 20 }],
    ])
    expect(summarize([stream], 7, launch.timestamp, { id: '7-1', mode: 'interactive', config })).toBeNull()
  })
  describe('a launch whose result arrives in a call that batches other commands with the poll', () => {
    const call = (call_id: string, input: string) => ({ timestamp: ts(), type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id, input } })
    const result = (call_id: string, ...outputs: object[]) => ({ timestamp: ts(), type: 'response_item', payload: {
      type: 'custom_tool_call_output', call_id, output: [
        { type: 'input_text', text: 'Script completed\nOutput:\n' },
        ...outputs.map((output) => ({ type: 'input_text', text: JSON.stringify({ wall_time_seconds: 1, ...output }) })),
      ],
    } })
    const marker = 'PR #7 → run 7-2, workspace .review/pr-7/runs/2\n'
    const config = { schema: 1 as const, version: 'test', host: 'codex' as const, diffBytes: 1,
      subagents: true, stages: DEFAULT_SETTINGS.stages, models: DEFAULT_SETTINGS.models }
    const attributed = (...batch: object[]) => {
      const launch = call('start', 'text(await tools.exec_command({cmd:"reviewkit run start 7"}));')
      const stream = parseCodexLog(jsonl([
        { timestamp: ts(), type: 'turn_context', payload: { model: 'gpt-test' } },
        { timestamp: ts(), type: 'event_msg', payload: { type: 'user_message', message: 'review 7' } },
        launch,
        tc(100, 20, 10),
        result('start', { session_id: 321, output: '' }),
        ...batch,
        call('stage', 'text(await tools.exec_command({cmd:"reviewkit stage begin 7-2 plan"}));'),
        tc(250, 50, 30),
      ]), 'rollout-batched.jsonl')
      return summarize([stream], 7, launch.timestamp, { id: '7-2', mode: 'interactive', config })?.rows.map(({ stage }) => stage)
    }

    it('finds the poll\'s output by the order the script calls the tools', () => {
      expect(attributed(
        call('batch', 'text(await tools.exec_command({cmd:"git status --short"})); text(await tools.write_stdin({session_id:321,chars:""}));'),
        result('batch', { exit_code: 0, output: ' M src/a.ts\n' }, { exit_code: 0, output: marker }),
      )).toEqual(['setup', 'plan'])
      expect(attributed(
        call('batch', 'text(await tools.write_stdin({session_id:321,chars:""})); text(await tools.exec_command({cmd:"git status --short"}));'),
        result('batch', { exit_code: 0, output: marker }, { exit_code: 0, output: ' M src/a.ts\n' }),
      )).toEqual(['setup', 'plan'])
    })

    it('finds the poll\'s output by session when the order is unknown', () => {
      // A loop calls the tools: the text names one exec and one poll, but three outputs came back.
      expect(attributed(
        call('batch', 'for (const cmd of ["date", "pwd"]) text(await tools.exec_command({cmd})); text(await tools.write_stdin({session_id:321,chars:""}));'),
        result('batch', { session_id: 55, output: 'Mon\n' }, { session_id: 56, output: '/r\n' }, { exit_code: 0, output: marker }),
      )).toEqual(['setup', 'plan'])
    })

    it('follows a launch that is still running into a later batch', () => {
      expect(attributed(
        call('batch', 'text(await tools.exec_command({cmd:"git status --short"})); text(await tools.write_stdin({session_id:321,chars:""}));'),
        result('batch', { exit_code: 0, output: '' }, { session_id: 321, output: 'Preparing workspace\n' }),
        call('batch2', 'text(await tools.write_stdin({session_id:321,chars:""})); text(await tools.exec_command({cmd:"ls"}));'),
        result('batch2', { exit_code: 0, output: marker }, { exit_code: 0, output: 'README.md\n' }),
      )).toEqual(['setup', 'plan'])
    })
  })

  it('turns cumulative counts into per-call usage and ignores repeats', () => {
    const s = parseCodexLog(
      jsonl([
        { timestamp: ts(), type: 'turn_context', payload: { model: 'gpt-test' } },
        { timestamp: ts(), type: 'event_msg', payload: { type: 'user_message', message: 'review' } },
        { timestamp: ts(), type: 'response_item', payload: { type: 'function_call', arguments: '{"command":["reviewkit","context","7"]}' } },
        tc(1000, 800, 50),
        tc(1000, 800, 50),
        tc(2500, 2000, 80),
      ]),
      'rollout-x.jsonl',
    )
    const usage = s.events.filter((e) => e.kind === 'usage')
    expect(usage.map((u) => u.kind === 'usage' && u.tokens)).toEqual([
      { input: 200, cacheWrite: 0, cacheRead: 800, output: 50 },
      { input: 300, cacheWrite: 0, cacheRead: 1200, output: 30 },
    ])
    expect(usage[0]).toMatchObject({ model: 'gpt-test' })
    expect(s.events[0].kind).toBe('prompt')
  })

  it('reads a command logged as an argument array as a command line', () => {
    const s = parseCodexLog(
      jsonl([
        { timestamp: ts(), type: 'response_item', payload: { type: 'function_call', arguments: '{"command":["reviewkit","context","7"],"workdir":"/r"}' } },
        { timestamp: ts(), type: 'response_item', payload: { type: 'local_shell_call', action: { type: 'exec', command: ['bash', '-lc', 'cat .review/pr-7/plan.md'] } } },
        { timestamp: ts(), type: 'response_item', payload: { type: 'custom_tool_call', input: '*** Begin Patch' } },
      ]),
      'rollout-x.jsonl',
    )
    expect(s.events.map((e) => e.kind === 'call' && e.text)).toEqual(['reviewkit context 7', 'bash -lc cat .review/pr-7/plan.md', '*** Begin Patch'])
  })
})

describe('stageMarker', () => {
  it('reads the stage from the skill being opened', () => {
    expect(stageMarker('{"file_path":"/x/skills/review-audit/SKILL.md"}', 7)).toBe('audit')
    expect(stageMarker('cat skills/review-pr/categories.md', 7)).toBeNull()
    expect(stageMarker('reviewkit check report 7-2 --final', 7)).toBe('finish')
    expect(stageMarker('reviewkit check-report 7-2 --final', 7)).toBe('finish')
    expect(stageMarker('reviewkit check report 7-2', 7)).toBe('report')
    expect(stageMarker('reviewkit stage 7 report', 7)).toBe('report')
    expect(stageMarker('reviewkit stage begin 7-2 explain; reviewkit status 7-2', 7)).toBe('explain')
    expect(stageMarker('reviewkit stage begin 7-2 report&& reviewkit status 7-2', 7)).toBe('report')
    expect(stageMarker('reviewkit stage begin 7-2 reporting', 7)).toBeNull()
    expect(stageMarker('reviewkit stage 70 report', 7)).toBeNull()
    expect(stageMarker('reviewkit check-report 7 --head', 7)).toBeNull()
    expect(stageMarker('reviewkit check-report 7', 7)).toBe('report')
    expect(stageMarker('cat .review/pr-7/runs/1/verification-input.json', 7)).toBe('report')
    expect(stageMarker('reviewkit check-report 7 --final', 7)).toBe('finish')
    expect(stageMarker('reviewkit cleanup 7 --trim', 7)).toBe('finish')
    expect(stageMarker('reviewkit check-report 70', 7)).toBeNull()
    expect(stageMarker('ls', 7)).toBeNull()
  })
})

/** A review of PR 7: earlier unrelated work, then the review, a hand-off, and Phase B in the same session. */
function mainSession(): LogStream[] {
  return parseClaudeLog(
    jsonl([
      prompt('what is this repo?'),
      reply(null, { in: 999, read: 0 }), // before the review: not counted
      prompt('/review-pr 7'),
      reply('reviewkit settings', { in: 1 }),
      reply('reviewkit context 7', { in: 2 }),
      reply(read('skills/review-plan/SKILL.md'), { in: 3 }),
      reply('cat .review/pr-7/source.diff', { in: 4 }),
      reply(read('skills/review-audit/SKILL.md'), { in: 5 }),
      reply(read('skills/review-pr/categories.md'), { in: 6 }), // consulting categories stays in audit
      reply('reviewkit stage 7 nearby', { in: 1, read: 0, out: 0 }),
      reply('reviewkit stage 7 report', { in: 7 }),
      reply(read('skills/review-handoff/SKILL.md'), { in: 8 }),
      reply('reviewkit check-report 7', { in: 9 }), // the hand-off validates the draft: stays in handoff
      prompt('done, all passed'),
      reply('cat .review/pr-7/checklist.md', { in: 10 }),
      reply('reviewkit check-report 7 --final', { in: 11 }),
      prompt('now review 8'),
      reply('reviewkit context 8', { in: 500 }), // another PR: stops counting
    ]),
    'main.jsonl',
  )
}

const explainer = (): LogStream[] =>
  parseClaudeLog(
    jsonl([
      prompt('PR number 7'),
      reply('reviewkit root', { in: 20 }),
      reply(read('skills/review-explain/SKILL.md'), { in: 21 }),
      reply('cat .review/pr-7/intent.md', { in: 22 }),
    ]),
    'main/subagents/agent-1.jsonl',
  )

const inputByStage = (rows: { stage: string; tokens: Parameters<typeof inputOf>[0] }[]) =>
  Object.fromEntries(rows.map((r) => [r.stage, r.tokens.input]))

describe('summarize', () => {
  it('includes a legacy finish session for a recorded run and excludes a finish pinned to a different run', () => {
    const start = reply('reviewkit run start 7', { in: 10 })
    const main = parseClaudeLog(jsonl([start]), 'main.jsonl')
    const finish = parseClaudeLog(jsonl([
      prompt('/review-pr 7 --finish'),
      reply('reviewkit check-report 7 --final', { in: 20 }),
    ]), 'finish.jsonl')
    const other = parseClaudeLog(jsonl([
      prompt('/review-pr 7 --finish'),
      reply('reviewkit check-report 7-2 --final', { in: 90 }),
    ]), 'other.jsonl')
    const summary = summarize([...main, ...finish, ...other], 7, start.timestamp, { id: '7-1', mode: 'interactive' })
    expect(inputByStage(summary!.rows)).toEqual({ setup: 10, finish: 20 })
  })
  it('identifies the exact headless run from its launcher prompt', () => {
    const launched = (id: string, input: number) => parseClaudeLog(jsonl([
      prompt(`Run ReviewKit headless Phase A for existing run ${id} of PR #7.\nRead only the trusted skill.`),
      reply(`reviewkit stage begin ${id} plan`, { in: input }),
    ]), `${id}.jsonl`)
    const summary = summarize([...launched('7-1', 10), ...launched('7-2', 80)], 7, undefined, { id: '7-1', mode: 'headless' })
    expect(summary?.rows).toEqual([expect.objectContaining({ stage: 'plan', agent: 'claude', tokens: expect.objectContaining({ input: 10 }) })])
  })

  it('counts each Claude stage session under its stage from its prompt (#91)', () => {
    const created = '2026-11-10T12:00:00.000Z'
    const session = (stage: string, input: number) => parseClaudeLog(jsonl([
      prompt(`Run ReviewKit headless Phase A stage ${stage} for existing run 7-1 of PR #7 (created ${created}).\nClaim the stage with: reviewkit work 7-1 --host claude --stage ${stage}`, { sessionId: `s-${stage}` }),
      reply(null, { in: input, read: 0, out: 0 }, { sessionId: `s-${stage}` }),
      reply(`reviewkit work 7-1 --host claude --stage ${stage}`, { in: input, read: 0, out: 0 }, { sessionId: `s-${stage}` }),
      reply(`reviewkit submit 7-1 ${stage} --attempt a --host claude`, { in: input, read: 0, out: 0 }, { sessionId: `s-${stage}` }),
    ]), `s-${stage}.jsonl`)
    const logs = ['explain', 'plan', 'audit', 'report'].flatMap((stage, i) => session(stage, i + 1))
    const summary = summarize(logs, 7, created, { id: '7-1', mode: 'headless' })!
    // Even the call before the stage's own claim belongs to it.
    expect(inputByStage(summary.rows)).toEqual({ explain: 3, plan: 6, audit: 9, report: 12 })
    expect(summary.sessions.claude).toBe(4)
  })

  it('counts a driven interactive run on a commit by its launch prompts, not a `run start` (#161)', () => {
    const created = '2026-11-10T12:00:00.000Z'
    const id = 'commit-0123456789ab-1'
    const session = (stage: string, input: number) => parseClaudeLog(jsonl([
      prompt(`Run ReviewKit headless Phase A stage ${stage} for existing run ${id} of commit-0123456789ab (created ${created}).\nClaim the stage with: reviewkit work ${id} --host claude --stage ${stage}`, { sessionId: `d-${stage}` }),
      reply(`reviewkit work ${id} --host claude --stage ${stage}`, { in: input, read: 0, out: 0 }, { sessionId: `d-${stage}` }),
      reply(`reviewkit submit ${id} ${stage} --attempt a --host claude`, { in: input, read: 0, out: 0 }, { sessionId: `d-${stage}` }),
    ]), `d-${stage}.jsonl`)
    const logs = ['audit', 'report'].flatMap((stage, i) => session(stage, i + 1))
    const driven = { id, mode: 'interactive' as const, config: { driver: 'claude' } as never }
    const summary = summarize(logs, 'commit-0123456789ab', created, driven)!
    expect(inputByStage(summary.rows)).toEqual({ audit: 2, report: 4 })
    // Without a driver, an interactive run starts at `run start`, which these logs don't have.
    expect(summarize(logs, 'commit-0123456789ab', created, { id, mode: 'interactive', config: undefined } as never)).toBeNull()
  })

  it('splits Standard\'s shared explain and plan session at the claim its explain submit made', () => {
    const created = '2026-11-10T12:00:00.000Z'
    const call = (id: string, command: string, input: number, result: string) => [
      { ...reply(command, { in: input, read: 0, out: 0 }, { sessionId: 's-ep' }), message: { ...reply(command, { in: input, read: 0, out: 0 }).message, content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } },
      { type: 'user', timestamp: ts(), sessionId: 's-ep', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result }] } },
    ]
    const logs = parseClaudeLog(jsonl([
      prompt(`Run ReviewKit headless Phase A stage explain for existing run 7-1 of PR #7 (created ${created}).\nThis session runs explain, then plan.`, { sessionId: 's-ep' }),
      ...call('t1', 'reviewkit work 7-1 --host claude --stage explain', 1, '{"run":"7-1","began":"explain","status":"claimed"}'),
      ...call('t2', 'cat source.diff', 2, 'diff'),
      // The submit's own reply claims plan: from here on, the session works on plan.
      ...call('t3', 'reviewkit submit 7-1 explain --attempt a --host claude', 4, '{"run":"7-1","submitted":"explain","began":"plan","status":"claimed"}'),
      ...call('t4', 'cat intent.md', 8, 'intent'),
      ...call('t5', 'reviewkit submit 7-1 plan --attempt b --host claude', 16, '{"run":"7-1","submitted":"plan","status":"available"}'),
    ]), 's-ep.jsonl')
    const summary = summarize(logs, 7, created, { id: '7-1', mode: 'headless' })!
    expect(inputByStage(summary.rows)).toEqual({ explain: 3, plan: 28 })
    expect(summary.sessions.claude).toBe(1)
  })

  it('keeps usage from both headless attempts when the same run is resumed', () => {
    const launched = (file: string, id: string, input: number) => parseClaudeLog(jsonl([
      prompt(`Run ReviewKit headless Phase A for existing run ${id} of PR #7.`),
      reply(`reviewkit stage begin ${id} plan`, { in: input }),
    ]), file)
    const summary = summarize([
      ...launched('first.jsonl', '7-1', 10),
      ...launched('retry.jsonl', '7-1', 20),
      ...launched('unrelated.jsonl', '7-2', 80),
    ], 7, undefined, { id: '7-1', mode: 'headless' })
    expect(inputByStage(summary!.rows)).toEqual({ plan: 30 })
  })

  it('leaves out an earlier headless attempt that reused the run ID before this record was created', () => {
    const launched = (file: string, input: number) => parseClaudeLog(jsonl([
      prompt('Run ReviewKit headless Phase A for existing run 7-1 of PR #7.'),
      reply('reviewkit stage begin 7-1 setup', { in: input }),
    ]), file)
    const earlier = launched('earlier.jsonl', 70)
    const createdAt = ts()
    const current = launched('current.jsonl', 10)
    const summary = summarize([...earlier, ...current], 7, createdAt, { id: '7-1', mode: 'headless' })
    expect(inputByStage(summary!.rows)).toEqual({ setup: 10 })
  })

  it('keeps another headless launch out even if its session mentions a legacy finish for the same PR', () => {
    const current = parseClaudeLog(jsonl([
      prompt('Run ReviewKit headless Phase A for existing run 7-1 of PR #7.'),
      reply('reviewkit stage begin 7-1 plan', { in: 10 }),
    ]), 'current.jsonl')
    const other = parseClaudeLog(jsonl([
      prompt('Run ReviewKit headless Phase A for existing run 7-2 of PR #7.'),
      reply('reviewkit stage begin 7-2 plan', { in: 80 }),
      prompt('/review-pr 7 --finish'),
      reply('reviewkit check-report 7 --final', { in: 90 }),
    ]), 'other.jsonl')
    const summary = summarize([...current, ...other], 7, undefined, { id: '7-1', mode: 'headless' })
    expect(inputByStage(summary!.rows)).toEqual({ plan: 10 })
  })

  it('includes a successful coordinator transfer to the exact run in usage', () => {
    const start = reply('reviewkit run start 7', { in: 10 })
    const main = parseClaudeLog(jsonl([start]), 'first.jsonl')
    const resume = (id: string, result: string, input: number) => {
      const logs = parseClaudeLog(jsonl([
        prompt('Resume the review'),
        reply(`reviewkit run resume ${id}`, { in: 1 }),
        reply(`reviewkit stage begin ${id} explain`, { in: input }),
      ]), `resume-${input}.jsonl`)
      const call = logs[0].events.find((event) => event.kind === 'call' && event.text.includes('run resume'))
      if (call?.kind === 'call') call.result = result
      return logs
    }
    const summary = summarize([
      ...main,
      ...resume('7-1', 'run 7-1: resumed', 20),
      ...resume('7-1', 'reviewkit run: another coordinator owns this run', 40),
      ...resume('7-2', 'run 7-2: resumed', 80),
    ], 7, start.timestamp, { id: '7-1', mode: 'interactive' })
    expect(inputByStage(summary!.rows)).toEqual({ setup: 10, explain: 21 })
  })

  it('splits stages where work or submit claimed one, read from its output', () => {
    const start = reply('reviewkit run start 7', { in: 10 })
    const logs = parseClaudeLog(jsonl([
      start,
      reply('reviewkit work 7-1 --host claude', { in: 20 }),
      reply('reviewkit submit 7-1 plan --attempt a --host claude', { in: 30 }),
      reply('reviewkit submit 7-1 audit --attempt b --no-claim', { in: 40 }),
      reply('reviewkit work 7-1 --host claude --stage nearby', { in: 50 }),
    ]), 'main.jsonl')
    const results = [
      '{"run":"7-1","began":"plan","status":"claimed"}',
      '{"run":"7-1","submitted":"plan","began":"audit","status":"claimed"}',
      '{"run":"7-1","submitted":"audit","status":"ready","ready":["nearby"],"running":[]}',
      'reviewkit work refused: nearby needs explain, audit, execute done or skipped first',
    ]
    const calls = logs[0].events.filter((event) => event.kind === 'call' && /reviewkit (?:work|submit)/.test(event.text))
    calls.forEach((call, i) => { if (call.kind === 'call') call.result = results[i] })
    const summary = summarize(logs, 7, start.timestamp, { id: '7-1', mode: 'interactive' })
    expect(inputByStage(summary!.rows)).toEqual({ setup: 10, plan: 20, audit: 120 })
    expect(claimedStage('"$cli" submit 7-1 plan --attempt a', 7, results[1])).toEqual({ run: '7-1', stage: 'audit' })
    expect(claimedStage('reviewkit work 70-1 --host claude', 7, results[0])).toBeUndefined()
    expect(claimedStage('reviewkit work 7-1 --host claude', undefined, results[2])).toBeUndefined()
  })

  it.each([
    ['commit-0123456789ab', 'reviewkit run start --commit HEAD --host claude'],
    ['range-0123456789ab-ba9876543210', 'reviewkit run start --host claude --range main..HEAD'],
    ['uncommitted-0123456789ab', 'reviewkit run start --uncommitted --intent "Retry once"'],
  ])('measures a %s run from its start and claims, and stops at another target\'s start (#57, #58)', (key, command) => {
    const start = reply(command, { in: 10 })
    const logs = parseClaudeLog(jsonl([
      start,
      reply(`reviewkit work ${key}-1 --host claude`, { in: 20 }),
      prompt('now review the commit before it'),
      reply('reviewkit run start --commit HEAD~1', { in: 40 }),
    ]), 'main.jsonl')
    const calls = logs[0].events.filter((event) => event.kind === 'call')
    const results = [`${key.split('-')[0]} → run ${key}-1, workspace .review/${key}/runs/1`, `{"run":"${key}-1","began":"plan","status":"claimed"}`,
      'commit fedcba987654 → run commit-fedcba987654-1, workspace .review/commit-fedcba987654/runs/1']
    calls.forEach((call, i) => { if (call.kind === 'call') call.result = results[i] })
    const run = { id: `${key}-1`, mode: 'interactive' as const, config: {} as RunConfig }
    const summary = summarize(logs, key, start.timestamp, run)
    expect(summary?.pr).toBe(key)
    // The later start of another commit ends this review: its 40 tokens aren't counted.
    expect(inputByStage(summary!.rows)).toEqual({ setup: 10, plan: 20 })
  })

  it('measures a run that run start picked itself, and stops at the next one it picks', () => {
    const start = reply('reviewkit run start --host claude', { in: 10 })
    const logs = parseClaudeLog(jsonl([
      start,
      reply('reviewkit work 7-1 --host claude', { in: 20 }),
      prompt('now review my uncommitted changes'),
      reply('reviewkit run start --host claude', { in: 40 }),
    ]), 'main.jsonl')
    const results = ['No target given: reviewing PR #7, the open PR for branch task.\nPR #7 → run 7-1, workspace .review/pr-7/runs/1',
      '{"run":"7-1","began":"plan","status":"claimed"}',
      'No target given: no open PR for this branch, so reviewing uncommitted work.\nuncommitted work → run uncommitted-0123456789ab-1, workspace .review/uncommitted-0123456789ab/runs/1']
    logs[0].events.filter((event) => event.kind === 'call').forEach((call, i) => { if (call.kind === 'call') call.result = results[i] })
    const summary = summarize(logs, 7, start.timestamp, { id: '7-1', mode: 'interactive', config: {} as RunConfig })
    expect(inputByStage(summary!.rows)).toEqual({ setup: 10, plan: 20 })
  })

  it('attributes each call to its stage, from the prompt that started the review', () => {
    const s = summarize([...mainSession(), ...explainer()], 7)!
    expect(inputByStage(s.rows)).toEqual({
      setup: 1 + 2,
      plan: 3 + 4,
      explain: 20 + 21 + 22, // the subagent's first call goes to the stage it then opens
      audit: 5 + 6,
      nearby: 1,
      report: 7,
      handoff: 8 + 9,
      finish: 10 + 11,
    })
    expect(s.total.calls).toBe(15)
    expect(s.sessions).toEqual({ claude: 2, codex: 0 })
  })

  it('attributes the alternate worker independently of the primary explanation', () => {
    const main = mainSession()
    const primary = explainer()
    const second = parseClaudeLog(jsonl([
      prompt('PR number 7'),
      reply(read('skills/review-second-explain/SKILL.md'), { in: 25 }),
      reply('cat .review/pr-7/source.diff', { in: 26 }),
    ]), 'main/subagents/agent-2.jsonl')
    const summary = summarize([...main, ...primary, ...second], 7)!
    expect(inputByStage(summary.rows)).toMatchObject({ explain: 63, 'second-explain': 51 })
  })

  it('uses explicit stages even if the reviewer opens other stage skills early', () => {
    const streams = parseClaudeLog(jsonl([
      prompt('/review-pr 7'),
      reply('reviewkit context 7', { in: 1 }),
      reply('reviewkit stage 7 plan', { in: 2 }),
      reply(read('skills/review-explain/SKILL.md'), { in: 3 }),
      reply('reviewkit stage 7 explain', { in: 4 }),
      reply('reviewkit stage 7 audit', { in: 5 }),
      reply(read('skills/review-nearby/SKILL.md'), { in: 6 }),
      reply('reviewkit stage 7 nearby', { in: 7 }),
      reply('reviewkit stage 7 report', { in: 8 }),
    ]), 'explicit.jsonl')
    const rejected = streams[0].events.find((e) => e.kind === 'call' && e.text.includes('stage 7 nearby'))
    if (rejected?.kind === 'call') rejected.result = 'reviewkit stage refused: complete audit.md first'
    expect(inputByStage(summarize(streams, 7)!.rows)).toEqual({
      setup: 1, plan: 5, explain: 4, audit: 18, report: 8,
    })
    if (rejected?.kind === 'call') rejected.result = 'PR #7: nearby stage'
    expect(inputByStage(summarize(streams, 7)!.rows)).toEqual({
      setup: 1, plan: 5, explain: 4, audit: 11, nearby: 7, report: 8,
    })
  })

  it('counts a later --finish session, and ignores logs that never touch the PR', () => {
    const main = mainSession()
    const finish = parseClaudeLog(
      jsonl([prompt('/review-pr 7 --finish'), reply('cat .review/pr-7/report.md', { in: 30 }), reply('reviewkit check-report 7 --final', { in: 31 })]),
      'later.jsonl',
    )
    const unrelated = parseClaudeLog(jsonl([prompt('hi'), reply('ls', { in: 40 })]), 'other.jsonl')
    const s = summarize([...main, ...finish, ...unrelated], 7)!
    expect(inputByStage(s.rows).finish).toBe(10 + 11 + 30 + 31)
    expect(s.sessions.claude).toBe(2)
  })

  it('measures only the latest review of the PR', () => {
    const older = parseClaudeLog(jsonl([prompt('/review-pr 7'), reply('reviewkit context 7', { in: 70 }), reply('cat .review/pr-7/plan.md', { in: 71 })]), 'old.jsonl')
    const s = summarize([...older, ...mainSession()], 7)!
    expect(s.total.tokens.input).toBe(1 + 2 + 3 + 4 + 5 + 6 + 1 + 7 + 8 + 9 + 10 + 11)
  })

  it('finds a Codex review whose commands are logged as argument arrays', () => {
    const tc = (input: number) => ({ timestamp: ts(), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 1 } } } })
    const call = (...command: string[]) => ({ timestamp: ts(), type: 'response_item', payload: { type: 'function_call', arguments: JSON.stringify({ command }) } })
    const codex = parseCodexLog(
      jsonl([
        { timestamp: ts(), type: 'turn_context', payload: { model: 'gpt-test' } },
        { timestamp: ts(), type: 'event_msg', payload: { type: 'user_message', message: '$review-pr 7' } },
        call('reviewkit', 'context', '7'),
        tc(100),
        call('cat', '/opt/reviewkit/skills/review-plan/SKILL.md'),
        tc(250),
      ]),
      'rollout-x.jsonl',
    )
    const s = summarize([codex], 7)!
    expect(s).not.toBeNull()
    expect(inputByStage(s.rows)).toEqual({ setup: 100, plan: 150 })
    expect(s.sessions).toEqual({ claude: 0, codex: 1 })
  })

  it('stops counting after the close-out, keeping the reply with the report', () => {
    const main = parseClaudeLog(
      jsonl([
        prompt('/review-pr 7'),
        reply('reviewkit context 7', { in: 100 }),
        reply('reviewkit check-report 7 --final', { in: 100 }),
        reply('reviewkit cleanup 7 --trim', { in: 50 }),
        reply(null, { in: 50 }), // the final message: the report
        prompt('unrelated: fix the README'),
        reply('ls', { in: 700 }),
      ]),
      'main.jsonl',
    )
    const s = summarize(main, 7)!
    expect(s.total.tokens.input).toBe(300)
    expect(s.total.calls).toBe(4)
  })

  it('ignores a later chat that only looks the review up', () => {
    const review = parseClaudeLog(
      jsonl([prompt('/review-pr 7'), reply('reviewkit context 7', { in: 100 }), reply('reviewkit cleanup 7 --trim', { in: 50 }), reply(null, { in: 50 })]),
      'review.jsonl',
    )
    const lookup = parseClaudeLog(
      jsonl([prompt('what did that review cost?'), reply('reviewkit usage 7', { in: 300 }), reply('cat .review/pr-7/report.md', { in: 200 }), prompt('now fix the README'), reply('ls', { in: 1000 })]),
      'later.jsonl',
    )
    const s = summarize([...review, ...lookup], 7)!
    expect(s.total.tokens.input).toBe(200)
    expect(s.sessions.claude).toBe(1)
  })

  it('counts a --finish session from its slash command alone', () => {
    const main = mainSession()
    const finish = parseClaudeLog(
      jsonl([prompt('<command-message>review-pr</command-message>\n<command-name>/review-pr</command-name>\n<command-args>7 --finish</command-args>'), reply('cat .review/pr-7/report.md', { in: 30 })]),
      'later.jsonl',
    )
    const s = summarize([...main, ...finish], 7)!
    expect(inputByStage(s.rows).other).toBe(30)
    expect(s.sessions.claude).toBe(2)
  })

  it('counts a chat that later runs --finish only from its finish prompt', () => {
    const review = parseClaudeLog(
      jsonl([prompt('/review-pr 7'), reply('reviewkit context 7', { in: 100 }), reply(read('skills/review-handoff/SKILL.md'), { in: 200 })]),
      'review.jsonl',
    )
    const later = parseClaudeLog(
      jsonl([
        prompt('what did review 7 cost so far?'),
        reply('reviewkit usage 7', { in: 500 }),
        prompt('fix the README'),
        reply('ls', { in: 1000 }),
        prompt('/review-pr 7 --finish'),
        reply('cat .review/pr-7/report.md', { in: 30 }),
        reply('reviewkit check-report 7 --final', { in: 31 }),
      ]),
      'later.jsonl',
    )
    const s = summarize([...review, ...later], 7)!
    expect(s.total.tokens.input).toBe(100 + 200 + 30 + 31)
  })

  it('counts a finish found only by its final check from the prompt that led to it', () => {
    const review = parseClaudeLog(jsonl([prompt('/review-pr 7'), reply('reviewkit context 7', { in: 100 })]), 'review.jsonl')
    const later = parseClaudeLog(
      jsonl([prompt('cost?'), reply('reviewkit usage 7', { in: 500 }), prompt('wrap up the review of 7'), reply('cat .review/pr-7/report.md', { in: 30 }), reply('reviewkit check-report 7 --final', { in: 31 })]),
      'later.jsonl',
    )
    const s = summarize([...review, ...later], 7)!
    expect(s.total.tokens.input).toBe(100 + 30 + 31)
  })

  it('links subagents to their parent by session id', () => {
    const meta = (id: string, session: string) => ({ timestamp: ts(), type: 'session_meta', payload: { id, session_id: session, cwd: '/r' } })
    const tc = (input: number) => ({ timestamp: ts(), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 1 } } } })
    const call = (...command: string[]) => ({ timestamp: ts(), type: 'response_item', payload: { type: 'function_call', arguments: JSON.stringify({ command }) } })
    const user = (message: string) => ({ timestamp: ts(), type: 'event_msg', payload: { type: 'user_message', message } })
    const main = parseCodexLog(jsonl([meta('t1', 't1'), user('$review-pr 7'), call('reviewkit', 'context', '7'), tc(100)]), 'rollout-main.jsonl')
    const sub = parseCodexLog(jsonl([meta('t2', 't1'), user('PR number 7'), call('cat', '.review/pr-7/intent.md'), tc(40)]), 'rollout-sub.jsonl')
    const stray = parseCodexLog(jsonl([meta('t3', 't3'), user('cost?'), call('reviewkit', 'usage', '7'), tc(900)]), 'rollout-stray.jsonl')
    const s = summarize([main, sub, stray], 7)!
    expect(s.total.tokens.input).toBe(140)
    expect(s.sessions.codex).toBe(2)
  })

  it('follows stages and the close-out when Codex runs the CLI through a variable', () => {
    const tc = (input: number) => ({ timestamp: ts(), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 0 } } } })
    const user = (message: string) => ({ timestamp: ts(), type: 'event_msg', payload: { type: 'user_message', message } })
    // Codex's JS exec tool: the CLI path bound to `p`, commands in template literals.
    const exec = (cmd: string) => ({
      timestamp: ts(),
      type: 'response_item',
      payload: { type: 'custom_tool_call', name: 'exec', input: `const p='"/opt/reviewkit/bin/reviewkit"';text(await tools.exec_command({cmd:\`${cmd}\`}))` },
    })
    let total = 0
    const step = (n: number) => tc((total += n))
    const s = summarize(
      [
        parseCodexLog(
          jsonl([
            user('$review 7'),
            exec('${p} run start 7 --level deep'),
            step(10),
            exec('${p} stage begin 7-1 plan'),
            step(20),
            exec('${p} stage begin 7-1 report'),
            step(30),
            exec('"$p" stage begin 7-1 finish'),
            step(40),
            exec('${p} cleanup --trim 7-1'),
            step(50),
            // Newer Codex: the prompt is only a completed UserMessage item.
            { timestamp: ts(), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'now fix the flaky test' }] } } },
            exec('pnpm test'),
            step(5000),
          ]),
          'rollout-main.jsonl',
        ),
      ],
      7,
    )!
    expect(Object.fromEntries(s.rows.map((r) => [r.stage, r.tokens.input]))).toEqual({ setup: 10, plan: 20, report: 30, finish: 90 })
    expect(s.total.tokens.input).toBe(150)
  })

  it('ignores a later --since-last run that found no new commits', () => {
    const review = parseClaudeLog(jsonl([prompt('/review-pr 7'), reply('reviewkit context 7', { in: 1000 }), reply('cat .review/pr-7/plan.md', { in: 1000 })]), 'review.jsonl')
    const rerun = reply('reviewkit context 7 --since-last', { in: 10 })
    const nothing = {
      type: 'user',
      timestamp: ts(),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'PR #7 has no commits since the last completed review (abc).' }] },
    }
    ;(rerun.message.content[0] as Record<string, unknown>).id = 'toolu_1'
    const later = parseClaudeLog(jsonl([prompt('/review-pr 7 --since-last'), rerun, nothing, reply(null, { in: 10 })]), 'later.jsonl')
    const s = summarize([...review, ...later], 7)!
    expect(s.total.tokens.input).toBe(2000)
    expect(s.sessions.claude).toBe(1)
  })

  it('reads a Codex call output to spot a run that built nothing', () => {
    const s = parseCodexLog(
      jsonl([
        { timestamp: ts(), type: 'response_item', payload: { type: 'function_call', call_id: 'c1', arguments: '{"command":["reviewkit","context","7","--since-last"]}' } },
        { timestamp: ts(), type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'PR #7 has no commits since the last completed review (abc).' } },
        { timestamp: ts(), type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c2', input: 'x' } },
        { timestamp: ts(), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c2', output: [{ type: 'input_text', text: 'done' }] } },
      ]),
      'rollout-x.jsonl',
    )
    // A call that doesn't name the CLI keeps only ReviewKit's reply lines of what it printed (#168): here, none.
    expect(s.events.map((e) => e.kind === 'call' && e.result)).toEqual(['PR #7 has no commits since the last completed review (abc).', ''])
    expect(summarize([s], 7)).toBeNull()
  })

  it('returns null when no log built the review workspace', () => {
    expect(summarize(explainer(), 7)).toBeNull()
  })
})

describe('formatting', () => {
  it('abbreviates token counts', () => {
    expect([formatTokens(950), formatTokens(41_200), formatTokens(3_050_000), formatTokens(12_400_000)]).toEqual(['950', '41k', '3.05M', '12.4M'])
  })

  it('writes one footer line and a table', () => {
    const s = summarize([...mainSession(), ...explainer()], 7)!
    const line = formatLine(s)
    expect(line).toMatch(/^Usage: ~[\d.]+[kM]? tokens read · heaviest: explain \d+%, [a-z]+ \d+%, [a-z]+ \d+% · 15 calls, .*\. Token counts are estimates/)
    const table = formatTable(s)
    expect(table).toContain('PR #7 review since')
    expect(table).toMatch(/^total\s+15/m)
    expect(table).toContain('cached re-reads at full size')
    expect(table).toMatch(/input +uncached +cache write +cache read +output/)
    expect(formatLine(s, { level: 'deep', diffBytes: 48_303, history: [], estimate: { inputTokens: 2_370_000, samples: 1 } }))
      .toContain('vs ~2.37M estimated (provisional, 1 prior review)')
  })

  it('compares the review with past ones at its level, and says when the PR is big', () => {
    const s = summarize([...mainSession(), ...explainer()], 7)!
    const all = inputOf(s.total.tokens)
    const history = [
      { level: 'deep' as const, diffBytes: 70_000, inputTokens: all / 2 },
      { level: 'deep' as const, diffBytes: 80_000, inputTokens: all / 2 },
      { level: 'quick' as const, diffBytes: 5_000, inputTokens: 10 },
    ]
    const line = formatLine(s, { level: 'deep', diffBytes: 300_000, history })
    expect(line).toMatch(/^Usage: 2\.0× your usual Deep review here \(~[\d.]+[kM]? tokens read\) · a big PR \(300 KB of diff, 4× the usual size here\), so it took more tokens · heaviest: /)
    expect(formatLine(s, { level: 'deep', diffBytes: 70_000, history: history.map((h) => ({ ...h, inputTokens: all })) })).toMatch(
      /^Usage: about your usual Deep review here \(~[\d.]+[kM]? tokens read\) · heaviest: /,
    )
  })

  it('calls the first review at a level the baseline', () => {
    const s = summarize([...mainSession(), ...explainer()], 7)!
    expect(formatLine(s, { level: 'standard', diffBytes: 10_000, history: [] })).toMatch(/^Usage: first Standard review measured here, so it sets the baseline \(~[\d.]+[kM]? tokens read\) · heaviest: /)
  })
})

describe('claudeProjectDir', () => {
  it('turns every non-alphanumeric character into a dash', () => {
    expect(claudeProjectDir('/home/me/my.repo_x')).toBe('-home-me-my-repo-x')
  })
})

describe('findLogs', () => {
  it('keeps Claude Code logs started in the repo or below it, not in a sibling checkout', () => {
    const home = mkdtempSync(join(tmpdir(), 'reviewkit-usage-'))
    const log = (cwd: string, file: string) => {
      const dir = join(home, 'claude', 'projects', claudeProjectDir(cwd))
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, file), jsonl([{ type: 'user', cwd, timestamp: ts(), message: { role: 'user', content: '/review-pr 11' } }]))
      return join(dir, file)
    }
    const own = log('/work/reviewkit', 'a.jsonl')
    const sub = log('/work/reviewkit/packages/app', 'b.jsonl')
    log('/work/reviewkit-next', 'c.jsonl') // same folder prefix, another repository
    log('/work/reviewkit.next', 'd.jsonl') // encodes to the very same prefix
    try {
      const found = findLogs('/work/reviewkit', 0, { CLAUDE_CONFIG_DIR: join(home, 'claude'), CODEX_HOME: join(home, 'codex') })
      expect(found.claude.sort()).toEqual([own, sub].sort())
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('reads only the start of each log to tell where it ran', () => {
    const home = mkdtempSync(join(tmpdir(), 'reviewkit-usage-'))
    const MiB = 1024 * 1024
    const filler = (bytes: number) => ({ type: 'assistant', timestamp: ts(), message: { role: 'assistant', content: 'x'.repeat(bytes) } })
    const claudeDir = join(home, 'claude', 'projects', claudeProjectDir('/work/reviewkit'))
    const codexDir = join(home, 'codex', 'sessions', '2026', '11', '25')
    mkdirSync(claudeDir, { recursive: true })
    mkdirSync(codexDir, { recursive: true })
    const write = (path: string, entries: object[]) => {
      writeFileSync(path, jsonl(entries))
      return path
    }
    // 8 MiB logs that say where they ran on their first line.
    const big = write(join(claudeDir, 'big.jsonl'), [{ type: 'user', cwd: '/work/reviewkit', timestamp: ts() }, ...Array.from({ length: 8 }, () => filler(MiB))])
    const other = write(join(claudeDir, 'other.jsonl'), [{ type: 'user', cwd: '/work/reviewkit-old', timestamp: ts() }, ...Array.from({ length: 8 }, () => filler(MiB))])
    // A cwd past the first 64 KiB is still found.
    const late = write(join(claudeDir, 'late.jsonl'), [{ type: 'summary', summary: 'y'.repeat(200 * 1024) }, { type: 'user', cwd: '/work/reviewkit', timestamp: ts() }])
    const rollout = write(join(codexDir, 'rollout-a.jsonl'), [{ type: 'session_meta', payload: { cwd: '/work/reviewkit' } }, ...Array.from({ length: 8 }, () => filler(MiB))])
    // A first line longer than 64 KiB is read to its end.
    const longMeta = write(join(codexDir, 'rollout-b.jsonl'), [{ type: 'session_meta', payload: { instructions: 'z'.repeat(150 * 1024), cwd: '/work/reviewkit' } }, filler(MiB)])
    write(join(codexDir, 'rollout-c.jsonl'), [{ type: 'session_meta', payload: { cwd: '/elsewhere' } }, ...Array.from({ length: 8 }, () => filler(MiB))])
    try {
      reads.files = []
      reads.bytes = 0
      const found = findLogs('/work/reviewkit', 0, { CLAUDE_CONFIG_DIR: join(home, 'claude'), CODEX_HOME: join(home, 'codex') })
      expect(found.claude.sort()).toEqual([big, late].sort())
      expect(found.codex.sort()).toEqual([longMeta, rollout].sort())
      expect(found.claude).not.toContain(other)
      expect(reads.files).toEqual([])
      // Six logs, over 40 MiB in all: well under 2 MiB read.
      expect(reads.bytes).toBeLessThan(2 * MiB)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('reads a whole file when nothing earlier is enough', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reviewkit-usage-'))
    const path = join(dir, 'log.jsonl')
    writeFileSync(path, 'é'.repeat(100_000))
    try {
      expect(readHead(path, () => false, 1000)).toBe('é'.repeat(100_000))
      expect(readHead(path, (text) => text.length >= 10, 1000)).toBe('é'.repeat(500))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads the first logged cwd', () => {
    expect(claudeLogCwd(jsonl([{ type: 'summary' }, { cwd: '/a \\"b"' }, { cwd: '/c' }]))).toBe('/a \\"b"')
    expect(claudeLogCwd('{"type":"summary"}')).toBeNull()
  })
})

describe('the run commands (reviewkit run start, stage begin N-<seq>)', () => {
  it('reads stages from stage begin, not from done or skip, and stops at the trim', () => {
    const streams = parseClaudeLog(jsonl([
      prompt('/review-pr 7'),
      reply('reviewkit run start 7', { in: 1 }),
      reply('reviewkit stage begin 7-2 plan', { in: 2 }),
      reply('reviewkit stage done 7-2 plan', { in: 3 }),
      reply('reviewkit stage begin 7-2 explain', { in: 4 }),
      reply('reviewkit stage skip 7-2 nearby execute --reason Quick', { in: 5 }),
      reply('reviewkit stage begin 7-2 audit', { in: 6 }),
      reply('reviewkit stage begin 7-2 report', { in: 7 }),
      reply('reviewkit check-report 7-2', { in: 8 }),
      reply('reviewkit stage begin 7-2 finish', { in: 9 }),
      reply('reviewkit check-report 7-2 --final', { in: 10 }),
      reply('reviewkit cleanup --trim 7-2 --keep-review', { in: 11 }),
      reply(null, { in: 12 }), // the reply with the report still counts
      prompt('thanks'),
      reply(null, { in: 500 }),
    ]), 'runs.jsonl')
    expect(inputByStage(summarize(streams, 7)!.rows)).toEqual({
      setup: 1, plan: 2 + 3, explain: 4 + 5, audit: 6, report: 7 + 8, finish: 9 + 10 + 11 + 12,
    })
    expect(stageMarker('reviewkit stage begin 7-2 audit', 7)).toBe('audit')
    expect(stageMarker('reviewkit stage begin 70-2 audit', 7)).toBeNull()
    expect(stageMarker('reviewkit stage done 7-2 audit', 7)).toBeNull()
    expect(stageMarker('reviewkit cleanup --trim 7-2', 7)).toBe('finish')
  })

  it('recognizes quoted plugin CLI paths in serialized host logs', () => {
    const cli = '"/plugin cache/bin/reviewkit"'
    const streams = parseClaudeLog(jsonl([
      prompt('/reviewkit:review 7'),
      reply(cli + ' run start 7', { in: 10 }),
      reply(cli + ' stage begin 7-1 plan', { in: 20 }),
      reply(cli + ' stage begin 7-1 finish', { in: 30 }),
      reply(cli + ' cleanup --trim 7-1 --keep-review', { in: 1 }),
      prompt('unrelated follow-up'),
      reply(null, { in: 500 }),
    ]), 'plugin.jsonl')
    expect(inputByStage(summarize(streams, 7)!.rows)).toEqual({ setup: 10, plan: 20, finish: 31 })
  })

  it('starts at the run that built the workspace, not at a refused start or a --join, and counts the joining session', () => {
    const review = parseClaudeLog(jsonl([prompt('/review-pr 7'), reply('reviewkit run start 7', { in: 100 }), reply('cat .review/pr-7/runs/1/plan.md', { in: 100 })]), 'review.jsonl')
    const refused = reply('reviewkit run start 7', { in: 10 })
    const second = parseClaudeLog(jsonl([prompt('/review-pr 7'), refused, reply('reviewkit run start 7 --join', { in: 20 }), reply('reviewkit stage begin 7-1 audit', { in: 30 })]), 'second.jsonl')
    const call = second[0].events.find((e) => e.kind === 'call' && e.text.includes('run start 7"'))
    if (call?.kind === 'call') call.result = 'reviewkit run refused: run 7-1 is already reviewing this head'
    const joined = second[0].events.find((e) => e.kind === 'call' && e.text.includes('--join'))
    if (joined?.kind === 'call') joined.result = 'PR #7 → joined run 7-1, workspace .review/pr-7/runs/1'
    const s = summarize([...review, ...second], 7)!
    // The joining session counts from the prompt that led to its join, so its refused try counts too.
    expect(s.total.tokens.input).toBe(100 + 100 + 10 + 20 + 30)
    expect(s.sessions.claude).toBe(2)
  })

  it('stops at a run start for another PR', () => {
    const streams = parseClaudeLog(jsonl([
      prompt('/review-pr 7'), reply('reviewkit run start 7', { in: 1 }), prompt('now 8'), reply('reviewkit run start 8', { in: 500 }),
    ]), 'two.jsonl')
    expect(summarize(streams, 7)!.total.tokens.input).toBe(1)
  })

  it("measures an older run from its own start, not a newer run's", () => {
    const first = reply('reviewkit run start 7', { in: 1 })
    const created = new Date(Date.parse(first.timestamp) + 500).toISOString() // the run is recorded just after its call
    const streams = parseClaudeLog(jsonl([
      prompt('/review-pr 7'), first, reply('cat .review/pr-7/runs/1/plan.md', { in: 2 }),
      prompt('/review-pr 7 again'), reply('reviewkit run start 7', { in: 500 }),
    ]), 'two-runs.jsonl')
    expect(summarize(streams, 7, created)!.total.tokens.input).toBe(1 + 2)
    expect(summarize(streams, 7)!.total.tokens.input).toBe(500)
  })
})


describe('Codex stage attribution and the guardian', () => {
  // Codex rollout entries, in the native exec_command format.
  let callId = 0
  const meta = (payload: object) => ({ timestamp: ts(), type: 'session_meta', payload })
  const turn = (model = 'gpt-test') => ({ timestamp: ts(), type: 'turn_context', payload: { cwd: '/r', model } })
  const user = (message: string) => ({ timestamp: ts(), type: 'event_msg', payload: { type: 'user_message', message } })
  const tc = (total: { n: number }, step: number) => ({
    timestamp: ts(), type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: (total.n += step), cached_input_tokens: 0, output_tokens: 0 } } },
  })
  const exec = (cmd: string, output: string) => {
    const call_id = `call_${callId++}`
    return [
      { timestamp: ts(), type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id, arguments: JSON.stringify({ cmd, workdir: '/r' }) } },
      { timestamp: ts(), type: 'response_item', payload: { type: 'function_call_output', call_id, output } },
    ]
  }
  const poll = (session: number, output: string) => {
    const call_id = `call_${callId++}`
    return [
      { timestamp: ts(), type: 'response_item', payload: { type: 'function_call', name: 'write_stdin', call_id, arguments: JSON.stringify({ session_id: session, chars: '' }) } },
      { timestamp: ts(), type: 'response_item', payload: { type: 'function_call_output', call_id, output } },
    ]
  }
  const native = (body: string, running?: number) =>
    `Chunk ID: ab12\nWall time: ${running ? '10.0' : '0.2'} seconds\n${running ? `Process running with session ID ${running}` : 'Process exited with code 0'}\nOriginal token count: 40\nOutput:\n${body}`
  const claim = (stage: string) => JSON.stringify({ run: '7-1', began: stage, attempt: `a-${stage}`, status: 'claimed', spec: { stage } })
  const cli = 'REVIEWKIT_SESSION="s1" reviewkit'

  /** A Standard review run in one Codex session: explain inline before plan, every stage claimed by `work` or `submit`. */
  const review = () => {
    const total = { n: 0 }
    return [
      meta({ id: 't1', cwd: '/r', source: 'exec' }),
      turn(),
      user('review 7'),
      ...exec(`${cli} run start 7`, native('Standard review.\n→ run 7-1, workspace .review/pr-7/runs/1')),
      tc(total, 10),
      // A slow claim: its reply arrives through write_stdin.
      ...exec(`${cli} work 7-1 --host codex`, native('', 5)),
      ...poll(5, native(claim('explain'))),
      tc(total, 100),
      ...exec('sed -n 1,400p .review/pr-7/runs/1/source.diff', native('diff --git a/x b/x')),
      tc(total, 100),
      // A reply cut short by Codex: the JSON envelope no longer parses, so the claim's quotes stay escaped.
      ...exec(`${cli} submit 7-1 explain --attempt a-explain --host codex`, JSON.stringify({ output: claim('plan'), metadata: { exit_code: 0 } }).slice(0, 60)),
      tc(total, 1000),
      ...exec('sed -n 1,400p .review/pr-7/runs/1/intent.md', native('Retry saves.')),
      tc(total, 1000),
      ...exec(`${cli} submit 7-1 plan --attempt a-plan --host codex`, native(claim('audit'))),
      tc(total, 2000),
      ...exec(`${cli} submit 7-1 audit --attempt a-audit --host codex --model gpt-test`, native(claim('report'))),
      tc(total, 300),
      ...exec(`${cli} check-report 7-1`, native('ok')),
      tc(total, 300),
      ...exec(`${cli} submit 7-1 report --attempt a-report --host codex`, native(JSON.stringify({ run: '7-1', status: 'held', ready: [], running: [] }))),
      tc(total, 5),
    ]
  }
  const byStage = (s: NonNullable<ReturnType<typeof summarize>>, role?: string) =>
    Object.fromEntries(s.rows.filter((r) => r.role === role).map((r) => [r.stage, r.tokens.input]))

  it('gives explain and report their tokens when Codex claims them through slow or escaped replies, explain before plan', () => {
    const s = summarize([parseCodexLog(jsonl(review()), 'rollout-main.jsonl')], 7)!
    expect(byStage(s)).toEqual({ setup: 10, plan: 2000, explain: 200, audit: 2000, report: 605 })
  })

  it('does not leave explain and report at 0 under plan and audit, as on the pilot Codex runs', () => {
    const total = { n: 0 }
    const s = summarize([parseCodexLog(jsonl([
      meta({ id: 't1', cwd: '/r', source: 'exec' }),
      turn(),
      user('review 7'),
      ...exec(`${cli} run start 7`, native('→ run 7-1, workspace .review/pr-7/runs/1')),
      tc(total, 10),
      ...exec(`${cli} work 7-1 --host codex`, native(claim('plan'))),
      tc(total, 1000),
      // Submitting plan validates it and claims explain: slow, so its reply comes through write_stdin.
      ...exec(`${cli} submit 7-1 plan --attempt a-plan --host codex`, native('', 9)),
      ...poll(9, native(claim('explain'))),
      tc(total, 200),
      ...exec(`${cli} submit 7-1 explain --attempt a-explain --host codex`, native(claim('audit'))),
      tc(total, 2000),
      // The audit's submission claims report in a reply cut short.
      ...exec(`${cli} submit 7-1 audit --attempt a-audit --host codex`, JSON.stringify({ output: claim('report') }).slice(0, 50)),
      tc(total, 300),
      ...exec(`${cli} submit 7-1 report --attempt a-report --host codex`, native('{"run":"7-1","status":"held"}')),
      tc(total, 5),
    ]), 'rollout-main.jsonl')], 7)!
    expect(byStage(s)).toEqual({ setup: 10, plan: 1000, explain: 200, audit: 2000, report: 305 })
  })

  it('reads a claim printed past the start of a script\'s output, as on PR 199\'s Standard and Deep runs', () => {
    const total = { n: 0 }
    // Other commands print first: the claim comes thousands of characters in, and its spec line is long too.
    const padding = Array.from({ length: 80 }, (_, i) => `src/file-${i}.ts | ${'x'.repeat(40)}`).join('\n')
    const long = (stage: string) => JSON.stringify({ run: '7-1', began: stage, spec: { stage, notes: 'y'.repeat(3000), execution: { mode: 'inline' } } })
    const s = summarize([parseCodexLog(jsonl([
      meta({ id: 't1', cwd: '/r', source: 'exec' }),
      turn(),
      user('review 7'),
      ...exec(`${cli} run start 7`, native('→ run 7-1, workspace .review/pr-7/runs/1')),
      tc(total, 10),
      ...exec(`git diff --stat; ${cli} work 7-1 --host codex`, native(`${padding}\n${long('explain')}`)),
      tc(total, 100),
      ...exec(`cat explain.md; ${cli} submit 7-1 explain --attempt a --host codex`, native(`${padding}\n${long('plan')}`)),
      tc(total, 1000),
      // A slow script: its claim arrives in a later poll, after the start of its output was already kept.
      ...exec(`cat plan.md; ${cli} submit 7-1 plan --attempt a --host codex`, native(padding, 12)),
      ...poll(12, native(long('audit'))),
      tc(total, 2000),
    ]), 'rollout-main.jsonl')], 7)!
    expect(byStage(s)).toEqual({ setup: 10, explain: 100, plan: 1000, audit: 2000 })
  })

  it('takes the last of several claims one script made', () => {
    const out = `${claim('nearby')}\nok\n${claim('report')}`
    expect(claimedStages('"$cli" submit 7-1 audit --attempt a; "$cli" submit 7-1 nearby --attempt b', 7, out).map((c) => c.stage)).toEqual(['nearby', 'report'])
    expect(claimedStage('"$cli" submit 7-1 audit --attempt a', 7, out)).toEqual({ run: '7-1', stage: 'report' })
  })

  it('keeps the start of a long output and every ReviewKit reply line after it', () => {
    const text = `${'a'.repeat(2500)}\nnoise\n{"run":"7-1","began":"plan"}\nexplain: inline (inherit)\nPR #7 → run 7-1, workspace w\nmore noise`
    expect(keptOutput(text)).toBe(`${'a'.repeat(2000)}\n{"run":"7-1","began":"plan"}\nexplain: inline (inherit)\nPR #7 → run 7-1, workspace w`)
    expect(keptOutput('short')).toBe('short')
  })

  it('records a re-attribution between stages, but not a collection with pruned logs', () => {
    const row = (stage: string, input: number, calls = 1) => ({ stage, agent: 'codex', model: 'gpt-test', calls, tokens: { input, cacheWrite: 0, cacheRead: 0, output: 0 } })
    const collection = (...rows: ReturnType<typeof row>[]) => ({
      schema: 1 as const, collectedAt: 't', gaps: [],
      summary: { pr: 7, start: 's', sessions: { claude: 0, codex: 1 }, rows, total: { calls: 0, tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 } } },
    }) as Parameters<typeof preferStored>[1]
    // The stored split credited audit with everything; the fixed parse gives plan its share.
    const stored = collection(row('plan', 0, 0), row('audit', 3000, 2))
    expect(preferStored(stored, collection(row('plan', 1000), row('audit', 2000)))).toBe(false)
    expect(preferStored(stored, collection(row('audit', 2000, 1)))).toBe(true)
    expect(preferStored(stored, collection(row('plan', 1000), row('audit', 2000, 0)))).toBe(true)
    expect(preferStored(undefined, collection(row('audit', 1)))).toBe(false)
  })

  it('reads a claim whose quotes are escaped', () => {
    expect(claimedStage('reviewkit work 7-1 --host codex', 7, String.raw`{"output":"{\"run\":\"7-1\",\"began\":\"explain\"`)).toEqual({ run: '7-1', stage: 'explain' })
  })

  it('follows a Claude coordinator that claims a subagent stage, then the inline one it works on', () => {
    let id = 0
    const call = (command: string, result: string, usage = 10) => {
      const r = reply(command, { in: usage, read: 0, out: 0 })
      const toolId = `toolu_${id++}`
      ;(r.message.content[0] as Record<string, unknown>).id = toolId
      return [r, { type: 'user', timestamp: ts(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: result }] } }]
    }
    const s = summarize(parseClaudeLog(jsonl([
      prompt('/review-pr 7'),
      ...call('reviewkit run start 7', '→ run 7-1, workspace .review/pr-7/runs/1', 1),
      ...call('reviewkit work 7-1 --host claude', claim('explain'), 2),
      ...call('reviewkit work 7-1 --host claude', claim('plan'), 4),
      reply('cat .review/pr-7/runs/1/intent.md', { in: 100, read: 0, out: 0 }),
      ...call('reviewkit submit 7-1 plan --attempt a-plan --host claude', claim('audit'), 8),
      reply('cat src/x.ts', { in: 1000, read: 0, out: 0 }),
    ]), 'main.jsonl'), 7)!
    // The claim's own reply already belongs to the stage it begins.
    expect(byStage(s)).toEqual({ setup: 1, explain: 2, plan: 104, audit: 1008 })
  })

  it('counts the guardian under the stage it approved commands for, linked by time and folder', () => {
    const main = parseCodexLog(jsonl(review()), 'rollout-main.jsonl')
    const at = (stage: string) => {
      const claimed = main.events.find((e) => e.kind === 'call' && e.result?.includes(`began\\":\\"${stage}`) || (e.kind === 'call' && e.result?.includes(`"began":"${stage}"`)))!
      return new Date(Date.parse(claimed.ts) + 500).toISOString()
    }
    const guardian = (payload: object, times: string[], step = 7) => {
      const total = { n: 0 }
      return parseCodexLog(jsonl([
        meta({ cwd: '/r', originator: 'codex_exec', ...payload }),
        turn('gpt-guardian'),
        ...times.flatMap((t) => [{ ...user('Approve: reviewkit submit 7-1 …'), timestamp: t }, { ...tc(total, step), timestamp: t }]),
      ]), `rollout-${JSON.stringify(payload).length}-guardian.jsonl`)
    }
    const source = { subagent: { other: 'guardian' } }
    const later = new Date(Date.parse(main.events.at(-1)!.ts) + 60 * 60 * 1000).toISOString()
    const served = guardian({ id: 'g1', source }, [at('plan'), at('audit'), later])
    const elsewhere = guardian({ id: 'g2', source, cwd: '/other' }, [at('plan')], 1000)
    const otherParent = guardian({ id: 'g3', source: { subagent: { other: 'guardian', parent_thread_id: 't9' } } }, [at('plan')], 1000)
    const linked = guardian({ id: 'g4', cwd: '/elsewhere', source: { subagent: { other: 'guardian', parent_thread_id: 't1' } } }, [at('report')], 3)
    expect(served.guardian).toEqual({})
    expect(linked.guardian).toEqual({ parent: 't1' })

    const s = summarize([main, served, elsewhere, otherParent, linked], 7)!
    // The agent's own rows are unchanged; the guardian's sit beside them.
    expect(byStage(s)).toEqual({ setup: 10, plan: 2000, explain: 200, audit: 2000, report: 605 })
    expect(byStage(s, 'guardian')).toEqual({ plan: 7, audit: 7, report: 3 })
    expect(s.rows.filter((r) => r.role === 'guardian').every((r) => r.agent === 'codex' && r.model === 'gpt-guardian')).toBe(true)
    expect(s.sessions).toEqual({ claude: 0, codex: 1, guardian: 2 })
    expect(s.total.tokens.input).toBe(4815 + 17)
    const table = formatTable(s)
    expect(table).toMatch(/^plan\s+codex guardian\s+gpt-guardian\s+1\s+7\b/m)
    expect(table).toContain('1 Codex, 2 Codex guardian session logs')
    expect(table).toContain('Codex guardian (command approvals): 3 calls, 17 input, 0 output, 0% of input; included in the total.')
  })

  it('adds up one Codex session per stage, with its guardian, and leaves another database\'s attempt out (#91)', () => {
    const created = '2026-11-10T12:00:00.000Z'
    const session = (stage: string, thread: string, input: number, when = created) => {
      const total = { n: 0 }
      return parseCodexLog(jsonl([
        meta({ id: thread, cwd: '/r', source: 'exec' }),
        turn(),
        user(`Run ReviewKit headless Phase A stage ${stage} for existing run 7-1 of PR #7 (created ${when}).\nRead only the "One stage per session" section.`),
        ...exec(`${cli} work 7-1 --host codex --stage ${stage}`, native(claim(stage))),
        tc(total, input),
        ...exec(`${cli} submit 7-1 ${stage} --attempt a-${stage} --host codex`, native(JSON.stringify({ run: '7-1', submitted: stage, status: 'available', ready: [], running: [] }))),
        tc(total, 1),
      ]), `rollout-${thread}.jsonl`)
    }
    // A failed attempt of a run with the same id, from another state database, in the same workspace.
    const stale = session('explain', 't0', 5000, '2026-11-09T08:00:00.000Z')
    const stages = [session('explain', 't1', 100), session('plan', 't2', 200), session('audit', 't3', 300), session('report', 't4', 400)]
    const plan = stages[1]
    const approval = new Date(Date.parse(plan.events.find((e) => e.kind === 'call')!.ts) + 500).toISOString()
    const guardian = parseCodexLog(jsonl([
      meta({ id: 'g1', cwd: '/r', source: { subagent: { other: 'guardian' } } }),
      turn('gpt-guardian'),
      { ...user('Approve: reviewkit submit 7-1 plan'), timestamp: approval },
      { ...tc({ n: 0 }, 7), timestamp: approval },
    ]), 'rollout-g1.jsonl')
    const s = summarize([stale, ...stages, guardian], 7, created, { id: '7-1', mode: 'headless' })!
    // Each session counts from its prompt under its own stage: no setup, nothing from the stale attempt.
    expect(byStage(s)).toEqual({ explain: 101, plan: 201, audit: 301, report: 401 })
    expect(byStage(s, 'guardian')).toEqual({ plan: 7 })
    expect(s.sessions).toEqual({ claude: 0, codex: 4, guardian: 1 })
    expect(s.start).toBe(stages[0].events[0].ts)
    // The other database's run sees only its own attempt.
    expect(byStage(summarize([stale, ...stages], 7, '2026-11-09T08:00:00.000Z', { id: '7-1', mode: 'headless' })!)).toEqual({ explain: 5001 })
  })

  it('splits a Codex shared explain and plan session at the claim its submit printed after other output', () => {
    const created = '2026-11-10T12:00:00.000Z'
    const total = { n: 0 }
    const chained = JSON.stringify({ run: '7-1', submitted: 'explain', began: 'plan', attempt: 'a-plan', status: 'claimed', spec: { stage: 'plan', notes: 'x'.repeat(2500) } })
    const rollout = parseCodexLog(jsonl([
      meta({ id: 't1', cwd: '/r', source: 'exec' }),
      turn(),
      user(`Run ReviewKit headless Phase A stage explain for existing run 7-1 of PR #7 (created ${created}).\nThis session runs explain, then plan.`),
      ...exec(`${cli} work 7-1 --host codex --stage explain`, native(claim('explain'))),
      tc(total, 100),
      // One script: other output first, then the submit whose reply claims plan, past the first 2,000 characters.
      ...exec(`cat explain.md; ${cli} submit 7-1 explain --attempt a-explain --host codex`, native(`${'## What the diff does\n'.repeat(120)}${chained}`)),
      tc(total, 10),
      ...exec('cat intent.md', native('intent')),
      tc(total, 200),
      ...exec(`${cli} submit 7-1 plan --attempt a-plan --host codex`, native(JSON.stringify({ run: '7-1', submitted: 'plan', status: 'available', ready: [], running: [] }))),
      tc(total, 1),
    ]), 'rollout-t1.jsonl')
    const s = summarize([rollout], 7, created, { id: '7-1', mode: 'headless' })!
    expect(byStage(s)).toEqual({ explain: 100, plan: 211 })
    expect(s.sessions).toEqual({ claude: 0, codex: 1 })
  })

  it('leaves a guardian out when no review ran', () => {
    const g = parseCodexLog(jsonl([meta({ id: 'g1', cwd: '/r', source: { subagent: { other: 'guardian' } } }), user('Approve: ls'), tc({ n: 0 }, 50)]), 'rollout-g.jsonl')
    expect(summarize([g], 7)).toBeNull()
  })
})
