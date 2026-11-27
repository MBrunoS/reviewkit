/**
 * The agents' own session logs: finding this repository's, reading them, and
 * parsing them into streams of prompts, tool calls and token counts. Which of
 * those belong to a review is attribution.ts's job.
 *
 *   - Claude Code: `$CLAUDE_CONFIG_DIR/projects/<repo path>/**.jsonl`
 *     (else `~/.claude`), subagents included.
 *   - Codex: `$CODEX_HOME/sessions/**\/rollout-*.jsonl` (else `~/.codex`).
 *
 * Each log is streamed line by line and its parser's state cached per file
 * (log-cache.ts): a measurement parses only the bytes appended since the last.
 * The parsers keep what attribution needs, and their state is plain JSON:
 * events in order, and the maps that later lines update (a streamed reply's
 * usage by message id, calls by tool-use or call id, running shells) as
 * indexes into them.
 *
 * **Claude server tools.** A reply's top-level usage counts only its own
 * iterations. A server tool's model call inside it, such as the advisor's
 * (`usage.iterations[]` of type `advisor_message`), counts as its own call with
 * role `advisor` and the iteration's model, under the reply's stage.
 */
import { NON_PR_KEY } from './target'
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { STAGES as RUN_STAGES } from './runs'
import type { Run } from './run-records'
import { logCacheDir, parserCode, pruneLogCache, readLog, type LineParser, type LogCache, type LogFormat } from './log-cache'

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

// ---- reading the hosts' JSON ----
//
// The logs are parsed from JSON into `unknown` and read through the accessors
// below, never cast. A line counts as unrecognised (`unrecognised`, reported by
// usage.ts as a collection gap) when it is a complete line that isn't JSON, or
// JSON whose shape no accessor accepts: not an object with a string `type`, a
// Claude reply or prompt without its message, a Codex line without its
// payload, or token counts with no count in them. Line types the parsers don't
// read (Claude's `summary` or `file-history-snapshot`, Codex's reasoning and
// agent messages) are recognised and ignored. A file's last line, until its
// newline is written, may still be being written: it doesn't count while it
// isn't JSON. So a change in a host's log format shows up as a gap, not as
// silent zeros.

type Json = Record<string, unknown>
const isObject = (x: unknown): x is Json => typeof x === 'object' && x !== null
/** A property of an object, else `undefined` (as `?.` reads it). */
const prop = (x: unknown, key: string): unknown => (isObject(x) ? x[key] : undefined)
const at = (x: unknown, ...keys: string[]): unknown => keys.reduce(prop, x)
const str = (x: unknown): string | undefined => (typeof x === 'string' ? x : undefined)
/** An id used to match lines: a string, or a number as one. */
const idOf = (x: unknown): string | undefined => (typeof x === 'string' ? x : typeof x === 'number' ? String(x) : undefined)
const isArray = (x: unknown): x is unknown[] => Array.isArray(x)
const list = (x: unknown): unknown[] => (isArray(x) ? x : [])
/** Token counts with at least one of the counts a host always writes. */
const hasCounts = (x: unknown, ...keys: string[]) => isObject(x) && keys.some((key) => typeof x[key] === 'number')

type Usage = Extract<LogEvent, { kind: 'usage' }>
type Call = Extract<LogEvent, { kind: 'call' }>

/** One line of a log, parsed, else `undefined`; `onBad` counts a complete line that isn't JSON. */
function jsonLine(line: string, partial: boolean | undefined, onBad: () => void): unknown {
  if (!line.trim()) return undefined
  try {
    return JSON.parse(line)
  } catch {
    // the line still being written isn't a format change
    if (!partial) onBad()
    return undefined
  }
}

/** A Claude Code log entry: the fields the parser reads, typed. */
interface ClaudeEntry {
  type: string
  ts: string
  isMeta: boolean
  isSidechain: boolean
  agentId: unknown
  cwd?: string
  /** The message, for a prompt, a tool result or a reply. */
  message?: Json
  /** The reply's message id, else its request or entry id: what its streamed lines share. */
  key?: string
}

function claudeEntry(d: Json): ClaudeEntry | null {
  if (typeof d.type !== 'string') return null
  const message = isObject(d.message) ? d.message : undefined
  if ((d.type === 'user' || d.type === 'assistant') && !message) return null
  return {
    type: d.type, ts: str(d.timestamp) ?? '', isMeta: !!d.isMeta, isSidechain: !!d.isSidechain, agentId: d.agentId,
    ...(typeof d.cwd === 'string' ? { cwd: d.cwd } : {}),
    ...(message ? { message } : {}),
    ...(message && idOf(message.id ?? d.requestId ?? d.uuid) !== undefined ? { key: idOf(message.id ?? d.requestId ?? d.uuid) } : {}),
  }
}

/** A real prompt from a person (or a coordinator's spawn prompt), not a tool result or injected text: its text, else `null`. */
function claudePrompt(d: ClaudeEntry): string | null {
  if (d.type !== 'user' || d.isMeta) return null
  const c = d.message?.content
  if (typeof c === 'string') return c.startsWith('<system-reminder>') ? null : c
  if (!isArray(c) || c.some((b) => prop(b, 'type') === 'tool_result')) return null
  const texts = c.flatMap((b) => {
    const text = prop(b, 'type') === 'text' ? str(prop(b, 'text')) : undefined
    return text !== undefined && !text.startsWith('<system-reminder>') ? [text] : []
  })
  return texts.length ? texts.join('\n') : null
}

function claudeTokens(u: unknown): Tokens {
  return {
    input: num(prop(u, 'input_tokens')),
    cacheWrite: num(prop(u, 'cache_creation_input_tokens')),
    cacheRead: num(prop(u, 'cache_read_input_tokens')),
    output: num(prop(u, 'output_tokens')),
  }
}

/** Where an event sits in a saved state: its stream (Claude) and index. */
type Place = [number, number]

/** A Claude call as saved: its text is rebuilt from its input. */
const withoutText = ({ text: _text, ...call }: Call): Omit<Call, 'text'> => call

interface ClaudeState {
  streams: { id: string; subagent?: true; events: (LogEvent | Omit<Call, 'text'>)[] }[]
  /** Usage events by the id their later lines update, and calls by tool-use id. */
  usage: [string, ...Place][]
  calls: [string, ...Place][]
  sessionId?: string
  unrecognised: number
}

/**
 * One Claude Code log, parsed a line at a time (`parseClaudeLog` for a whole
 * text, logs.ts `readStreams` for a file through the cache). Subagent entries
 * logged inline (`isSidechain`) become their own stream. A streamed reply is
 * logged as several lines that share a message id and repeat its usage: it's
 * counted once, with the last usage seen. A tool's result fills in its call.
 */
export class ClaudeLog implements LineParser {
  private streams = new Map<string, { id: string; subagent?: true; events: LogEvent[] }>()
  private usageById = new Map<string, Usage>()
  private callById = new Map<string, Call>()
  /** The first sessionId logged: every stream of the file is that conversation's. */
  private sessionId: string | undefined
  unrecognised = 0

  constructor(readonly id: string) {}

  text(line: string, partial?: boolean): void {
    const d = jsonLine(line, partial, () => this.unrecognised++)
    if (d !== undefined) this.entry(d)
  }

  entry(raw: unknown): void {
    if (!isObject(raw)) {
      this.unrecognised++
      return
    }
    if (this.sessionId === undefined && typeof raw.sessionId === 'string') this.sessionId = raw.sessionId
    const d = claudeEntry(raw)
    if (!d) {
      this.unrecognised++
      return
    }
    const { ts } = d
    // A reply whose usage has none of the counts: still parsed, as zeros, but reported.
    if (d.type === 'assistant' && d.message?.usage && !hasCounts(d.message.usage, 'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens')) {
      this.unrecognised++
    }
    if (d.type === 'user') {
      for (const b of list(d.message?.content)) {
        const use = prop(b, 'type') === 'tool_result' ? str(prop(b, 'tool_use_id')) : undefined
        const call = use === undefined ? undefined : this.callById.get(use)
        if (call) call.result = resultText(prop(b, 'content'))
      }
    }
    const said = claudePrompt(d)
    if (said !== null) {
      this.stream(d).events.push({ kind: 'prompt', ts, text: said })
      return
    }
    if (d.type !== 'assistant' || !d.message) return
    const m = d.message
    const { key } = d
    const model = String(m.model ?? 'unknown')
    if (m.usage) {
      const u = m.usage
      const record = (id: string | undefined, ev: Usage) => {
        const seen = id ? this.usageById.get(id) : undefined
        if (seen) seen.tokens = ev.tokens
        else {
          if (id) this.usageById.set(id, ev)
          this.stream(d).events.push(ev)
        }
      }
      record(key, { kind: 'usage', ts, model, tokens: claudeTokens(u), ...(key !== undefined ? { msg: key } : {}) })
      // The top-level usage adds up the reply's own iterations ("message") only. A server
      // tool's model call, such as the advisor's ("advisor_message"), is its own iteration,
      // with its own model, that the top-level counts leave out (#86).
      list(prop(u, 'iterations')).forEach((iteration, i) => {
        const type = prop(iteration, 'type')
        if (typeof type !== 'string' || type === 'message') return
        record(key === undefined ? undefined : `${key}\u0000${i}`, {
          kind: 'usage', ts, model: String(prop(iteration, 'model') ?? m.model ?? 'unknown'), ...(key !== undefined ? { msg: key } : {}),
          role: type.replace(/_message$/, ''), tokens: claudeTokens(iteration),
        })
      })
    }
    for (const b of list(m.content)) {
      if (prop(b, 'type') !== 'tool_use') continue
      const input = prop(b, 'input')
      const call: Call = {
        kind: 'call', ts, text: JSON.stringify(input ?? {}), ...(key !== undefined ? { msg: key } : {}), name: String(prop(b, 'name') ?? ''),
        ...(input !== undefined ? { input } : {}), ...(d.cwd !== undefined ? { cwd: d.cwd } : {}),
      }
      const use = str(prop(b, 'id'))
      if (use !== undefined) this.callById.set(use, call)
      this.stream(d).events.push(call)
    }
  }

  private stream(d: ClaudeEntry) {
    const inSubagentFile = /\/subagents\//.test(this.id)
    const key = d.isSidechain && !inSubagentFile ? `${this.id}#${d.agentId ?? 'sidechain'}` : this.id
    let s = this.streams.get(key)
    if (!s) this.streams.set(key, (s = { id: key, ...(key !== this.id || inSubagentFile ? { subagent: true as const } : {}), events: [] }))
    return s
  }

  /** The conversation the file belongs to: its first sessionId, else, for a subagent's file, its session's file. */
  session(): string {
    return this.sessionId ?? this.id.replace(/\/subagents\/[^/]*$/, '.jsonl')
  }

  /** The file's streams. Subagent entries carry their parent's sessionId; without one, a subagent file (`<session>/subagents/agent-x.jsonl`) belongs to `<session>.jsonl`. */
  output(): LogStream[] {
    const session = this.session()
    return [...this.streams.values()].filter((s) => s.events.length)
      .map(({ id, subagent, events }) => ({ id, tool: 'claude' as const, session, ...(subagent ? { subagent } : {}), events }))
  }

  save(): ClaudeState {
    const streams = [...this.streams.values()]
    const places = new Map<LogEvent, Place>()
    streams.forEach((s, i) => s.events.forEach((e, j) => places.set(e, [i, j])))
    const placed = <E extends LogEvent>(map: Map<string, E>) => [...map].map(([id, e]): [string, ...Place] => [id, ...places.get(e)!])
    // A call's text is its input as JSON (a Write's whole content, twice): saved once, rebuilt on restore.
    const saved = streams.map((s) => ({ ...s, events: s.events.map((e) => (e.kind === 'call' ? withoutText(e) : e)) }))
    return {
      streams: saved, usage: placed(this.usageById), calls: placed(this.callById),
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}), unrecognised: this.unrecognised,
    }
  }

  static restore(id: string, raw: unknown): ClaudeLog {
    const log = new ClaudeLog(id)
    if (!isObject(raw) || !isArray(raw.streams) || !Number.isSafeInteger(raw.unrecognised)) throw new Error('not a Claude log state')
    const streams = raw.streams.map((s) => {
      if (!isObject(s) || typeof s.id !== 'string' || (s.subagent !== undefined && s.subagent !== true)) throw new Error('bad stream')
      const events = list(s.events).map((e) => (isObject(e) && e.kind === 'call' && e.text === undefined ? { ...e, text: JSON.stringify(e.input ?? {}) } : e))
      return { id: s.id, ...(s.subagent ? { subagent: true as const } : {}), events: savedEvents(isArray(s.events) ? events : s.events) }
    })
    for (const s of streams) log.streams.set(s.id, s)
    const find = (entry: unknown, kind: LogEvent['kind']) => {
      if (!isArray(entry) || entry.length !== 3 || typeof entry[0] !== 'string' || typeof entry[1] !== 'number' || typeof entry[2] !== 'number') {
        throw new Error('bad place')
      }
      const e = streams[entry[1]]?.events[entry[2]]
      if (!e || e.kind !== kind) throw new Error('bad place')
      return [entry[0], e] as const
    }
    for (const entry of list(raw.usage)) log.usageById.set(...(find(entry, 'usage') as [string, Usage]))
    for (const entry of list(raw.calls)) log.callById.set(...(find(entry, 'call') as [string, Call]))
    if (raw.sessionId !== undefined && typeof raw.sessionId !== 'string') throw new Error('bad session')
    log.sessionId = raw.sessionId
    log.unrecognised = raw.unrecognised as number
    return log
  }
}

const isTokens = (t: unknown): t is Tokens => isObject(t) && (['input', 'cacheWrite', 'cacheRead', 'output'] as const).every((k) => typeof t[k] === 'number')

/** Events as a state saved them, checked enough that a damaged cache can't give wrong counts. */
function savedEvents(raw: unknown): LogEvent[] {
  if (!isArray(raw)) throw new Error('bad events')
  for (const e of raw) {
    const ok = isObject(e) && typeof e.ts === 'string' && (
      (e.kind === 'prompt' && typeof e.text === 'string') ||
      (e.kind === 'call' && typeof e.text === 'string' && (e.result === undefined || typeof e.result === 'string')) ||
      (e.kind === 'usage' && typeof e.model === 'string' && isTokens(e.tokens)))
    if (!ok) throw new Error('bad event')
  }
  return raw as LogEvent[]
}

/** One Claude Code log's text, whole: its streams, as `readStreams` gives them for the file. */
export function parseClaudeLog(text: string, id: string): LogStream[] {
  const log = new ClaudeLog(id)
  const lines = text.split('\n')
  lines.forEach((line, i) => log.text(line, i === lines.length - 1))
  return log.output()
}

/** A Codex rollout line: its type and payload. */
interface CodexLine { type: string; ts: string; p: Json }

const CODEX_PAYLOADS = new Set(['session_meta', 'turn_context', 'event_msg', 'response_item'])

function codexLine(d: Json): CodexLine | null {
  if (typeof d.type !== 'string') return null
  const payload = d.payload ?? {}
  if (CODEX_PAYLOADS.has(d.type) && !isObject(payload)) return null
  const p = isObject(payload) ? payload : {}
  if ((d.type === 'event_msg' || d.type === 'response_item') && typeof p.type !== 'string') return null
  return { type: d.type, ts: str(d.timestamp) ?? '', p }
}

interface CodexState {
  events: LogEvent[]
  model: string
  last: { input: number; cached: number; output: number }
  session: string
  subagent: boolean
  thread?: string
  cwd?: string
  guardian?: { parent?: string }
  /** Calls by call id, shells still running by session id, and each `write_stdin` call's polled sessions: event indexes. */
  calls: [string, number][]
  shells: [number, number][]
  polls: [number, number[]][]
  unrecognised: number
}

/**
 * One Codex rollout, parsed a line at a time. Token counts are cumulative per
 * session, so each call's usage is the step from the previous count; repeated
 * counts add nothing. Codex's input count includes the cached part.
 */
export class CodexLog implements LineParser {
  private events: LogEvent[] = []
  private model = 'unknown'
  private last = { input: 0, cached: 0, output: 0 }
  private session: string
  private subagent = false
  private thread: string | undefined
  private cwd: string | undefined
  private guardian: LogStream['guardian']
  private callById = new Map<string, Call>()
  private shellSessions = new Map<number, Call>()
  private shellPolls = new Map<LogEvent, number[]>()
  unrecognised = 0

  constructor(readonly id: string) {
    this.session = id
  }

  text(line: string, partial?: boolean): void {
    const d = jsonLine(line, partial, () => this.unrecognised++)
    if (d !== undefined) this.entry(d)
  }

  entry(raw: unknown): void {
    const d = isObject(raw) ? codexLine(raw) : null
    if (!d) {
      this.unrecognised++
      return
    }
    const { ts, p } = d
    const events = this.events
    // Token counts with none of the counts in them: parsed as before (as zeros), but reported.
    if (d.type === 'event_msg' && p.type === 'token_count' && isObject(p.info) && !hasCounts(p.info.total_token_usage, 'input_tokens', 'output_tokens')) {
      this.unrecognised++
    }
    // A subagent's rollout shares its parent's session_id (and names it in parent_thread_id).
    const named = at(p, 'source', 'subagent', 'thread_spawn', 'parent_thread_id') ?? p.session_id ?? p.id
    if (d.type === 'session_meta' && isGuardian(p)) {
      // The guardian keeps its own session: it never joins a review on its own (`guardianOwner` links it).
      this.thread = str(p.id) ?? this.thread
      this.session = this.thread ?? this.session
      this.cwd = str(p.cwd) ?? this.cwd
      const parent = parentThread(p)
      this.guardian = parent ? { parent } : {}
    }
    else if (d.type === 'session_meta' && typeof named === 'string') {
      this.session = named
      this.subagent = !!at(p, 'source', 'subagent')
      this.thread = str(p.id) ?? this.thread
      this.cwd = str(p.cwd) ?? this.cwd
    }
    else if (d.type === 'turn_context' && p.model) {
      this.model = String(p.model)
      this.cwd ??= str(p.cwd)
    }
    else if (d.type === 'event_msg' && p.type === 'user_message') events.push({ kind: 'prompt', ts, text: str(p.message) ?? '' })
    // Newer Codex logs a person's prompt only as a completed UserMessage item.
    else if (d.type === 'event_msg' && p.type === 'item_completed' && at(p, 'item', 'type') === 'UserMessage') {
      events.push({ kind: 'prompt', ts, text: list(at(p, 'item', 'content')).map((c) => str(prop(c, 'text')) ?? '').join('') })
    }
    else if (d.type === 'event_msg' && p.type === 'token_count' && at(p, 'info', 'total_token_usage')) {
      const t = at(p, 'info', 'total_token_usage')
      const now = { input: num(prop(t, 'input_tokens')), cached: num(prop(t, 'cached_input_tokens')), output: num(prop(t, 'output_tokens')) }
      const last = this.last
      const step = {
        input: Math.max(0, now.input - last.input),
        cached: Math.max(0, now.cached - last.cached),
        output: Math.max(0, now.output - last.output),
      }
      this.last = now
      if (!step.input && !step.output) return
      const cacheRead = Math.min(step.cached, step.input)
      events.push({ kind: 'usage', ts, model: this.model, tokens: { input: step.input - cacheRead, cacheWrite: 0, cacheRead, output: step.output } })
    } else if (d.type === 'response_item' && /^(function_call|custom_tool_call|local_shell_call)$/.test(String(p.type))) {
      const raw = p.arguments ?? p.input ?? p.action ?? {}
      const input = codexInput(raw)
      const call: Call = { kind: 'call', ts, text: codexCallText(raw), name: String(p.name ?? p.type), ...(input !== undefined ? { input } : {}) }
      if (/(?:^|\.)write_stdin$/.test(String(p.name ?? '')) || /\btools\.write_stdin\s*\(/.test(call.text)) {
        this.shellPolls.set(call, [...call.text.matchAll(/\bsession_id\\?["']?\s*:\s*(\d+)/g)].map((match) => Number(match[1])))
      }
      if (typeof p.call_id === 'string') this.callById.set(p.call_id, call)
      events.push(call)
    } else if (d.type === 'response_item' && /_call_output$/.test(String(p.type))) {
      const call = typeof p.call_id === 'string' ? this.callById.get(p.call_id) : undefined
      if (call) {
        const shells = codexShellResults(p.output)
        call.result = shells.length ? keptOutput(shells.map(({ output }) => output).join('\n')) : resultText(p.output)
        // exec_command may return before it prints the run ID. Later write_stdin
        // calls carry that output; keep it on the launch event at its original time.
        // One call can batch several commands and polls, so each output goes to its
        // own shell session.
        const polls = this.shellPolls.get(call) ?? []
        shellOwners(call.text, shells, polls).forEach((polled, i) => {
          const shell = shells[i]
          if (polled === undefined) {
            if (shell.sessionId !== undefined && !shell.finished) this.shellSessions.set(shell.sessionId, call)
            return
          }
          const origin = this.shellSessions.get(polled)
          if (origin && origin !== call) origin.result = keptOutput((origin.result ?? '') + '\n' + shell.output)
          if (shell.finished) this.shellSessions.delete(polled)
        })
      }
    }
  }

  output(): LogStream {
    const { id, session, subagent, thread, cwd, guardian, events } = this
    return { id, tool: 'codex', session, ...(subagent ? { subagent } : {}), ...(thread ? { thread } : {}), ...(cwd ? { cwd } : {}),
      ...(guardian ? { guardian } : {}), events }
  }

  save(): CodexState {
    const index = new Map<LogEvent, number>()
    this.events.forEach((e, i) => index.set(e, i))
    return {
      events: this.events, model: this.model, last: this.last, session: this.session, subagent: this.subagent,
      ...(this.thread !== undefined ? { thread: this.thread } : {}), ...(this.cwd !== undefined ? { cwd: this.cwd } : {}),
      ...(this.guardian ? { guardian: this.guardian } : {}),
      calls: [...this.callById].map(([id, e]) => [id, index.get(e)!]),
      shells: [...this.shellSessions].map(([id, e]) => [id, index.get(e)!]),
      polls: [...this.shellPolls].map(([e, ids]) => [index.get(e)!, ids]),
      unrecognised: this.unrecognised,
    }
  }

  static restore(id: string, raw: unknown): CodexLog {
    const log = new CodexLog(id)
    if (!isObject(raw) || typeof raw.model !== 'string' || typeof raw.session !== 'string' || typeof raw.subagent !== 'boolean' ||
      !Number.isSafeInteger(raw.unrecognised)) throw new Error('not a Codex log state')
    const last = raw.last
    if (!isObject(last) || typeof last.input !== 'number' || typeof last.cached !== 'number' || typeof last.output !== 'number') throw new Error('bad counts')
    if ((raw.thread !== undefined && typeof raw.thread !== 'string') || (raw.cwd !== undefined && typeof raw.cwd !== 'string')) throw new Error('bad thread')
    const guardian = raw.guardian
    if (guardian !== undefined && (!isObject(guardian) || (guardian.parent !== undefined && typeof guardian.parent !== 'string'))) throw new Error('bad guardian')
    const events = savedEvents(raw.events)
    const call = (i: unknown): Call => {
      const e = typeof i === 'number' ? events[i] : undefined
      if (!e || e.kind !== 'call') throw new Error('bad place')
      return e
    }
    const pairs = (x: unknown) => list(x).map((pair) => {
      if (!isArray(pair) || pair.length !== 2) throw new Error('bad pair')
      return pair as [unknown, unknown]
    })
    for (const [key, i] of pairs(raw.calls)) {
      if (typeof key !== 'string') throw new Error('bad call id')
      log.callById.set(key, call(i))
    }
    for (const [key, i] of pairs(raw.shells)) {
      if (typeof key !== 'number') throw new Error('bad shell id')
      log.shellSessions.set(key, call(i))
    }
    for (const [i, ids] of pairs(raw.polls)) {
      if (!isArray(ids) || !ids.every((x) => typeof x === 'number')) throw new Error('bad polls')
      log.shellPolls.set(call(i), ids as number[])
    }
    log.events = events
    log.model = raw.model
    log.last = { input: last.input, cached: last.cached, output: last.output }
    log.session = raw.session
    log.subagent = raw.subagent
    log.thread = raw.thread
    log.cwd = raw.cwd
    log.guardian = guardian && (typeof guardian.parent === 'string' ? { parent: guardian.parent } : {})
    log.unrecognised = raw.unrecognised as number
    return log
  }
}

/** One Codex rollout's text, whole. */
export function parseCodexLog(text: string, id: string): LogStream {
  const log = new CodexLog(id)
  const lines = text.split('\n')
  lines.forEach((line, i) => log.text(line, i === lines.length - 1))
  return log.output()
}

/** Codex's command-approval session: `source.subagent.other = "guardian"` (older builds: the `codex-auto-review` originator). */
function isGuardian(p: Json): boolean {
  const sub = at(p, 'source', 'subagent')
  return prop(sub, 'other') === 'guardian' || sub === 'guardian' || p.originator === 'codex-auto-review' || at(p, 'source', 'other') === 'guardian'
}

/** Any thread a session_meta names as its parent or origin, searched a few levels deep. */
function parentThread(p: unknown, depth = 0): string | undefined {
  if (!isObject(p) || depth > 4) return undefined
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
  const blocks = isArray(raw) ? raw : [raw]
  return blocks.flatMap((block) => {
    let value: unknown = typeof block === 'string' ? block : prop(block, 'text') ?? block
    if (typeof value === 'string') {
      // The native exec_command and write_stdin tools print text: a header, then `Output:`.
      const native = /^(?:Chunk ID: .*\n)?Wall time: .*\n(?:Process exited with code (-?\d+)|Process running with session ID (\d+))/.exec(value)
      if (native) {
        const body = value.indexOf('\nOutput:\n')
        return [{ output: body >= 0 ? value.slice(body + 9) : value, ...(native[2] ? { sessionId: Number(native[2]) } : {}), finished: native[1] !== undefined }]
      }
      try { value = JSON.parse(value) } catch { return [] }
    }
    const output = prop(value, 'output')
    if (typeof output !== 'string' || typeof prop(value, 'wall_time_seconds') !== 'number') return []
    const sessionId = prop(value, 'session_id')
    return [{ output, sessionId: typeof sessionId === 'number' ? sessionId : undefined, finished: typeof prop(value, 'exit_code') === 'number' }]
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
  const text = typeof raw === 'string' ? raw
    : isArray(raw) ? raw.map((b) => (typeof b === 'string' ? b : str(prop(b, 'text')) ?? '')).join('\n')
      : JSON.stringify(raw ?? '')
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
  let args: unknown = raw
  if (typeof raw === 'string') {
    try {
      args = JSON.parse(raw)
    } catch {
      return raw
    }
  }
  const command = prop(args, 'command')
  if (isArray(command) && command.every((a) => typeof a === 'string')) return command.join(' ')
  return typeof raw === 'string' ? raw : JSON.stringify(raw)
}

export const RUN_STEM = String.raw`(?:\d+|${NON_PR_KEY})`
export const RUN_ID = String.raw`${RUN_STEM}-\d+`

export const STAGE_NAMES = RUN_STAGES.join('|')

/**
 * A line ReviewKit printed that the matchers read: `work` and `submit`'s JSON
 * reply, `stage spec`'s text form, and `run start`, `run resume` and
 * `stage`'s status lines.
 */
const REPLY_LINE = new RegExp(String.raw`^\s*\{"run":"${RUN_ID}"|^(?:${STAGE_NAMES}): (?:subagent|inline) \(|→ (?:joined )?run ${RUN_ID}, workspace|\brun ${RUN_ID}: resumed|reviewkit stage refused:`)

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
    return String(JSON.parse(m[1]))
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
      return inRepo(at(JSON.parse(first), 'payload', 'cwd'), repoRoot)
    } catch {
      return false
    }
  })
  return { claude, codex }
}

const CLAUDE: LogFormat<ClaudeLog> = { host: 'claude', fresh: (path) => new ClaudeLog(path), restore: ClaudeLog.restore }
const CODEX: LogFormat<CodexLog> = { host: 'codex', fresh: (path) => new CodexLog(path), restore: CodexLog.restore }

export interface LogRead {
  streams: LogStream[]
  /** Lines of the logs read that no accessor recognised: a host log format ReviewKit doesn't know. */
  unrecognised: number
  /**
   * Unrecognised lines that bear on these streams (a review's): in the files
   * they came from, and in files that gave no events but belong to one of
   * their conversations (a subagent's file whose lines all broke). `unlinked`:
   * those in files that gave no events and can't be tied to any.
   */
  unrecognisedFor(streams: Iterable<LogStream>): { linked: number; unlinked: number }
}

/** What a log file gave: its streams, its unrecognised lines, and the conversation it belongs to. */
interface LogFile {
  path: string
  streams: LogStream[]
  unrecognised: number
  /** Claude: its session (sessionId, or the session file its path names). Codex: its session and thread. */
  sessions: string[]
}

/** A Claude log's session file: `<session>.jsonl` for itself and for `<session>/subagents/*`. */
const sessionFile = (path: string) => path.replace(/\/subagents\/[^/]*$/, '.jsonl')

/** What a log cache file must have been written by: this code, and the reply lines it keeps. */
export const logCache = (env: NodeJS.ProcessEnv = process.env): LogCache | null => {
  const code = parserCode(`${REPLY_LINE.source}\u0000${OUTPUT_HEAD}`)
  return code === null ? null : { dir: logCacheDir(env), code }
}

/**
 * This repository's Claude Code and Codex logs, parsed: those written since a
 * day before the run, else in the last 30 days. Each is read through its
 * cache (log-cache.ts), so only what was appended since the last read is parsed.
 */
export function readLogs(root: string, run?: Pick<Run, 'createdAt'>, env: NodeJS.ProcessEnv = process.env): LogRead {
  const day = 24 * 60 * 60 * 1000
  const logs = findLogs(root, run ? Date.parse(run.createdAt) - day : Date.now() - 30 * day, env)
  const cache = logCache(env)
  const files: LogFile[] = [
    ...logs.claude.map((path) => {
      const log = readLog(path, CLAUDE, cache)
      return { path, streams: log.output(), unrecognised: log.unrecognised, sessions: [log.session(), sessionFile(path)] }
    }),
    ...logs.codex.map((path) => {
      const log = readLog(path, CODEX, cache)
      const stream = log.output()
      return { path, streams: [stream], unrecognised: log.unrecognised, sessions: [stream.session, ...(stream.thread ? [stream.thread] : [])] }
    }),
  ]
  if (cache && files.length) pruneLogCache(cache.dir)
  const fileOf = new Map<LogStream, LogFile>()
  for (const file of files) for (const s of file.streams) fileOf.set(s, file)
  return {
    streams: files.flatMap((file) => file.streams),
    unrecognised: files.reduce((n, file) => n + file.unrecognised, 0),
    unrecognisedFor: (some) => {
      const used = new Set([...some].flatMap((s) => fileOf.get(s) ?? []))
      // The conversations, and Claude session files, the streams belong to.
      const ties = new Set([...used].flatMap((file) => [...file.sessions, ...file.streams.map((s) => s.session), ...(file.path.endsWith('.jsonl') ? [sessionFile(file.path)] : [])]))
      let linked = 0
      let unlinked = 0
      for (const file of files) {
        if (!file.unrecognised) continue
        if (used.has(file)) linked += file.unrecognised
        else if (file.streams.every((s) => !s.events.length)) {
          // Nothing parsed from it: perhaps the review's, in a format we don't read.
          if (file.sessions.some((id) => ties.has(id))) linked += file.unrecognised
          else unlinked += file.unrecognised
        }
      }
      return { linked, unlinked }
    },
  }
}

/** `readLogs`' streams. */
export const readStreams = (root: string, run?: Pick<Run, 'createdAt'>, env: NodeJS.ProcessEnv = process.env): LogStream[] =>
  readLogs(root, run, env).streams
