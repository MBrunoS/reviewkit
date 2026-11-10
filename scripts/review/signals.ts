// Deterministic facts pulled from a PR's source diff, for the explainer to
// check the author's template claims against ("Schema: none", "Outbound
// messaging: n/a", the callers listed under Blast radius). Pure — the diff text
// in, facts out — so it's unit-tested directly (tests/unit/review/signals.test.ts).
// The built-in signals (env vars, changed symbols, removed behaviour) work on
// any JS/TS codebase; project-specific ones come from `signals` rules in
// `.reviewkit/config.json`. A miss means "no signal", never "proven absent".
import type { SignalRule } from './config'

export interface FileDiff {
  path: string
  added: string[]
  removed: string[]
  /** Enclosing declarations git printed in hunk headers (`@@ … @@ export function foo(`). */
  hunkContexts: string[]
  /** Each removed line with its line number at the base and the enclosing declaration git printed for its hunk. */
  removedAt: { line: number; text: string; context: string }[]
  addedAt: { text: string; context: string }[]
  deleted: boolean
}

/**
 * A run of removed code that wasn't just rewritten in place. Whatever it did,
 * something else now has to do, or the PR meant to stop doing it.
 */
export interface RemovedBlock {
  path: string
  /** First and last line at the base. */
  from: number
  to: number
  context: string
  lines: string[]
  /** Other places (file › declaration) where the diff adds one of these lines: candidates for "who does it now". */
  reappearsIn: string[]
}

/** What one project rule found: changed files, or added lines that match. */
export interface RuleHit {
  title: string
  /** Changed files (file-only rules) or `path: line` for added-line rules. */
  hits: string[]
  /** The rule's note, when it has hits and its `unless…` condition didn't show up. */
  warning?: string
}

export interface Signals {
  envVarsAdded: string[]
  envVarsRemoved: string[]
  rules: RuleHit[]
  /** Exported (or top-level) symbols declared or edited in the diff, by file. */
  changedSymbols: { path: string; name: string }[]
}

export function parseDiff(diff: string): FileDiff[] {
  const files: FileDiff[] = []
  let cur: FileDiff | undefined
  let baseLine = 0
  let context = ''
  for (const line of diff.split('\n')) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
    if (header) {
      cur = { path: header[2], added: [], removed: [], hunkContexts: [], removedAt: [], addedAt: [], deleted: false }
      files.push(cur)
      continue
    }
    if (!cur) continue
    if (line.startsWith('deleted file mode')) cur.deleted = true
    if (line.startsWith('+++') || line.startsWith('---')) continue
    const hunk = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@ ?(.*)$/.exec(line)
    if (hunk) {
      baseLine = Number(hunk[1])
      context = hunk[2] ?? ''
      if (context) cur.hunkContexts.push(context)
      continue
    }
    if (line.startsWith('+')) {
      cur.added.push(line.slice(1))
      cur.addedAt.push({ text: line.slice(1), context })
    } else if (line.startsWith('-')) {
      cur.removed.push(line.slice(1))
      cur.removedAt.push({ line: baseLine, text: line.slice(1), context })
      baseLine++
    } else if (line.startsWith(' ')) baseLine++
  }
  return files
}

// Lines that carry no behaviour of their own: braces, blank lines, comments, imports.
const isNoise = (l: string) => {
  const t = l.trim()
  return (
    !/[A-Za-z0-9]/.test(t) ||
    /^(\/\/|\/\*|\*|#|import\s|from\s+\S+\s+import\s|use\s|package\s|require(_relative)?[\s(]|export\s+(\*|\{)|\}\s*from\s)/.test(t) ||
    /^(return|else|break|continue|try|finally|default:)\s*[;{]?$/.test(t)
  )
}
const normalize = (l: string) => l.replace(/\s+/g, ' ').trim().replace(/[;,]$/, '')

const declName = (context: string) => firstGroup(CONTEXT_DECL_RE.exec(context)) ?? context.trim().slice(0, 40)

/**
 * Removed code, grouped into runs, minus what was only rewritten in place: a
 * line re-added (after normalizing whitespace) in the same file and the same
 * enclosing declaration is a reformat and is left out. A line re-added
 * anywhere else is kept, with where it went, because that is a responsibility
 * moving, which is exactly what needs checking. Deleted files are one block.
 * Code files only.
 */
export function removedBlocks(files: FileDiff[]): RemovedBlock[] {
  const code = files.filter((f) => isCode(f.path))
  const addedWhere = new Map<string, Set<string>>() // normalized line → "file › decl"
  for (const f of code) {
    for (const a of f.addedAt) {
      const key = normalize(a.text)
      if (!addedWhere.has(key)) addedWhere.set(key, new Set())
      addedWhere.get(key)!.add(`${f.path} › ${declName(a.context)}`)
    }
  }
  const blocks: RemovedBlock[] = []
  for (const f of code) {
    if (f.deleted) {
      const kept = f.removedAt.filter((r) => !isNoise(r.text))
      if (kept.length) {
        blocks.push({ path: f.path, from: 1, to: f.removedAt.length, context: '(file deleted)', lines: kept.map((r) => r.text), reappearsIn: [] })
      }
      continue
    }
    let run: RemovedBlock | undefined
    for (const r of f.removedAt) {
      if (isNoise(r.text)) continue
      const here = `${f.path} › ${declName(r.context)}`
      const where = addedWhere.get(normalize(r.text)) ?? new Set<string>()
      if (where.has(here)) continue // rewritten in place
      if (run && r.context === run.context && r.line - run.to <= 3) {
        run.to = r.line
        run.lines.push(r.text)
      } else {
        run = { path: f.path, from: r.line, to: r.line, context: r.context, lines: [r.text], reappearsIn: [] }
        blocks.push(run)
      }
      for (const w of where) if (!run.reappearsIn.includes(w)) run.reappearsIn.push(w)
    }
  }
  return blocks
}

// JS/TS, Python, Go, Ruby, Rust, PHP. Lowercase names are left out on purpose:
// too many false hits on ordinary map lookups.
const ENV_RE =
  /process\.env\.([A-Z][A-Z0-9_]+)|process\.env\[['"]([A-Z][A-Z0-9_]+)['"]\]|import\.meta\.env\.([A-Z][A-Z0-9_]+)|os\.environ(?:\.get)?[\[(]\s*['"]([A-Z][A-Z0-9_]+)['"]|os\.getenv\(\s*['"]([A-Z][A-Z0-9_]+)['"]|os\.(?:Getenv|LookupEnv)\(\s*"([A-Z][A-Z0-9_]+)"|ENV(?:\.fetch\(|\[)\s*['"]([A-Z][A-Z0-9_]+)['"]|env::var\(\s*"([A-Z][A-Z0-9_]+)"|getenv\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g
// Exported/top-level declarations. JS/TS `export …`; Python, Ruby and Elixir
// `def`/`class` at column 0; Go `func`/`type`; Rust `pub fn|struct|enum|trait`.
const DECL_RE = new RegExp(
  [
    /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.source,
    /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/.source,
    /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/.source,
    /^type\s+([A-Z]\w*)\s/.source,
    /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_]\w*)/.source,
  ].join('|'),
)
// The enclosing declaration git prints in a hunk header.
const CONTEXT_DECL_RE =
  /(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|class|def|func(?:\s+\([^)]*\))?|fn)\s+([A-Za-z_$][\w$]*)/

const firstGroup = (m: RegExpExecArray | null) => m?.slice(1).find(Boolean)

const isCode = (p: string) => /\.([cm]?[jt]sx?|py|go|rb|ex|exs|rs|java|kt|swift|php|cs|scala|vue|svelte)$/.test(p)

function envNames(lines: string[]): Set<string> {
  const names = new Set<string>()
  for (const l of lines) for (const m of l.matchAll(ENV_RE)) names.add(m.slice(1).find(Boolean)!)
  return names
}

export function applyRule(rule: SignalRule, files: FileDiff[]): RuleHit {
  const inScope = files.filter((f) => new RegExp(rule.files).test(f.path))
  const added = rule.added ? new RegExp(rule.added) : undefined
  const hits = added
    ? inScope.flatMap((f) => f.added.filter((l) => added.test(l)).map((l) => `${f.path}: ${l.trim().slice(0, 160)}`))
    : inScope.map((f) => f.path)
  const unlessFiles = rule.unlessFiles ? new RegExp(rule.unlessFiles) : undefined
  const unlessLines = rule.unlessLines ? new RegExp(rule.unlessLines) : undefined
  const covered =
    (unlessFiles && files.some((f) => unlessFiles.test(f.path))) ||
    (unlessLines && files.some((f) => [...f.added, ...f.removed].some((l) => unlessLines.test(l))))
  return { title: rule.title, hits, warning: hits.length && rule.note && !covered ? rule.note : undefined }
}

export function extractSignals(files: FileDiff[], rules: SignalRule[] = []): Signals {
  const code = files.filter((f) => isCode(f.path))
  const added = code.flatMap((f) => f.added)
  const removed = code.flatMap((f) => f.removed)

  const envAdded = envNames(added)
  const envRemoved = envNames(removed)

  const changedSymbols: Signals['changedSymbols'] = []
  for (const f of code) {
    const names = new Set<string>()
    for (const l of [...f.added, ...f.removed]) {
      const name = firstGroup(DECL_RE.exec(l))
      if (name) names.add(name)
    }
    for (const c of f.hunkContexts) {
      const name = firstGroup(CONTEXT_DECL_RE.exec(c))
      if (name) names.add(name)
    }
    for (const name of names) changedSymbols.push({ path: f.path, name })
  }

  return {
    envVarsAdded: [...envAdded].filter((n) => !envRemoved.has(n)).sort(),
    envVarsRemoved: [...envRemoved].filter((n) => !envAdded.has(n)).sort(),
    rules: rules.map((r) => applyRule(r, files)),
    changedSymbols,
  }
}

/** Explicit exports and route declarations removed from their original file. */
export function removedSurfaces(files: FileDiff[]): string[] {
  const surface = /^\s*(?:export\s|(?:[\w.]+\.)?(?:get|post|put|patch|delete|route|all)\s*\(\s*['"`])/
  return files.filter((file) => isCode(file.path)).flatMap((file) => {
    const additions = new Set(file.added.map(normalize))
    return file.removedAt.filter((line) => surface.test(line.text) && !additions.has(normalize(line.text)))
      .map((line) => `\`${file.path}:${line.line}\` \`${line.text.trim().slice(0, 160)}\``)
  })
}
