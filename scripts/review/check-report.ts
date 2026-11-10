#!/usr/bin/env tsx
/**
 * Gate for `/review-pr`'s last step: require the verdict, explanation, GitHub
 * source locations and self-contained findings. Instructions get lost in a long agent
 * session (a Codex run once shipped a report with no explanation), so
 * the coordinator runs this and fixes the report until it passes.
 *
 *   reviewkit check-report <pr-number>            # the draft: also binds it to the workspace's head
 *   reviewkit check-report <pr-number> --final    # the finish: also checks the draft was for this head
 *   reviewkit check-report <pr-number> --trivial  # the trivial fast path's one line: only binds it
 *   reviewkit check-report <pr-number> --head     # Phase B's first step: only checks the draft is for this head
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Args } from './args'
import { bindReport, reportHeadProblem } from './history'

// Files the review stages write and the end-of-review trim deletes: the report
// must never point at them, or at plan case IDs that only plan.md defines.
const DELETED_FILES = /\b(?:plan|explain|nearby|audit|execute|checklist|signals|callers|intent|files)\.md\b|\brevert-check\.(?:md|json)\b|\b(?:source|tests)\.diff\b|\bmeta\.json\b/g
const PLAN_ID = /(?<![\w/.-])P\d{1,2}(?![\w])/

// A Where cell contains only links, separated by commas, semicolons or <br>.
// Compare the visible location with the URL so a clickable but misleading
// path/line doesn't pass. Commit SHAs keep links useful after the PR moves.
function hasGithubLocations(cell: string): boolean {
  const linkPattern = /\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g
  const links = [...cell.matchAll(linkPattern)]
  const remainder = cell.replace(linkPattern, '').replace(/<br\s*\/?\s*>/gi, '').replace(/[\s,;]/g, '')
  if (!links.length || remainder) return false
  return links.every(([, label, href]) => {
    const location = /^(.+):([1-9]\d*)(?:-([1-9]\d*))?$/.exec(label)
    const target = /^https:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[a-f0-9]{40}\/(.+)#L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(href)
    if (!location || !target) return false
    try {
      return location[1] === decodeURIComponent(target[1]) && location[2] === target[2] && location[3] === target[3]
        && (!location[3] || Number(location[3]) >= Number(location[2]))
    } catch {
      return false // malformed percent encoding
    }
  })
}

/** Verdicts the explainer may give a removed-behaviour row (review-explain step 2b). */
export const REMOVED_VERDICTS = ['Replaced', 'Fewer situations', 'Dropped on purpose', 'Dropped, not explained', 'Mechanical'] as const

/**
 * The rows of explain.md's "## Removed behaviour" table, by verdict. Unknown
 * verdicts are returned as such, so a free-text verdict ("verify X") can't
 * slip a gap past the report.
 */
export function removedBehaviourVerdicts(explain: string): { verdict: string; known: boolean }[] {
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
      return { verdict: verdict ?? cell, known: Boolean(verdict) }
    })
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
  opts: { final?: boolean; explain?: string } = {},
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
    if (gaps && counts && Number(counts[1]) + Number(counts[2]) === 0) {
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
      if (!hasGithubLocations(row.split('|')[2]?.trim() ?? '')) {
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
  const deleted = [...new Set(report.match(DELETED_FILES) ?? [])]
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

/** The command, run by cli.ts with its arguments already parsed. */
export function main({ positionals, values }: Args): void {
  const [pr] = positionals
  const file = join(process.cwd(), '.review', `pr-${pr}`, 'report.md')
  if (!pr || !existsSync(file)) {
    console.error(`no report at ${file}`)
    process.exit(2)
  }
  const ws = join(file, '..')
  if (values.head) {
    // Before Phase B files or posts anything, whichever path it takes.
    const stale = reportHeadProblem(ws)
    if (stale) {
      console.error(`report.md is stale: ${stale}`)
      process.exit(1)
    }
    console.log('report.md is for this head')
    process.exit(0)
  }
  const final = values.final === true
  const trivial = values.trivial === true
  const explainFile = join(ws, 'explain.md')
  const problems = trivial
    ? readFileSync(file, 'utf8').trim() ? [] : ['report.md is empty']
    : reportProblems(readFileSync(file, 'utf8'), (name) => existsSync(join(ws, 'issues', name)), {
        final,
        // explain.md is deleted by the trim; once it's gone, the check has already run.
        explain: existsSync(explainFile) ? readFileSync(explainFile, 'utf8') : undefined,
      })
  // The finish works on the draft: it must be the draft of this head. (After the trim
  // there's no meta.json, and the snapshot was already checked the same way.)
  const stale = final ? reportHeadProblem(ws) : null
  if (stale) problems.unshift(stale)
  if (problems.length) {
    console.error(`report.md is incomplete:\n${problems.map((p) => `- ${p}`).join('\n')}`)
    process.exit(1)
  }
  const refused = final ? null : bindReport(ws)
  if (refused) {
    console.error(`report.md is stale: ${refused}`)
    process.exit(1)
  }
  console.log('report.md ok')
}
