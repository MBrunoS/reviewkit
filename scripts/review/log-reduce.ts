/**
 * What a parsed host log keeps of each event (#168): what attribution.ts and
 * trace-check.ts read, and no more. The parsers (logs.ts) reduce each event as
 * they make it, so a stream parsed whole and one restored from the log cache
 * are the same by construction, and the cache holds no more of the logs than
 * the streams do.
 *
 *   - A prompt: the headless launch line `headlessLaunch` reads, and the text
 *     around each `--finish` the finish pattern could match (`finishPrompt`).
 *     Everything else a person typed is dropped.
 *   - A call: its name, directory and arguments, minus what they write or
 *     feed other programs: a Write's or Edit's content, a patch's lines (as
 *     `apply_patch`'s argument, its heredoc, or a code-mode literal), the
 *     arguments of `printf` and `echo` into a file, and the lines of a
 *     heredoc's body, or of a subagent's prompt or message, that name no
 *     ReviewKit command, workspace, skill or close-out (`keptCommand`). A
 *     heredoc a shell runs is kept as a command line. The files a rule reads
 *     the content of (`explain.md`, `second-explain.md`: blind-paraphrase)
 *     keep theirs. A call that lost anything carries a hash of its arguments
 *     as logged, so no-polling still tells two Writes of the same file apart.
 *   - A call's output: for a call that runs the CLI (`CLI_CALL`), the start
 *     and ReviewKit's reply lines (`keptOutput`); for any other, the reply
 *     lines only.
 *   - Token counts are kept whole.
 */
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { OUTPUT, STAGES as RUN_STAGES } from './runs'
import { NON_PR_KEY } from './target'
import { APPLY_PATCH, EXEC_CMD, jsLiteral, programAt, programOf, SHELL, shellCommands, shellLine, writesOf } from './shell'

export const RUN_STEM = String.raw`(?:\d+|${NON_PR_KEY})`
export const RUN_ID = String.raw`${RUN_STEM}-\d+`
export const STAGE_NAMES = RUN_STAGES.join('|')

// A command can quote its absolute path, including inside serialized tool arguments.
// The CLI, named (`reviewkit`, `…/bin/reviewkit"`) or through a variable bound
// to its path (`$cli`, `"${p}"`, as stage specs tell agents to bind it).
export const CLI = String.raw`(?:reviewkit|\$\{?[A-Za-z_]\w*\}?)(?:\\?["'])?`

/**
 * A line ReviewKit printed that the matchers read: `work` and `submit`'s JSON
 * reply, `stage spec`'s text form, `run start`, `run resume` and `stage`'s
 * status lines, and `stage skip`'s.
 */
export const REPLY_LINE = new RegExp(String.raw`^\s*\{"run":"${RUN_ID}"|^(?:${STAGE_NAMES}): (?:subagent|inline) \(|→ (?:joined )?run ${RUN_ID}, workspace|\brun ${RUN_ID}: resumed|reviewkit stage refused:|: (?:${STAGE_NAMES}) skipped \(run ${RUN_ID}`)
/** Text no reply line can be in: what most outputs are, ruled out without splitting them. */
const NO_REPLY = /\{"run":"|: (?:subagent|inline) \(|→ |: resumed|stage refused:| skipped \(run /

/** How much of a CLI call's output is kept whatever it says. */
export const OUTPUT_HEAD = 2000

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

/** ReviewKit's reply lines in an output, and nothing else. */
export function replyLines(text: string): string {
  if (!NO_REPLY.test(text)) return ''
  return text.split('\n').filter((line) => REPLY_LINE.test(line)).join('\n')
}

/**
 * A call whose arguments run the CLI: the only calls whose output the
 * matchers read beyond the reply lines. Named, or through a variable followed
 * by one of the commands whose output they read (a variable alone is any
 * shell's `cat "$f"`), or the older `review/context.ts`.
 */
const CLI_CALL = new RegExp(String.raw`reviewkit(?:\\?["'])?\s|\$\{?[A-Za-z_]\w*\}?(?:\\?["'])?\s+(?:run|context|stage|work|submit|check(?:-report)?)\b|review/context\.ts\s`)

/** What a call keeps of its output (`text`): see the top of this file. */
export function callResult(call: { text: string; input?: unknown }, text: string): string {
  if (CLI_CALL.test(call.text)) return keptOutput(text)
  const line = shellLine(call.input)
  return line !== undefined && CLI_CALL.test(line) ? keptOutput(text) : replyLines(text)
}

// ---- prompts ----

/**
 * A launch prompt's first line (attribution.ts `headlessLaunch`): the stage,
 * the run, then `PR #N` or, for another target (#161), its key, and the run's
 * creation time. Whether the run belongs to that PR or target is checked there.
 */
export const HEADLESS_LAUNCH = /^Run ReviewKit headless Phase A (?:stage ([a-z-]+) )?for existing run ([a-z0-9-]+?-\d+) of (?:PR #(\d+)|([a-z]+(?:-[0-9a-f]+)+))(?: \(created ([^)\s]+)\))?\./

/** A Phase B prompt for `pr`: `/review-pr N --finish`, as Claude Code logs a slash command too (`<command-name>/review-pr</command-name>\n<command-args>7 --finish</command-args>`). */
export const finishPrompt = (pr: number | string) => new RegExp(`review(?:-pr)?\\b[\\s\\S]{0,60}?\\b${pr}(?!\\d)[^\\n]{0,40}?--finish`)

/**
 * How much text before each `--finish` a prompt keeps: more than the longest
 * match of `finishPrompt` (`review-pr`, 60, the longest target key, 40,
 * `--finish`: 148), so a match in the kept text is one in the prompt.
 */
export const FINISH_WINDOW = 160

/**
 * What a prompt keeps: its headless launch line, and the `FINISH_WINDOW`
 * characters up to the end of each `--finish`, as they were. Pieces that
 * don't touch are joined by a newline, which neither pattern can cross: the
 * launch line has none, and a finish match is shorter than the window before
 * its `--finish`. One that doesn't start the prompt starts with a newline, so
 * the launch line, anchored at the start, can't be found where it wasn't.
 */
export function keptPrompt(text: string): string {
  const pieces: [number, number][] = []
  const launch = HEADLESS_LAUNCH.exec(text)
  if (launch) pieces.push([0, launch[0].length])
  for (let at = text.indexOf('--finish'); at >= 0; at = text.indexOf('--finish', at + 1)) {
    const from = Math.max(0, at + 8 - FINISH_WINDOW)
    const last = pieces.at(-1)
    if (last && from <= last[1]) last[1] = at + 8
    else pieces.push([from, at + 8])
  }
  return pieces.map(([from, to]) => (from > 0 ? '\n' : '') + text.slice(from, to)).join('')
}

// ---- calls ----

/** The files a rule reads the content of: blind-paraphrase's paraphrases. */
export const CONTENT_READ = new Set([OUTPUT.explain!, OUTPUT['second-explain']!])
const readByRule = (path: string) => CONTENT_READ.has(basename(path.trim()))

/** Claude Code's file tools, and the arguments that hold what they write. */
const WRITERS = /^(?:Write|Edit|MultiEdit|NotebookEdit)$/
const WRITTEN = ['content', 'old_string', 'new_string', 'edits', 'new_source']
const SPAWN = /^(?:Task|Agent|spawn_agent)$/
/** What a subagent is told: Claude's `prompt`, Codex's `message`. */
const SPAWNED = ['prompt', 'message']
/** A line a matcher could read: a CLI command, the workspace, a skill, a close-out. */
const MARKER = new RegExp(String.raw`${CLI}\s|\.review/|skills/review-|review/context\.ts|check(?:-|\s+)report|cleanup`)
/** How deep `keptCommand` follows heredocs that shells run: past it, a body keeps its marker lines only. */
const NESTING = 8

/** The lines of `text` a matcher could read, each with its newline: what a subagent prompt or a heredoc keeps. */
function markerLines(text: string): string {
  const lines = text.split('\n')
  const last = lines.pop()!
  return lines.filter((line) => MARKER.test(line)).map((line) => `${line}\n`).join('') + (MARKER.test(last) ? last : '')
}

/**
 * A command line without what it writes or feeds other programs, each
 * heredoc's delimiter line left where it was, so it parses into the same
 * commands, redirects and paths:
 *   - A heredoc's body keeps its lines a matcher could read (a script it
 *     writes may be run later, `bash /tmp/go.sh`). One a shell runs (`bash
 *     <<EOF`, `timeout 600 bash <<EOF`) is commands, kept as this keeps a
 *     command line; one that is a patch (`apply_patch <<EOF`) is kept as a
 *     patch; one written to a file a rule reads is kept whole.
 *   - `printf` and `echo` writing into a file keep no arguments but those a
 *     matcher could read, unless the file is one a rule reads.
 */
export function keptCommand(line: string, depth = 0): string {
  if (!line.includes('<<') && !/\b(?:printf|echo)\b/.test(line)) return line
  const edits: { from: number; to: number; text: string }[] = []
  for (const cmd of shellCommands(line)) {
    const written = writesOf(cmd)
    const read = written.some(readByRule)
    const { program } = programOf(cmd.words)
    for (const [from, to] of cmd.bodies ?? []) {
      const body = line.slice(from, to)
      const kept = read ? body : SHELL.test(program) && depth < NESTING ? keptCommand(body, depth + 1)
        : body.includes('*** Begin Patch') ? keptPatch(body) : markerLines(body)
      if (kept !== body) edits.push({ from, to, text: kept })
    }
    // Read as the shell would print it: an unquoted `echo reviewkit stage begin …` is one command line, word by word.
    const at = programAt(cmd.words)
    if ((program === 'printf' || program === 'echo') && written.length && !read && !MARKER.test(cmd.words.slice(at + 1).join(' '))) {
      for (const [from, to] of cmd.spans.slice(at + 1)) edits.push({ from, to, text: '' })
    }
  }
  let out = line
  for (const { from, to, text } of edits.sort((a, b) => b.from - a.from)) out = out.slice(0, from) + text + out.slice(to)
  return out
}

/** A patch's `*** ` lines (the files it adds, updates, moves and deletes), and the lines of a file a rule reads. */
export function keptPatch(patch: string): string {
  if (!patch.includes('*** Begin Patch')) return patch
  let keep = false
  let changed = false
  const out: string[] = []
  for (const line of patch.split('\n')) {
    const head = /^\*\*\* (?:(?:Add|Update|Delete) File|(Move to)): (.+?)\r?$/.exec(line)
    if (head) keep = (head[1] ? keep : false) || readByRule(head[2])
    // An empty line holds nothing, and keeps a heredoc's patch ending in its newline.
    if (keep || line === '' || line.startsWith('*** ')) out.push(line)
    else changed = true
  }
  return changed ? out.join('\n') : patch
}

/** A Codex code-mode script with its commands and patches kept as above, each changed literal written back as JSON. */
function keptScript(script: string): string {
  const edits: { from: number; to: number; text: string }[] = []
  const each = (pattern: RegExp, keep: (value: string) => string) => {
    for (const m of script.matchAll(pattern)) {
      const at = m.index + m[0].length
      const literal = jsLiteral(script, at)
      if (!literal) continue
      const value = keep(literal.value)
      if (value !== literal.value) edits.push({ from: at, to: literal.end, text: JSON.stringify(value) })
    }
  }
  each(EXEC_CMD, keptCommand)
  each(APPLY_PATCH, keptPatch)
  let out = script
  for (const { from, to, text } of edits.sort((a, b) => b.from - a.from)) out = out.slice(0, from) + text + out.slice(to)
  return out
}

/**
 * A call's arguments as kept: the same value when nothing in them was left
 * out. Should reducing them fail, nothing of them is kept, rather than the
 * parse of the whole log.
 */
export function keptInput(name: string, input: unknown): unknown {
  try {
    return reducedInput(name, input)
  } catch {
    return typeof input === 'string' ? '' : {}
  }
}

function reducedInput(name: string, input: unknown): unknown {
  if (typeof input === 'string') {
    if (/^\s*\*\*\* Begin Patch/.test(input)) return keptPatch(input)
    return input.includes('tools.') ? keptScript(input) : input
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return input
  const args = input as Record<string, unknown>
  let out: Record<string, unknown> | undefined
  const set = (key: string, value: unknown) => {
    if (value !== args[key]) (out ??= { ...args })[key] = value
  }
  const path = typeof args.file_path === 'string' ? args.file_path : typeof args.notebook_path === 'string' ? args.notebook_path : undefined
  if (WRITERS.test(name) && !(path !== undefined && readByRule(path))) {
    for (const key of WRITTEN) if (key in args) delete (out ??= { ...args })[key]
  }
  if (typeof args.command === 'string') set('command', keptCommand(args.command))
  else if (Array.isArray(args.command) && args.command.every((a) => typeof a === 'string')) {
    // `["apply_patch", patch]`, Codex's older shell form, writes a patch. Any other argument may be a
    // script (`bash -lc`, `timeout 600 bash -lc`, `env bash -e -c`): kept as a command line is.
    const command = args.command as string[]
    const kept = command.map((a, i) => (i === 0 ? a : /^\s*\*\*\* Begin Patch/.test(a) ? keptPatch(a) : keptCommand(a)))
    if (kept.some((a, i) => a !== command[i])) set('command', kept)
  }
  if (typeof args.cmd === 'string') set('cmd', keptCommand(args.cmd))
  if (typeof args.input === 'string') set('input', keptPatch(args.input))
  if (SPAWN.test(name)) for (const key of SPAWNED) if (typeof args[key] === 'string') set(key, (args[key] as string).split('\n').filter((line) => MARKER.test(line)).join('\n'))
  return out ?? input
}

/** What no-polling compares calls by when their arguments lost something: the arguments as logged, hashed. */
export const callHash = (text: string) => createHash('sha256').update(text).digest('base64url').slice(0, 22)
