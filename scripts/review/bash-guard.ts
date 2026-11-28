/**
 * The headless Claude session's Bash guard (#105), run as a `PreToolUse`
 * hook from the launch's `--settings`:
 *
 *   "<cli>" headless-guard || exit 2      # the hook's command
 *
 * The launch allowlists `Bash(<cli> submit *)` and the like, and a rule's
 * trailing `*` also matches whatever follows the command: a redirect
 * (`> ../../x.json`), a chained command, a substitution. Under `dontAsk` that
 * runs without a prompt, so an agent a prompt-injected PR steers could write
 * anywhere the user can. `Edit(./**)` keeps the file tools in the workspace;
 * this keeps the shell there too.
 *
 * It is an allow-list: a command line passes only when it parses, in full,
 * as the small part of the shell a review needs, and every program in it is
 * one a review uses. Anything else is refused, so a shell feature the parser
 * doesn't know (a comment, `$'…'`, `${…}`, a zsh expansion) refuses the call
 * instead of hiding the rest of the line from it. What passes:
 *   - one simple command, or a pipeline of them joined by `|`;
 *   - words of letters, digits and `_ @ % + = : , . / ~ ^ * ? [ ] -`, single
 *     quotes, double quotes without `$` or backticks, and backslash escapes;
 *   - redirects: input from a file (`< f`), a heredoc (`<<'EOF'`, or `<<EOF`
 *     with no `$` or backtick in its body), a here-string, a descriptor copy
 *     (`2>&1`, `>&2`), and output to `/dev/null`, `/dev/stdout` or `/dev/stderr`;
 *   - a newline only inside quotes or to start a heredoc's body;
 *   - the programs in `PROGRAMS`, by bare name, or the launcher's own CLI by
 *     its path: none of them writes a file;
 *   - git only as `git show|cat-file|grep|ls-tree|diff`, without the options
 *     that write or run (`--output`, `-O`/`--open-files-in-pager`, and any
 *     abbreviation git would accept for them);
 *   - the CLI without `--out` (`render` and `export` write a file with it).
 * The stages' normal path passes: `printf '%s' '[…]' | "<cli>" finding add R
 * --json`, `git show SHA:path | head`, `"<cli>" submit …`.
 *
 * The hook fails closed: any error is a refusal. It never allows a call; the
 * session's permission rules still decide everything it doesn't refuse.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { toolRoot } from './cli'

/** The programs a headless review may run, by bare name. None writes a file. */
const PROGRAMS = new Set(['reviewkit', 'git', 'printf', 'echo', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'wc', 'cut', 'tr', 'jq', 'nl', 'ls', 'pwd'])

/** git's subcommands the launch allowlists: they read the repository. */
const GIT_SUBCOMMANDS = new Set(['show', 'cat-file', 'grep', 'ls-tree', 'diff'])

/** git options that write a file or run a program. git takes any unique prefix of a long option. */
const GIT_LONG = ['--output', '--open-files-in-pager']

/** Where an output redirect may point. */
const SINKS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr'])

/** What a word may hold outside quotes. */
const PLAIN = /[A-Za-z0-9_@%+=:,./~^*?[\]-]/

/** What to do instead, appended to every refusal. */
const INSTEAD = 'Run one command, or a pipe of them, with no redirect, substitution, chaining or comment: write files in the workspace with Write or Edit, read them with Read, and pass JSON on stdin with printf \'%s\' \'[…]\' | "<cli>" … --json.'

class Refusal extends Error {}
const refuse = (reason: string): never => { throw new Refusal(reason) }

interface Word { text: string; end: number; quoted: boolean }

/** One word from `at`: quotes and escapes removed. Refuses what the shell would expand. */
function wordAt(line: string, at: number): Word {
  let text = ''
  let quoted = false
  let i = at
  while (i < line.length) {
    const c = line[i]
    if (c === ' ' || c === '\t' || c === '\n' || c === '|' || c === '<' || c === '>' || c === ';' || c === '&' || c === '(' || c === ')') break
    if (c === "'") {
      const j = line.indexOf("'", i + 1)
      if (j < 0) refuse('it has an unclosed quote')
      text += line.slice(i + 1, j)
      quoted = true
      i = j + 1
    } else if (c === '"') {
      let j = i + 1
      for (; j < line.length && line[j] !== '"'; j++) {
        if (line[j] === '\\' && '$`"\\\n'.includes(line[j + 1] ?? '')) {
          if (line[j + 1] !== '\n') text += line[j + 1]
          j++
        } else if (line[j] === '$' || line[j] === '`') refuse(`it expands ${line[j]} inside double quotes`)
        else text += line[j]
      }
      if (j >= line.length) refuse('it has an unclosed quote')
      quoted = true
      i = j + 1
    } else if (c === '\\') {
      if (i + 1 >= line.length) refuse('it ends with a backslash')
      if (line[i + 1] !== '\n') {
        text += line[i + 1]
        quoted = true
      }
      i += 2
    } else if (PLAIN.test(c)) {
      // zsh expands a leading `=cmd` to a path; `=(…)` runs a command.
      if (c === '=' && i === at) refuse('it starts a word with =')
      text += c
      i++
    } else refuse(c === '#' ? 'it has a comment' : `it uses ${c} outside quotes`)
  }
  return { text, end: i, quoted }
}

/**
 * The commands of a pipeline, each its words, or a refusal. Only the grammar
 * the module comment lists; heredoc bodies are checked and dropped.
 */
export function parsePipeline(line: string): string[][] {
  const commands: string[][] = [[]]
  const heredocs: { delimiter: string; strip: boolean; expands: boolean }[] = []
  /** Where the last word ended, and whether it was a bare number: `2>` names a descriptor. */
  let last = { end: -1, number: false }
  const skip = (at: number) => { let i = at; while (line[i] === ' ' || line[i] === '\t') i++; return i }
  const target = (at: number) => {
    const word = wordAt(line, skip(at))
    if (!word.text && !word.quoted) refuse('it has a redirect without a target')
    return word
  }
  let i = 0
  while (i < line.length) {
    const c = line[i]
    const next = line[i + 1]
    if (c === ' ' || c === '\t') {
      i++
      continue
    }
    if (c === '\n') {
      if (!heredocs.length) {
        if (line.slice(i).trim()) refuse('it runs more than one command')
        break
      }
      // Each heredoc's body, in order. A line that trims to the delimiter ends it. In an unquoted heredoc the shell
      // first joins a line ending in \ with the next, so `E\` then `OF` would end it where this loop sees no
      // delimiter; such lines are refused, and with that no line ends a body later here than in the shell.
      let j = i + 1
      for (const { delimiter, strip, expands } of heredocs.splice(0)) {
        for (;;) {
          if (j >= line.length) refuse(`its heredoc has no ${delimiter} line`)
          const k = line.indexOf('\n', j)
          const text = line.slice(j, k < 0 ? undefined : k)
          j = k < 0 ? line.length : k + 1
          if (text.trim() === delimiter || (strip && text.replace(/^\t+/, '') === delimiter)) break
          if (expands && text.endsWith('\\')) refuse('it continues a line inside a heredoc; quote its delimiter')
          if (expands && /[$`]/.test(text.replace(/\\[\\$`]/g, ''))) refuse('it substitutes inside a heredoc; quote its delimiter')
        }
      }
      if (line.slice(j).trim()) refuse('it runs more than one command')
      break
    }
    if (c === '|') {
      if (next === '|') refuse('it chains commands with ||')
      if (next === '&') refuse('it pipes with |&')
      if (!commands.at(-1)!.length) refuse('it has an empty part of a pipeline')
      commands.push([])
      i++
      continue
    }
    if (c === '>' || c === '<' || (c === '&' && next === '>')) {
      // A number right before the operator names a descriptor, not an argument.
      if (last.end === i && last.number) commands.at(-1)!.pop()
      if (c === '<') {
        if (next === '>') refuse('it opens a file for writing with <>')
        if (next === '(') refuse('it substitutes a process')
        if (next === '&') {
          const word = target(i + 2)
          if (!/^(?:\d+|-)$/.test(word.text)) refuse(`it reads descriptor ${word.text}`)
          i = word.end
        } else if (next === '<' && line[i + 2] === '<') {
          i = target(i + 3).end // a here-string: a word, checked like any other
        } else if (next === '<') {
          const strip = line[i + 2] === '-'
          const word = target(i + (strip ? 3 : 2))
          heredocs.push({ delimiter: word.text, strip, expands: !word.quoted })
          i = word.end
        } else i = target(i + 1).end // input from a file: a read
      } else {
        let at = c === '&' ? i + 2 : i + 1
        // `>>` and `>|`. zsh's `>!` isn't taken: bash reads it as a file named !.
        const longer = line[at] === '>' || line[at] === '|'
        if (longer) at++
        if (line[at] === '(') refuse('it substitutes a process')
        // Only `>&N` copies a descriptor; zsh's `>>& word` and `>|& word` write stdout and stderr to a file named word.
        if (longer && line[at] === '&') refuse(`it redirects output with ${line.slice(i, at + 1)}`)
        const dup = c === '>' && line[at] === '&'
        const word = target(dup ? at + 1 : at)
        if (!(dup && /^(?:\d+|-)$/.test(word.text)) && !SINKS.has(word.text)) refuse(`it redirects output to ${word.text}`)
        i = word.end
      }
      last = { end: -1, number: false }
      continue
    }
    if (c === ';') refuse('it chains commands with ;')
    if (c === '&') refuse(next === '&' ? 'it chains commands with &&' : 'it runs a command in the background with &')
    if (c === '(' || c === ')') refuse('it runs a subshell')
    const word = wordAt(line, i)
    commands.at(-1)!.push(word.text)
    last = { end: word.end, number: !word.quoted && /^\d+$/.test(word.text) }
    i = word.end
  }
  if (heredocs.length) refuse('its heredoc has no body')
  if (commands.some((words) => !words.length)) refuse(commands.length > 1 ? 'it has an empty part of a pipeline' : 'it runs nothing')
  return commands
}

/** Why one command may not run: its program, or an option of it that writes or runs something. */
function commandRefusal(words: string[], cli: string): string | undefined {
  const [first, ...args] = words
  if (/^[A-Za-z_]\w*\+?=/.test(first)) return `it sets ${first.split('=')[0]} for the command`
  const program = first === cli ? 'reviewkit' : first
  if (!PROGRAMS.has(program)) return `it runs ${first}; a headless review runs only ${[...PROGRAMS].join(', ')} (the CLI by its own path)`
  if (program === 'git') {
    const [sub, ...rest] = args
    if (!GIT_SUBCOMMANDS.has(sub ?? '')) return `it runs git ${sub ?? ''}; a headless review runs only git ${[...GIT_SUBCOMMANDS].join(', ')}`
    for (const arg of rest) {
      if (arg === '--') break
      const name = arg.split('=')[0]
      if (name.startsWith('--') && name.length > 3 && GIT_LONG.some((option) => option.startsWith(name) || name.startsWith(option))) {
        return `git ${name} writes a file or runs a program`
      }
      if (/^-[^-]/.test(arg) && arg.includes('O')) return `git ${arg} (-O) runs a program`
    }
  }
  if (program === 'reviewkit') {
    const option = args.find((a) => /^--out(?:=|$)/.test(a))
    if (option) return `reviewkit ${option.split('=')[0]} writes a file`
  }
  return undefined
}

/**
 * Why the headless session may not run the Bash command `line`, or undefined
 * when the guard has nothing against it. Undefined isn't permission: the
 * session's allowlist still applies. `cli`: the launcher's own CLI, the one
 * program allowed by path.
 */
export function bashRefusal(line: string, cli = join(toolRoot(), 'bin', 'reviewkit')): string | undefined {
  try {
    for (const words of parsePipeline(line)) {
      const reason = commandRefusal(words, cli)
      if (reason) return reason
    }
    return undefined
  } catch (error) {
    if (error instanceof Refusal) return error.message
    throw error
  }
}

/**
 * The hook: reads the `PreToolUse` event on stdin and, for a Bash call the
 * guard refuses, exits 2 with the reason on stderr, which Claude Code shows
 * the agent. Anything it can't read is refused the same way.
 */
export function main(): void {
  let refusal: string | undefined
  try {
    const event = JSON.parse(readFileSync(0, 'utf8')) as { tool_name?: unknown; tool_input?: { command?: unknown } }
    if (event.tool_name !== 'Bash') return
    const command = event.tool_input?.command
    refusal = typeof command === 'string' ? bashRefusal(command) : 'the call has no command'
  } catch (error) {
    refusal = `the guard could not read the call (${(error as Error).message})`
  }
  if (refusal === undefined) return
  console.error(`ReviewKit refused this command in a headless review: ${refusal}. ${INSTEAD}`)
  process.exit(2)
}
