/** Deterministic reviewer attention. Test success never proves a whole file safe. */
import { riskPath, riskPatterns } from './depth'
import { git as runGit } from './proc'
import { type ReviewConfig } from './config'
import { classifyPath, type PathKind } from './paths'
import { filesOf, type Hunk } from './lite-misses'
import type { MechanicalSummary } from './mechanical'
import { escapeInline, sectionBody, sectionPattern } from './markdown'

export const READING_GROUPS = ['Read closely', 'Skim', 'Safe to skip'] as const
export interface ReadingFile {
  path: string
  kind: PathKind
  line: number
  at: 'head' | 'base'
  changed: number
  /** The file is deleted, or a hunk takes lines away (`removesLines`). An in-place edit is not a removal. */
  removed: boolean
  /** Net non-blank lines the removing hunks take away. Absent for a deleted file and for runs before #121. */
  removedLines?: number
  /** Base line ranges of the removing hunks, for matching explain's rows. Kept out of the guide's entries. */
  removedRanges?: [number, number][]
  risk: boolean
  excluded: boolean
  opaque?: boolean
}
export interface ReadingEntry extends ReadingFile {
  group: typeof READING_GROUPS[number]
  evidence: string[]
}

export function guideLocation(subject: { origin?: string; repository: string; base: string; head: string }, local: boolean): (file: ReadingFile) => string {
  return (file) => {
    const label = `${file.path}:${file.line}`
    if (local) {
      const fence = '`'.repeat(Math.max(0, ...Array.from(label.matchAll(/`+/g), ([s]) => s.length)) + 1)
      return `${fence} ${label} ${fence}`
    }
    const path = file.path.split('/').map((part) => encodeURIComponent(part).replace(/\(/g, '%28').replace(/\)/g, '%29')).join('/')
    return `[${clean(label)}](${subject.origin ?? 'https://github.com'}/${subject.repository}/blob/${subject[file.at]}/${path}#L${file.line})`
  }
}

const substantive = (lines: string[]) => lines.filter((line) => line.trim()).length

/**
 * Whether a `--unified=0` hunk takes lines away rather than editing them in place (#121): it
 * removes more non-blank lines than it adds, so a deleted guard next to an edited line still
 * counts. A one-for-one edit, a rename or a reformat with as many lines is not a removal.
 */
export function removesLines(hunk: Pick<Hunk, 'removed' | 'added'>): boolean {
  return substantive(hunk.removed) > substantive(hunk.added)
}

/** Capture at run start, before config or the working checkout can change. */
export function readingFiles(root: string, base: string, head: string, config: ReviewConfig, notes: string, excluded: string[] = []): ReadingFile[] {
  const git = (args: string[]) => runGit(['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--no-renames', ...args, base, head], {
    cwd: root, trim: false, maxBuffer: 256 * 1024 * 1024, stderr: 'pipe',
  })
  const changes = filesOf(git(['--unified=0']))
  return git(['--numstat', '-z']).split('\0').filter(Boolean).map((stat) => {
    const [, added, removed, path] = /^(\S+)\t(\S+)\t([\s\S]+)$/.exec(stat)!
    const change = changes.find((f) => (f.to ?? f.from) === path)
    const at = change?.to === null ? 'base' : 'head'
    const deleted = at === 'base'
    const removals = deleted ? [] : (change?.hunks ?? []).filter(removesLines)
    const first = deleted ? change?.hunks[0] : removals[0] ?? change?.hunks[0]
    return {
      path, kind: classifyPath(path, config), changed: (Number(added) || 0) + (Number(removed) || 0),
      line: Math.max(1, first?.[deleted ? 'oldStart' : 'newStart'] ?? 1), at,
      removed: deleted || removals.length > 0,
      ...(removals.length ? {
        removedLines: removals.reduce((n, h) => n + substantive(h.removed) - substantive(h.added), 0),
        removedRanges: removals.map((h): [number, number] => [h.oldStart, h.oldStart + Math.max(1, h.oldCount) - 1]),
      } : {}),
      opaque: added === '-' || removed === '-' || (Number(added) === 0 && Number(removed) === 0),
      risk: riskPath([path], riskPatterns(notes)) !== undefined, excluded: excluded.includes(path),
    }
  })
}

type GuideFinding = { path?: string; startLine?: number; category: string }

/** Whether `text` names `path` as a whole path, not as the tail or middle of a longer one. */
export function mentionsPath(text: string, path: string): boolean {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![\\w./-])${escaped}(?![\\w/-]|\\.\\w)`).test(text)
}

/** One data row of explain.md's "Removed behaviour" table (check-report's `removedBehaviourVerdicts`). */
export interface RemovedBehaviourRow { text: string; verdict: string; known: boolean }

/** Verdicts that account for a removal: the effect is still there, had none, or was meant to go. */
const SETTLED_VERDICTS = ['Replaced', 'Mechanical', 'Dropped on purpose']

/** How far a row's base line may sit from a removing hunk and still point at it: a link to the line above a block counts. */
const NEARBY_LINES = 2

/**
 * A row's text, or one of its cells, with Markdown escapes undone and each linked location
 * (`…/blob/<rev>/<path>#L4-L9`) spelled out as `path:4-9`, so `pathLocations` can read it.
 */
function spelled(text: string): string {
  const plain = text.replace(/\\([\\`*_[\]])/g, '$1')
  const linked = Array.from(plain.matchAll(/\/blob\/[^/\s)]+\/([^\s)#?]+)[^\s)#]*(?:#L(\d+)(?:-L?(\d+))?)?/g), ([, encoded, start, end]) => {
    let path = encoded
    try { path = decodeURIComponent(encoded) } catch { /* keep it encoded */ }
    return start ? `${path}:${start}${end ? `-${end}` : ''}` : path
  })
  return [plain, ...linked].join(' ')
}

/** Every place `text` names `path` as a whole path, with the line range that follows it (`path:4` or `path:4-9`), if any. */
function pathLocations(text: string, path: string): (readonly [number, number] | undefined)[] {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return Array.from(text.matchAll(new RegExp(`(?<![\\w./-])${escaped}(?::(\\d+)(?:-(\\d+))?)?(?![\\w/-]|\\.\\w)`, 'g')),
    ([, start, end]) => start ? [Number(start), Number(end ?? start)] as const : undefined)
}

/**
 * Whether `text` names `path` in full or by its file name alone (`save.ts` for `src/save.ts`, in prose
 * or under another directory). Used for gap and unknown rows, where a false match only keeps a file Read closely.
 */
function namesLoosely(text: string, path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return pathLocations(text, path).length > 0 || new RegExp(`(?<![\\w.-])${name}(?![\\w/-]|\\.\\w)`).test(text)
}

/** Whether a row's verdict cell starts with its verdict word, exactly, then a colon (`**Replaced**: …` included). */
function exactVerdict(row: RemovedBehaviourRow): boolean {
  const cells = row.text.split('|').slice(1, -1)
  const cell = (cells[cells.length - 1] ?? '').trim().replace(/[*_]+/g, '')
  return cell.startsWith(`${row.verdict}:`)
}

/** The first cell of a table row: "What it did (base)". */
const baseCell = (row: string) => row.split('|').slice(1, -1)[0] ?? ''

/**
 * Why a file needs reading because of removed behaviour, or how explain accounted for its removals (#121).
 * - A row with a gap or an unknown verdict that names the file anywhere, as the old code or its
 *   replacement, by full path or by file name alone, keeps it Read closely, even when no hunk counts
 *   as a removal. A settling verdict not spelled `Verdict: …` counts as unknown.
 * - A file with rewritten lines, none removed, that a Dropped on purpose row names stays Read closely: the PR changes that behaviour on purpose.
 * - A removal is settled only by Replaced, Mechanical or Dropped on purpose rows whose base cell links
 *   this file at the removing hunk's lines; a deleted file, or a run from before #121 with no ranges,
 *   needs a settled base-cell link to the file. Any removing hunk left over keeps it Read closely.
 */
function removalEvidence(file: ReadingFile, rows: RemovedBehaviourRow[]): { reason?: string; accounted?: string } {
  // A settling verdict counts only when spelled exactly as the skill asks (`Replaced: …`); anything
  // looser ("replaced only online") is read as an unknown verdict, which keeps the file Read closely.
  const numbered = rows.map((row, i) => ({ ...row, n: i + 1, known: row.known && (!SETTLED_VERDICTS.includes(row.verdict) || exactVerdict(row)) }))
  const cite = (list: typeof numbered) => list.map((row) => `row ${row.n}: ${row.known ? row.verdict : 'unknown verdict'}`).join(', ')
  const open = numbered.filter((row) => (!row.known || !SETTLED_VERDICTS.includes(row.verdict)) && namesLoosely(spelled(row.text), file.path))
  if (open.length) return { reason: `Removed behaviour not fully replaced (explain ${cite(open)})` }
  // Lines rewritten in place, not removed, leave nothing to match a row's base link to: a file such a row names
  // is where the PR deliberately changes behaviour, and a reviewer judges that, whatever the row says.
  if (!file.removed && file.kind !== 'docs' && file.kind !== 'generated') {
    const dropped = numbered.filter((row) => row.known && row.verdict === 'Dropped on purpose' && namesLoosely(spelled(row.text), file.path))
    if (dropped.length) return { reason: `Behaviour deliberately changed (explain ${cite(dropped)})` }
  }
  if (!file.removed) return {}
  const settling = numbered.filter((row) => row.known && SETTLED_VERDICTS.includes(row.verdict))
    .map((row) => ({ row, at: pathLocations(spelled(baseCell(row.text)), file.path) }))
    .filter(({ at }) => at.length)
  const ranges = file.at === 'base' ? undefined : file.removedRanges
  const covers = (range: [number, number]) => settling.filter(({ at }) =>
    at.some((lines) => lines && lines[0] <= range[1] + NEARBY_LINES && lines[1] >= range[0] - NEARBY_LINES))
  const uncovered = ranges ? ranges.filter((range) => !covers(range).length) : settling.length ? [] : [undefined]
  if (!uncovered.length) {
    const used = ranges ? settling.filter((s) => ranges.some((range) => covers(range).includes(s))) : settling
    return { accounted: `Removed lines accounted for in explain's Removed behaviour (${cite(used.map(({ row }) => row))})` }
  }
  const what = file.at === 'base' ? 'Deleted file'
    : file.removedLines ? `Net ${file.removedLines} fewer line${file.removedLines === 1 ? '' : 's'}` : 'Removed lines'
  const partly = ranges && uncovered.length < ranges.length ? `; explain's rows account for ${ranges.length - uncovered.length} of ${ranges.length} removals` : ''
  return { reason: `${what}: check the old behaviour and its replacement${partly}` }
}

/**
 * `concerns` are stage observations; like `unchecked`, they promote only the files they name. One naming no
 * file used to promote every source file, which on a real PR (poolproof #4403, 109 of 111 files) put a
 * one-line comment change under Read closely: the report says those concerns elsewhere (findings, Needs Deep).
 * `unchecked` are ledger items for work nobody did; they promote only the files they name, because
 * most record context or budget limits that say nothing about any one file.
 * `removedBehaviour` are explain's Removed behaviour rows (`removalEvidence`): a removal they settle no longer forces Read closely.
 */
export function buildReadingGuide(files: ReadingFile[], input: {
  findings?: GuideFinding[]; mechanical?: MechanicalSummary; concerns?: string[]; unchecked?: string[]; removedBehaviour?: RemovedBehaviourRow[]
}): ReadingEntry[] {
  const { mechanical, findings = [], concerns = [], unchecked = [], removedBehaviour = [] } = input
  return files.map(({ removedRanges, ...entry }): ReadingEntry => {
    const file: ReadingFile = { ...entry, ...(removedRanges ? { removedRanges } : {}) }
    const found = findings.filter((f) => f.path === file.path)
    const removal = removalEvidence(file, removedBehaviour)
    const reasons = [
      ...new Set(found.map((f) => `${f.category} finding`)),
      ...(file.risk ? ['Risk path'] : []),
      ...(removal.reason ? [removal.reason] : []),
      ...(file.excluded ? ['Excluded from the review diffs; coverage is unknown'] : []),
      ...(file.opaque ? ['No text change to inspect: check binary content or file metadata'] : []),
      ...concerns.filter((concern) => mentionsPath(concern, file.path)).map(() => 'Unresolved high-risk case or unexplained change'),
      ...unchecked.filter((item) => mentionsPath(item, file.path)).map(() => 'Not checked in this review'),
    ]
    if (reasons.length) return { ...entry, line: found[0]?.startLine ?? file.line, group: 'Read closely', evidence: [...new Set(reasons)] }
    const groups = mechanical?.groups.filter((g) => g.files.includes(file.path)) ?? []
    const exactRename = groups.length > 0 && groups.every((g) => !g.boundary && g.substitutions.every(({ from }) =>
      mechanical?.leftovers.some((left) => left.name === from && !left.failed && left.total === 0))) &&
      !mechanical?.residual.some((r) => r.path === file.path)
    const evidence = file.kind === 'docs' || file.kind === 'generated'
      ? [`Classified as ${file.kind} by the run's path rules`]
      : exactRename ? groups.map((g) => `Exact mechanical rename ${g.substitutions.map((s) => `${s.from} → ${s.to}`).join(', ')} across ${g.files.length} files; no residual hunks, boundary or old-name matches`) : []
    const accounted = removal.accounted ? [removal.accounted] : []
    return evidence.length ? { ...entry, group: 'Safe to skip', evidence: [...evidence, ...accounted] }
      : { ...entry, group: 'Skim', evidence: accounted.length ? accounted : ['No evidence requiring closer attention; coverage is not a safety guarantee'] }
  }).sort((a, b) => READING_GROUPS.indexOf(a.group) - READING_GROUPS.indexOf(b.group) || a.path.localeCompare(b.path))
}

/** Extract only actionable sections; none-notes never create an attention signal. */
export function guideConcerns(text: string, headings: string[]): string[] {
  return headings.flatMap((heading) => {
    const body = sectionBody(text, String.raw`${heading}[^\n]*\n`) ?? ''
    return body.split('\n').map((line) => line.replace(/^\s*[-*]\s*/, '').trim())
      .filter((line) => line && !/^\|[\s:|-]*$/.test(line) && !/^[_*(` ]*(?:none|n\/a|nothing|no (?:open|unexplained|untested))\b/i.test(line))
  })
}

const clean = (value: string) => escapeInline(value, { collapse: true })

export function guideMarkdown(guide: ReadingEntry[], location: (file: ReadingFile) => string, why: Record<string, string> = {}): string {
  if (new Set(guide.map((f) => f.path)).size !== guide.length) throw new Error('Reading guide must contain each changed file exactly once')
  if (guide.some((f) => f.group === 'Safe to skip' && !f.evidence.length)) throw new Error('Safe to skip requires evidence')
  const total = guide.reduce((n, f) => n + f.changed, 0)
  const close = guide.filter((f) => f.group === 'Read closely').reduce((n, f) => n + f.changed, 0)
  return ['## Reading guide', `Read closely: ${close} of ${total} changed lines (added + removed; binary files count as 0).`,
    ...READING_GROUPS.flatMap((group) => [
      `### ${group}`, ...guide.filter((f) => f.group === group).map((f) =>
        `- ${location(f)} — ${f.evidence.map(clean).join('; ')}${group === 'Read closely' && why[f.path] ? `; ${clean(why[f.path])}` : ''}`),
      ...(guide.some((f) => f.group === group) ? [] : ['_none_']),
    ]),
  ].join('\n')
}

/** The generated section must match the saved facts, including uniqueness and skip evidence. */
export function guideProblems(report: string, guide: ReadingEntry[], location: (file: ReadingFile) => string, why: Record<string, string> = {}): string[] {
  const sections = [...report.matchAll(sectionPattern(String.raw`Reading guide\s*\n`, { flags: 'gm', stopAt: String.raw`^---\s*$` }))]
  if (sections.length !== 1) return ['the report must contain exactly one generated Reading guide']
  const expected = guideMarkdown(guide, location, why)
  return sections[0][0].trim() === expected.trim() ? [] : ['Reading guide differs from stored evidence: every changed file must appear exactly once in its assigned group, with evidence for Safe to skip']
}

/** Preserve the agent's explanation but place highest-priority rows first. */
export function orderExplanation(summary: string, guide: ReadingEntry[]): string {
  const withoutFocus = summary.replace(sectionPattern(String.raw`Focus\s*\n`, { flags: 'gm' }), '').trim()
  return withoutFocus.replace(sectionPattern(String.raw`How it's built[^\n]*\n`), (_all, heading: string, body: string) => {
    const lines = body.split('\n')
    const rows = lines.filter((l) => /^\|/.test(l))
    const rank = (row: string) => Math.min(3, ...guide.filter((f) => row.replace(/\\([\\`*_\[\]])/g, '$1').includes(`${f.path}:`)).map((f) => READING_GROUPS.indexOf(f.group)))
    const ordered = rows.slice(2).sort((a, b) => rank(a) - rank(b))
    let index = 0
    return heading + lines.map((line) => /^\|/.test(line) && index++ >= 2 ? ordered.shift() : line).join('\n')
  })
}
