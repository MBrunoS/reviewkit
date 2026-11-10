import { describe, expect, it } from 'vitest'
import {
  claudeProjectDir,
  formatLine,
  formatTable,
  formatTokens,
  inputOf,
  parseClaudeLog,
  parseCodexLog,
  stageMarker,
  summarize,
  type LogStream,
} from '../../../scripts/review/usage'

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
})

describe('stageMarker', () => {
  it('reads the stage from the skill being opened', () => {
    expect(stageMarker('{"file_path":"/x/skills/review-audit/SKILL.md"}', 7)).toBe('audit')
    expect(stageMarker('cat skills/review-pr/categories.md', 7)).toBe('report')
    expect(stageMarker('reviewkit check-report 7', 7)).toBe('report')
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
      reply(read('skills/review-plan/SKILL.md'), { in: 6 }), // re-reading an earlier stage stays in audit
      reply(read('skills/review-pr/categories.md'), { in: 7 }),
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
  it('attributes each call to its stage, from the prompt that started the review', () => {
    const s = summarize([...mainSession(), ...explainer()], 7)!
    expect(inputByStage(s.rows)).toEqual({
      setup: 1 + 2,
      plan: 3 + 4,
      explain: 20 + 21 + 22, // the subagent's first call goes to the stage it then opens
      audit: 5 + 6,
      report: 7,
      handoff: 8 + 9,
      finish: 10 + 11,
    })
    expect(s.total.calls).toBe(14)
    expect(s.sessions).toEqual({ claude: 2, codex: 0 })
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
    expect(s.total.tokens.input).toBe(1 + 2 + 3 + 4 + 5 + 6 + 7 + 8 + 9 + 10 + 11)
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
    expect(line).toMatch(/^Usage: [\d.]+k input tokens \(\d+% cached\), \d+ output, 14 model calls · explain \d+%/)
    const table = formatTable(s)
    expect(table).toContain('PR #7 review since')
    expect(table).toMatch(/^total\s+14/m)
  })
})

describe('claudeProjectDir', () => {
  it('turns every non-alphanumeric character into a dash', () => {
    expect(claudeProjectDir('/home/me/my.repo_x')).toBe('-home-me-my-repo-x')
  })
})
