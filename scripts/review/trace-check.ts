/**
 * Did a review follow its own rules? Read from the agents' session logs.
 *
 *   reviewkit check trace 3355-2         # violations, if any; exit 1 when found
 *   reviewkit check trace 3355-2 --json
 *
 * It reads the same Claude Code and Codex logs as `reviewkit usage`, and the
 * same part of them (`reviewSlices`), and turns them into ordered tool calls
 * with the paths each one read or wrote. Each rule is a small function over
 * that list:
 *   - blindPlan: nothing reads `tests.diff` or a test file before `plan.md` is written.
 *   - blindParaphrase: explain.md's "What the diff does" is written before
 *     `intent.md` is read: in the explain subagent's log when explain's spec
 *     says `subagent`, across the coordinator's calls when it says `inline`.
 *   - subagentStages: when a stage spec says `subagent`,
 *     the stage runs in a subagent, and the coordinator doesn't read its
 *     output before that subagent's log ends. A stage run inline anyway is
 *     reported, with the reason the coordinator gave (`--inline-reason`).
 *   - noPolling: the coordinator never sleeps, watches, or repeats the same call
 *     three times in a row.
 *   - workerLifecycle: a subagent never runs `reviewkit stage begin|done|fail`, `work` or `submit`.
 *   - outsideWorkspace: a headless review writes nothing outside its workspace (#105).
 *
 * Paths come from tool arguments and a best-effort reading of shell commands
 * (no expansion: a path built from a variable isn't seen), including the
 * commands a Codex code-mode script runs through `tools.exec_command`.
 */
import { realpathSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'

import { usageError, type Args } from './args'
import type { ReviewConfig } from './config'
import { classifyPath } from './paths'
import { openRun } from './run-context'
import { hasParaphrase, OUTPUT } from './runs'
import { readStreams, type LogEvent, type LogStream } from './logs'
import { claimedStage, claimedStages, CLI, reviewSlices, stemOf, type Stem, type ReviewSlice } from './attribution'
import { projectConfigOf, stagesOf, type Run } from './run-records'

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
  /** The same files, absolute where the call's directory is known; as logged otherwise. */
  targets: string[]
  /** Starts a subagent. */
  spawn: boolean
  /** In a headless stage session (#91), the stage it had claimed: its prompt's, until it claims another. */
  stage?: string
}

export interface Trace {
  /** In time order. */
  calls: ToolCall[]
  logs: { id: string; worker: boolean; /** Its last event. */ end: string }[]
}

export const RULES = ['blind-plan', 'blind-paraphrase', 'subagents', 'no-polling', 'worker-lifecycle', 'outside-workspace'] as const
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
    if (c === '#' && word === null) {
      // A comment, to the end of the line: the shell runs the next line, whatever quote or heredoc the comment holds.
      const j = line.indexOf('\n', i)
      i = (j < 0 ? line.length : j) - 1
    } else if (c === '$' && line[i + 1] === "'") {
      // ANSI-C quoting: a backslash escapes the next character, \' included.
      let j = i + 2
      let v = ''
      while (j < line.length && line[j] !== "'") {
        if (line[j] === '\\' && j + 1 < line.length) {
          const e = line[j + 1]
          v += e === 'n' ? '\n' : e === 't' ? '\t' : e
          j += 2
        } else v += line[j++]
      }
      word = (word ?? '') + v
      i = j
    } else if (c === "'") {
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
export function programOf(words: string[]): { program: string; args: string[] } {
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
    // An exclude pathspec (`:!tests`, `:^tests`, `:(exclude)tests`) names what the command leaves out, not what it reads.
    const read = (path: string) => !/^:(?:[!^]|\([^)]*\bexclude\b[^)]*\))/.test(path)
    return [...reads, ...(dashes >= 0 && ['diff', 'log', 'grep'].includes(sub) ? args.slice(dashes + 1).filter(read) : [])]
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

/**
 * A JavaScript (or JSON) string literal's value, from its opening quote at
 * `at`: `'…'`, `"…"` or a template without substitutions. `cut`: the text may
 * end before the closing quote; return what came before the cut.
 */
function jsString(text: string, at: number, cut = false): string | undefined {
  const quote = text[at]
  if (!quote || !`'"\``.includes(quote)) return undefined
  const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' }
  let out = ''
  for (let i = at + 1; i < text.length; i++) {
    const c = text[i]
    if (c === quote) return out
    if (quote === '`' && c === '$' && text[i + 1] === '{') return undefined
    if (c !== '\\') {
      out += c
      continue
    }
    const e = text[++i]
    if (e === 'u' && /^[\da-fA-F]{4}$/.test(text.slice(i + 1, i + 5))) {
      out += String.fromCharCode(parseInt(text.slice(i + 1, i + 5), 16))
      i += 4
    } else if (e === 'x' && /^[\da-fA-F]{2}$/.test(text.slice(i + 1, i + 3))) {
      out += String.fromCharCode(parseInt(text.slice(i + 1, i + 3), 16))
      i += 2
    } else if (e !== '\n') out += escapes[e] ?? e ?? ''
  }
  return cut ? out : undefined
}

/**
 * The commands a Codex code-mode `exec` call runs: its script calls
 * `tools.exec_command({cmd: "…"})`, once or more. Undefined when it runs none.
 */
function codeModeLine(script: string): string | undefined {
  const lines: string[] = []
  for (const m of script.matchAll(/\btools\.exec_command\s*\(\s*\{[^]*?\bcmd["']?\s*:\s*/g)) {
    const cmd = jsString(script, m.index + m[0].length)
    if (cmd !== undefined) lines.push(cmd)
  }
  return lines.length ? lines.join('\n') : undefined
}

/**
 * A shell call's command line: Claude Code's `command`, Codex's `cmd`, an
 * argument array (`bash -lc <script>` gives the script), or the commands a
 * Codex code-mode script runs.
 */
function shellLine(input: unknown): string | undefined {
  if (typeof input === 'string') return codeModeLine(input)
  const args = input as { cmd?: unknown; command?: unknown } | null
  if (typeof args?.cmd === 'string') return args.cmd
  const c = args?.command
  if (typeof c === 'string') return c
  if (!Array.isArray(c) || !c.length || !c.every((a) => typeof a === 'string')) return undefined
  if (/^(ba|z|da)?sh$/.test(basename(c[0])) && /^-\w*c$/.test(c[1] ?? '')) return c.slice(2).join(' ')
  return c.map((a) => (/[\s'"]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)).join(' ')
}

/**
 * The files an `apply_patch` patch adds, changes or deletes. In a Codex
 * code-mode script the patch is a string literal, its newlines escaped.
 */
const unescapeLines = (text: string) => text.replace(/(?:\\r)?\\n/g, '\n')
const patchFiles = (patch: string) => [...unescapeLines(patch).matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)].map((m) => (m[1] ?? m[2]).trim())

// ---- the trace ----

/**
 * Where a written path points: absolute against `cwd`, the directory the call
 * ran in. A path in a home folder (`~`, `~user`, `$HOME`) stays under `~`, and
 * so does one relative to a `cwd` there: it is outside any workspace this
 * checks. Another variable can't be resolved, so the path stays as logged.
 */
function targetOf(path: string, cwd: string | undefined): string {
  const home = /^(?:\$HOME|\$\{HOME\})(?=\/|$)/.exec(path)
  if (home) return `~${path.slice(home[0].length)}`
  if (path.startsWith('~')) return path
  if (isAbsolute(path)) return resolve(path)
  if (!cwd || path.includes('$')) return path
  return cwd.startsWith('~') ? `${cwd}/${path}` : resolve(cwd, path)
}

function toolCall(e: Extract<LogEvent, { kind: 'call' }>, stream: LogStream, root?: string, cwd?: string): ToolCall {
  const name = e.name ?? ''
  const input = e.input as Record<string, unknown> | string | undefined
  const command = shellLine(input)
  const reads: string[] = []
  const writes: string[] = []
  const targets: string[] = []
  // The directory the call ran in: the log's, else the session's as the caller knows it. Codex's
  // exec_command can name its own, relative to that.
  const logged = e.cwd ?? stream.cwd ?? cwd
  const workdir = input && typeof input === 'object' && typeof input.workdir === 'string' ? input.workdir : undefined
  const at = workdir === undefined ? logged : targetOf(workdir, logged)
  if (command !== undefined) {
    // A `cd` moves the commands after it; one to a directory this can't place leaves theirs unknown.
    let dir: string | undefined = at
    for (const c of shellCommands(command)) {
      reads.push(...readsOf(c))
      const written = writesOf(c)
      writes.push(...written)
      targets.push(...written.map((p) => targetOf(p, dir)))
      const { program, args } = programOf(c.words)
      if (program === 'cd') {
        // `cd -` goes back to a directory this doesn't track.
        const arg = args.find((a) => a === '-' || !a.startsWith('-')) ?? '~'
        const to = arg === '-' ? '' : targetOf(arg, dir)
        dir = isAbsolute(to) || to.startsWith('~') ? to : undefined
      }
    }
  }
  const files: string[] = []
  if (typeof input === 'string') files.push(...patchFiles(input))
  else if (input && typeof input === 'object') {
    const path = input.file_path ?? input.notebook_path
    if (typeof path === 'string' && name === 'Read') reads.push(path)
    if (typeof path === 'string' && /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(name)) files.push(path)
    if (name === 'Grep' && typeof input.path === 'string') reads.push(input.path)
    if (typeof input.input === 'string') files.push(...patchFiles(input.input))
  }
  writes.push(...files)
  targets.push(...files.map((p) => targetOf(p, at)))
  const local = (p: string) => {
    const path = root && p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p
    return path.replace(/^(\.\/)+/, '')
  }
  return {
    ts: e.ts, log: stream.id, worker: !!stream.subagent, name, input: e.text,
    ...(command !== undefined && { command }), ...(e.result !== undefined && { result: e.result }),
    reads: reads.map(local), writes: writes.map(local), targets,
    spawn: /^(Task|Agent|spawn_agent)$/.test(name),
  }
}

/** The review's tool calls, in time order, from the parts of the logs that joined it. */
export function traceOf(slices: ReviewSlice[], root?: string, cwd?: string): Trace {
  // A stage session starts in its prompt's stage, and a claim moves it on: at Standard, explain and plan share one.
  const calls = slices.flatMap(({ stream, events, stage: launched }) => {
    let stage = launched
    return events.flatMap((e) => {
      if (e.kind !== 'call') return []
      const call = toolCall(e, stream, root, cwd)
      if (launched) stage = claimedStage(call.command ?? '', undefined, printed(call.result))?.stage ?? stage
      return [{ ...call, ...(stage ? { stage } : {}) }]
    })
  })
  return {
    calls: calls.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0)),
    logs: slices.map(({ stream, events }) => ({ id: stream.id, worker: !!stream.subagent, end: events.reduce((end, e) => (e.ts > end ? e.ts : end), '') })),
  }
}

/**
 * A run's trace: the logs `reviewkit usage` attributes to it. `null` when none
 * did. `cwd`: where a call whose log doesn't say ran.
 */
export function readTrace(streams: LogStream[], pr: Stem, root?: string, run?: Pick<Run, 'id' | 'mode' | 'config' | 'createdAt'>, cwd?: string): Trace | null {
  const review = reviewSlices(streams, pr, run?.createdAt, run)
  return review ? traceOf(review.slices, root, cwd) : null
}

// ---- the rules ----

const STAGE_STEP = new RegExp(String.raw`${CLI}\s+stage\s+(begin|done|fail)\s+\d+-\d+\s+([a-z-]+)`)
const STAGE_SPEC = new RegExp(String.raw`${CLI}\s+stage\s+spec\s+\d+-\d+\s+([a-z-]+)`)
/** The coarse lifecycle: `work` claims a stage and `submit` completes one. */
const WORK_STEP = new RegExp(String.raw`${CLI}\s+(work|submit)\s+\d+-\d+(?:\s+([a-z][a-z-]*))?`)
const PLAN_SUBMITTED = new RegExp(String.raw`${CLI}\s+submit\s+\d+-\d+\s+plan\b`)

/**
 * What a call printed. Older Codex logs wrap a shell's output in a JSON
 * envelope, `{"output":"…","metadata":{…}}`, its quotes escaped; open it, even
 * when the log cut it short. Other results are kept as logged: their own
 * wrapping (`Output:` and the like) comes before what the command printed.
 */
export function printed(result: string | undefined): string {
  if (!result) return ''
  const open = /^\s*\{\s*"output"\s*:\s*"/.exec(result)
  if (!open) return result
  try {
    const value = JSON.parse(result) as { output?: unknown }
    if (typeof value.output === 'string') return value.output
  } catch { /* cut short: decode the string up to its end or the cut */ }
  return jsString(result, open[0].length - 1, true) ?? result
}

export type ExecutionMode = 'subagent' | 'inline'

/**
 * The stage a coordinator call obtained a spec for, and the execution mode
 * that spec gave: from `stage spec R <stage>` (its JSON, or its one-line text
 * form `<stage>: <mode> (<model>)`), or from the spec inside the one-line JSON
 * that `work` or `submit` printed with the stage it claimed.
 */
export function specOf(c: ToolCall): Spec | undefined {
  return specsOf(c).at(-1)
}

type Spec = { stage: string; mode?: ExecutionMode; blind?: boolean }

/**
 * Every stage spec a coordinator call obtained, in order. One script may
 * submit a stage and claim the next more than once: each claim's reply line
 * (`work` and `submit` print one JSON line) carries its own spec.
 */
export function specsOf(c: ToolCall): Spec[] {
  if (c.worker) return []
  const out = printed(c.result)
  const named = STAGE_SPEC.exec(c.command ?? '')?.[1]
  if (named) return [specIn(named, out)]
  // Read each claim's spec from its own reply line, never from what other commands in the script printed.
  return out.split('\n').flatMap((line) => claimedStages(c.command ?? '', undefined, line).map(({ stage }) => specIn(stage, line)))
}

/** The spec for `stage` in `out`: its execution mode and, for explain, whether its paraphrase is blind. */
function specIn(stage: string, out: string): Spec {
  const mode = (/"execution"\s*:\s*\{[^{}]*?"mode"\s*:\s*"(subagent|inline)"/.exec(out) ?? /"mode"\s*:\s*"(subagent|inline)"/.exec(out)
    ?? new RegExp(`^${stage}: (subagent|inline) \\(`, 'm').exec(out))?.[1] as ExecutionMode | undefined
  // explain's `paraphrase.blind`: false when plan already read the intent in this session.
  const blind = /"paraphrase"\s*:\s*\{\s*"blind"\s*:\s*(true|false)/.exec(out)?.[1]
  return { stage, ...(mode && { mode }), ...(blind && { blind: blind === 'true' }) }
}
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
  // Name the stage the coordinator had claimed: an inline explain runs before plan, and it keeps tests closed too.
  let claimed: string | undefined
  return before.flatMap((c) => {
    if (!c.worker) {
      const begun = STAGE_STEP.exec(c.command ?? '')
      claimed = c.stage ?? (begun?.[1] === 'begin' ? begun[2] : undefined) ?? claimedStage(c.command ?? '', undefined, printed(c.result))?.stage ?? claimed
    }
    const during = c.worker || !claimed || claimed === 'plan' ? ''
      : ` while ${claimed} was claimed${claimed === 'explain' ? ' (explain keeps tests closed too)' : ''}`
    return c.reads.filter(isTest).map((p) => violation('blind-plan', c, `read ${p}${during} before plan.md was written`))
  })
}

const SUBAGENT_STAGES = ['explain', 'nearby', 'second-explain'] as const

const EXPLAIN_SKILL = 'skills/review-explain/SKILL.md'

/**
 * A write of explain.md with "What the diff does" and a description under it.
 * A shell write counts by what it writes, not its command line. A Codex
 * code-mode script can also apply a patch beside its shell commands: the
 * patch counts by its text.
 */
const writesParaphrase = (c: ToolCall, file: string) => c.writes.some((p) => basename(p) === file)
  && (hasParaphrase(c.command === undefined ? c.input : shellPayload(c.command, file))
    || (c.command !== undefined && patchFiles(c.input).some((p) => basename(p) === file) && hasParaphrase(unescapeLines(c.input))))

/**
 * Each read of `intent.md` among `calls` before the first of them writes the
 * paraphrase. The call that writes it counts too when its text reads the
 * intent first: one Codex script can write explain.md and then read intent.md.
 */
function intentReadsBefore(calls: ToolCall[], file = 'explain.md'): { call: ToolCall; path: string }[] {
  const written = calls.findIndex((c) => writesParaphrase(c, file))
  const intent = (call: ToolCall) => call.reads.filter((p) => basename(p) === 'intent.md').map((path) => ({ call, path }))
  if (written < 0) return calls.flatMap(intent)
  const writer = calls[written]
  const readFirst = writer.input.indexOf('intent.md') >= 0 && writer.input.indexOf('intent.md') < writer.input.indexOf(file)
  return [...calls.slice(0, written).flatMap(intent), ...(readFirst ? intent(writer) : [])]
}

const EXPLAIN_SKIPPED = new RegExp(String.raw`${CLI}\s+stage\s+skip\s+\d+-\d+\s+explain\b`)

/**
 * Explain describes the diff before it reads the stated intent: no read of
 * `intent.md` comes before the first write of explain.md with the "What the
 * diff does" heading and a description under it. A heading alone is an
 * outline and doesn't count.
 * - Explain's spec said subagent: checked in each explain subagent's log.
 * - It said inline: checked across the calls of the coordinator session that
 *   ran explain, whatever stage made them (inline explain runs before plan, so
 *   nothing in the session has read the intent yet). With one headless session
 *   per stage, that is explain's own session. Subagents of other stages aren't counted, nor is
 *   `reviewkit` writing the file: only a call that reads it. A skipped explain
 *   writes nothing, so there is nothing to check.
 */
export function blindParaphrase(trace: Trace): Violation[] {
  const mode = specModes(trace).explain
  if (mode === 'inline') {
    if (trace.calls.some((c) => !c.worker && EXPLAIN_SKIPPED.test(c.command ?? ''))) return []
    // Plan began first (a trivial candidate, a resume, a claim by name): the spec says
    // `paraphrase.blind: false`, and the explainer marks its paraphrase as written after the intent.
    if (trace.calls.some((c) => specsOf(c).some((spec) => spec.stage === 'explain' && spec.blind === false))) return []
    // Only the session that ran explain: with one session per stage (#91), plan's session reads
    // intent.md in its own context, which neither breaks explain's blindness nor proves it.
    const explainLogs = new Set(trace.calls.filter((c) => !c.worker && (c.stage === 'explain' || specsOf(c).some((spec) => spec.stage === 'explain'))).map((c) => c.log))
    return intentReadsBefore(trace.calls.filter((c) => !c.worker && explainLogs.has(c.log))).map(({ call, path }) =>
      violation('blind-paraphrase', call, `explain ran inline, and the coordinator read ${path} before writing "What the diff does" to explain.md`))
  }
  if (mode !== 'subagent') return []
  const explainer = (c: ToolCall) => c.worker && (c.reads.some((p) => p.endsWith(EXPLAIN_SKILL)) || c.writes.some((p) => basename(p) === 'explain.md'))
  return [...new Set(trace.calls.filter(explainer).map((c) => c.log))].flatMap((log) =>
    intentReadsBefore(trace.calls.filter((c) => c.log === log)).map(({ call, path }) =>
      violation('blind-paraphrase', call, `the explainer read ${path} before writing "What the diff does" to explain.md`)))
}

/**
 * The execution mode each background stage's spec gave, as the
 * coordinator received them. The spec applies the settings. A stage whose
 * specs disagree counts as `subagent`: it was asked for at least once.
 */
export function specModes(trace: Trace): Partial<Record<(typeof SUBAGENT_STAGES)[number], ExecutionMode>> {
  const out: Partial<Record<(typeof SUBAGENT_STAGES)[number], ExecutionMode>> = {}
  for (const spec of trace.calls.flatMap(specsOf)) {
    const stage = SUBAGENT_STAGES.find((s) => s === spec.stage)
    if (stage && spec.mode && out[stage] !== 'subagent') out[stage] = spec.mode
  }
  return out
}

/** The stages whose stage spec, as the coordinator received it, said to run them in a subagent. */
export function subagentPlan(trace: Trace): (typeof SUBAGENT_STAGES)[number][] {
  const modes = specModes(trace)
  return SUBAGENT_STAGES.filter((stage) => modes[stage] === 'subagent')
}

/**
 * The flag a coordinator passes to `submit` (or `stage done|fail`) to say why
 * it ran a `subagent` stage inline: `--inline-reason "<why>"`. The only place
 * trace-check reads its name.
 */
export const INLINE_REASON_FLAG = '--inline-reason'

/** The reason the coordinator gave for running each stage inline, by stage: the last one given. */
export function inlineReasons(trace: Trace): Map<string, string> {
  const out = new Map<string, string>()
  const cli = (w: string | undefined) => !!w && (basename(w) === 'reviewkit' || /^\$\{?[A-Za-z_]\w*\}?$/.test(w))
  for (const c of trace.calls) {
    if (c.worker || c.command === undefined) continue
    for (const { words } of shellCommands(c.command)) {
      const at = words.findIndex((w, i) => cli(words[i - 1]) && w === 'submit')
      if (at < 0) continue
      const [run, stage] = words.slice(at + 1, at + 3)
      if (!/^\d+-\d+$/.test(run ?? '') || !stage) continue
      for (let i = at; i < words.length; i++) {
        const reason = words[i] === INLINE_REASON_FLAG ? words[i + 1] : words[i].startsWith(`${INLINE_REASON_FLAG}=`) ? words[i].slice(INLINE_REASON_FLAG.length + 1) : undefined
        if (reason?.trim()) out.set(stage, reason.trim())
      }
    }
  }
  return out
}

/**
 * Explain and nearby run in a subagent when their spec says so: a subagent
 * opens the stage's skill or writes its output, and the coordinator does
 * neither. The coordinator doesn't read that output before the subagent's
 * log ends. A stage that ran inline instead is still a violation when the
 * coordinator said why (`--inline-reason`), reported once with that reason.
 */
export function subagentStages(trace: Trace): Violation[] {
  const out: Violation[] = []
  const reasons = inlineReasons(trace)
  for (const stage of subagentPlan(trace)) {
    const file = OUTPUT[stage]!
    const skill = `skills/review-${stage}/SKILL.md`
    const does = (c: ToolCall) => c.reads.some((p) => p.endsWith(skill)) || c.writes.some((p) => basename(p) === file)
    const spec = trace.calls.find((c) => specsOf(c).some((s) => s.stage === stage && s.mode === 'subagent'))!
    const workers = new Set(trace.calls.filter((c) => c.worker && does(c)).map((c) => c.log))
    const reason = reasons.get(stage)
    if (!workers.size && reason) {
      out.push(violation('subagents', spec, `${stage}'s spec said subagent, but it ran inline; the coordinator said why: "${reason}"`))
      continue
    }
    const skipped = stage === 'second-explain' && trace.calls.some((c) => !c.worker && /: second-explain skipped \(run /.test(printed(c.result)))
    if (!workers.size && !skipped) out.push(violation('subagents', spec, `${stage}'s spec said subagent, but no subagent ran it`))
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

/** The second explainer writes its own paraphrase before opening intent. */
function secondParaphrase(trace: Trace): Violation[] {
  const file = OUTPUT['second-explain']!
  const workers = new Set(trace.calls.filter((c) => c.worker && (c.reads.some((p) => p.endsWith('skills/review-second-explain/SKILL.md')) || c.writes.some((p) => basename(p) === file))).map((c) => c.log))
  return [...workers].flatMap((log) => intentReadsBefore(trace.calls.filter((c) => c.log === log), file).map(({ call, path }) =>
    violation('blind-paraphrase', call, `the second explainer read ${path} before writing "What the diff does" to ${file}`)))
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

/** Devices a write to isn't a file: `/dev/shm/x` is one. */
const DEVICE = /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/

/**
 * A headless review writes only in its workspace (#105): a shell redirect,
 * `tee`, a patch or a file tool aimed anywhere else is reported, with where it
 * pointed. `/dev/null` and the like aren't files. A path built from a variable
 * other than `$HOME` can't be resolved, and a relative one whose directory the
 * log doesn't give (or a `cd` made unknowable) can't either: neither is
 * reported. `workspace` may be given as a link; its real path counts too.
 */
export function outsideWorkspace(trace: Trace, workspace: string): Violation[] {
  const roots = new Set([resolve(workspace)])
  try { roots.add(realpathSync(workspace)) } catch { /* gone after cleanup: the path as given */ }
  const inside = (p: string) => [...roots].some((r) => p === r || p.startsWith(`${r}/`))
  return trace.calls.flatMap((c) => c.targets
    .filter((p) => (p.startsWith('~') || isAbsolute(p)) && !DEVICE.test(p) && !inside(p))
    .map((p) => violation('outside-workspace', c, `${c.worker ? 'a subagent' : 'the session'} wrote ${p}, outside the workspace ${workspace}${c.command ? `: ${c.command}` : ''}`)))
}

/** Every rule, violations in time order. `workspace`: a headless run's, whose writes must stay in it. */
export function checkTrace(trace: Trace, isTest = testPath(), { planRan = true, workspace }: { planRan?: boolean; workspace?: string } = {}): Violation[] {
  // A run that never planned (Lite) has no blind plan to protect.
  return [...(planRan ? blindPlan(trace, isTest) : []), ...blindParaphrase(trace), ...secondParaphrase(trace), ...subagentStages(trace), ...noPolling(trace), ...workerLifecycle(trace),
    ...(workspace ? outsideWorkspace(trace, workspace) : [])]
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
}

/** The command, run by cli.ts with its arguments already parsed. */
export function main({ positionals, values }: Args): void {
  if (positionals.length !== 1) usageError('usage: reviewkit check trace <run> [--json]')
  const { db, run, root } = openRun(positionals[0])
  let planRan: boolean
  try { planRan = stagesOf(db, run.key).find((row) => row.stage === 'plan')?.state !== 'skipped' } finally { db.close() }
  // A headless session runs in the run's workspace; an interactive one, which may write elsewhere, in the repository.
  const workspace = run.mode === 'headless' ? join(root, run.workspace) : undefined
  const trace = readTrace(readStreams(root, run), stemOf(run), root, run, workspace ?? root)
  if (!trace) throw new Error(`no session logs found for run ${run.id}. check trace reads the Claude Code and Codex logs that \`reviewkit status <run> --verbose\` reads.`)
  const violations = checkTrace(trace, testPath(projectConfigOf(run)), { planRan, workspace })
  const workers = trace.logs.filter((l) => l.worker).length
  const subagents = subagentPlan(trace)
  const inline = Object.entries(specModes(trace)).flatMap(([stage, mode]) => (mode === 'inline' ? [stage] : []))
  if (values.json) {
    console.log(JSON.stringify({ run: run.id, state: run.state, calls: trace.calls.length, logs: { coordinator: trace.logs.length - workers, subagents: workers }, subagentStages: subagents, inlineStages: inline, violations }, null, 2))
  } else {
    if (run.state !== 'finished') console.log(`Run ${run.id} is ${run.state}; its logs may be incomplete.`)
    console.log(`Run ${run.id}: ${trace.calls.length} tool calls in ${trace.logs.length} log${trace.logs.length === 1 ? '' : 's'} (${trace.logs.length - workers} coordinator, ${workers} subagent).`)
    console.log(`Subagent stages checked: ${subagents.join(', ') || 'none (no stage spec said subagent)'}.`)
    if (inline.length) console.log(`Inline by their spec: ${inline.join(', ')}.${inline.includes('explain') ? ' Explain checked for a blind paraphrase in the coordinator.' : ''}`)
    if (!violations.length) console.log('No violations.')
    else {
      console.log(`${violations.length} violation${violations.length === 1 ? '' : 's'}:`)
      for (const v of violations) console.log(`  ${v.rule}  ${v.ts}  ${v.log}\n    ${v.detail}`)
    }
  }
  if (violations.length) process.exitCode = 1
}
