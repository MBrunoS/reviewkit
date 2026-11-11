#!/usr/bin/env tsx
/**
 * Gate for the review finish stage: require the verdict, explanation, GitHub
 * source locations and self-contained findings. Instructions get lost in a long agent
 * session (a Codex run once shipped a report with no explanation), so
 * the coordinator runs this and fixes the report until it passes.
 *
 *   reviewkit check-report <run>            # the draft
 *   reviewkit check-report <run> --final    # the finish, after the reviewer's results are merged
 *   reviewkit check-report <run> --trivial  # the trivial fast path's one line: only that it's there
 *
 * The report is in the run's own folder, so it belongs to the run's head by
 * construction: no check of which head it was drafted for is needed.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Args } from './args'
import { openRun } from './run-context'

// Files the review stages write and the end-of-review trim deletes: the report
// must never point at them, or at plan case IDs that only plan.md defines.
const DELETED_FILES = /\b(?:plan|explain|nearby|audit|execute|checklist|signals|callers|intent|files)\.md\b|\brevert-check\.(?:md|json)\b|\b(?:source|tests)\.diff\b|\bmeta\.json\b/g
// Verifier artifact names can also be repository files. A run path or a link
// relative to report.md identifies the temporary copy.
const VERIFICATION_WORKSPACE_REFERENCES = /(?:(?<!\\)\]\((?:\.\/)?|(?<![\w.-])\.review\/pr-\d+\/runs\/\d+\/)(verification(?:-input)?\.json)\b(?![/-]|\.\w)/g
const PLAN_ID = /(?<![\w/.-])P\d{1,2}(?![\w])/
const GITHUB_LINK = /\[((?:\\.|[^\]\\\r\n])+)\]\((https:\/\/[^\s)]+)\)/g

export const GITHUB_ORIGIN = 'https://github.com'

export function pullRequestFromIntent(intent: string) {
  const [heading, urlLine] = intent.split(/\r?\n/, 2)
  const url = URL.parse(urlLine?.split(/\s+/, 1)[0] ?? '')
  if (!url || url.protocol !== 'https:' || url.username || url.password) return
  const match = /^\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)\/?$/.exec(url.pathname)
  if (match) return { heading, origin: url.origin, repository: match[1], number: Number(match[2]) }
}

// A Where cell contains only links, separated by commas, semicolons or <br>.
// Compare the visible location with the URL so a clickable but misleading
// path/line doesn't pass. Commit SHAs keep links useful after the PR moves.
function hasGithubLocations(cell: string, origin: string): boolean {
  const links = [...cell.matchAll(GITHUB_LINK)]
  const remainder = cell.replace(GITHUB_LINK, '').replace(/<br\s*\/?\s*>/gi, '').replace(/[\s,;]/g, '')
  if (!links.length || remainder) return false
  return links.every(([, label, href]) => isGithubLocation(label, href, origin))
}

function isGithubLocation(label: string, href: string, origin: string): boolean {
  const location = /^(.+):([1-9]\d*)(?:-([1-9]\d*))?$/.exec(label)
  if (!location || !href.startsWith(origin + '/')) return false
  const target = /^\/[^/]+\/[^/]+\/blob\/[a-f0-9]{40}\/(.+)#L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(href.slice(origin.length))
  if (!target) return false
  const path = location[1].replace(/\\([\\\x60\[\]*_])/g, '$1')
    .replace(/&(amp|lt|gt);/g, (_, entity: 'amp' | 'lt' | 'gt') => ({ amp: '&', lt: '<', gt: '>' })[entity])
  try {
    return path === decodeURIComponent(target[1]) && location[2] === target[2] && location[3] === target[3]
      && (!location[3] || Number(location[3]) >= Number(location[2]))
  } catch {
    return false // malformed percent encoding
  }
}

/** Verdicts the explainer may give a removed-behaviour row (review-explain step 2b). */
export const REMOVED_VERDICTS = ['Replaced', 'Fewer situations', 'Dropped on purpose', 'Dropped, not explained', 'Mechanical'] as const

/**
 * The rows of explain.md's "## Removed behaviour" table, by verdict. Unknown
 * verdicts are returned as such, so a free-text verdict ("verify X") can't
 * slip a gap past the report.
 */
export function removedBehaviourVerdicts(explain: string): { verdict: string; known: boolean; paths: string[] }[] {
  const m = /^## Removed behaviour\s*$([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(explain)
  if (!m) return []
  return m[1]
    .split('\n')
    .filter((l) => /^\|/.test(l))
    .slice(2)
    .map((row) => {
      const cells = row.split('|').slice(1, -1).map((c) => c.trim())
      const cell = cells[cells.length - 1] ?? ''
      const verdict = REMOVED_VERDICTS.find((v) => cell.toLowerCase().startsWith(v.toLowerCase()))
      return { verdict: verdict ?? cell, known: Boolean(verdict), paths: rowPaths(row) }
    })
}

/** Files a removed-behaviour row cites, from its blob links and `path:line` labels. */
function rowPaths(row: string): string[] {
  const paths = new Set<string>()
  for (const [, path] of row.matchAll(/\/blob\/[^/\s)]+\/([^#\s)]+)/g)) {
    try {
      paths.add(decodeURIComponent(path))
    } catch {
      paths.add(path)
    }
  }
  for (const [, path] of row.matchAll(/\[([^\]\s]+?):[1-9]\d*(?:-[1-9]\d*)?\]/g)) paths.add(path)
  return [...paths]
}

/**
 * How many gaps can each get their own dispute on a file they cite: a maximum
 * bipartite matching (augmenting paths), so the result doesn't depend on the
 * order of the gaps or the disputes.
 */
export function maxMatching(gapPaths: string[][], disputedPaths: string[]): number {
  const owner: (number | undefined)[] = disputedPaths.map(() => undefined)
  const assign = (gap: number, seen: Set<number>): boolean =>
    disputedPaths.some((path, dispute) => {
      if (seen.has(dispute) || !gapPaths[gap].includes(path)) return false
      seen.add(dispute)
      if (owner[dispute] !== undefined && !assign(owner[dispute]!, seen)) return false
      owner[dispute] = gap
      return true
    })
  return gapPaths.filter((_, gap) => assign(gap, new Set())).length
}

const isGap = (v: string) => v === 'Fewer situations' || v === 'Dropped, not explained'

/**
 * @param draftExists whether `issues/<name>` exists in the PR's workspace —
 *   unfiled drafts are the one file the report may name, since they survive
 *   the trim.
 */
export function reportProblems(
  report: string,
  draftExists: (name: string) => boolean = () => true,
  opts: { final?: boolean; explain?: string; origin?: string; disputedPaths?: string[] } = {},
): string[] {
  const problems: string[] = []
  // Removed behaviour the explainer found not fully replaced must reach the
  // report as findings, and the header says how many there were, so a reader
  // sees at a glance when gaps went missing.
  if (opts.explain !== undefined) {
    const rows = removedBehaviourVerdicts(opts.explain)
    const unknown = rows.filter((r) => !r.known)
    if (unknown.length) {
      problems.push(
        `explain.md "Removed behaviour" has verdicts outside ${REMOVED_VERDICTS.join(' / ')}: ${unknown.map((r) => `"${r.verdict.slice(0, 40)}"`).join(', ')}. Fix explain.md first`,
      )
    }
    const gaps = rows.filter((r) => isGap(r.verdict)).length
    const header = /Removed behaviour: (\d+) not fully replaced/.exec(report)
    if (rows.length && !header) {
      problems.push(`the header must say "Removed behaviour: ${gaps} not fully replaced" (from explain.md)`)
    } else if (header && Number(header[1]) !== gaps) {
      problems.push(`the header says ${header[1]} removed behaviour(s) not fully replaced, explain.md has ${gaps}`)
    }
    const counts = /^\*\*(\d+) blockers? · (\d+) should fix/m.exec(report)
    // A gap whose finding the verifier refuted may leave the verdict. Each
    // gap needs its own refuted finding on a file the gap row cites: an
    // unrelated dispute elsewhere doesn't account for it.
    const covered = maxMatching(rows.filter((r) => isGap(r.verdict)).map((r) => r.paths), opts.disputedPaths ?? [])
    if (gaps && counts && Number(counts[1]) + Number(counts[2]) === 0 && covered < gaps) {
      problems.push(
        `explain.md found ${gaps} removed behaviour(s) not fully replaced, but the report has no Blocker or Should fix. A gap the code shows is a finding, never only a "Check manually" item`,
      )
    }
  }
  // The draft written at the hand-off says the reviewer's checks are pending;
  // `--finish` replaces that with their results.
  if (opts.final && /^\*\*Hand-off:\*\* pending/m.test(report)) {
    problems.push('the hand-off is still pending: merge the reviewer\'s checklist results ("## Checked by hand") and remove the "Hand-off: pending" line')
  }
  if (!/^\*\*\d+ blockers? · \d+ should fix · \d+ test improvements? · \d+ follow-ups?\*\*/m.test(report)) {
    problems.push('missing the verdict line ("**n blockers · n should fix · n test improvements · n follow-ups**: …")')
  }
  const section = (heading: string) => {
    const m = new RegExp(`^## ${heading}\\s*$([\\s\\S]*?)(?=^## |^---|$(?![\\s\\S]))`, 'm').exec(report)
    return m ? m[1].trim() : undefined
  }
  const what = section('What this PR does')
  if (what === undefined) problems.push('missing "## What this PR does"')
  else if (!/^- \S/m.test(what)) problems.push('"## What this PR does" has no bullets')
  const how = section("How it's built")
  if (how === undefined) problems.push(`missing "## How it's built"`)
  else {
    const rows = how.split('\n').filter((line) => /^\|/.test(line)).slice(2)
    if (!rows.length) problems.push(`"## How it's built" has no table rows`)
    rows.forEach((row, i) => {
      if (!hasGithubLocations(row.split('|')[2]?.trim() ?? '', opts.origin ?? GITHUB_ORIGIN)) {
        problems.push(`"## How it's built" row ${i + 1}: every Where location must be a GitHub commit permalink labelled with the matching full path:line`)
      }
    })
  }
  for (const [heading, reason] of [['Blockers', 'Why this is a blocker'], ['Should fix', 'Why ask before approving']]) {
    const findings = section(heading)
    if (!findings) continue
    const entries = findings.match(/^(?:\d+\. |- )\S[\s\S]*?(?=^(?:\d+\. |- )|$(?![\s\S]))/gm) ?? []
    if (!entries.length) problems.push(`"## ${heading}" has no finding list`)
    entries.forEach((entry, i) => {
      for (const field of ['What happens', 'Evidence', reason, 'Fix']) {
        if (!new RegExp(`\\*\\*${field}:\\*\\*[ \\t]+(?!\\*\\*)\\S`).test(entry)) {
          problems.push(`"## ${heading}" finding ${i + 1}: missing or empty "${field}:". Each finding must stand alone as a PR comment`)
        }
      }
    })
  }
  if (/<[a-z0-9][^<>\n]*>/i.test(report.replace(/`[^`]*`/g, '').replace(/<br\s*\/?\s*>/gi, ''))) {
    problems.push('still contains template placeholders like <finding>')
  }
  const withoutCitations = report.replace(GITHUB_LINK, (link, label, href) =>
    isGithubLocation(label, href, opts.origin ?? GITHUB_ORIGIN) ? '' : link)
  const deleted = [...new Set([
    ...(withoutCitations.match(DELETED_FILES) ?? []),
    ...Array.from(withoutCitations.matchAll(VERIFICATION_WORKSPACE_REFERENCES), ([, basename]) => basename),
  ])]
  if (deleted.length) {
    problems.push(`points at files the trim deletes: ${deleted.join(', ')}. Put what matters in the report itself`)
  }
  const planId = PLAN_ID.exec(report.replace(/`[^`]*`/g, ''))
  if (planId) problems.push(`uses plan case IDs like "${planId[0]}", which mean nothing once plan.md is gone. Describe the case`)
  for (const m of report.matchAll(/issues\/([\w.-]+\.md)/g)) {
    if (!draftExists(m[1])) problems.push(`names issues/${m[1]}, which doesn't exist. Use the filed issue's URL`)
  }
  return problems
}

export const isTrivialReport = (report: string): boolean => /^Trivial: [^\r\n]+$/.test(report.trim())

/** Paths of refuted findings in the structured export; a hand-written report has none. */
function recordedDisputes(ws: string): string[] {
  try {
    const { findings } = JSON.parse(readFileSync(join(ws, 'review.json'), 'utf8'))
    return findings.filter((f: { path?: unknown; verification?: { outcome?: unknown } }) =>
      typeof f.path === 'string' && f.verification?.outcome === 'disputed').map((f: { path: string }) => f.path)
  } catch {
    return []
  }
}

/** `disputedPaths` defaults to review.json, never to text in the report. */
export function markdownProblems(ws: string, report: string, opts: { final?: boolean; origin?: string; disputedPaths?: string[] }): string[] {
  if (opts.final && isTrivialReport(report)) return []
  const explainFile = join(ws, 'explain.md')
  return reportProblems(report, (name) => existsSync(join(ws, 'issues', name)), {
    ...opts,
    disputedPaths: opts.disputedPaths ?? recordedDisputes(ws),
    // explain.md may be deleted by the trim, after the check has already run.
    explain: existsSync(explainFile) ? readFileSync(explainFile, 'utf8') : undefined,
  })
}

/** The command, run by cli.ts with its arguments already parsed. */
export function main({ positionals, values }: Args): void {
  if (positionals.length !== 1) {
    console.error('usage: reviewkit check-report <run> [--final|--trivial]')
    process.exit(2)
  }
  const { run } = openRun(positionals[0])
  const ws = join(run.root, run.workspace)
  const file = join(ws, 'report.md')
  if (!existsSync(file)) {
    console.error(`no report at ${file}`)
    process.exit(2)
  }
  const report = readFileSync(file, 'utf8')
  const intentFile = join(ws, 'intent.md')
  const exportFile = join(ws, 'review.json')
  const origin = existsSync(intentFile)
    ? pullRequestFromIntent(readFileSync(intentFile, 'utf8'))?.origin
    : existsSync(exportFile) ? JSON.parse(readFileSync(exportFile, 'utf8')).subject?.origin : undefined
  const problems = values.trivial
    ? report.trim() ? [] : ['report.md is empty']
    : markdownProblems(ws, report, { final: values.final === true, origin })
  if (problems.length) {
    console.error(`report.md is incomplete:\n${problems.map((p) => `- ${p}`).join('\n')}`)
    process.exit(1)
  }
  console.log('report.md ok')
}

