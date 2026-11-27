#!/usr/bin/env tsx
/**
 * What a review cost, in tokens, read from the agent's own session logs.
 *
 *   reviewkit status 3355-2 --verbose         # the run's stages, then a table: tokens per stage and model
 *   reviewkit status 3355-2 --verbose --line  # one line, for the report's footer
 *   reviewkit status 3355-2 --verbose --json
 *   reviewkit status 3355 --verbose           # the PR's newest run
 *   add --record to save the breakdown and known gaps
 *
 * Collection reads host logs and saves aggregate counts without retaining transcripts.
 *   - Claude Code: `$CLAUDE_CONFIG_DIR/projects/<repo path>/**.jsonl`
 *     (else `~/.claude`), subagents included.
 *   - Codex: `$CODEX_HOME/sessions/**\/rollout-*.jsonl` (else `~/.codex`).
 *
 * **Which calls belong to the review.** The latest `reviewkit run start N`
 * call that built a workspace (`reviewkit context N` in older logs) marks the
 * start: a `--since-last` run that found no new commits, a refused start and a
 * `--join` start nothing. A `--join` makes its session take part. Only conversations that took part count: the one that ran
 * it, and a later `/review-pr N --finish` (asked for, or running
 * `check-report N-<seq> --final`), each with its subagents (linked by the session
 * id they share). A conversation joins at that call or `--finish` prompt, and
 * each of its logs counts from the prompt that led to its first event after
 * that: the joining one, or a subagent's first touch of the PR (`.review/pr-N/`,
 * or a `reviewkit <command> N` or `N-<seq>` call). A log stops counting at the first prompt after the close-out's
 * `reviewkit cleanup --trim N-<seq>` (the reply that delivers the report still counts), or
 * at a `reviewkit run start M` for another PR.
 *
 * **Stages are approximate.** `reviewkit stage begin N-<seq> <stage>` calls
 * (`reviewkit stage N <stage>` in older logs), and `reviewkit work|submit N-<seq>`
 * calls whose output names the stage they began, delimit the stages.
 * Older logs fall back to skill reads and check-report/cleanup calls.
 * An explicit marker moves to its stage whatever came before (a Standard
 * review runs inline explain before plan, and a coordinator claims a subagent
 * stage before the inline one it works on next); the older fallbacks only
 * move forward. Work before the first marker is "setup" in the main session;
 * in other sessions it goes to the first stage they open.
 *
 * **Claude server tools.** A reply's top-level usage counts only its own
 * iterations. A server tool's model call inside it, such as the advisor's
 * (`usage.iterations[]` of type `advisor_message`), counts as its own call with
 * role `advisor` and the iteration's model, under the reply's stage.
 *
 * **The Codex guardian.** `codex exec` approves commands through a separate
 * auto-review session (`session_meta.source.subagent.other = "guardian"`).
 * Its usage counts as role `guardian`, under the stage of the review session
 * it served at the time (`guardianOwner`).
 */
import { describeTarget, isTargetKey, NON_PR_KEY, prKey, prOf } from './target'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { readJson } from './json'
import { usageError, type Args } from './args'
import { repoRoot } from './run-context'
import { parseRunId, STAGES as RUN_STAGES } from './runs'
import { openRepoDb, targetNumber, transaction, type Db } from './db'
import { getRun, runsOf, stagesOf, type Run } from './run-records'
import { recordUsage, runEstimateOf, saveUsageCollection, usageCollectionOf, usageHistory, usageOf } from './history'
import { compareToUsual, isStoredLevel, levelName, sizeNote, TOKEN_NOTE, type InputEstimate, type StoredLevel, type UsageSample } from './depth'
import type { ReviewEstimate } from './estimate'
import { formatAmount } from './rates'
import { knownModel } from './verification'

export interface Tokens {
  /** Input sent at full price (not read from or written to the cache). */
  input: number
  cacheWrite: number
  cacheRead: number
  output: number
}

export type LogEvent =
  | { kind: 'prompt'; ts: string; text: string }
  | {
    kind: 'call'; ts: string; text: string; msg?: string; /** The start of what the call printed, when the log has it. */ result?: string
    /** The tool's name and its arguments as logged, for `trace-check`. */
    name?: string; input?: unknown
    /** The directory the call ran in, when the log says (Claude logs it on every line). */
    cwd?: string
  }
  | { kind: 'usage'; ts: string; model: string; tokens: Tokens; msg?: string; /** A server-side tool's own model call inside the message (Claude's `advisor`), counted apart. */ role?: string }

export interface LogStream {
  /** File path, plus `#agent` for subagent entries logged inline. */
  id: string
  tool: 'claude' | 'codex'
  /** The conversation it belongs to: a session and its subagents share it. */
  session: string
  /** A subagent's log, not the conversation's own. */
  subagent?: boolean
  /** Codex: the rollout's own thread id, and the working directory it ran in. */
  thread?: string
  cwd?: string
  /** Codex's command-approval (guardian) session, and the thread it names as its parent, if any. */
  guardian?: { parent?: string }
  events: LogEvent[]
}

export const STAGES = ['setup', 'plan', 'explain', 'second-explain', 'nearby', 'audit', 'execute', 'lenses', 'report', 'handoff', 'finish', 'other'] as const
export type Stage = (typeof STAGES)[number]

export interface UsageRow {
  stage: Stage
  agent: LogStream['tool']
  /**
   * Calls that aren't the agent's own turns, counted apart: `guardian`, Codex's
   * command-approval session, under the stage it approved commands for, and
   * `advisor`, a Claude server tool's model call inside a reply (#86). Absent
   * for the agents' own calls.
   */
  role?: string
  model: string
  calls: number
  tokens: Tokens
}

export interface UsageSummary {
  /** The PR number, or the target key of a commit, range or uncommitted review. */
  pr: Stem
  start: string
  /** `guardian`: Codex guardian sessions that served the review, when any did. */
  sessions: { claude: number; codex: number; guardian?: number }
  rows: UsageRow[]
  total: { calls: number; tokens: Tokens }
}

export interface UsageCollection {
  schema: 1
  collectedAt: string
  /** Optional for records written before the collection phase was captured. */
  phase?: 'draft' | 'closeout'
  summary: UsageSummary | null
  gaps: string[]
}

export const noTokens = (): Tokens => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0 })
/** Add `b` into `a`, category by category. */
export const addTokens = (a: Tokens, b: Tokens) => {
  a.input += b.input
  a.cacheWrite += b.cacheWrite
  a.cacheRead += b.cacheRead
  a.output += b.output
}
/** Everything the model read: full-price input plus cache writes and reads. */
export const inputOf = (t: Tokens) => t.input + t.cacheWrite + t.cacheRead
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0)

function parseJsonl(text: string): Record<string, any>[] {
  const out: Record<string, any>[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      // a line still being written, or not ours: skip it
    }
  }
  return out
}

/** A real prompt from a person (or a coordinator's spawn prompt), not a tool result or injected text: its text, else `null`. */
function claudePrompt(d: Record<string, any>): string | null {
  if (d.type !== 'user' || d.isMeta) return null
  const c = d.message?.content
  if (typeof c === 'string') return c.startsWith('<system-reminder>') ? null : c
  if (!Array.isArray(c) || c.some((b) => b?.type === 'tool_result')) return null
  const texts = c.filter((b) => b?.type === 'text' && typeof b.text === 'string' && !b.text.startsWith('<system-reminder>')).map((b) => b.text)
  return texts.length ? texts.join('\n') : null
}

/**
 * One Claude Code log. Subagent entries logged inline (`isSidechain`) become
 * their own stream. A streamed reply is logged as several lines that share a
 * message id and repeat its usage: it's counted once, with the last usage seen.
 */
export function parseClaudeLog(text: string, id: string): LogStream[] {
  const streams = new Map<string, LogStream>()
  const usageById = new Map<string, Extract<LogEvent, { kind: 'usage' }>>()
  const callById = new Map<string, Extract<LogEvent, { kind: 'call' }>>()
  const stream = (d: Record<string, any>) => {
    const key = d.isSidechain && !/\/subagents\//.test(id) ? `${id}#${d.agentId ?? 'sidechain'}` : id
    let s = streams.get(key)
    if (!s) streams.set(key, (s = { id: key, tool: 'claude', session, ...(key !== id || /\/subagents\//.test(id) ? { subagent: true } : {}), events: [] }))
    return s
  }
  const entries = parseJsonl(text)
  // Subagent entries carry their parent's sessionId. Without one, a subagent
  // file (`<session>/subagents/agent-x.jsonl`) belongs to `<session>.jsonl`.
  const session = String(entries.find((d) => typeof d.sessionId === 'string')?.sessionId ?? id.replace(/\/subagents\/[^/]*$/, '.jsonl'))
  for (const d of entries) {
    const ts = typeof d.timestamp === 'string' ? d.timestamp : ''
    if (d.type === 'user' && Array.isArray(d.message?.content)) {
      for (const b of d.message.content) {
        const call = b?.type === 'tool_result' ? callById.get(b.tool_use_id) : undefined
        if (call) call.result = resultText(b.content)
      }
    }
    const said = claudePrompt(d)
    if (said !== null) {
      stream(d).events.push({ kind: 'prompt', ts, text: said })
      continue
    }
    if (d.type !== 'assistant' || !d.message) continue
    const m = d.message
    const u = m.usage
    if (u) {
      const tokens: Tokens = {
        input: num(u.input_tokens),
        cacheWrite: num(u.cache_creation_input_tokens),
        cacheRead: num(u.cache_read_input_tokens),
        output: num(u.output_tokens),
      }
      const key = m.id ?? d.requestId ?? d.uuid
      const record = (id: string | undefined, ev: Extract<LogEvent, { kind: 'usage' }>) => {
        const seen = id ? usageById.get(id) : undefined
        if (seen) seen.tokens = ev.tokens
        else {
          if (id) usageById.set(id, ev)
          stream(d).events.push(ev)
        }
      }
      record(key, { kind: 'usage', ts, model: String(m.model ?? 'unknown'), tokens, msg: key })
      // The top-level usage adds up the reply's own iterations ("message") only. A server
      // tool's model call, such as the advisor's ("advisor_message"), is its own iteration,
      // with its own model, that the top-level counts leave out (#86).
      const iterations: unknown[] = Array.isArray(u.iterations) ? u.iterations : []
      iterations.forEach((it, i) => {
        const iteration = it as Record<string, any> | null
        if (!iteration || typeof iteration.type !== 'string' || iteration.type === 'message') return
        record(key === undefined ? undefined : `${key}\u0000${i}`, {
          kind: 'usage', ts, model: String(iteration.model ?? m.model ?? 'unknown'), msg: key,
          role: iteration.type.replace(/_message$/, ''),
          tokens: {
            input: num(iteration.input_tokens), cacheWrite: num(iteration.cache_creation_input_tokens),
            cacheRead: num(iteration.cache_read_input_tokens), output: num(iteration.output_tokens),
          },
        })
      })
    }
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b?.type !== 'tool_use') continue
      const call = { kind: 'call' as const, ts, text: JSON.stringify(b.input ?? {}), msg: m.id ?? d.requestId ?? d.uuid, name: String(b.name ?? ''), input: b.input, ...(typeof d.cwd === 'string' ? { cwd: d.cwd } : {}) }
      if (typeof b.id === 'string') callById.set(b.id, call)
      stream(d).events.push(call)
    }
  }
  return [...streams.values()].filter((s) => s.events.length)
}

/**
 * One Codex rollout. Token counts are cumulative per session, so each call's
 * usage is the step from the previous count; repeated counts add nothing.
 * Codex's input count includes the cached part.
 */
export function parseCodexLog(text: string, id: string): LogStream {
  const events: LogEvent[] = []
  let model = 'unknown'
  let last = { input: 0, cached: 0, output: 0 }
  let session = id
  let subagent = false
  let thread: string | undefined
  let cwd: string | undefined
  let guardian: LogStream['guardian']
  const callById = new Map<string, Extract<LogEvent, { kind: 'call' }>>()
  const shellSessions = new Map<number, Extract<LogEvent, { kind: 'call' }>>()
  const shellPolls = new Map<LogEvent, number[]>()
  for (const d of parseJsonl(text)) {
    const ts = typeof d.timestamp === 'string' ? d.timestamp : ''
    const p = d.payload ?? {}
    // A subagent's rollout shares its parent's session_id (and names it in parent_thread_id).
    if (d.type === 'session_meta' && isGuardian(p)) {
      // The guardian keeps its own session: it never joins a review on its own (`guardianOwner` links it).
      thread = typeof p.id === 'string' ? p.id : thread
      session = thread ?? session
      cwd = typeof p.cwd === 'string' ? p.cwd : cwd
      const parent = parentThread(p)
      guardian = parent ? { parent } : {}
    }
    else if (d.type === 'session_meta' && typeof (p.source?.subagent?.thread_spawn?.parent_thread_id ?? p.session_id ?? p.id) === 'string') {
      session = p.source?.subagent?.thread_spawn?.parent_thread_id ?? p.session_id ?? p.id
      subagent = !!p.source?.subagent
      thread = typeof p.id === 'string' ? p.id : thread
      cwd = typeof p.cwd === 'string' ? p.cwd : cwd
    }
    else if (d.type === 'turn_context' && p.model) {
      model = String(p.model)
      cwd ??= typeof p.cwd === 'string' ? p.cwd : undefined
    }
    else if (d.type === 'event_msg' && p.type === 'user_message') events.push({ kind: 'prompt', ts, text: typeof p.message === 'string' ? p.message : '' })
    // Newer Codex logs a person's prompt only as a completed UserMessage item.
    else if (d.type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'UserMessage') {
      const parts: any[] = Array.isArray(p.item.content) ? p.item.content : []
      events.push({ kind: 'prompt', ts, text: parts.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('') })
    }
    else if (d.type === 'event_msg' && p.type === 'token_count' && p.info?.total_token_usage) {
      const t = p.info.total_token_usage
      const now = { input: num(t.input_tokens), cached: num(t.cached_input_tokens), output: num(t.output_tokens) }
      const step = {
        input: Math.max(0, now.input - last.input),
        cached: Math.max(0, now.cached - last.cached),
        output: Math.max(0, now.output - last.output),
      }
      last = now
      if (!step.input && !step.output) continue
      const cacheRead = Math.min(step.cached, step.input)
      events.push({ kind: 'usage', ts, model, tokens: { input: step.input - cacheRead, cacheWrite: 0, cacheRead, output: step.output } })
    } else if (d.type === 'response_item' && /^(function_call|custom_tool_call|local_shell_call)$/.test(p.type ?? '')) {
      const raw = p.arguments ?? p.input ?? p.action ?? {}
      const call = { kind: 'call' as const, ts, text: codexCallText(raw), name: String(p.name ?? p.type), input: codexInput(raw) }
      if (/(?:^|\.)write_stdin$/.test(p.name ?? '') || /\btools\.write_stdin\s*\(/.test(call.text)) {
        shellPolls.set(call, [...call.text.matchAll(/\bsession_id\\?["']?\s*:\s*(\d+)/g)].map((match) => Number(match[1])))
      }
      if (typeof p.call_id === 'string') callById.set(p.call_id, call)
      events.push(call)
    } else if (d.type === 'response_item' && /_call_output$/.test(p.type ?? '')) {
      const call = callById.get(p.call_id)
      if (call) {
        const shells = codexShellResults(p.output)
        call.result = shells.length ? keptOutput(shells.map(({ output }) => output).join('\n')) : resultText(p.output)
        // exec_command may return before it prints the run ID. Later write_stdin
        // calls carry that output; keep it on the launch event at its original time.
        // One call can batch several commands and polls, so each output goes to its
        // own shell session.
        const polls = shellPolls.get(call) ?? []
        shellOwners(call.text, shells, polls).forEach((polled, i) => {
          const shell = shells[i]
          if (polled === undefined) {
            if (shell.sessionId !== undefined && !shell.finished) shellSessions.set(shell.sessionId, call)
            return
          }
          const origin = shellSessions.get(polled)
          if (origin && origin !== call) origin.result = keptOutput((origin.result ?? '') + '\n' + shell.output)
          if (shell.finished) shellSessions.delete(polled)
        })
      }
    }
  }
  return { id, tool: 'codex', session, ...(subagent ? { subagent } : {}), ...(thread ? { thread } : {}), ...(cwd ? { cwd } : {}),
    ...(guardian ? { guardian } : {}), events }
}

/** Codex's command-approval session: `source.subagent.other = "guardian"` (older builds: the `codex-auto-review` originator). */
function isGuardian(p: Record<string, any>): boolean {
  const sub = p.source?.subagent
  return sub?.other === 'guardian' || sub === 'guardian' || p.originator === 'codex-auto-review' || p.source?.other === 'guardian'
}

/** Any thread a session_meta names as its parent or origin, searched a few levels deep. */
function parentThread(p: unknown, depth = 0): string | undefined {
  if (!p || typeof p !== 'object' || depth > 4) return undefined
  for (const [key, value] of Object.entries(p)) {
    if (/^(parent_thread_id|parent_session_id|parent_conversation_id|parent_id|forked_from_id|forked_from)$/.test(key) && typeof value === 'string' && value) return value
  }
  for (const value of Object.values(p)) {
    const found = parentThread(value, depth + 1)
    if (found) return found
  }
  return undefined
}

/** A Codex call's arguments: a JSON string parsed, anything else (a patch, a shell action) as logged. */
function codexInput(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/** Shell envelopes printed by functions.exec, including MCP text-block outputs. */
function codexShellResults(raw: unknown): { output: string; sessionId?: number; finished: boolean }[] {
  const blocks = Array.isArray(raw) ? raw : [raw]
  return blocks.flatMap((block) => {
    let value = typeof block === 'string' ? block : block?.text ?? block
    if (typeof value === 'string') {
      // The native exec_command and write_stdin tools print text: a header, then `Output:`.
      const native = /^(?:Chunk ID: .*\n)?Wall time: .*\n(?:Process exited with code (-?\d+)|Process running with session ID (\d+))/.exec(value)
      if (native) {
        const body = value.indexOf('\nOutput:\n')
        return [{ output: body >= 0 ? value.slice(body + 9) : value, ...(native[2] ? { sessionId: Number(native[2]) } : {}), finished: native[1] !== undefined }]
      }
      try { value = JSON.parse(value) } catch { return [] }
    }
    if (!value || typeof value.output !== 'string' || typeof value.wall_time_seconds !== 'number') return []
    return [{ output: value.output, sessionId: typeof value.session_id === 'number' ? value.session_id : undefined,
      finished: typeof value.exit_code === 'number' }]
  })
}

/**
 * For each of a call's shell outputs, the session it polled, or undefined for
 * a command of its own. A script that runs commands and polls in sequence
 * prints their outputs in the order it calls them. Otherwise an output that
 * names a polled session is that session's, and a lone output naming none goes
 * to the one polled session left.
 */
function shellOwners(text: string, shells: { sessionId?: number }[], polls: number[]): (number | undefined)[] {
  const called = [...text.matchAll(/\btools\.(exec_command|write_stdin)\s*\(([^)]*)\)/g)]
    .map(([, tool, args]) => (tool === 'write_stdin' ? Number(/\bsession_id\\?["']?\s*:\s*(\d+)/.exec(args)?.[1] ?? NaN) : undefined))
  const inOrder = called.length === shells.length && called.every((id, i) =>
    id === undefined ? shells[i].sessionId === undefined || !polls.includes(shells[i].sessionId!) : Number.isInteger(id) && (shells[i].sessionId ?? id) === id)
  if (inOrder) return called
  const owners = shells.map(({ sessionId }) => (sessionId !== undefined && polls.includes(sessionId) ? sessionId : undefined))
  const left = [...new Set(polls)].filter((id) => !owners.includes(id))
  const unnamed = shells.flatMap(({ sessionId }, i) => (sessionId === undefined ? [i] : []))
  if (left.length === 1 && unnamed.length === 1) owners[unnamed[0]] = left[0]
  return owners
}

/** A tool's output as text (a string, or a list of text blocks), as `keptOutput` keeps it. */
function resultText(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.map((b) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : '')).join('\n') : JSON.stringify(raw ?? '')
  return keptOutput(text)
}

/** How much of a call's output is kept whatever it says. */
const OUTPUT_HEAD = 2000

/**
 * A call's output, cut to its start, plus every later line that is one of
 * ReviewKit's own replies. A script may run other commands before
 * `reviewkit work` or `submit`, so a claim and its spec can come anywhere
 * in the output, and one spec line can be longer than the start.
 */
export function keptOutput(text: string): string {
  if (text.length <= OUTPUT_HEAD) return text
  const kept: string[] = []
  let at = 0
  for (const line of text.split('\n')) {
    if (REPLY_LINE.test(line)) kept.push(line)
    else if (at < OUTPUT_HEAD) kept.push(line.slice(0, OUTPUT_HEAD - at))
    at += line.length + 1
  }
  return kept.join('\n')
}

/**
 * Codex logs a shell command as an argument array (`{"command":["reviewkit","context","7"]}`).
 * Join it with spaces, so it reads like the command line the matchers expect.
 */
function codexCallText(raw: unknown): string {
  let args: any = raw
  if (typeof raw === 'string') {
    try {
      args = JSON.parse(raw)
    } catch {
      return raw
    }
  }
  if (Array.isArray(args?.command) && args.command.every((a: unknown) => typeof a === 'string')) return args.command.join(' ')
  return typeof raw === 'string' ? raw : JSON.stringify(raw)
}

const RANK: Record<Stage, number> = Object.fromEntries(STAGES.map((s, i) => [s, i])) as Record<Stage, number>

/**
 * What a target's run ids start with: the PR number, or the target key of a
 * commit, range or uncommitted review (`commit-0123456789ab`).
 */
export type Stem = number | string
export const stemOf = (run: Pick<Run, 'pr' | 'target'>): Stem => (run.pr > 0 ? run.pr : run.target)
const folderOf = (pr: Stem) => (typeof pr === 'number' ? `pr-${pr}` : pr)
const RUN_STEM = String.raw`(?:\d+|${NON_PR_KEY})`
const RUN_ID = String.raw`${RUN_STEM}-\d+`

// A command can quote its absolute path, including inside serialized tool arguments.
// The CLI, named (`reviewkit`, `…/bin/reviewkit"`) or through a variable bound
// to its path (`$cli`, `"${p}"`, as stage specs tell agents to bind it).
export const CLI = String.raw`(?:reviewkit|\$\{?[A-Za-z_]\w*\}?)(?:\\?["'])?`

/**
 * A stage's start: `reviewkit stage begin N-<seq> <stage>`, or `reviewkit stage N <stage>` in older logs,
 * or a `reviewkit work|submit N-<seq>` call whose output says which stage it claimed (`"began":"<stage>"`).
 */
function explicitStage(text: string, pr: Stem, result?: string): Stage | undefined {
  const begun = new RegExp(`${CLI}\\s+stage\\s+(?:begin\\s+${pr}-\\d+|${pr})\\s+(${STAGE_NAMES})(?=\\s|["'\`;&|)]|$)`).exec(text)?.[1] as Stage | undefined
  return begun ?? claimedStage(text, pr, result)?.stage
}

const STAGE_NAMES = RUN_STAGES.join('|')

/**
 * A line ReviewKit printed that the matchers read: `work` and `submit`'s JSON
 * reply, `stage spec`'s text form, and `run start`, `run resume` and
 * `stage`'s status lines.
 */
const REPLY_LINE = new RegExp(String.raw`^\s*\{"run":"${RUN_ID}"|^(?:${STAGE_NAMES}): (?:subagent|inline) \(|→ (?:joined )?run ${RUN_ID}, workspace|\brun ${RUN_ID}: resumed|reviewkit stage refused:`)

/**
 * The run and stage a `reviewkit work` or `submit` call claimed (of PR `pr`, or any), read from its output.
 * The output may arrive JSON-encoded inside the host's own envelope (a Codex
 * shell result that was cut short, or an older `{"output": …}` result), so the
 * quotes around `began` may be escaped.
 */
export function claimedStage(text: string, pr: Stem | undefined, result?: string): { run: string; stage: Stage } | undefined {
  return claimedStages(text, pr, result).at(-1)
}

/** Every stage a call's `work` or `submit` claimed, in order: a script may submit one stage and then claim another. */
export function claimedStages(text: string, pr: Stem | undefined, result?: string): { run: string; stage: Stage }[] {
  const call = new RegExp(`${CLI}\\s+(?:work|submit)\\s+(${pr ?? RUN_STEM}-\\d+)(?!\\d)`).exec(text)
  if (!call || !result) return []
  const began = new RegExp(`(?:\\\\*")began(?:\\\\*"):\\s*(?:\\\\*")(${STAGE_NAMES})(?:\\\\*")`, 'g')
  return [...result.matchAll(began)].map((m) => ({ run: call[1], stage: m[1] as Stage }))
}

/**
 * A stage's skill being read marks it begun. Report and finish have skills too,
 * but their markers are their own commands below, not the skill.
 */
const SKILL_MARKER = new RegExp(String.raw`skills\/review-(${RUN_STAGES.filter((s) => s !== 'report' && s !== 'finish').join('|')})\/SKILL\.md`)

/** Which stage a tool call moves the review to, if any. */
export function stageMarker(text: string, pr: Stem): Stage | null {
  const explicit = explicitStage(text, pr)
  if (explicit) return explicit
  const skill = text.match(SKILL_MARKER)
  if (skill) return skill[1] as Stage
  const n = `${pr}(?!\\d)`
  if (new RegExp(`\\.review/${folderOf(pr)}(?!\\d)/runs/\\d+/verification-input\\.json`).test(text)) return 'report'
  if (new RegExp(`check(?:-|\\s+)report\\s+${n}[^"\\n]*--final`).test(text)) return 'finish'
  if (new RegExp(`cleanup\\s+(?:--trim\\s+)?${n}`).test(text)) return 'finish'
  if (new RegExp(`check(?:-|\\s+)report\\s+${n}(?!\\s+--head)`).test(text)) return 'report'
  return null
}

/** What `reviewkit run start N --since-last` prints when there's nothing new: it built no workspace, so no review started. */
const NOTHING_NEW = /has no commits since the last completed review/
/** A start that built nothing: refused, because another session's run has this head, or a `--join` of that run. */
const NOT_STARTED = /reviewkit run refused:|joined run /
// A commit or range start names a revision, not its key: its printed run id tells which run it started.
const LOCAL_START = String.raw`${CLI}\s+run\s+start\b[^\n;&|]*?\s(--(?:commit|range|uncommitted))\b`
const contextCall = (pr: Stem) => typeof pr === 'string'
  ? new RegExp(LOCAL_START)
  : new RegExp(`${CLI}\\s+(?:context|run\\s+start)\\s+${pr}(?!\\d)|review/context\\.ts\\s+${pr}(?!\\d)`)
const otherContext = new RegExp(String.raw`${CLI}\s+(?:context|run\s+start)\s+(\d+)|${LOCAL_START}`)
/** `run start` with no target picks one itself: only its printed run id tells which. */
const ANY_START = new RegExp(String.raw`${CLI}\s+run\s+start\b`)
const startedIn = (e?: LogEvent) =>
  e?.kind === 'call' ? new RegExp(`→ run (${RUN_STEM})-\\d+, workspace`).exec(e.result ?? '')?.[1] : undefined
/** A start this review's target came from: named in the command, or picked by a bare `run start` and printed. */
const startsTarget = (contextOf: RegExp, pr: Stem, text: string, e?: LogEvent) =>
  contextOf.test(text) || (ANY_START.test(text) && !otherContext.test(text) && startedIn(e) === String(pr))
/** A Phase B session: asked for with `--finish`, or running the finish's final check. */
const finishOf = (pr: Stem) => ({
  // Claude Code logs a slash command as `<command-name>/review-pr</command-name>\n<command-args>7 --finish</command-args>`.
  prompt: new RegExp(`review(?:-pr)?\\b[\\s\\S]{0,60}?\\b${pr}(?!\\d)[^\\n]{0,40}?--finish`),
  call: new RegExp(`${CLI}\\s+check(?:-|\\s+)report\\s+${pr}(?!\\d)[^"\\n]*--final`),
})
const touches = (pr: Stem) =>
  new RegExp(`\\.review/${folderOf(pr)}(?!\\d)|${CLI}\\s+[a-z-]+(?:\\s+(?:begin|done|fail|skip|start|report|review|trace|--trim))?\\s+${pr}(?!\\d)`)

/** The part of one log that belongs to a review. */
export interface ReviewSlice {
  stream: LogStream
  events: LogEvent[]
  /** The log that launched the review, or one of its stage sessions. */
  main: boolean
  /** The stage a headless stage session was launched for (#91). */
  stage?: Stage
}

/**
 * A headless launch prompt's first line: the run, and for a stage session its
 * stage, and the run's creation time when the launcher named it. Older
 * launches name the run only.
 */
export function headlessLaunch(text: string): { run: string; stage?: Stage; created?: string } | undefined {
  const m = /^Run ReviewKit headless Phase A (?:stage ([a-z]+) )?for existing run ((\d+)-\d+) of PR #\3(?: \(created ([^)\s]+)\))?\./.exec(text)
  if (!m) return undefined
  const stage = STAGES.find((s) => s === m[1] && s !== 'setup' && s !== 'other')
  if (m[1] && !stage) return undefined
  return { run: m[2], ...(stage ? { stage } : {}), ...(m[4] ? { created: m[4] } : {}) }
}

/**
 * Find the logs that joined this review, and the part of each that belongs to
 * it. For a recorded run, identify its launch from the CLI result or headless
 * prompt. Older interactive runs use the latest start marker at or before
 * their creation time.
 */
export function reviewSlices(streams: LogStream[], pr: Stem, startedBy?: string, run?: Pick<Run, 'id' | 'mode' | 'config'>): { start: string; slices: ReviewSlice[] } | null {
  const contextOf = contextCall(pr)
  // Only a run that built the workspace starts a review.
  const builtNothing = (e?: LogEvent) => e?.kind === 'call' && NOTHING_NEW.test(e.result ?? '')
  const isContext = { test: (text: string, e?: LogEvent) => startsTarget(contextOf, pr, text, e) && !builtNothing(e) && !/--join\b/.test(text) && !(e?.kind === 'call' && NOT_STARTED.test(e.result ?? '')) }
  // A join or resume adds a session to an existing review.
  const joinsRun = (e: LogEvent) => e.kind === 'call' && contextOf.test(e.text) && /--join\b/.test(e.text) && !/reviewkit run refused:/.test(e.result ?? '')
  const touchesPr = touches(pr)
  const closesPr = new RegExp(`${CLI}\\s+cleanup\\s+(?:--trim\\s+)?${pr}(?!\\d)`)
  const headlessRun = (e: LogEvent) => (e.kind === 'prompt' ? headlessLaunch(e.text)?.run : undefined)
  const headless = run?.mode === 'headless'
  // A launch names its run's creation time (#91): another state database's run with the
  // same id in the same workspace, such as an earlier failed attempt, has its own.
  const launchesHeadless = (e: LogEvent) => {
    const launch = e.kind === 'prompt' ? headlessLaunch(e.text) : undefined
    return !!launch && launch.run === run?.id && (!launch.created || !startedBy || launch.created === startedBy)
  }
  const startsRun = (e: LogEvent) => {
    if (headless) return launchesHeadless(e)
    if (e.kind !== 'call' || !isContext.test(e.text, e) || (startedBy !== undefined && e.ts > startedBy)) return false
    if (!run) return true
    const loggedRun = new RegExp(`→ run (${RUN_ID}), workspace`).exec(e.result ?? '')?.[1]
    return loggedRun ? loggedRun === run.id : !run.config
  }
  let start = ''
  for (const s of streams)
    for (const e of s.events) {
      // A headless launch comes after its run record: an earlier one is
      // another attempt that reused the workspace with its own record.
      if (headless && startedBy !== undefined && e.ts < startedBy) continue
      if (startsRun(e) && (!start || (headless ? e.ts < start : e.ts > start))) start = e.ts
    }
  if (!start) return null

  // Attribute the launch, successful resumes, and finish sessions. Their subagents come along. Merely naming the PR, like a
  // later `reviewkit usage N`, doesn't make a session part of the review.
  // Each one joins at that event: what it did earlier, like a cost lookup
  // before a `--finish` in the same chat, isn't part of the review.
  const isFinish = finishOf(pr)
  const finishRun = new RegExp(`${CLI}\\s+stage\\s+begin\\s+(${pr}-\\d+)\\s+finish\\b|${CLI}\\s+check(?:-|\\s+)report\\s+(${pr}-\\d+)(?!\\d)[^"\\n]*--final`)
  const resumeRun = new RegExp(`${CLI}\\s+run\\s+resume\\s+(${pr}-\\d+)(?!\\d)`)
  const isLaunch = (event: LogEvent) => headless ? launchesHeadless(event) : event.ts === start && startsRun(event)
  let newerStart: string | undefined
  if (run) {
    for (const { events } of streams) {
      for (const e of events) {
        if (e.ts > (startedBy ?? start) && (newerStart === undefined || e.ts < newerStart) &&
            e.kind === 'call' && isContext.test(e.text, e)) newerStart = e.ts
      }
    }
  }
  const joinsLegacy = (e: LogEvent) =>
    e.kind === 'prompt' ? isFinish.prompt.test(e.text) : e.kind === 'call' && (joinsRun(e) || isFinish.call.test(e.text))
  const joinsRecordedRun = (record: NonNullable<typeof run>, e: LogEvent, allowLegacy: boolean) => {
    if (e.kind === 'call') {
      if (joinsRun(e)) return !!e.result?.includes(`joined run ${record.id},`)
      const resumed = resumeRun.exec(e.text)
      if (resumed) return resumed[1] === record.id && !!e.result?.includes(`run ${record.id}: resumed`)
      const explicit = finishRun.exec(e.text)
      if (explicit) return (explicit[1] ?? explicit[2]) === record.id && !e.result?.includes('reviewkit stage refused:')
      const claimed = claimedStage(e.text, pr, e.result)
      if (claimed?.stage === 'finish') return claimed.run === record.id
    }
    return allowLegacy && (!newerStart || e.ts < newerStart) && joinsLegacy(e)
  }
  // Match legacy PR-only finish markers within their turn so a prompt cannot
  // also join an older run when the same turn names a different exact run ID.
  const anchors = new Set<LogEvent>()
  for (const { events } of streams) {
    const hasHeadlessLaunch = events.some((event) => headlessRun(event) !== undefined)
    let turn: LogEvent[] = []
    const addAnchors = () => {
      const allowLegacy = !run || (!hasHeadlessLaunch && !turn.some((event) => event.kind === 'call' &&
        (isContext.test(event.text, event) || finishRun.test(event.text) || claimedStage(event.text, pr, event.result)?.stage === 'finish' || resumeRun.test(event.text))))
      for (const event of turn) {
        if (event.ts < start) continue
        if (isLaunch(event) ||
            (run ? joinsRecordedRun(run, event, allowLegacy) : joinsLegacy(event))) anchors.add(event)
      }
    }
    for (const event of events) {
      if (event.kind === 'prompt') {
        addAnchors()
        turn = []
      }
      turn.push(event)
    }
    addAnchors()
  }
  const joined = new Map<string, string>()
  for (const s of streams) {
    const e = s.events.find((event) => anchors.has(event))
    const was = joined.get(s.session)
    if (e && (was === undefined || e.ts < was)) joined.set(s.session, e.ts)
  }

  const slices: ReviewSlice[] = []
  for (const s of streams) {
    const since = joined.get(s.session)
    if (since === undefined) continue
    // From the event that joined it, or (a subagent) its first touch of the PR after that.
    const anchor = s.events.findIndex((e) => e.ts >= since && (anchors.has(e) || (e.kind === 'call' && touchesPr.test(e.text))))
    if (anchor < 0) continue
    let from = 0
    for (let i = anchor; i >= 0; i--) {
      if (s.events[i].kind === 'prompt') {
        from = i
        break
      }
    }
    let to = s.events.length
    // The close-out trims the workspace and then replies with the report: stop at the next prompt.
    const closed = s.events.findIndex((e, i) => i >= anchor && e.kind === 'call' && closesPr.test(e.text))
    if (closed >= 0) {
      const next = s.events.findIndex((e, i) => i > closed && e.kind === 'prompt')
      if (next >= 0) to = next
    }
    // A review of another PR, or a newer run of this PR, in the same session ends this one, from the prompt that asked for it.
    const other = s.events.findIndex((e, i) => {
      if (i <= anchor || i >= to) return false
      const launched = headlessRun(e)
      if (launched && run && launched !== run.id) return true
      if (e.kind !== 'call' || NOTHING_NEW.test(e.result ?? '')) return false
      const m = e.text.match(otherContext)
      if (m === null && !(ANY_START.test(e.text) && startedIn(e))) return false
      // Another target's review, or a newer run of this one (only possible when measuring an older run).
      const started = startedIn(e) ?? m?.[1] ?? m?.[2]
      return started !== String(pr) || (isContext.test(e.text, e) && e.ts > start)
    })
    if (other >= 0) {
      to = other
      for (let i = other; i > anchor; i--) {
        if (s.events[i].kind === 'prompt') {
          to = i
          break
        }
      }
    }
    const launch = s.events.find(isLaunch)
    const stage = launch?.kind === 'prompt' ? headlessLaunch(launch.text)?.stage : undefined
    slices.push({ stream: s, events: s.events.slice(from, to), main: launch !== undefined, ...(stage ? { stage } : {}) })
  }
  return { start, slices }
}

/** Add up the logs that joined this review (`reviewSlices`), per stage and model. */
export function summarize(streams: LogStream[], pr: Stem, startedBy?: string, run?: Pick<Run, 'id' | 'mode' | 'config'>): UsageSummary | null {
  const guardians = streams.filter((s) => s.guardian)
  const review = reviewSlices(streams.filter((s) => !s.guardian), pr, startedBy, run)
  if (!review) return null
  const { start } = review
  const rows = new Map<string, UsageRow>()
  const sessions: UsageSummary['sessions'] = { claude: 0, codex: 0 }
  const count = (agent: LogStream['tool'], stage: Stage, e: Extract<LogEvent, { kind: 'usage' }>, role = e.role) => {
    const key = `${agent}\u0000${role ?? ''}\u0000${stage}\u0000${e.model}`
    let r = rows.get(key)
    if (!r) rows.set(key, (r = { stage, agent, ...(role ? { role } : {}), model: e.model, calls: 0, tokens: noTokens() }))
    r.calls++
    addTokens(r.tokens, e.tokens)
  }
  /** Each slice's stage over time, for the guardian: [time, stage] from each move. */
  const timelines = new Map<ReviewSlice, [string, Stage][]>()

  for (const slice of review.slices) {
    const { stream: s, events, main } = slice
    // A stage session is its stage from its prompt on; the one session of a whole review starts in setup.
    const first: Stage | null = slice.stage ?? (main ? 'setup' : null)
    const timeline: [string, Stage][] = first && events.length ? [[events[0].ts, first]] : []
    timelines.set(slice, timeline)
    let stage = first as Stage | null // widened: `move` changes it
    let rank = stage === null ? -1 : RANK[stage]
    const before: Extract<LogEvent, { kind: 'usage' }>[] = []
    let used = false
    // Runs that only mark nearby or report predate explicit stage tracking.
    const explicitTracking = events.some((event) => {
      if (event.kind !== 'call') return false
      const marker = explicitStage(event.text, pr, event.result)
      return marker !== undefined && marker !== 'nearby' && marker !== 'report'
    })
    const move = (event: Extract<LogEvent, { kind: 'call' }>) => {
      const explicit = explicitStage(event.text, pr, event.result)
      if (explicit && event.result?.includes('reviewkit stage refused:')) return
      const next = explicitTracking ? explicit : stageMarker(event.text, pr)
      // An explicit begin or claim is the stage from then on, in any order: inline
      // explain runs before plan at Standard, and a coordinator claims a subagent
      // stage before the inline one it works on next. Inline nearby may follow audit
      // or execute. Older logs' markers only move forward.
      const lateNearby = explicit === 'nearby' && rank < RANK.report
      if (next && (RANK[next] > rank || lateNearby || (explicitTracking && next !== stage))) {
        if (stage === null) before.splice(0).forEach((u) => count(s.tool, next, u))
        stage = next
        rank = Math.max(rank, RANK[next])
        timeline.push([event.ts, next])
      }
    }
    // A reply that opens a stage's instructions is that stage's work: apply its
    // calls before counting it (a streamed reply logs its usage before its calls).
    const callsOf = new Map<string, Extract<LogEvent, { kind: 'call' }>[]>()
    for (const e of events) if (e.kind === 'call' && e.msg) callsOf.set(e.msg, [...(callsOf.get(e.msg) ?? []), e])
    const applied = new Set<LogEvent>()
    for (const e of events) {
      if (e.kind === 'call') {
        if (!applied.has(e)) move(e)
      } else if (e.kind === 'prompt') {
        if (stage === 'handoff') { // the reviewer is back from the checklist
          stage = 'finish'
          rank = RANK.finish
          timeline.push([e.ts, 'finish'])
        }
      } else {
        for (const c of (e.msg && callsOf.get(e.msg)) || []) {
          if (applied.has(c)) continue
          applied.add(c)
          move(c)
        }
        used = true
        if (stage === null) before.push(e)
        else count(s.tool, stage, e)
      }
    }
    before.forEach((u) => count(s.tool, 'other', u))
    if (used) sessions[s.tool]++
  }

  // The guardian's calls, each under the stage of the review session it served then.
  for (const g of guardians) {
    let served = false
    for (const e of g.events) {
      if (e.kind !== 'usage') continue
      const owner = guardianOwner(g, e.ts, review.slices)
      if (!owner) continue
      const timeline = timelines.get(owner) ?? []
      const at = lastOf(timeline, ([ts]) => ts <= e.ts) ?? timeline[0]
      count('codex', at?.[1] ?? 'other', e, 'guardian')
      served = true
    }
    if (served) sessions.guardian = (sessions.guardian ?? 0) + 1
  }

  const list = [...rows.values()].sort((a, b) => RANK[a.stage] - RANK[b.stage] || (a.role ?? '').localeCompare(b.role ?? '') ||
    a.model.localeCompare(b.model) || a.agent.localeCompare(b.agent))
  const total = { calls: 0, tokens: noTokens() }
  for (const r of list) {
    total.calls += r.calls
    addTokens(total.tokens, r.tokens)
  }
  return { pr, start, sessions, rows: list, total }
}

function lastOf<T>(list: T[], keep: (item: T) => boolean): T | undefined {
  for (let i = list.length - 1; i >= 0; i--) if (keep(list[i])) return list[i]
  return undefined
}

/** How long after a review log's last event a guardian call may still be its approval. */
const GUARDIAN_GRACE_MS = 2 * 60 * 1000

/**
 * The review session a guardian call at `ts` served, if any. A guardian that
 * names a parent thread serves only that conversation. Otherwise it serves a
 * Codex review log in the same working directory whose part of the review
 * spans `ts` (up to a short grace after its last event, since an approval
 * comes before the command's output): the one whose latest event before `ts`
 * is newest, which is the one waiting on that approval.
 */
export function guardianOwner(guardian: LogStream, ts: string, slices: ReviewSlice[]): ReviewSlice | undefined {
  const at = Date.parse(ts)
  const parent = guardian.guardian?.parent
  let best: { slice: ReviewSlice; last: string } | undefined
  for (const slice of slices) {
    const { stream, events } = slice
    if (stream.tool !== 'codex' || !events.length) continue
    if (parent ? stream.thread !== parent && stream.session !== parent
      : guardian.cwd && stream.cwd && guardian.cwd !== stream.cwd) continue
    const first = events[0].ts
    const end = Date.parse(events.at(-1)!.ts)
    if (ts < first || !(at <= end + GUARDIAN_GRACE_MS)) continue
    const last = lastOf(events, (e) => e.ts <= ts)?.ts ?? first
    if (!best || last > best.last || (last === best.last && slice.main && !best.slice.main)) best = { slice, last }
  }
  return best?.slice
}

export function formatTokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`
  return String(n)
}

const pct = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : '0%')

/** Input per stage, all models together, largest first. */
function byStage(s: UsageSummary): [Stage, number][] {
  const m = new Map<Stage, number>()
  for (const r of s.rows) m.set(r.stage, (m.get(r.stage) ?? 0) + inputOf(r.tokens))
  return [...m.entries()].sort((a, b) => b[1] - a[1])
}

/** What a review is compared with: its own level and diff size, and past reviews in this checkout. */
export interface Comparison {
  level: StoredLevel
  diffBytes: number
  history: UsageSample[]
  /** What `run start` estimated: the stored record, or the older total-only estimate from meta.json. */
  estimate?: InputEstimate | ReviewEstimate
}

/** How the review compares, and what made it big: the words the footer and the table lead with. */
export function explainUsage(s: UsageSummary, c?: Comparison): string[] {
  const all = inputOf(s.total.tokens)
  if (!c) return [`~${formatTokens(all)} tokens read`]
  if (c.estimate) {
    const { inputTokens, samples } = c.estimate
    const basis = samples === 0 ? 'provisional, no prior reviews' : samples === 1 ? 'provisional, 1 prior review' : `${samples} prior reviews`
    return [`~${formatTokens(all)} tokens read vs ~${formatTokens(inputTokens)} estimated (${basis})`]
  }
  const usual = compareToUsual(all, c.level, c.history)
  const level = levelName(c.level)
  const size = sizeNote(c.diffBytes, c.history)
  return [
    usual ? `${usual.text} (~${formatTokens(all)} tokens read)` : `first ${level} review measured here, so it sets the baseline (~${formatTokens(all)} tokens read)`,
    ...(size ? [`${size}, so it took more tokens`] : []),
  ]
}

/** One line for the report's footer: how it compares, why, and where the tokens went. */
export function formatLine(s: UsageSummary, c?: Comparison): string {
  const all = inputOf(s.total.tokens)
  const stages = byStage(s)
    .slice(0, 3)
    .map(([stage, n]) => `${stage} ${pct(n, all)}`)
    .join(', ')
  const { calls, tokens } = s.total
  return `Usage: ${[...explainUsage(s, c), `heaviest: ${stages}`, `${calls} calls, ${formatTokens(tokens.input)} uncached input, ${pct(tokens.cacheRead, all)} cache reads, ${formatTokens(tokens.output)} output`].join(' · ')}. ${TOKEN_NOTE}`
}

export function formatTable(s: UsageSummary, c?: Comparison): string {
  const head = ['stage', 'agent', 'model', 'calls', 'input', 'uncached', 'cache write', 'cache read', 'output']
  const row = (stage: string, agent: string, model: string, calls: number, t: Tokens) => [
    stage,
    agent,
    model,
    String(calls),
    formatTokens(inputOf(t)),
    formatTokens(t.input),
    formatTokens(t.cacheWrite),
    formatTokens(t.cacheRead),
    formatTokens(t.output),
  ]
  const body = s.rows.map((r) => row(r.stage, r.role ? `${r.agent} ${r.role}` : r.agent, r.model, r.calls, r.tokens))
  const total = row('total', '', '', s.total.calls, s.total.tokens)
  const all = [head, ...body, total]
  const width = head.map((_, i) => Math.max(...all.map((r) => r[i].length)))
  const fmt = (r: string[]) => r.map((c, i) => (i >= 3 ? c.padStart(width[i]) : c.padEnd(width[i]))).join('  ').trimEnd()
  const guardians = s.sessions.guardian ?? 0
  const who = [s.sessions.claude && `${s.sessions.claude} Claude Code`, s.sessions.codex && `${s.sessions.codex} Codex`,
    guardians && `${guardians} Codex guardian`].filter(Boolean).join(', ')
  const ofRole = (role: string) => s.rows.filter((r) => r.role === role)
    .reduce((t, r) => { addTokens(t.tokens, r.tokens); t.calls += r.calls; return t }, { calls: 0, tokens: noTokens() })
  const share = (label: string, role: string) => {
    const used = ofRole(role)
    return used.calls ? [`${label}: ${used.calls} calls, ${formatTokens(inputOf(used.tokens))} input, ` +
      `${formatTokens(used.tokens.output)} output, ${pct(inputOf(used.tokens), inputOf(s.total.tokens))} of input; included in the total.`] : []
  }
  return [
    `${typeof s.pr === 'number' ? `PR #${s.pr}` : describeTarget(s.pr)} review since ${s.start} (${who} session log${s.sessions.claude + s.sessions.codex + guardians === 1 ? '' : 's'})`,
    '',
    fmt(head),
    ...body.map(fmt),
    fmt(total),
    '',
    `${explainUsage(s, c).join('; ')}.`.replace(/^./, (x) => x.toUpperCase()),
    ...share('Codex guardian (command approvals)', 'guardian'),
    ...share('Claude advisor (server tool)', 'advisor'),
    ...(c?.estimate && 'schema' in c.estimate ? estimateAgainstActual(c.estimate, s) : []),
    `input = everything the model read, cached re-reads included. ${TOKEN_NOTE} Stages are approximate: explicit markers indicate stage transitions in new reviews.`,
  ].join('\n')
}

const versus = (estimated: number, actual: number) => `~${formatTokens(estimated)} estimated, ${formatTokens(actual)} used`

/** The estimate `run start` stored, against what the run used: total, token categories, stages and the money estimate. */
export function estimateAgainstActual(estimate: ReviewEstimate, s: UsageSummary): string[] {
  const actual = inputOf(s.total.tokens)
  const basis = estimate.basis === 'stages' ? `from per-stage history, fewest samples ${estimate.samples}`
    : estimate.basis === 'fallback' ? `whole-review fallback: no history for ${estimate.missingStages.join(', ')}`
    : 'whole-review model: no per-stage history'
  const ratio = estimate.inputTokens ? ` (${(actual / estimate.inputTokens).toPrecision(2)}× the estimate)` : ''
  const lines = [`Estimate at run start (${basis}): input ${versus(estimate.inputTokens, actual)}${ratio}`]
  const t = s.total.tokens
  if (estimate.tokens) {
    const e = estimate.tokens
    lines.push(`  uncached ${versus(e.input, t.input)}; cache writes ${versus(e.cacheWrite, t.cacheWrite)}; ` +
      `cache reads ${versus(e.cacheRead, t.cacheRead)}; output ${versus(e.output, t.output)}`)
  }
  const used = new Map<Stage, number>()
  for (const row of s.rows) used.set(row.stage, (used.get(row.stage) ?? 0) + inputOf(row.tokens))
  const stages = [...new Set([...estimate.stages.map(({ stage }) => stage), ...used.keys()])]
    .sort((a, b) => STAGES.indexOf(a) - STAGES.indexOf(b))
  lines.push(`  By stage: ${stages.map((stage) => {
    const planned = estimate.stages.find((row) => row.stage === stage)
    const spent = formatTokens(used.get(stage) ?? 0)
    return !planned ? `${stage} not estimated, ${spent} used`
      : planned.tokens ? `${stage} ${versus(inputOf(planned.tokens), used.get(stage) ?? 0)}` : `${stage} no history, ${spent} used`
  }).join('; ')}`)
  if (estimate.cost) {
    const { amount, currency, source, asOf, unavailable } = estimate.cost
    lines.push(amount === null ? `  API-equivalent estimate at run start: unavailable (${unavailable}).`
      : `  API-equivalent estimate at run start: ~${formatAmount(amount)} ${currency} at rates from ${source} (${asOf}). Not a subscription charge.`)
  }
  return lines
}

// ---- finding the logs ----

function walk(dir: string, keep: (path: string) => boolean, since: number, out: string[] = []): string[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of names) {
    const p = join(dir, name)
    let st
    try {
      st = statSync(p)
    } catch {
      continue
    }
    if (st.isDirectory()) walk(p, keep, since, out)
    else if (keep(p) && st.mtimeMs >= since) out.push(p)
  }
  return out
}

/** Claude Code names a project's log folder after its path, every other character turned into `-`. */
export const claudeProjectDir = (repoRoot: string) => repoRoot.replace(/[^a-zA-Z0-9]/g, '-')

/** The repository itself, or a folder inside it. */
const inRepo = (cwd: unknown, repoRoot: string) => typeof cwd === 'string' && (cwd === repoRoot || cwd.startsWith(`${repoRoot}/`))

/** The working directory a Claude Code log records first (every entry carries one), or `null`. */
export function claudeLogCwd(text: string): string | null {
  const m = text.match(/"cwd":("(?:[^"\\]|\\.)*")/)
  if (!m) return null
  try {
    return JSON.parse(m[1])
  } catch {
    return null
  }
}

/**
 * The start of a file, read in chunks that double from `first` bytes until
 * `enough` says the text so far answers the question, or the file ends. Which
 * repository a log belongs to is written near its start, and a long session's
 * log runs to many megabytes.
 */
export function readHead(path: string, enough: (text: string) => boolean, first = 64 * 1024): string {
  const fd = openSync(path, 'r')
  try {
    let read = Buffer.alloc(0)
    for (let size = first; ; size *= 2) {
      const chunk = Buffer.alloc(size)
      const n = readSync(fd, chunk, 0, size, read.length)
      read = Buffer.concat([read, chunk.subarray(0, n)])
      const text = read.toString('utf8')
      if (n < size || enough(text)) return text
    }
  } finally {
    closeSync(fd)
  }
}

export function findLogs(repoRoot: string, since: number, env: NodeJS.ProcessEnv = process.env): { claude: string[]; codex: string[] } {
  const claudeRoot = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
  const prefix = claudeProjectDir(repoRoot)
  const candidates: string[] = []
  if (existsSync(claudeRoot)) {
    for (const name of readdirSync(claudeRoot)) {
      // the repo's own folder, and sessions started in a subfolder of it
      if (name === prefix || name.startsWith(`${prefix}-`)) walk(join(claudeRoot, name), (p) => p.endsWith('.jsonl'), since, candidates)
    }
  }
  // The folder name only narrows it down: a sibling checkout (`/work/repo-next`
  // next to `/work/repo`) encodes to the same prefix. The logged cwd decides.
  const claude = candidates.filter((p) => inRepo(claudeLogCwd(readHead(p, (text) => claudeLogCwd(text) !== null)), repoRoot))
  const codexRoot = join(env.CODEX_HOME || join(homedir(), '.codex'), 'sessions')
  const codex = walk(codexRoot, (p) => /rollout-.*\.jsonl$/.test(p), since, []).filter((p) => {
    // only sessions run in this repository
    const first = readHead(p, (text) => text.includes('\n')).split('\n', 1)[0]
    try {
      return inRepo(JSON.parse(first)?.payload?.cwd, repoRoot)
    } catch {
      return false
    }
  })
  return { claude, codex }
}

export function collectUsage(db: Db, run: Run, stages = stagesOf(db, run.key)): UsageCollection {
  let summary: UsageSummary | null
  const collectedAt = new Date().toISOString()
  const finish = stages.find(({ stage }) => stage === 'finish')
  const phase = run.state === 'finished' || finish?.startedAt ? 'closeout' : 'draft'
  try {
    summary = readUsage(run.root, stemOf(run), run)
  } catch (error) {
    if (!(error as NodeJS.ErrnoException).code) throw error
    return { schema: 1, collectedAt, phase, summary: null, gaps: ['Host logs could not be read.'] }
  }
  const gaps: string[] = []
  if (!summary?.rows.length) gaps.push('No attributable host token records were found.')
  else {
    const missing = stages.filter(({ stage, state }) =>
      (state === 'done' || state === 'running') && !summary.rows.some((row) => row.stage === stage))
    if (missing.length) gaps.push(`No usage attributed to ${missing.map(({ stage }) => stage).join(', ')}.`)
    if (summary.rows.some(({ model }) => !knownModel(model))) gaps.push('Some calls have unknown models.')
    if (summary.rows.some(({ stage }) => stage === 'other')) gaps.push('Some calls have no stage attribution.')
    if (summary.sessions.codex && !summary.sessions.guardian) {
      gaps.push('No Codex guardian auto-review log was matched; if commands were approved through it, that usage is absent.')
    }
    if (run.mode === 'interactive' || finish?.startedAt) {
      gaps.push('Collection may omit calls after the closeout snapshot.')
    }
  }
  return { schema: 1, collectedAt, phase, summary: summary?.rows.length ? summary : null, gaps }
}

export function recordCollection(
  db: Db, run: Run, candidate: UsageCollection,
  { diffBytes, trainEstimate = true }: { diffBytes?: number; trainEstimate?: boolean } = {},
): UsageCollection {
  return transaction(db, () => {
    const stored = usageCollectionOf(db, run.key)
    if (preferStored(stored, candidate)) return stored
    saveUsageCollection(db, run.key, candidate)
    const next = candidate.summary
    const bytes = run.config?.diffBytes ?? diffBytes
    if (trainEstimate && next && !run.incremental && bytes !== undefined && isStoredLevel(run.level)) {
      recordUsage(db, run.key, { level: run.level, diffBytes: bytes, inputTokens: inputOf(next.total.tokens) })
    }
    return candidate
  })
}

/**
 * A later collection with pruned logs must not replace measured data. It is
 * compared by agent, role and model, whatever the stage: a fixed parser may
 * move tokens between stages (as reading claims past the start of Codex's
 * output did), and that correction should be recorded. Pruned logs lower a
 * total instead.
 */
export function preferStored(stored: UsageCollection | undefined, live: UsageCollection): stored is UsageCollection {
  const old = stored?.summary
  const next = live.summary
  if (!old) return false
  if (!next || next.start !== old.start || next.sessions.claude < old.sessions.claude || next.sessions.codex < old.sessions.codex) return true
  const totals = (rows: UsageRow[]) => {
    const out = new Map<string, { calls: number; tokens: Tokens }>()
    for (const row of rows) {
      const key = [row.agent, row.role ?? '', row.model].join('\u0000')
      const total = out.get(key) ?? { calls: 0, tokens: noTokens() }
      total.calls += row.calls
      addTokens(total.tokens, row.tokens)
      out.set(key, total)
    }
    return out
  }
  const now = totals(next.rows)
  return [...totals(old.rows)].some(([key, was]) => {
    const current = now.get(key)
    return !current || current.calls < was.calls ||
      Object.entries(was.tokens).some(([name, count]) => current.tokens[name as keyof Tokens] < count)
  })
}

/** This repository's Claude Code and Codex logs, parsed: those written since a day before the run, else in the last 30 days. */
export function readStreams(root: string, run?: Pick<Run, 'createdAt'>): LogStream[] {
  const day = 24 * 60 * 60 * 1000
  const logs = findLogs(root, run ? Date.parse(run.createdAt) - day : Date.now() - 30 * day)
  return [
    ...logs.claude.flatMap((p) => parseClaudeLog(readFileSync(p, 'utf8'), p)),
    ...logs.codex.map((p) => parseCodexLog(readFileSync(p, 'utf8'), p)),
  ]
}

function readUsage(root: string, pr: Stem, run?: Run): UsageSummary | null {
  return summarize(readStreams(root, run), pr, run?.createdAt, run)
}

/** The command, run by cli.ts with its arguments already parsed. */
export function main({ positionals, values }: Args): void {
  const target = positionals[0]
  if (positionals.length !== 1 || !(/^[1-9]\d*$/.test(target) || isTargetKey(target) || parseRunId(target))) {
    usageError('usage: reviewkit status <run|pr|target> --verbose [--line | --json] [--record]')
  }
  const root = repoRoot()
  const { db, repo } = openRepoDb(root)
  const key = parseRunId(target)?.target ?? (isTargetKey(target) ? target : prKey(Number(target)))
  const number = targetNumber(db, repo, key)
  const pr: Stem = prOf(key) ?? key
  // A PR number or target key means its newest run. Without a recorded run, the logs alone still answer.
  const run: Run | undefined = parseRunId(target) ? getRun(db, repo, target) : number === undefined ? undefined : runsOf(db, repo, number)[0]
  if (parseRunId(target) && !run) {
    console.error(`reviewkit status: no run ${target} in this repository`)
    process.exit(1)
  }
  // meta.json is gone after the trim; the recorded sample still has the run's level and size.
  const workspace = run
    ? readJson<{ depth?: { level: StoredLevel }; diffBytes?: number; incremental?: boolean; estimate?: InputEstimate }>(join(run.root, run.workspace, 'meta.json'))
    : undefined
  const live = run ? collectUsage(db, run) : undefined
  const stored = run ? usageCollectionOf(db, run.key) : undefined
  const collection = run && live && values.record ? recordCollection(db, run, live, { diffBytes: workspace?.diffBytes })
    : live && preferStored(stored, live) ? stored : live
  const summary = run ? collection?.summary : readUsage(root, pr)
  const fromRecord = collection !== undefined && collection !== live
  const estimate = run ? runEstimateOf(db, run.key) : undefined
  if (values.json && collection) {
    console.log(JSON.stringify({
      ...summary, collection: { collectedAt: collection.collectedAt, available: !!summary, fromRecord, gaps: collection.gaps },
      ...(estimate && { estimate }),
    }, null, 2))
    if (!summary) process.exitCode = 1
    return
  }
  if (!summary?.rows.length) {
    console.error(`reviewkit status: usage unavailable for ${run?.id ?? describeTarget(key)}. ${collection?.gaps.join(' ') ?? 'No attributable host token records were found.'}`)
    process.exitCode = 1
    db.close()
    return
  }
  const own = run ? usageOf(db, run.key) : undefined
  const level = workspace?.depth?.level ?? own?.level
  const diffBytes = run?.config?.diffBytes ?? workspace?.diffBytes ?? own?.diffBytes
  const comparison = level && diffBytes !== undefined ? { level, diffBytes, history: usageHistory(db, repo, number), estimate: estimate ?? workspace?.estimate } : undefined
  if (values.json) console.log(JSON.stringify(summary, null, 2))
  else if (values.line) console.log(formatLine(summary, comparison) + (fromRecord ? ` From the record of ${collection.collectedAt}.` : ''))
  else {
    console.log(formatTable(summary, comparison))
    if (fromRecord) console.log(`From the record of ${collection.collectedAt}; live logs were missing or incomplete.`)
    collection?.gaps.forEach((gap) => console.log(gap))
  }
}

