#!/usr/bin/env tsx
/**
 * Gate for the review finish stage: require the verdict, explanation, GitHub
 * source locations and self-contained findings. Instructions get lost in a long agent
 * session (a Codex run once shipped a report with no explanation), so
 * the coordinator runs this and fixes the report until it passes.
 *
 *   reviewkit check report <run>            # the draft
 *   reviewkit check report <run> --final    # the finish, after the reviewer's results are merged
 *   reviewkit check report <run> --trivial  # the trivial fast path's one line: only that it's there
 *
 * The report is in the run's own folder, so it belongs to the run's head by
 * construction: no check of which head it was drafted for is needed.
 */
import { isTestingRun } from './testing'
import { testingReportProblems } from './testing-report'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Args } from './args'
import { openRun } from './run-context'
import { kindOf } from './target'
import { STANDARD_OUTPUT } from './depth'
import { uncheckedOf } from './evidence'
import { findingsOf } from './findings'
import { reviewRecordOf } from './state'
import { guideLocation, guideProblems, type ReadingEntry, type ReadingFile } from './reading-guide'
import { checklistProblems, pendingChecks, type ManualCheck } from './manual-checklist'
import { renderReview } from './report'

interface GuideCheck {
  guide?: { entries: ReadingEntry[]; location: (file: ReadingFile) => string; why?: Record<string, string> }
  manualChecks?: ManualCheck[]
}
import { FAST_APPROVAL_HEADING, fastApprovalForRun, fastApprovalInput, fastApprovalLine, type FastApproval } from './fast-approval'

// Files the review stages write and the end-of-review trim deletes: the report
// must never point at them, or at plan case IDs that only plan.md defines.
const DELETED_FILES = /\b(?:plan|(?:second-)?explain|nearby|audit|execute|lenses|signals|callers|intent|files|comments)\.md\b|\b(?:revert|mutation)-check\.(?:md|json)\b|\b(?:source|tests)\.diff\b|\bmeta\.json\b/g
// Verifier artifact names can also be repository files. A run path or a link
// relative to report.md identifies the temporary copy.
const VERIFICATION_WORKSPACE_REFERENCES = /(?:(?<!\\)\]\((?:\.\/)?|(?<![\w.-])\.review\/(?:pr-\d+|commit-[0-9a-f]{12}|range-[0-9a-f]{12}-[0-9a-f]{12}|uncommitted-[0-9a-f]{12})\/runs\/\d+\/)(verification(?:-input)?\.json)\b(?![/-]|\.\w)/g
const PLAN_ID = /(?<![\w/.-])P\d{1,2}(?![\w])/
const GITHUB_LINK = /\[((?:\\.|[^\]\\\r\n])+)\]\((https:\/\/[^\s)]+)\)/g

export const GITHUB_ORIGIN = 'https://github.com'

/**
 * Why text the renderer copies into the report as written (unchecked work, a
 * `## Needs Deep` line) would fail the report check below: a plan case ID, or a
 * file the trim deletes. Checked where its writer can still fix it: the report
 * stage can't edit another stage's ledger items.
 */
export function copiedTextProblem(text: string): string | undefined {
  const id = PLAN_ID.exec(text.replace(/`[^`]*`/g, ''))
  if (id) return `names plan case ID "${id[0]}", which means nothing in the report once plan.md is gone: describe the case instead`
  const file = text.match(DELETED_FILES)
  if (file) return `names ${file[0]}, which the trim deletes: say what it holds instead`
  return undefined
}

/**
 * What `intent.md`'s first two lines say the run reviews: its heading, with
 * the untrusted title tags removed, and the GitHub repository from the link
 * under it. A PR links to `/pull/<N>`, a commit to `/commit/<sha>`, a range to
 * `/compare/<base>...<head>`, and uncommitted work to the commit it's on.
 */
export function subjectFromIntent(intent: string): { heading: string; origin: string; repository: string; number?: number } | undefined {
  const [rawHeading, urlLine] = intent.split(/\r?\n/, 2)
  const heading = rawHeading.replace(/^(# [^:<]*: )<(untrusted_(?:pr_title|commit_subject|stated_intent)_[a-f0-9-]{36})>(.*)<\/\2>$/, '$1$3')
  const url = URL.parse(urlLine?.split(/\s+/, 1)[0] ?? '')
  if (!url || url.protocol !== 'https:' || url.username || url.password) return
  const match = /^\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:pull\/([1-9]\d*)|commit\/[a-f0-9]{40}|compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40})\/?$/.exec(url.pathname)
  if (!match) return
  const pr = /^# PR #([1-9]\d*): /.exec(heading)
  // The heading and the link must agree on whether this is a PR.
  if ((match[2] === undefined) !== (pr === null) || (pr && pr[1] !== match[2])) return
  return { heading, origin: url.origin, repository: match[1], ...(match[2] ? { number: Number(match[2]) } : {}) }
}

/** The run's title: the heading without its `# PR #N: ` or `# Commit <sha>: ` prefix. */
export const titleOf = (heading: string) => heading.replace(/^# [^:]*: /, '')

// A Where cell contains only links, separated by commas, semicolons or <br>.
// Compare the visible location with the URL so a clickable but misleading
// path/line doesn't pass. Commit SHAs keep links useful after the PR moves.
// A head GitHub doesn't have (an uncommitted snapshot, or a commit not yet
// pushed) can't be linked, so its locations are code spans (`path:line`)
// instead, read with `git show <head>:<path>`; links at other commits
// (removed code at the base) still pass.
function hasGithubLocations(cell: string, origin: string, localHead?: string, refuseLinks = false): boolean {
  const links = [...cell.matchAll(GITHUB_LINK)]
  const spans = localHead ? [...cell.matchAll(LOCAL_LOCATION)] : []
  let remainder = cell.replace(GITHUB_LINK, '')
  if (localHead) remainder = remainder.replace(LOCAL_LOCATION, '')
  remainder = remainder.replace(/<br\s*\/?\s*>/gi, '').replace(/[\s,;]/g, '')
  if (!(links.length + spans.length) || remainder) return false
  return links.every(([, label, href]) => isGithubLocation(label, href, origin) && !(refuseLinks && atCommit(href, localHead)))
    && spans.every(([, , label]) => isLocalLocation(label))
}

/**
 * A local location: a code span holding `path:line` or `path:start-end`.
 * Group 2 is the span's text, whatever its backtick fence.
 */
const LOCAL_LOCATION = /(?<!`)(`+)(?!`)[ ]?([^\r\n]+?)[ ]?(?<!`)\1(?!`)/g

function isLocalLocation(label: string): boolean {
  const location = /^(\S(?:.*\S)?):([1-9]\d*)(?:-([1-9]\d*))?$/.exec(label)
  return location !== null && (!location[3] || Number(location[3]) >= Number(location[2]))
}

/** Whether a link points into a commit that exists only in the reviewer's clone. */
const atCommit = (href: string, commit: string | undefined) =>
  commit !== undefined && new RegExp(`/(?:blob|tree|commit)/${commit}(?:[/#?]|$)`).test(href)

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
export function removedBehaviourVerdicts(explain: string): { verdict: string; known: boolean; text: string }[] {
  const m = /^## Removed behaviour\s*$([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(explain)
  if (!m) return []
  return m[1]
    .split('\n')
    .filter((l) => /^\|/.test(l))
    .slice(2)
    .map((row) => {
      const cells = row.split('|').slice(1, -1).map((c) => c.trim())
      // A verdict in bold or italics (`**Dropped on purpose**: …`) is still that verdict.
      const cell = (cells[cells.length - 1] ?? '').replace(/\*+/g, '').replace(/^_+/, '')
      const verdict = REMOVED_VERDICTS.find((v) => cell.toLowerCase().startsWith(v.toLowerCase()))
      return { verdict: verdict ?? cell, known: Boolean(verdict), text: row }
    })
}

export const isGap = (v: string) => v === 'Fewer situations' || v === 'Dropped, not explained'

/**
 * @param draftExists whether `issues/<name>` exists in the PR's workspace —
 *   unfiled drafts are the one file the report may name, since they survive
 *   the trim.
 */
export function fastApprovalMarkdownProblems(report: string, expected: FastApproval | null | undefined): string[] {
  const lines = report.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const shown = lines.filter((line) => FAST_APPROVAL_HEADING.test(line))
  if (!expected) return shown.length ? ['unexpected Lite fast-approval line'] : []
  const verdictIndex = lines.findIndex((line) => /^\*\*\d+ blockers? · \d+ should fix/.test(line))
  if (shown.length !== 1 || shown[0] !== fastApprovalLine(expected) || verdictIndex < 0 || lines[verdictIndex + 1] !== shown[0]) {
    return ['the Lite fast-approval line does not agree with the recorded checks, findings or signals']
  }
  return []
}

export function reportProblems(
  report: string,
  draftExists: (name: string) => boolean = () => true,
  opts: { final?: boolean; explain?: string; origin?: string; gapLinks?: GapLinks; fastApproval?: FastApproval | null } & Citations & GuideCheck = {},
): string[] {
  const problems = fastApprovalMarkdownProblems(report, opts.fastApproval)
  if (pendingChecks(opts.manualChecks).length && !/^## Check manually\s*\n\[Manual testing checklist\]\(checklist\.md\)/m.test(report)) {
    problems.push('Check manually must link checklist.md for the recorded manual checks')
  }
  if (opts.guide) {
    problems.push(...guideProblems(report, opts.guide.entries, opts.guide.location, opts.guide.why))
    const verdict = report.indexOf('**:')
    const guide = report.indexOf('## Reading guide')
    if (guide >= 0 && (guide < verdict || /\n## /.test(report.slice(verdict, guide)))) problems.push('Reading guide must be the first section after the verdict')
  }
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
    // Each gap needs its own finding: a Blocker or Should fix about something
    // else must not stand in for it. Findings link the rows they cover
    // (report-prose.json `details[ID].removedBehaviour`, kept in review.json).
    // Findings on removed code cite a surviving site, so file paths can't make
    // this link. A gap whose finding the verifier refuted may leave the
    // verdict, but only when that disputed finding names the row.
    const gapRows = rows.flatMap((r, i) => isGap(r.verdict) ? [i + 1] : [])
    if (opts.gapLinks) {
      const linked = new Set([...opts.gapLinks.covered, ...opts.gapLinks.disputed])
      const unlinked = gapRows.filter((row) => !linked.has(row))
      if (unlinked.length) {
        problems.push(
          `explain.md "Removed behaviour" row(s) ${unlinked.join(', ')} not fully replaced, but no Blocker or Should fix covers them. ` +
            'Write a finding for each gap and list its rows in details[ID].removedBehaviour. A gap the code shows is a finding, never only a "Check manually" item',
        )
      }
    } else {
      // A hand-written report records no links: require at least a finding.
      const counts = /^\*\*(\d+) blockers? · (\d+) should fix/m.exec(report)
      if (gapRows.length && counts && Number(counts[1]) + Number(counts[2]) === 0) {
        problems.push(
          `explain.md found ${gaps} removed behaviour(s) not fully replaced, but the report has no Blocker or Should fix. A gap the code shows is a finding, never only a "Check manually" item`,
        )
      }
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
      if (!hasGithubLocations(row.split('|')[2]?.trim() ?? '', opts.origin ?? GITHUB_ORIGIN, opts.localHead, opts.refuseLinks)) {
        problems.push(opts.localHead && !opts.refuseLinks
          ? `"## How it's built" row ${i + 1}: every Where location must be a GitHub commit permalink labelled with the matching full path:line, or the full path:line in backticks`
          : opts.localHead ? `"## How it's built" row ${i + 1}: every Where location must be the full path:line in backticks (\`src/a.ts:12\`), since the reviewed commit ${opts.localHead.slice(0, 12)} is not on GitHub; link removed code at the base commit`
          : `"## How it's built" row ${i + 1}: every Where location must be a GitHub commit permalink labelled with the matching full path:line`)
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
  if (opts.localHead && opts.refuseLinks) {
    const unreachable = [...report.matchAll(GITHUB_LINK)].filter(([, , href]) => atCommit(href, opts.localHead))
    if (unreachable.length) {
      problems.push(`links to the reviewed commit ${opts.localHead.slice(0, 12)} on GitHub, which does not have it: ${unreachable.map(([link]) => link).join(', ')}. Write the location as \`path:line\``)
    }
  }
  const withoutCitations = report.replace(GITHUB_LINK, (link, label, href) =>
    isGithubLocation(label, href, opts.origin ?? GITHUB_ORIGIN) ? '' : link)
    .replace(opts.localHead ? LOCAL_LOCATION : /(?!)/g, (span, _fence, label: string) => isLocalLocation(label) ? '' : span)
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

/** Removed-behaviour rows linked by findings that stand, and by findings the verifier refuted. */
export interface GapLinks { covered: number[]; disputed: number[] }

type LinkingFinding = { category?: unknown; removedBehaviour?: unknown; verification?: { outcome?: unknown } }

/**
 * The gap rows the findings link. Only a Blocker or Should fix covers a gap;
 * a disputed finding keeps its original category but accounts for its rows
 * only as disputed.
 */
export function gapLinks(findings: LinkingFinding[]): GapLinks {
  const links: GapLinks = { covered: [], disputed: [] }
  for (const f of findings) {
    if (f.category !== 'Blocker' && f.category !== 'Should fix') continue
    const rows = Array.isArray(f.removedBehaviour) ? f.removedBehaviour.filter((row): row is number => Number.isInteger(row)) : []
    links[f.verification?.outcome === 'disputed' ? 'disputed' : 'covered'].push(...rows)
  }
  return links
}

/**
 * Gap links from review.json, which survives the end-of-review trim. A
 * hand-written report has no review.json, and so no links.
 */
function recordedLinks(ws: string): GapLinks | undefined {
  const file = join(ws, 'review.json')
  if (!existsSync(file)) return undefined
  try {
    const { findings } = JSON.parse(readFileSync(file, 'utf8'))
    return gapLinks(Array.isArray(findings) ? findings : [])
  } catch {
    return { covered: [], disputed: [] } // unreadable: nothing is linked
  }
}

/** `gapLinks` defaults to the links recorded in review.json, never to text in the report. */
export function markdownProblems(ws: string, report: string, opts: { final?: boolean; origin?: string; gapLinks?: GapLinks; fastApproval?: FastApproval | null } & Citations & GuideCheck): string[] {
  if (opts.final && isTrivialReport(report)) return fastApprovalMarkdownProblems(report, opts.fastApproval)
  const explainFile = join(ws, 'explain.md')
  return reportProblems(report, (name) => existsSync(join(ws, 'issues', name)), {
    ...opts,
    gapLinks: opts.gapLinks ?? recordedLinks(ws),
    // explain.md may be deleted by the trim, after the check has already run.
    explain: existsSync(explainFile) ? readFileSync(explainFile, 'utf8') : undefined,
  })
}

/**
 * A Standard report longer than its target (#86), as a warning: length
 * alone never fails a report, since caps and Also noted keep every finding.
 * Counts non-blank lines. Null when within the target or at another level.
 */
/**
 * Whether GitHub can be expected to have a commit: a remote-tracking ref (or a
 * PR head fetched from GitHub) contains it. Pushing updates the
 * remote-tracking ref, so a pushed commit counts without a fetch.
 */
export function isPublished(root: string, commit: string): boolean {
  try {
    return execFileSync('git', ['for-each-ref', '--count=1', '--contains', commit, '--format=%(refname)', 'refs/remotes/', 'refs/review/pr-*'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim() !== ''
  } catch {
    return false
  }
}

/**
 * How a report may cite the reviewed head. `localHead`: the head may be cited
 * as `path:line` (any target with no PR, whose head may exist only in this
 * clone). `refuseLinks`: GitHub doesn't have the head now, so links to it are
 * refused. An uncommitted snapshot is never pushed; a commit or range head
 * counts as pushed once a remote-tracking ref contains it. A report written
 * before the push keeps its `path:line` locations valid after it.
 */
export interface Citations { localHead?: string; refuseLinks?: boolean }

export function citationsOf(run: { target: string; head: string; root: string }): Citations {
  const kind = kindOf(run.target)
  if (kind === 'pr') return {}
  return { localHead: run.head, refuseLinks: kind === 'uncommitted' || !isPublished(run.root, run.head) }
}

export function lengthWarning(level: string, report: string): string | null {
  if (level !== 'standard' || isTrivialReport(report)) return null
  const lines = report.split(/\r?\n/).filter((line) => line.trim()).length
  return lines > STANDARD_OUTPUT.reportLines
    ? `report.md has ${lines} lines, past Standard's target of ${STANDARD_OUTPUT.reportLines}: shorten evidence and fix text, and move overflow to Also noted`
    : null
}

/** The command, run by cli.ts with its arguments already parsed. */
export function main({ positionals, values }: Args): void {
  if (positionals.length !== 1) {
    console.error('usage: reviewkit check report <run> [--final|--trivial]')
    process.exit(2)
  }
  const { db, run } = openRun(positionals[0])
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
    ? subjectFromIntent(readFileSync(intentFile, 'utf8'))?.origin
    : existsSync(exportFile) ? JSON.parse(readFileSync(exportFile, 'utf8')).subject?.origin : undefined
  let fastApproval: FastApproval | undefined
  if (fastApprovalInput(run)) {
    const record = reviewRecordOf(db, run.key)
    const prose = record && 'prose' in record ? record.prose : undefined
    const findings = findingsOf(db, run.key).map(({ findingId, category, rule }) => ({
      category, rule, removedBehaviour: prose?.details?.[findingId]?.removedBehaviour,
    }))
    // Scope drift is a generated Should fix, outside the findings ledger.
    if (run.scope?.outsidePaths.length) findings.push({ category: 'Should fix', rule: 'scope:expected-paths', removedBehaviour: undefined })
    fastApproval = fastApprovalForRun(run, prose, findings, uncheckedOf(db, run.key).length > 0)
  }
  const saved = reviewRecordOf(db, run.key)
  const guide = saved && 'prose' in saved && saved.readingGuide ? {
    entries: saved.readingGuide, location: guideLocation(saved.review.subject, saved.localHead !== undefined || saved.review.subject.kind === 'uncommitted'), why: saved.prose.focusReasons,
  } : undefined
  const manualChecks = saved && 'prose' in saved ? saved.prose.manualChecks : undefined
  const manualProblems = manualChecks?.length ? existsSync(join(ws, 'checklist.md'))
    ? checklistProblems(readFileSync(join(ws, 'checklist.md'), 'utf8'), manualChecks) : ['missing checklist.md for the report’s manual checks'] : []
  db.close()
  const exported = existsSync(exportFile) ? JSON.parse(readFileSync(exportFile, 'utf8')) : undefined
  if (isTestingRun(run)) {
    // A testing run's report has no verdict, findings or reading guide: check its own sections instead.
    const problems = manualProblems.concat(exported ? testingReportProblems(report, exported) : ['missing review.json for the testing report'])
    if (problems.length) {
      console.error(`report.md is incomplete:\n${problems.map((p) => `- ${p}`).join('\n')}`)
      process.exit(1)
    }
    console.log('report.md ok')
    return
  }
  if (exported && exported.specVersion === '0.7' && report !== renderReview(exported)) manualProblems.push('report.md differs from the rendered view of review.json')
  const problems = manualProblems.concat(values.trivial
    ? report.trim() ? fastApprovalMarkdownProblems(report, fastApproval) : ['report.md is empty']
    : markdownProblems(ws, report, { final: values.final === true, origin, fastApproval, guide, manualChecks, ...citationsOf(run) }))
  if (problems.length) {
    console.error(`report.md is incomplete:\n${problems.map((p) => `- ${p}`).join('\n')}`)
    process.exit(1)
  }
  const long = values.trivial ? null : lengthWarning(run.level, report)
  if (long) console.error(`warning: ${long}`)
  console.log('report.md ok')
}

