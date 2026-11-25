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
 * this keeps the shell there too, by refusing any Bash call that could write a
 * file or run a second program:
 *   - an output redirect to anything but `/dev/null` (a descriptor copy such
 *     as `2>&1` stays), `<>`, `tee`;
 *   - command or process substitution, `$(…)`, backticks, `<(…)`, `>(…)`, and
 *     zsh's parameter flags (`${(e)…}` evaluates), also inside double quotes
 *     and unquoted heredocs, where the shell still runs them;
 *   - a second command: `;`, `&&`, `||`, `&`, a newline, a subshell;
 *   - a leading variable assignment (`GIT_EXTERNAL_DIFF=… git diff`);
 *   - options that write or run: git's `--output` and `-O`/`--open-files-in-pager`,
 *     and the CLI's `--out`, `--open` and `--html`.
 * A pipeline stays, because the review skills record findings and evidence
 * with `printf '%s' '[…]' | "<cli>" finding add R --json`, as long as every
 * part of it only reads or prints (`FILTERS`).
 *
 * The hook fails closed: any error is a refusal. It never allows a call; the
 * session's permission rules still decide everything it doesn't refuse.
 */
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { programOf, shellCommands } from './trace-check'

/** What a part of a pipeline may run: programs that read and print, git, and the CLI. None writes a file. */
const FILTERS = new Set(['printf', 'echo', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'wc', 'cut', 'tr', 'jq', 'nl', 'git', 'reviewkit'])

/** Where an output redirect may point. */
const SINKS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr'])

/** What to do instead, appended to every refusal. */
const INSTEAD = 'Run each command on its own, with no redirect, substitution or chaining: write files in the workspace with Write or Edit, and pass JSON on stdin with printf \'%s\' \'[…]\' | "<cli>" … --json.'

/**
 * Read one word from `at`, quotes removed: a redirect's target or a heredoc's
 * delimiter. `quoted`: any part of it was quoted or escaped.
 */
function wordAt(line: string, at: number): { word: string; end: number; quoted: boolean } {
  let i = at
  while (line[i] === ' ' || line[i] === '\t') i++
  let word = ''
  let quoted = false
  for (; i < line.length; i++) {
    const c = line[i]
    if (c === "'" || c === '"') {
      const j = line.indexOf(c, i + 1)
      if (j < 0) throw new Error('an unclosed quote')
      word += line.slice(i + 1, j)
      quoted = true
      i = j
    } else if (c === '\\' && i + 1 < line.length) {
      word += line[++i]
      quoted = true
    } else if (/[\s;&|<>()`]/.test(c)) break
    else word += c
  }
  return { word, end: i, quoted }
}

/**
 * Why the shell syntax of `line` can write a file or run a second command,
 * or undefined. Scans the raw text: what the shell runs even inside double
 * quotes and unquoted heredocs, which `shellCommands` keeps as plain words.
 */
function syntaxRefusal(line: string): string | undefined {
  const heredocs: { delimiter: string; strip: boolean; expands: boolean }[] = []
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    const next = line[i + 1]
    if (c === "'") {
      const j = line.indexOf("'", i + 1)
      if (j < 0) return 'it has an unclosed quote'
      i = j
    } else if (c === '"') {
      let j = i + 1
      for (; j < line.length && line[j] !== '"'; j++) {
        if (line[j] === '\\') j++
        else if (line[j] === '`' || (line[j] === '$' && line[j + 1] === '(')) return 'it substitutes a command inside double quotes'
        // zsh's parameter flags: `(e)` evaluates the value, so "${(e):-\$(cmd)}" runs cmd. The Bash tool may run in zsh.
        else if (line.startsWith('${(', j)) return 'it uses a zsh parameter flag inside double quotes'
      }
      if (j >= line.length) return 'it has an unclosed quote'
      i = j
    } else if (c === '\\') {
      i++ // an escaped character, or a line continuation
    } else if (c === '`' || (c === '$' && next === '(')) {
      return 'it substitutes a command'
    } else if (c === ';') {
      return 'it chains commands with ;'
    } else if (c === '&') {
      if (next === '&') return 'it chains commands with &&'
      if (next === '>') {
        const { word } = wordAt(line, i + (line[i + 2] === '>' ? 3 : 2))
        if (!SINKS.has(word)) return `it redirects output to ${word || 'a file'}`
        i++
        continue
      }
      return 'it runs a command in the background with &'
    } else if (c === '|') {
      if (next === '|') return 'it chains commands with ||'
      if (next === '&') return 'it pipes with |&'
    } else if (c === '(' || c === ')') {
      return line[i - 1] === '<' || line[i - 1] === '>' ? 'it substitutes a process' : 'it runs a subshell'
    } else if (c === '>') {
      let at = i + 1
      if (line[at] === '>' || line[at] === '|') at++
      if (line[at] === '(') return 'it substitutes a process'
      // `>&2`, `2>&1`, `>&-` copy a descriptor; `>& file` writes the file.
      const dup = line[at] === '&'
      const { word, end } = wordAt(line, dup ? at + 1 : at)
      if (!(dup && /^(?:\d+|-)$/.test(word)) && !SINKS.has(word)) return `it redirects output to ${word || 'a file'}`
      i = end - 1
    } else if (c === '<') {
      if (next === '>') return 'it opens a file for writing with <>'
      if (next === '(') return 'it substitutes a process'
      if (next === '<' && line[i + 2] === '<') {
        i += 2 // a here-string: its word is scanned like any other
      } else if (next === '<') {
        const strip = line[i + 2] === '-'
        const { word, end, quoted } = wordAt(line, i + (strip ? 3 : 2))
        if (!word) return 'it has a heredoc without a delimiter'
        heredocs.push({ delimiter: word, strip, expands: !quoted })
        i = end - 1
      }
    } else if (c === '\n') {
      if (!heredocs.length) {
        if (line.slice(i).trim()) return 'it runs more than one command'
        break
      }
      // Each pending heredoc's body, up to its delimiter line. An unquoted delimiter's body is expanded.
      let j = i + 1
      for (const { delimiter, strip, expands } of heredocs.splice(0)) {
        for (;;) {
          if (j >= line.length) break
          const k = line.indexOf('\n', j)
          const text = line.slice(j, k < 0 ? undefined : k)
          j = k < 0 ? line.length : k + 1
          if ((strip ? text.replace(/^\t+/, '') : text) === delimiter) break
          if (expands && /`|\$\(|\$\{\(/.test(text.replace(/\\[\\`$]/g, ''))) return 'it substitutes a command inside a heredoc'
        }
      }
      if (line.slice(j).trim()) return 'it runs more than one command'
      break
    }
  }
  return undefined
}

/** Why one simple command of the line, as `shellCommands` splits it, may write or run something; `piped`: it is part of a pipeline. */
function commandRefusal(words: string[], piped: boolean): string | undefined {
  if (words.length && /^[A-Za-z_]\w*\+?=/.test(words[0])) return `it sets ${words[0].split('=')[0]} for the command`
  const { program, args } = programOf(words)
  if (!program) return undefined
  if (program !== basename(words[0] ?? '')) return `it runs ${program} through ${words[0]}`
  if (program === 'tee') return 'it writes a file with tee'
  if (piped && !FILTERS.has(program)) return `${program} can't be part of a pipeline here`
  if (program === 'git') {
    if (args[0]?.startsWith('-')) return `it passes git the global option ${args[0]}`
    const option = args.find((a) => /^--output(?:=|$)|^--open-files-in-pager|^-O/.test(a))
    if (option) return `git ${option.split('=')[0]} writes a file or runs a program`
  }
  if (program === 'reviewkit') {
    const option = args.find((a) => /^--(?:out|open|html)(?:=|$)/.test(a))
    if (option) return `reviewkit ${option.split('=')[0]} writes or opens a file`
  }
  return undefined
}

/**
 * Why the headless session may not run the Bash command `line`, or undefined
 * when the guard has nothing against it. Undefined isn't permission: the
 * session's allowlist still applies.
 */
export function bashRefusal(line: string): string | undefined {
  const syntax = syntaxRefusal(line)
  if (syntax) return syntax
  // The line has no separator but `|` now, so each command `shellCommands` returns is one part of a pipeline.
  const commands = shellCommands(line)
  for (const { words } of commands) {
    const reason = commandRefusal(words, commands.length > 1)
    if (reason) return reason
  }
  return undefined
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
