/**
 * Did a review follow its own rules? Read from the agents' session logs.
 *
 *   reviewkit trace-check 3355-2         # violations, if any; exit 1 when found
 *   reviewkit trace-check 3355-2 --json
 *
 * It reads the same Claude Code and Codex logs as `reviewkit usage`, and the
 * same part of them (`reviewSlices`), and turns them into ordered tool calls
 * with the paths each one read or wrote. Each rule is a small function over
 * that list:
 *   - blindPlan: nothing reads `tests.diff` or a test file before `plan.md` is written.
 *   - blindParaphrase: when explain runs in a subagent, that subagent writes
 *     explain.md's "What the diff does" before it reads `intent.md`. Inline,
 *     the plan has already read the intent in the same session, so there is
 *     nothing to check: the explainer marks its paraphrase as not blind.
 *   - subagentStages: when explain's or nearby's stage spec says `subagent`,
 *     the stage runs in a subagent, and the coordinator doesn't read its
 *     output before that subagent's log ends.
 *   - noPolling: the coordinator never sleeps, watches, or repeats the same call
 *     three times in a row.
 *   - workerLifecycle: a subagent never runs `reviewkit stage begin|done|fail`, `work` or `submit`.
 *
 * Paths come from tool arguments and a best-effort reading of shell commands
 * (no expansion: a path built from a variable isn't seen).
 */
import { basename, isAbsolute } from 'node:path'

import { usageError, type Args } from './args'
import { loadConfig, type ReviewConfig } from './config'
import { classifyPath } from './paths'
import { openRun } from './run-context'
import { hasParaphrase, OUTPUT } from './runs'
import { claimedStage, CLI, readStreams, reviewSlices, type LogEvent, type LogStream, type ReviewSlice } from './usage'
import { stagesOf, type Run } from './state'

export interface ToolCall {
  ts: string
  /** The log it came from. */
  log: string
  /** Made by a subagent, not the coordinator. */
  worker: boolean
  /** The tool's name as logged: `Read`, `Bash`, `exec_command`, `apply_patch`… */
  name: string
  /** The call's arguments, as logged. */
  input: string
  /** The shell command line, for a shell call. */
  command?: string
  /** The start of what the call printed, when the log has it. */
  result?: string
  /** Repository-relative when under the root, else as logged. */
  reads: string[]
  writes: string[]
  /** Starts a subagent. */
  spawn: boolean
}

export interface Trace {
  /** In time order. */
  calls: ToolCall[]
  logs: { id: string; worker: boolean; /** Its last event. */ end: string }[]
}

export const RULES = ['blind-plan', 'blind-paraphrase', 'subagents', 'no-polling', 'worker-lifecycle'] as const
export type Rule = (typeof RULES)[number]

export interface Violation {
  rule: Rule
  ts: string
  log: string
  detail: string
}

// ---- shell commands ----

export interface ShellCommand {
  words: string[]
  /** `< file` */
  reads: string[]
  /** `> file`, `>> file` */
  writes: string[]
  /** The bodies of the command's heredocs, in order. */
  heredocs?: string[]
}

/**
 * Split a command line into simple commands. Quotes are removed, heredoc
 * bodies kept apart from the words, and redirect targets too. No expansion.
 */
export function shellCommands(line: string): ShellCommand[] {
  const out: ShellCommand[] = []
  let words: string[] = []
  let reads: string[] = []
  let writes: string[] = []
  let word: string | null = null
  let redirect: 'in' | 'out' | 'heredoc' | 'skip' | null = null
  // Each pending heredoc's delimiter, and the index its command takes in `out`.
  const heredocs: { delimiter: string; owner: number }[] = []
  const endWord = () => {
    if (word === null) return
    if (redirect === 'in') reads.push(word)
    else if (redirect === 'out') writes.push(word)
    else if (redirect === 'heredoc') heredocs.push({ delimiter: word, owner: out.length })
    else if (redirect === null) words.push(word)
    redirect = null
    word = null
  }
  const endCommand = () => {
    endWord()
    if (words.length || reads.length || writes.length) out.push({ words, reads, writes })
    words = []
    reads = []
    writes = []
  }
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === "'") {
      const j = line.indexOf("'", i + 1)
      word = (word ?? '') + line.slice(i + 1, j < 0 ? undefined : j)
      i = j < 0 ? line.length : j
    } else if (c === '"') {
      let j = i + 1
      let v = ''
      while (j < line.length && line[j] !== '"') {
        // Inside double quotes a backslash escapes only $ ` " \ and a newline; before anything else it stays.
        if (line[j] === '\\' && j + 1 < line.length && '$`"\\\n'.includes(line[j + 1])) {
          if (line[j + 1] !== '\n') v += line[j + 1]
          j += 2
        } else v += line[j++]
      }
      word = (word ?? '') + v
      i = j
    } else if (c === '\\' && i + 1 < line.length) {
      if (line[i + 1] !== '\n') word = (word ?? '') + line[i + 1]
      i++
    } else if (c === '\n') {
      endCommand()
      // Take each pending heredoc's body, up to its delimiter line, for the command that opened it.
      for (const { delimiter, owner } of heredocs.splice(0)) {
        const body: string[] = []
        let j = i + 1
        while (j < line.length) {
          const k = line.indexOf('\n', j)
          const text = line.slice(j, k < 0 ? undefined : k)
          j = k < 0 ? line.length : k + 1
          if (text.trim() === delimiter) break
          body.push(text)
        }
        const cmd = out[owner]
        if (cmd) (cmd.heredocs ??= []).push(body.join('\n'))
        i = j - 1
      }
    } else if (/\s/.test(c)) endWord()
    else if (';|&()`'.includes(c)) endCommand()
    else if (c === '>' || c === '<') {
      if (word !== null && /^\d+$/.test(word)) word = null // a file descriptor: `2>`
      else endWord()
      if (c === '<' && line[i + 1] === '<') {
        i++
        if (line[i + 1] === '<') {
          i++
          redirect = 'skip' // a here-string: text, not a file
        } else {
          if (line[i + 1] === '-') i++
          redirect = 'heredoc'
        }
        continue
      }
      if (line[i + 1] === '>' || line[i + 1] === '|') i++
      if (line[i + 1] === '&') { // `>&2`, `2>&1`: a descriptor, not a file
        i++
        while (/[\d-]/.test(line[i + 1] ?? '')) i++
        continue
      }
      redirect = c === '<' ? 'in' : 'out'
    } else word = (word ?? '') + c
  }
  endCommand()
  return out
}

const PREFIXES = ['sudo', 'command', 'env', 'exec', 'time', 'nice', '!', '{', 'if', 'then', 'else', 'elif', 'while', 'until', 'do']

/** The program a simple command runs, past variable assignments, wrappers and shell keywords. */
function programOf(words: string[]): { program: string; args: string[] } {
  let i = 0
  while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || PREFIXES.includes(words[i]))) i++
  return { program: basename(words[i] ?? ''), args: words.slice(i + 1) }
}

const READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'nl', 'bat', 'wc', 'sed', 'awk', 'grep', 'egrep', 'rg', 'jq', 'diff', 'strings'])
/** Their first plain argument is a script or pattern, not a file. */
const PATTERN_FIRST = new Set(['sed', 'awk', 'grep', 'egrep', 'rg', 'jq'])
/** Flags whose value is the next word. */
const VALUE_FLAGS = new Set(['-g', '--glob', '--iglob', '--include', '--exclude', '--exclude-dir', '-t', '--type', '-T', '--type-not', '-A', '-B', '-C', '-m', '--max-count', '-c', '--bytes', '--lines'])

/** The files a simple command reads, as written in it. */
function readsOf({ words, reads }: ShellCommand): string[] {
  const { program, args } = programOf(words)
  const plain: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') {
      plain.push(...args.slice(i + 1))
      break
    }
    if (args[i].startsWith('-')) {
      if (VALUE_FLAGS.has(args[i]) || (args[i] === '-n' && (program === 'head' || program === 'tail'))) i++
    } else plain.push(args[i])
  }
  if (program === 'git') {
    const [sub, ...rest] = plain
    // `git show <rev>:<path>`, `git cat-file -p <rev>:<path>`, `git diff <a> <b> -- <path>`
    if (sub === 'show' || sub === 'cat-file') return [...reads, ...rest.flatMap((a) => /^[^:\s]*:(.+)$/.exec(a)?.[1] ?? [])]
    const dashes = args.indexOf('--')
    return [...reads, ...(dashes >= 0 && ['diff', 'log', 'grep'].includes(sub) ? args.slice(dashes + 1) : [])]
  }
  if (!READERS.has(program)) return reads
  return [...reads, ...(PATTERN_FIRST.has(program) ? plain.slice(1) : plain)]
}

/** The files a simple command writes: its redirects, and `tee`'s files. */
function writesOf({ words, writes }: ShellCommand): string[] {
  const { program, args } = programOf(words)
  return [...writes, ...(program === 'tee' ? args.filter((a) => !a.startsWith('-')) : [])]
}

/** printf's and `echo -e`'s escapes: `\n`, `\t`, `\\`. */
const unescape = (text: string) => text.replace(/\\([nt\\])/g, (_, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : '\\'))

/**
 * What `printf format args…` prints: `%s`, `%b`, `%d` and `%%`, with the
 * format reused, as the shell does, until the arguments run out. Widths and
 * precisions are dropped; other conversions print their argument as is.
 */
function printf([format = '', ...args]: string[]): string {
  let out = ''
  let next = 0
  do {
    const start = next
    out += unescape(format).replace(/%[-+ #0]*\d*(?:\.\d*)?([a-zA-Z%])/g, (_, kind: string) => {
      if (kind === '%') return '%'
      const arg = args[next++] ?? ''
      return kind === 'b' ? unescape(arg) : arg
    })
    if (next === start) break // a format with no conversions prints once
  } while (next < args.length)
  return out
}

/**
 * The text a shell command line writes to `file`: a heredoc's body, or the
 * arguments of `printf` or `echo`. Empty when the line writes it some other
 * way (a copy, a variable), which this doesn't follow.
 */
export function shellPayload(line: string, file: string): string {
  return shellCommands(line).filter((cmd) => writesOf(cmd).some((p) => basename(p) === file)).map((cmd) => {
    if (cmd.heredocs?.length) return cmd.heredocs.join('\n')
    const { program, args } = programOf(cmd.words)
    if (program === 'printf') return printf(args[0] === '--' ? args.slice(1) : args)
    if (program === 'echo') {
      const flags = args.filter((a) => /^-[neE]+$/.test(a)).join('')
      const text = args.filter((a) => !/^-[neE]+$/.test(a)).join(' ')
      return flags.includes('e') ? unescape(text) : text
    }
    return ''
  }).join('\n')
}

/** A shell call's command line: Claude Code's `command`, Codex's `cmd`, or an argument array (`bash -lc <script>` gives the script). */
function shellLine(input: unknown): string | undefined {
  const args = input as { cmd?: unknown; command?: unknown } | null
  if (typeof args?.cmd === 'string') return args.cmd
  const c = args?.command
  if (typeof c === 'string') return c
  if (!Array.isArray(c) || !c.length || !c.every((a) => typeof a === 'string')) return undefined
  if (/^(ba|z|da)?sh$/.test(basename(c[0])) && /^-\w*c$/.test(c[1] ?? '')) return c.slice(2).join(' ')
  return c.map((a) => (/[\s'"]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)).join(' ')
}

/** The files an `apply_patch` patch adds, changes or deletes. */
const patchFiles = (patch: string) => [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)].map((m) => (m[1] ?? m[2]).trim())

// ---- the trace ----

function toolCall(e: Extract<LogEvent, { kind: 'call' }>, stream: LogStream, root?: string): ToolCall {
  const name = e.name ?? ''
  const input = e.input as Record<string, unknown> | string | undefined
  const command = shellLine(input)
  const reads: string[] = []
  const writes: string[] = []
  if (command !== undefined) {
    for (const c of shellCommands(command)) {
      reads.push(...readsOf(c))
      writes.push(...writesOf(c))
    }
  } else if (typeof input === 'string') writes.push(...patchFiles(input))
  else if (input && typeof input === 'object') {
    const path = input.file_path ?? input.notebook_path
    if (typeof path === 'string' && name === 'Read') reads.push(path)
    if (typeof path === 'string' && /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(name)) writes.push(path)
    if (name === 'Grep' && typeof input.path === 'string') reads.push(input.path)
    if (typeof input.input === 'string') writes.push(...patchFiles(input.input))
  }
  const local = (p: string) => {
    const path = root && p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p
    return path.replace(/^(\.\/)+/, '')
  }
  return {
    ts: e.ts, log: stream.id, worker: !!stream.subagent, name, input: e.text,
    ...(command !== undefined && { command }), ...(e.result !== undefined && { result: e.result }),
    reads: reads.map(local), writes: writes.map(local),
    spawn: /^(Task|Agent|spawn_agent)$/.test(name),
  }
}

/** The review's tool calls, in time order, from the parts of the logs that joined it. */
export function traceOf(slices: ReviewSlice[], root?: string): Trace {
  const calls = slices.flatMap(({ stream, events }) =>
    events.flatMap((e) => (e.kind === 'call' ? [toolCall(e, stream, root)] : [])))
  return {
    calls: calls.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0)),
    logs: slices.map(({ stream, events }) => ({ id: stream.id, worker: !!stream.subagent, end: events.reduce((end, e) => (e.ts > end ? e.ts : end), '') })),
  }
}

/** A run's trace: the logs `reviewkit usage` attributes to it. `null` when none did. */
export function readTrace(streams: LogStream[], pr: number, root?: string, run?: Pick<Run, 'id' | 'mode' | 'config' | 'createdAt'>): Trace | null {
  const review = reviewSlices(streams, pr, run?.createdAt, run)
  return review ? traceOf(review.slices, root) : null
}

// ---- the rules ----

const STAGE_STEP = new RegExp(String.raw`${CLI}\s+stage\s+(begin|done|fail)\s+\d+-\d+\s+([a-z]+)`)
const STAGE_SPEC = new RegExp(String.raw`${CLI}\s+stage\s+spec\s+\d+-\d+\s+([a-z]+)`)
/** The coarse lifecycle: `work` claims a stage and `submit` completes one. */
const WORK_STEP = new RegExp(String.raw`${CLI}\s+(work|submit)\s+\d+-\d+(?:\s+([a-z]+))?`)
const PLAN_SUBMITTED = new RegExp(String.raw`${CLI}\s+submit\s+\d+-\d+\s+plan\b`)

/** The stage a coordinator call obtained a spec for: `stage spec R <stage>`, or the stage `work` or `submit` claimed. */
const specFor = (c: ToolCall): string | undefined =>
  c.worker ? undefined : STAGE_SPEC.exec(c.command ?? '')?.[1] ?? claimedStage(c.command ?? '', undefined, c.result)?.stage
const violation = (rule: Rule, c: ToolCall, detail: string): Violation => ({ rule, ts: c.ts, log: c.log, detail })

/** A path that is a test, or the PR's tests: `tests.diff` anywhere, else a repository-relative path the config classifies as a test. */
export const testPath = (cfg?: ReviewConfig) => (path: string) =>
  basename(path) === 'tests.diff' || (!isAbsolute(path) && classifyPath(path, cfg) === 'test')

/** Nothing reads `tests.diff` or a test file before `plan.md` is written (or, failing that, before plan is marked done). */
export function blindPlan(trace: Trace, isTest = testPath()): Violation[] {
  const planned = trace.calls.findIndex((c) => c.writes.some((p) => basename(p) === 'plan.md') ||
    (!c.worker && STAGE_STEP.exec(c.command ?? '')?.slice(1, 3).join(' ') === 'done plan') ||
    // Only a submission whose reply says it completed plan: a refusal or a usage error left the plan unwritten.
    (!c.worker && PLAN_SUBMITTED.test(c.command ?? '') && /"submitted":\s*"plan"/.test(c.result ?? '')))
  const before = planned < 0 ? trace.calls : trace.calls.slice(0, planned)
  return before.flatMap((c) => c.reads.filter(isTest).map((p) => violation('blind-plan', c, `read ${p} before plan.md was written`)))
}

const SUBAGENT_STAGES = ['explain', 'nearby'] as const

const EXPLAIN_SKILL = 'skills/review-explain/SKILL.md'

/**
 * An explain subagent describes the diff before it reads the stated intent:
 * no read of `intent.md` comes before its first write of explain.md with the
 * "What the diff does" heading and a description under it. A heading alone is
 * an outline and doesn't count. Checked only when explain's spec said subagent.
 */
export function blindParaphrase(trace: Trace): Violation[] {
  if (!subagentPlan(trace).includes('explain')) return []
  const explainer = (c: ToolCall) => c.worker && (c.reads.some((p) => p.endsWith(EXPLAIN_SKILL)) || c.writes.some((p) => basename(p) === 'explain.md'))
  const out: Violation[] = []
  for (const log of new Set(trace.calls.filter(explainer).map((c) => c.log))) {
    const calls = trace.calls.filter((c) => c.log === log)
    // A shell call's command line isn't what it writes: read the heredoc or printf it writes from.
    const written = calls.findIndex((c) => c.writes.some((p) => basename(p) === 'explain.md')
      && hasParaphrase(c.command === undefined ? c.input : shellPayload(c.command, 'explain.md')))
    const before = written < 0 ? calls : calls.slice(0, written)
    for (const c of before) {
      for (const p of c.reads.filter((p) => basename(p) === 'intent.md')) {
        out.push(violation('blind-paraphrase', c, `the explainer read ${p} before writing "What the diff does" to explain.md`))
      }
    }
  }
  return out
}

/** The stages whose stage spec, as the coordinator received it, said to run them in a subagent. The spec applies the settings. */
export function subagentPlan(trace: Trace): (typeof SUBAGENT_STAGES)[number][] {
  return SUBAGENT_STAGES.filter((stage) => trace.calls.some((c) =>
    specFor(c) === stage && /"mode":\s*"subagent"/.test(c.result ?? '')))
}

/**
 * Explain and nearby run in a subagent when their spec says so: a subagent
 * opens the stage's skill or writes its output, and the coordinator does
 * neither. The coordinator doesn't read that output before the subagent's
 * log ends.
 */
export function subagentStages(trace: Trace): Violation[] {
  const out: Violation[] = []
  for (const stage of subagentPlan(trace)) {
    const file = OUTPUT[stage]!
    const skill = `skills/review-${stage}/SKILL.md`
    const does = (c: ToolCall) => c.reads.some((p) => p.endsWith(skill)) || c.writes.some((p) => basename(p) === file)
    const spec = trace.calls.find((c) => specFor(c) === stage)!
    const workers = new Set(trace.calls.filter((c) => c.worker && does(c)).map((c) => c.log))
    if (!workers.size) out.push(violation('subagents', spec, `${stage}'s spec said subagent, but no subagent ran it`))
    for (const c of trace.calls) if (!c.worker && does(c)) out.push(violation('subagents', c, `the coordinator did ${stage}'s work itself`))
    const output = (p: string) => basename(p) === file || (stage === 'nearby' && /(^|\/)issues\/[^/]+\.md$/.test(p))
    for (const log of trace.logs.filter(({ id }) => workers.has(id))) {
      for (const c of trace.calls) {
        if (c.worker || c.ts >= log.end) continue
        for (const p of c.reads.filter(output)) out.push(violation('subagents', c, `the coordinator read ${p} before the ${stage} subagent finished`))
      }
    }
  }
  return out
}

/** The same call this many times in a row is polling. */
const REPEATS = 3

/** The coordinator never sleeps, watches, or repeats a call: it waits for a worker's completion event. Codex's own wait tool is that event. */
export function noPolling(trace: Trace): Violation[] {
  const out: Violation[] = []
  const last = new Map<string, { key: string; times: number }>()
  for (const c of trace.calls) {
    if (c.worker) continue
    const programs = shellCommands(c.command ?? '').map(({ words }) => programOf(words).program)
    const waits = programs.filter((p) => p === 'sleep' || p === 'watch')
    if (waits.length) out.push(violation('no-polling', c, `${waits[0]} in the coordinator: ${c.command}`))
    if (/^wait/.test(c.name)) continue
    const key = `${c.name}\u0000${c.input}`
    const seen = last.get(c.log)
    const times = seen?.key === key ? seen.times + 1 : 1
    last.set(c.log, { key, times })
    if (times === REPEATS) out.push(violation('no-polling', c, `the same call ${REPEATS} times in a row: ${c.command ?? `${c.name} ${c.reads.join(' ')}`}`))
  }
  return out
}

/** A subagent never runs `reviewkit stage begin|done|fail`, `work` or `submit`: the coordinator owns the lifecycle. */
export function workerLifecycle(trace: Trace): Violation[] {
  return trace.calls.flatMap((c) => {
    if (!c.worker) return []
    const step = STAGE_STEP.exec(c.command ?? '')
    if (step) return [violation('worker-lifecycle', c, `a subagent ran stage ${step[1]} ${step[2]}`)]
    const work = WORK_STEP.exec(c.command ?? '')
    return work ? [violation('worker-lifecycle', c, `a subagent ran ${work[1]}${work[2] ? ` ${work[2]}` : ''}`)] : []
  })
}

/** Every rule, violations in time order. */
export function checkTrace(trace: Trace, isTest = testPath(), { planRan = true }: { planRan?: boolean } = {}): Violation[] {
  // A run that never planned (Lite) has no blind plan to protect.
  return [...(planRan ? blindPlan(trace, isTest) : []), ...blindParaphrase(trace), ...subagentStages(trace), ...noPolling(trace), ...workerLifecycle(trace)]
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
}

/** The command, run by cli.ts with its arguments already parsed. */
export function main({ positionals, values }: Args): void {
  if (positionals.length !== 1) usageError('usage: reviewkit trace-check <run> [--json]')
  const { db, run, root } = openRun(positionals[0])
  let planRan: boolean
  try { planRan = stagesOf(db, run.key).find((row) => row.stage === 'plan')?.state !== 'skipped' } finally { db.close() }
  const trace = readTrace(readStreams(root, run), run.pr, root, run)
  if (!trace) throw new Error(`no session logs found for run ${run.id}. trace-check reads the Claude Code and Codex logs \`reviewkit usage\` reads.`)
  const violations = checkTrace(trace, testPath(loadConfig(root)), { planRan })
  const workers = trace.logs.filter((l) => l.worker).length
  const subagents = subagentPlan(trace)
  if (values.json) {
    console.log(JSON.stringify({ run: run.id, state: run.state, calls: trace.calls.length, logs: { coordinator: trace.logs.length - workers, subagents: workers }, subagentStages: subagents, violations }, null, 2))
  } else {
    if (run.state !== 'finished') console.log(`Run ${run.id} is ${run.state}; its logs may be incomplete.`)
    console.log(`Run ${run.id}: ${trace.calls.length} tool calls in ${trace.logs.length} log${trace.logs.length === 1 ? '' : 's'} (${trace.logs.length - workers} coordinator, ${workers} subagent).`)
    console.log(`Subagent stages checked: ${subagents.join(', ') || 'none (no stage spec said subagent)'}.`)
    if (!violations.length) console.log('No violations.')
    else {
      console.log(`${violations.length} violation${violations.length === 1 ? '' : 's'}:`)
      for (const v of violations) console.log(`  ${v.rule}  ${v.ts}  ${v.log}\n    ${v.detail}`)
    }
  }
  if (violations.length) process.exitCode = 1
}
