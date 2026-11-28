/**
 * Reading the command lines and scripts in a tool call's arguments, without
 * running them: shared by the log parsers (logs.ts, which leave the contents
 * of written files out of what they keep, #168) and trace-check.ts (which
 * reads the paths a call touches). No expansion: a path built from a variable
 * stays as written.
 */
import { basename } from 'node:path'

export interface ShellCommand {
  words: string[]
  /** `< file` */
  reads: string[]
  /** `> file`, `>> file` */
  writes: string[]
  /** The bodies of the command's heredocs, in order. */
  heredocs?: string[]
  /** Where each body sits in the line: from its first character to the start of its delimiter line. */
  bodies?: [number, number][]
  /** Where each of `words` sits in the line, quotes included. */
  spans: [number, number][]
}

/**
 * Split a command line into simple commands. Quotes are removed, heredoc
 * bodies kept apart from the words, and redirect targets too. No expansion.
 */
export function shellCommands(line: string): ShellCommand[] {
  const out: ShellCommand[] = []
  let words: string[] = []
  let spans: [number, number][] = []
  let reads: string[] = []
  let writes: string[] = []
  let word: string | null = null
  // Where the word being read started, and where the character being read is.
  let from = 0
  let at = 0
  let redirect: 'in' | 'out' | 'heredoc' | 'skip' | null = null
  // Each pending heredoc's delimiter, and the index its command takes in `out`.
  const heredocs: { delimiter: string; owner: number }[] = []
  const endWord = () => {
    if (word === null) return
    if (redirect === 'in') reads.push(word)
    else if (redirect === 'out') writes.push(word)
    else if (redirect === 'heredoc') heredocs.push({ delimiter: word, owner: out.length })
    else if (redirect === null) {
      words.push(word)
      spans.push([from, at])
    }
    redirect = null
    word = null
  }
  const endCommand = () => {
    endWord()
    if (words.length || reads.length || writes.length) out.push({ words, reads, writes, spans })
    words = []
    spans = []
    reads = []
    writes = []
  }
  const arithmetic = arithmeticIn(line)
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    at = i
    if (word === null) from = i
    if ((c === '<' || c === '>') && arithmetic[i]) {
      // A shift or comparison in `$((…))`, not a heredoc or redirect.
      word = (word ?? '') + c
    } else if (c === '#' && word === null) {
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
        let end = line.length
        while (j < line.length) {
          const k = line.indexOf('\n', j)
          const text = line.slice(j, k < 0 ? undefined : k)
          if (text.trim() === delimiter) {
            end = j
            j = k < 0 ? line.length : k + 1
            break
          }
          j = k < 0 ? line.length : k + 1
          body.push(text)
        }
        const cmd = out[owner]
        if (cmd) {
          (cmd.heredocs ??= []).push(body.join('\n'))
          ;(cmd.bodies ??= []).push([i + 1, end])
        }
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
  at = line.length
  endCommand()
  return out
}

/**
 * Which characters of `line` are arithmetic, `$((…))`, outside any command
 * substitution in it: there `<` and `>` are operators. Everything else is
 * parsed as it was, so `$(( $(wc -l < f) + 1 ))` still reads `f`. A `$((`
 * never closed marks nothing.
 */
function arithmeticIn(line: string): Uint8Array {
  const out = new Uint8Array(line.length)
  for (let i = line.indexOf('$(('); i >= 0; i = line.indexOf('$((', i + 1)) {
    if (out[i]) continue
    // Each open parenthesis, and whether it opened a command substitution.
    const open: boolean[] = []
    let end = -1
    for (let j = i + 1; j < line.length; j++) {
      if (line[j] === '(') open.push(line[j - 1] === '$' && j !== i + 1 && line[j + 1] !== '(')
      else if (line[j] === ')') {
        open.pop()
        if (!open.length) {
          end = j
          break
        }
      }
    }
    if (end < 0) continue
    open.length = 0
    for (let j = i + 1; j <= end; j++) {
      if (line[j] === '(') open.push(line[j - 1] === '$' && j !== i + 1 && line[j + 1] !== '(')
      else if (line[j] === ')') open.pop()
      else if (!open.includes(true)) out[j] = 1
    }
  }
  return out
}

/** A shell, which runs its script or heredoc as commands. */
export const SHELL = /^(?:ba|z|da|k)?sh$/

const PREFIXES = ['sudo', 'command', 'env', 'exec', 'time', 'nice', '!', '{', 'if', 'then', 'else', 'elif', 'while', 'until', 'do']

/** Wrappers that run the command after their own options (and, for `timeout`, its duration), and the options that take a value. */
const WRAPPERS: Record<string, { value: RegExp; operand?: true }> = {
  timeout: { value: /^(?:-[sk]|--signal|--kill-after)$/, operand: true },
  nohup: { value: /^$/ },
  xargs: { value: /^(?:-[IndPLEsa]|--(?:max-args|max-procs|max-lines|max-chars|delimiter|arg-file|eof|process-slot-var))$/ },
}

/** The program a simple command runs, past variable assignments, wrappers and shell keywords. */
export function programOf(words: string[]): { program: string; args: string[] } {
  let i = 0
  for (;;) {
    while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || PREFIXES.includes(words[i]))) i++
    const wrapper = WRAPPERS[basename(words[i] ?? '')]
    if (!wrapper) break
    i++
    // Its options, a value after those that take one (`--signal KILL`; `--signal=KILL` is one word), up to `--`.
    while (words[i]?.startsWith('-')) {
      if (words[i++] === '--') break
      if (wrapper.value.test(words[i - 1])) i++
    }
    if (wrapper.operand) i++
  }
  return { program: basename(words[i] ?? ''), args: words.slice(i + 1) }
}

/** The index in `words` of the program `programOf` finds. */
export function programAt(words: string[]): number {
  return words.length - programOf(words).args.length - 1
}

/** The files a simple command writes: its redirects, and `tee`'s files. */
export function writesOf({ words, writes }: ShellCommand): string[] {
  const { program, args } = programOf(words)
  return [...writes, ...(program === 'tee' ? args.filter((a) => !a.startsWith('-')) : [])]
}

/**
 * A JavaScript (or JSON) string literal from its opening quote at `at`: its
 * value and the index just past its closing quote. `'…'`, `"…"` or a template
 * without substitutions. `cut`: the text may end before the closing quote;
 * return what came before the cut.
 */
export function jsLiteral(text: string, at: number, cut = false): { value: string; end: number } | undefined {
  const quote = text[at]
  if (!quote || !`'"\``.includes(quote)) return undefined
  const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' }
  let out = ''
  for (let i = at + 1; i < text.length; i++) {
    const c = text[i]
    if (c === quote) return { value: out, end: i + 1 }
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
  return cut ? { value: out, end: text.length } : undefined
}

/** `jsLiteral`'s value. */
export const jsString = (text: string, at: number, cut = false): string | undefined => jsLiteral(text, at, cut)?.value

/** Where each `tools.exec_command({cmd: "…"})` in a Codex code-mode script has its command's literal. */
export const EXEC_CMD = /\btools\.exec_command\s*\(\s*\{[^]*?\bcmd["']?\s*:\s*/g
/** Where each `tools.apply_patch("…")` has its patch's literal. */
export const APPLY_PATCH = /\btools\.apply_patch\s*\(\s*/g

/**
 * The commands a Codex code-mode `exec` call runs: its script calls
 * `tools.exec_command({cmd: "…"})`, once or more. Undefined when it runs none.
 */
export function codeModeLine(script: string): string | undefined {
  const lines: string[] = []
  for (const m of script.matchAll(EXEC_CMD)) {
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
export function shellLine(input: unknown): string | undefined {
  if (typeof input === 'string') return codeModeLine(input)
  const args = input as { cmd?: unknown; command?: unknown } | null
  if (typeof args?.cmd === 'string') return args.cmd
  const c = args?.command
  if (typeof c === 'string') return c
  if (!Array.isArray(c) || !c.length || !c.every((a) => typeof a === 'string')) return undefined
  if (SHELL.test(basename(c[0])) && /^-\w*c$/.test(c[1] ?? '')) return c.slice(2).join(' ')
  return c.map((a) => (/[\s'"]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a)).join(' ')
}

/**
 * The files an `apply_patch` patch adds, changes or deletes. In a Codex
 * code-mode script the patch is a string literal, its newlines escaped.
 */
export const unescapeLines = (text: string) => text.replace(/(?:\\r)?\\n/g, '\n')
export const patchFiles = (patch: string) => [...unescapeLines(patch).matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)].map((m) => (m[1] ?? m[2]).trim())
