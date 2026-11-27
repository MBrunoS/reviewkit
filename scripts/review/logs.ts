/**
 * The agents' own session logs: finding this repository's, reading them, and
 * parsing them into streams of prompts, tool calls and token counts. Which of
 * those belong to a review is attribution.ts's job.
 *
 *   - Claude Code: `$CLAUDE_CONFIG_DIR/projects/<repo path>/**.jsonl`
 *     (else `~/.claude`), subagents included.
 *   - Codex: `$CODEX_HOME/sessions/**\/rollout-*.jsonl` (else `~/.codex`).
 *
 * **Claude server tools.** A reply's top-level usage counts only its own
 * iterations. A server tool's model call inside it, such as the advisor's
 * (`usage.iterations[]` of type `advisor_message`), counts as its own call with
 * role `advisor` and the iteration's model, under the reply's stage.
 */
import { NON_PR_KEY } from './target'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { STAGES as RUN_STAGES } from './runs'
import type { Run } from './run-records'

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

/** This repository's Claude Code and Codex logs, parsed: those written since a day before the run, else in the last 30 days. */
export function readStreams(root: string, run?: Pick<Run, 'createdAt'>): LogStream[] {
  const day = 24 * 60 * 60 * 1000
  const logs = findLogs(root, run ? Date.parse(run.createdAt) - day : Date.now() - 30 * day)
  return [
    ...logs.claude.flatMap((p) => parseClaudeLog(readFileSync(p, 'utf8'), p)),
    ...logs.codex.map((p) => parseCodexLog(readFileSync(p, 'utf8'), p)),
  ]
}
