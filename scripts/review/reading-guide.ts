/** Deterministic reviewer attention. Test success never proves a whole file safe. */
import { execFileSync } from 'node:child_process'
import { chooseDepth, riskPatterns } from './depth'
import { type ReviewConfig } from './config'
import { classifyPath, type PathKind } from './paths'
import { filesOf, type Hunk } from './lite-misses'
import type { MechanicalSummary } from './mechanical'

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
 * Whether a `--unified=0` hunk takes lines away rather than editing them in place (#121):
 * it deletes non-blank lines and adds none, or replaces them with clearly fewer (at most
 * half, and at least two fewer). A one-for-one edit, a rename or a reformat is not a removal.
 */
export function removesLines(hunk: Pick<Hunk, 'removed' | 'added'>): boolean {
  const removed = substantive(hunk.removed)
  const added = substantive(hunk.added)
  return removed > 0 && (added === 0 || (removed >= 2 * added && removed - added >= 2))
}

/** Capture at run start, before config or the working checkout can change. */
export function readingFiles(root: string, base: string, head: string, config: ReviewConfig, notes: string, excluded: string[] = []): ReadingFile[] {
  const git = (args: string[]) => execFileSync('git', ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--no-renames', ...args, base, head], {
    cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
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
      ...(removals.length ? { removedLines: removals.reduce((n, h) => n + substantive(h.removed) - substantive(h.added), 0) } : {}),
      opaque: added === '-' || removed === '-' || (Number(added) === 0 && Number(removed) === 0),
      risk: chooseDepth(0, [path], riskPatterns(notes)).risk, excluded: excluded.includes(path),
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

/** A row's text with the paths of its linked locations (`…/blob/<rev>/<path>#L4`) spelled out, so `mentionsPath` finds them. */
function rowPaths(text: string): string {
  const linked = Array.from(text.matchAll(/\/blob\/[^/\s)]+\/([^\s)#?]+)/g), ([, path]) => {
    try { return decodeURIComponent(path) } catch { return path }
  })
  return [text, ...linked].join(' ')
}

/**
 * Why a file that removes lines needs reading, or how explain accounted for them (#121).
 * Every row of explain's table that names the file must settle it; a gap or an unknown
 * verdict keeps it in Read closely, and so does a removal no row names.
 */
function removalEvidence(file: ReadingFile, rows: RemovedBehaviourRow[]): { reason?: string; accounted?: string } {
  if (!file.removed) return {}
  const named = rows.map((row, i) => ({ ...row, n: i + 1 })).filter((row) => mentionsPath(rowPaths(row.text), file.path))
  const open = named.filter((row) => !row.known || !SETTLED_VERDICTS.includes(row.verdict))
  const cite = (list: typeof named) => list.map((row) => `row ${row.n}: ${row.known ? row.verdict : 'unknown verdict'}`).join(', ')
  if (open.length) return { reason: `Removed behaviour not fully replaced (explain ${cite(open)})` }
  if (named.length) return { accounted: `Removed lines accounted for in explain's Removed behaviour (${cite(named)})` }
  const what = file.at === 'base' ? 'Deleted file'
    : file.removedLines ? `Removes ${file.removedLines} line${file.removedLines === 1 ? '' : 's'} with no like-for-like replacement` : 'Removed lines'
  return { reason: `${what}: check the old behaviour and its replacement` }
}

/**
 * `concerns` are stage observations: one naming no changed file applies to every source file.
 * `unchecked` are ledger items for work nobody did; they promote only the files they name, because
 * most record context or budget limits that say nothing about any one file.
 * `removedBehaviour` are explain's Removed behaviour rows: a removal they settle drops to Skim.
 */
export function buildReadingGuide(files: ReadingFile[], input: {
  findings?: GuideFinding[]; mechanical?: MechanicalSummary; concerns?: string[]; unchecked?: string[]; removedBehaviour?: RemovedBehaviourRow[]
}): ReadingEntry[] {
  const { mechanical, findings = [], concerns = [], unchecked = [], removedBehaviour = [] } = input
  return files.map((file): ReadingEntry => {
    const found = findings.filter((f) => f.path === file.path)
    const removal = removalEvidence(file, removedBehaviour)
    const reasons = [
      ...new Set(found.map((f) => `${f.category} finding`)),
      ...(file.risk ? ['Risk path'] : []),
      ...(removal.reason ? [removal.reason] : []),
      ...(file.excluded ? ['Excluded from the review diffs; coverage is unknown'] : []),
      ...(file.opaque ? ['No text change to inspect: check binary content or file metadata'] : []),
      ...concerns.filter((concern) => mentionsPath(concern, file.path) ||
        (!files.some((other) => mentionsPath(concern, other.path)) && file.kind !== 'generated' && file.kind !== 'docs'))
        .map(() => 'Unresolved high-risk case or unexplained change'),
      ...unchecked.filter((item) => mentionsPath(item, file.path)).map(() => 'Not checked in this review'),
    ]
    if (reasons.length) return { ...file, line: found[0]?.startLine ?? file.line, group: 'Read closely', evidence: [...new Set(reasons)] }
    if (removal.accounted) return { ...file, group: 'Skim', evidence: [removal.accounted] }
    const groups = mechanical?.groups.filter((g) => g.files.includes(file.path)) ?? []
    const exactRename = groups.length > 0 && groups.every((g) => !g.boundary && g.substitutions.every(({ from }) =>
      mechanical?.leftovers.some((left) => left.name === from && !left.failed && left.total === 0))) &&
      !mechanical?.residual.some((r) => r.path === file.path)
    const evidence = file.kind === 'docs' || file.kind === 'generated'
      ? [`Classified as ${file.kind} by the run's path rules`]
      : exactRename ? groups.map((g) => `Exact mechanical rename ${g.substitutions.map((s) => `${s.from} → ${s.to}`).join(', ')} across ${g.files.length} files; no residual hunks, boundary or old-name matches`) : []
    return { ...file, group: evidence.length ? 'Safe to skip' : 'Skim', evidence: evidence.length ? evidence : ['No evidence requiring closer attention; coverage is not a safety guarantee'] }
  }).sort((a, b) => READING_GROUPS.indexOf(a.group) - READING_GROUPS.indexOf(b.group) || a.path.localeCompare(b.path))
}

/** Extract only actionable sections; none-notes never create an attention signal. */
export function guideConcerns(text: string, headings: string[]): string[] {
  return headings.flatMap((heading) => {
    const body = new RegExp(`^## ${heading}[^\\n]*\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, 'm').exec(text)?.[1] ?? ''
    return body.split('\n').map((line) => line.replace(/^\s*[-*]\s*/, '').trim())
      .filter((line) => line && !/^\|[\s:|-]*$/.test(line) && !/^[_*(` ]*(?:none|n\/a|nothing|no (?:open|unexplained|untested))\b/i.test(line))
  })
}

const clean = (value: string) => value.replace(/\s+/g, ' ').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!).replace(/[\\`*_\[\]]/g, '\\$&')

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
  const sections = [...report.matchAll(/^## Reading guide\s*\n([\s\S]*?)(?=^## |^---\s*$|$(?![\s\S]))/gm)]
  if (sections.length !== 1) return ['the report must contain exactly one generated Reading guide']
  const expected = guideMarkdown(guide, location, why)
  return sections[0][0].trim() === expected.trim() ? [] : ['Reading guide differs from stored evidence: every changed file must appear exactly once in its assigned group, with evidence for Safe to skip']
}

/** Preserve the agent's explanation but place highest-priority rows first. */
export function orderExplanation(summary: string, guide: ReadingEntry[]): string {
  const withoutFocus = summary.replace(/^## Focus\s*\n[\s\S]*?(?=^## |$(?![\s\S]))/gm, '').trim()
  return withoutFocus.replace(/(^## How it's built[^\n]*\n)([\s\S]*?)(?=^## |$(?![\s\S]))/m, (_all, heading: string, body: string) => {
    const lines = body.split('\n')
    const rows = lines.filter((l) => /^\|/.test(l))
    const rank = (row: string) => Math.min(3, ...guide.filter((f) => row.replace(/\\([\\`*_\[\]])/g, '$1').includes(`${f.path}:`)).map((f) => READING_GROUPS.indexOf(f.group)))
    const ordered = rows.slice(2).sort((a, b) => rank(a) - rank(b))
    let index = 0
    return heading + lines.map((line) => /^\|/.test(line) && index++ >= 2 ? ordered.shift() : line).join('\n')
  })
}
