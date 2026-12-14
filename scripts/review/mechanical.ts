/**
 * Mechanical renames in a diff (#76). Routing counts distinct changes, not
 * diff locations: a rename that touches 188 files is one change.
 *
 *   mechanicalChanges   the routing diff in, rename groups, residual hunks,
 *                       distinct-change count and the paths still risk-checked out
 *   renameReason        routing's reason when a rename collapsed
 *   mechanicalMarkdown  the workspace's mechanical.md
 *
 * A hunk is mechanical only when the rename map, applied to its base lines,
 * gives exactly its head lines (whitespace ignored, as the routing diff
 * ignores it). Nothing is guessed: a hunk the map explains only partly
 * counts on its own. Pure: git output in, facts out.
 */
import { renameLabel } from './depth'
import { filesOf, type Hunk } from './lite-misses'

/** The workspace file the explain, audit and report stages read when a diff has a rename. */
export const MECHANICAL_FILE = 'mechanical.md'
/** Leftover occurrences listed per old name; the rest are counted. */
export const LEFTOVERS_SHOWN = 20

export interface Substitution {
  from: string
  to: string
  /** Occurrences replaced across the group's hunks. */
  count: number
}

/** A head location: path and line. */
export interface Location {
  path: string
  line: number
}

export interface RenameGroup {
  /** Most replaced first. */
  substitutions: Substitution[]
  /** Mechanical hunks the group explains. */
  hunks: number
  /** Head paths, sorted. */
  files: string[]
  /** Why the rename can break what the diff doesn't show. A group with a boundary doesn't collapse. */
  boundary?: Boundary
}

/** An old name that crosses a boundary: `name` `reason`, at a head location when one shows it. */
export interface Boundary {
  name: string
  reason: string
  at?: Location
}

export interface MechanicalChanges {
  /** Collapsed groups first, then those that cross a boundary. */
  groups: RenameGroup[]
  /** Hunks in no group: not part of a rename. */
  residual: Location[]
  /** Distinct changes: 1 per collapsed group, plus every other hunk, plus each file without hunks. */
  places: number
  /**
   * Each routed file with a change outside a collapsed rename, and the hunks
   * that change it (none for a pure rename, a mode change or a binary file).
   * Routing counts change regions from these (#120).
   */
  open: { path: string; hunks: Hunk[] }[]
  /** The routed paths risk paths still apply to: all but those every hunk of which is in a collapsed group. */
  riskPaths: string[]
}

/** Old identifier occurrences left at the head, as `git grep` found them. */
export interface Leftover {
  name: string
  total: number
  /** The first few, with their text. */
  at: (Location & { text: string })[]
  /** Set when the search failed: nothing is known. */
  failed?: true
}

export interface MechanicalSummary {
  groups: RenameGroup[]
  residual: Location[]
  leftovers: Leftover[]
}

/**
 * Words a substitution never renames: keywords, literals and built-in types.
 * `true → false` in 50 places is a logic change.
 */
const KEYWORDS = new Set(`
  true false null undefined nil None True False NaN Infinity this self super
  return if else elif elsif unless then end begin when and or not in is new delete typeof instanceof void
  let const var function func fn def class struct interface type enum trait impl mod use package import from export
  extends implements public private protected internal static readonly abstract final override virtual pub mut
  async await yield throw throws raise try catch except finally for foreach while do loop break continue
  switch case default match goto with as lambda pass go chan map range select defer
  int long short byte char float double decimal string str bool boolean number bigint symbol object any unknown never
`.split(/\s+/).filter(Boolean))

const IDENT = /^[A-Za-z_$][\w$]*$/
const TOKEN = /\d[\w.]*|[A-Za-z_$][\w$]*|\S/g

const renamable = (word: string) => word.length >= 2 && IDENT.test(word) && !KEYWORDS.has(word)
const squash = (line: string) => line.replace(/\s+/g, '')

/**
 * The identifier substitutions that turn one line into the other, or null
 * when anything but identifiers differs (a number, an operator, a token
 * added or removed).
 */
function lineSubstitutions(before: string, after: string): [string, string][] | null {
  const a = before.match(TOKEN) ?? []
  const b = after.match(TOKEN) ?? []
  if (a.length !== b.length) return null
  const out: [string, string][] = []
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue
    if (!IDENT.test(a[i]) || !IDENT.test(b[i])) return null
    out.push([a[i], b[i]])
  }
  return out
}

/** A line with every identifier the map names replaced, all at once (so swaps work). */
const applyMap = (line: string, map: Map<string, string>) =>
  line.replace(TOKEN, (token) => (IDENT.test(token) ? map.get(token) ?? token : token))

const identifiersOf = (line: string) => (line.match(TOKEN) ?? []).filter((token) => IDENT.test(token))

interface Entry { paths: string[]; head: string; hunks: Hunk[] }

/** The map's identifiers this hunk renames when the map explains all of it, else null. */
function explained(hunk: Hunk, map: Map<string, string>): Set<string> | null {
  if (!hunk.removed.length || hunk.removed.length !== hunk.added.length) return null
  const used = new Set<string>()
  for (let i = 0; i < hunk.removed.length; i++) {
    if (squash(applyMap(hunk.removed[i], map)) !== squash(hunk.added[i])) return null
    for (const name of identifiersOf(hunk.removed[i])) if (map.has(name)) used.add(name)
  }
  return used.size ? used : null
}

const DATA_FILE = /\.(?:json5?|ya?ml|toml|sql|graphql|gql|proto|prisma|env|properties|ini|csv)$|(?:^|\/)\.env(?:\.[^/]*)?$/i
const PROSE_FILE = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i
const EXPORT_LINE = /^\s*export\b|\bmodule\.exports\b|^\s*exports\.|\bpub(?:\([\w ]+\))?\s|\bpublic\s/
const ENV_NAME = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/

/** The text inside a line's string literals, up to a `//` comment outside them. */
function stringContents(line: string): string[] {
  const out: string[] = []
  let quote = ''
  let current = ''
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (!quote) {
      if (c === '/' && line[i + 1] === '/') break
      if (c === '"' || c === "'" || c === '`') {
        quote = c
        current = ''
      }
    } else if (c === '\\') {
      current += line.slice(i, i + 2)
      i++
    } else if (c === quote) {
      out.push(current)
      quote = ''
    } else current += c
  }
  if (quote) out.push(current)
  return out
}

/** A name escaped for a RegExp: identifiers hold no special character but `$`. */
const word = (name: string) => name.replace(/\$/g, '\\$')
const hasWord = (text: string, name: string) => new RegExp(`(?<![\\w$])${word(name)}(?![\\w$])`).test(text)

/**
 * Why renaming `from` in these lines can break what the diff doesn't show: an
 * export, a string or quoted key, a data or config file, or an env var name.
 */
function boundaryOf(name: string, lines: { path: string; line: number; text: string }[]): Boundary | undefined {
  if (name.length >= 4 && ENV_NAME.test(name)) return { name, reason: 'looks like an env var name' }
  for (const { path, line, text } of lines) {
    if (!hasWord(text, name)) continue
    const at = { path, line }
    if (DATA_FILE.test(path)) return { name, reason: 'is in a data or config file', at }
    if (PROSE_FILE.test(path)) continue
    if (EXPORT_LINE.test(text)) return { name, reason: 'is on an exported or public line', at }
    if (stringContents(text).some((s) => hasWord(s, name))) return { name, reason: 'is in a string or quoted key', at }
    if (new RegExp(`\\benv\\.${word(name)}(?![\\w$])`).test(text)) return { name, reason: 'is read from the environment', at }
  }
  return undefined
}

const DECLARING = 'function\\s*\\*?|def|fn|func|class|struct|interface|type|enum|trait|const|let|var|val|module|record|typedef|namespace|object|protocol|alias|macro'
const MODIFIERS = '(?:(?:public|private|protected|static|async|override|readonly|get|set)\\s+)*'

/**
 * Whether a line declares `name`: a declaring keyword before it, a Go method,
 * a method definition (`name(…) {`), or a key, field or assignment
 * (`name:`, `name =`, `this.name =`). A rename renames something the
 * repository declares, so its declaration changes in the same diff.
 */
export function declares(line: string, name: string): boolean {
  const n = `${word(name)}(?![\\w$])`
  return new RegExp(`(?<![\\w$])(?:${DECLARING})\\s+\\*?\\s*${n}`).test(line)
    || new RegExp(`(?<![\\w$])func\\s*\\([^)]*\\)\\s*${n}`).test(line)
    || new RegExp(`^\\s*${MODIFIERS}${n}\\s*(?:<[^>]*>)?\\s*\\(.*\\)[^(){]*\\{`).test(line)
    || new RegExp(`(?:(?<![\\w$.])|(?<![\\w$])(?:this|self)\\.)${n}\\s*(?::(?!:)|=(?![=>]))`).test(line)
}

/**
 * Whether the group's own removed lines prove `name` is renamed, not just
 * pointed elsewhere (`floor → ceil`): one of them declares it. Names that
 * only appear in prose files have no declaration and pass.
 */
function declared(name: string, lines: { path: string; text: string }[]): boolean {
  const code = lines.filter(({ path, text }) => !PROSE_FILE.test(path) && hasWord(text, name))
  return !code.length || code.some(({ text }) => declares(text, name))
}

/**
 * Rename groups and residual hunks in a `--unified=0 --ignore-all-space`
 * routing diff. `paths` are the routed paths (both sides of a rename).
 * `isNew(name)` says whether the base lacks a name: a substitution to a
 * name the base already had (`max → min`) points uses at another thing, so
 * it is not a rename.
 */
export function mechanicalChanges(
  diff: string, paths: string[], isNew: (name: string) => boolean = () => true, leftBehind: (name: string) => number = () => 0,
): MechanicalChanges {
  const entries: Entry[] = filesOf(diff).map((file) => ({
    paths: [...new Set([file.from, file.to].filter((p): p is string => p !== null))],
    head: file.to ?? file.from ?? '',
    hunks: file.hunks,
  }))
  const hunks = entries.flatMap((entry) => entry.hunks.map((hunk) => ({ entry, hunk })))

  // Candidates from every line pair that differs only in identifiers.
  const targets = new Map<string, Set<string>>()
  const sources = new Map<string, Set<string>>()
  for (const { hunk } of hunks) {
    if (hunk.removed.length !== hunk.added.length) continue
    hunk.removed.forEach((line, i) => {
      for (const [from, to] of lineSubstitutions(line, hunk.added[i]) ?? []) {
        targets.set(from, (targets.get(from) ?? new Set()).add(to))
        sources.set(to, (sources.get(to) ?? new Set()).add(from))
      }
    })
  }
  // One consistent map: a name renamed two ways, or two names merged into one, is dropped.
  const map = new Map<string, string>()
  for (const [from, tos] of targets) {
    const [to] = tos
    if (tos.size === 1 && sources.get(to)!.size === 1 && renamable(from) && renamable(to)) map.set(from, to)
  }

  const checked = new Map<string, boolean>()
  const fresh = (name: string) => {
    if (!checked.has(name)) checked.set(name, isNew(name))
    return checked.get(name)!
  }
  const left = new Map<string, number>()
  const stillUsed = (name: string) => {
    if (!left.has(name)) left.set(name, leftBehind(name))
    return left.get(name)!
  }
  let components: { hunks: typeof hunks; names: Set<string> }[]
  for (;;) {
    // Union the renames that share a mechanical hunk: `fooBar → fooBaz` and `FooBar → FooBaz` are one rename.
    const parent = new Map<string, string>()
    const find = (x: string): string => {
      while (parent.get(x) !== x) x = parent.get(x)!
      return x
    }
    const mechanical: { item: (typeof hunks)[number]; used: string[] }[] = []
    for (const item of hunks) {
      const used = explained(item.hunk, map)
      if (!used) continue
      const names = [...used]
      for (const name of names) if (!parent.has(name)) parent.set(name, name)
      for (const name of names.slice(1)) parent.set(find(name), find(names[0]))
      mechanical.push({ item, used: names })
    }
    const byRoot = new Map<string, { hunks: typeof hunks; names: Set<string> }>()
    for (const { item, used } of mechanical) {
      const root = find(used[0])
      const group = byRoot.get(root) ?? { hunks: [], names: new Set<string>() }
      group.hunks.push(item)
      for (const name of used) group.names.add(name)
      byRoot.set(root, group)
    }
    components = [...byRoot.values()].filter((group) => group.hunks.length >= 2)
    // A rename's new name is new, and the group's own removed lines declare its old one.
    const stale = components.flatMap((group) => {
      const lines = group.hunks.flatMap(({ entry, hunk }) => hunk.removed.map((text) => ({ path: entry.head, text })))
      // Far more uses of the old name survive at the head than the group replaced: a new field or setting read in its
      // place at some uses (`oldFlag → newFlag` where `oldFlag` is still live), not a rename. A few missed uses
      // stay a rename, and the leftovers section lists them.
      const replaced = (name: string) => lines.reduce((n, { text }) => n + identifiersOf(text).filter((word) => word === name).length, 0)
      return [...group.names].filter((name) => !fresh(map.get(name)!) || !declared(name, lines) || stillUsed(name) > 2 * replaced(name))
    })
    if (!stale.length) break
    for (const name of stale) map.delete(name)
  }

  const inGroup = new Set(components.flatMap((group) => group.hunks.map(({ hunk }) => hunk)))
  const groups = components.map((group): RenameGroup => {
    const lines = group.hunks.flatMap(({ entry, hunk }) =>
      hunk.removed.map((text, i) => ({ path: entry.head, line: hunk.newStart + i, text })))
    const substitutions = [...group.names].map((from) => ({
      from, to: map.get(from)!,
      count: lines.reduce((n, { text }) => n + identifiersOf(text).filter((word) => word === from).length, 0),
    })).sort((a, b) => b.count - a.count || a.from.localeCompare(b.from))
    const boundary = substitutions.map(({ from }) => boundaryOf(from, lines)).find(Boolean)
    return {
      substitutions, hunks: group.hunks.length,
      files: [...new Set(group.hunks.map(({ entry }) => entry.head))].sort(),
      ...(boundary ? { boundary } : {}),
    }
  })
  const collapsed = new Set(components.filter((_, i) => !groups[i].boundary).flatMap((group) => group.hunks.map(({ hunk }) => hunk)))

  let places = groups.filter((group) => !group.boundary).length
  const kept = new Set<string>()
  const quiet = new Set<string>()
  const open: MechanicalChanges['open'] = []
  for (const entry of entries) {
    const left = entry.hunks.filter((hunk) => !collapsed.has(hunk))
    places += entry.hunks.length ? left.length : 1
    for (const path of entry.paths) (entry.hunks.length && !left.length ? quiet : kept).add(path)
    if (left.length || !entry.hunks.length) open.push({ path: entry.head, hunks: left })
  }
  return {
    groups: [...groups.filter((g) => !g.boundary), ...groups.filter((g) => g.boundary)],
    residual: hunks.filter(({ hunk }) => !inGroup.has(hunk))
      .map(({ entry, hunk }) => ({ path: entry.head, line: Math.max(1, hunk.newStart) })),
    places,
    open,
    riskPaths: paths.filter((path) => kept.has(path) || !quiet.has(path)),
  }
}

const MAX_LISTED = 20
const at = ({ path, line }: Location) => `\`${path}:${line}\``
const listed = (locations: Location[]) => {
  const more = locations.length - MAX_LISTED
  return locations.slice(0, MAX_LISTED).map((l) => `- ${at(l)}`).join('\n') + (more > 0 ? `\n- … and ${more} more` : '')
}

/**
 * mechanical.md: the renames, the hunks outside them and old names left at
 * the head. Leftover lines are repository text, so they go in an untrusted
 * block (`block(kind, text)`).
 */
export function mechanicalMarkdown(summary: MechanicalSummary, block: (kind: string, text: string) => string): string {
  const collapsed = summary.groups.filter((group) => !group.boundary)
  const crossing = summary.groups.filter((group) => group.boundary)
  const describe = (group: RenameGroup) => [
    `### ${renameLabel(group)}`,
    `${group.hunks} hunks in ${group.files.length} file(s). Each hunk is exactly its base lines with these names replaced.`,
    ...group.substitutions.map(({ from, to, count }) => `- \`${from}\` → \`${to}\`: ${count} occurrence(s)`),
    ...(group.boundary ? [`\nCrosses a boundary: \`${group.boundary.name}\` ${group.boundary.reason}${group.boundary.at ? ` (${at(group.boundary.at)})` : ''}. Routing counted its hunks one by one, and risk paths apply to them.`] : []),
    `\nFiles: ${group.files.slice(0, MAX_LISTED).map((path) => `\`${path}\``).join(', ')}${group.files.length > MAX_LISTED ? `, … and ${group.files.length - MAX_LISTED} more` : ''}`,
  ].join('\n')
  const leftovers = summary.leftovers.map(({ name, total, at: found, failed }) => failed
    ? `- \`${name}\`: the search failed; search the head by hand.`
    : !total
    ? `- \`${name}\`: none left.`
    : `- \`${name}\`: ${total} left${total > found.length ? `, the first ${found.length} shown` : ''}.\n` +
      block('repository_text', found.map(({ path, line, text }) => `${path}:${line}: ${text.trim().slice(0, 160)}`).join('\n')))
  return [
    '# Mechanical changes',
    'Found by run start in the routing diff. A rename here is proven: applying it to each hunk\'s base lines gives exactly its head lines, whitespace aside. It still needs checking for what the diff doesn\'t show.',
    ...(collapsed.length ? ['\n## Renames', 'Routing counted each as one change.', ...collapsed.map((group) => '\n' + describe(group))] : []),
    ...(crossing.length ? ['\n## Renames that cross a boundary', 'A caller, stored data or another service may still use the old name. Check each one.', ...crossing.map((group) => '\n' + describe(group))] : []),
    `\n## Not part of a rename (${summary.residual.length} hunk(s))`,
    'Review these in full: a real change can hide among the renamed lines. Head locations.',
    summary.residual.length ? listed(summary.residual) : '_none_',
    '\n## Old names left at the head',
    'Whole-word matches at the head, outside generated and excluded files. Each may be a missed rename, or a different thing with the same name.',
    leftovers.length ? leftovers.join('\n') : '_none_',
  ].join('\n') + '\n'
}
