/** File/run delivery commands. Consumers read the complete JSON, never report-prose or the database's prose. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { usageError, type Args } from './args'
import { checkRunReview, completeSpec, reviewProblems, subjectLabel, type Review } from './check-review'
import { reviewReportProfile } from './profiles'
import { renderReview } from './report'
import { finishBlocker, openTasks, tasksText } from './finish-refusal'
import { openRun } from './run-context'
import { parseRunId } from './runs'
import type { Db } from './db'
import { reviewRecordOf, type Run } from './run-records'
import { failedChecks, failedText } from './manual-checklist'
import { withRecorded } from './manual'

export function readReview(target: string): { review: Review; reportPath?: string } {
  if (!parseRunId(target)) {
    const file = resolve(target)
    const review = JSON.parse(readFileSync(file, 'utf8'))
    const problems = reviewProblems(review)
    if (problems.length) throw new Error(problems.join('\n'))
    if (!completeSpec(review.specVersion)) throw new Error('delivery needs a v0.7 or later review; older exports need their saved report')
    return { review, reportPath: join(dirname(file), 'report.md') }
  }
  const { db, run } = openRun(target)
  try {
    return { review: reviewOfRun(db, run), reportPath: join(run.root, run.workspace, 'report.md') }
  } finally { db.close() }
}

/**
 * A run's complete review: its workspace's review.json, checked against the run, else the saved record.
 * `withReport` false checks review.json without report.md, for a view built from review.json alone;
 * `needs` names that view in the refusal of a review older than v0.7.
 */
export function reviewOfRun(db: Db, run: Run, { withReport = true, needs = 'delivery' }: { withReport?: boolean; needs?: string } = {}): Review {
  const file = join(run.root, run.workspace, 'review.json')
  if (existsSync(file)) {
    const problems = checkRunReview(db, run, false, { withReport })
    if (problems.length) throw new Error(problems.join('\n'))
  }
  const review = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : reviewRecordOf(db, run.key)?.review
  const problems = reviewProblems(review)
  if (problems.length) throw new Error(problems.join('\n'))
  if (!completeSpec(review.specVersion)) throw new Error(`${needs} needs a v0.7 or later review; older exports need their saved report (reviewkit report ${run.id} --show)`)
  return review
}

const singleLine = (text: string) => text.replace(/[\r\n\t]+/g, ' ').trim()
/**
 * The verdict's counts in the singular where it's one ("1 blocker"). Only for
 * output that is never compared with a re-render (closeout, adapters, the web
 * page): report.md's heading keeps the v0.7 wording.
 */
function countLine(counts: Review['verdict']['counts']): string {
  const n = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`
  return `${n(counts.Blocker, 'blocker')} · ${counts['Should fix']} should fix · ${n(counts['Test improvement'], 'test improvement')} · ${n(counts['Follow-up'], 'follow-up')}`
}
export function verdictLine(review: Review): string {
  const counts = review.verdict.counts
  const failed = failedChecks(review.manualChecks).length
  return `${countLine(counts)}: ${review.verdict.blocking ? 'recommend requesting changes'
    : failed ? `${failedText(failed)}; ${counts['Should fix'] ? 'asks before approving' : 'no asks'}`
    : counts['Should fix'] ? 'asks before approving' : 'nothing blocks; no asks'}`
}
/** What `closeout` prints: the review's own report profile decides (a QA run's lists its cases instead). */
export function closeoutLines(review: Review, reportPath?: string, command = `reviewkit report ${review.reviewId} --show`): string {
  return reviewReportProfile(review).view.closeout(review, reportPath, command)
}

/** A code review's closeout: the verdict and the findings that ask for something before approving. */
export function codeCloseout(review: Review, reportPath: string | undefined, command: string): string {
  const asks = review.findings.filter((finding) => ['Blocker', 'Should fix'].includes(finding.category) && (!('verification' in finding) || finding.verification?.outcome !== 'disputed'))
  return [
    `${subjectLabel(review.subject)}: ${verdictLine(review)}`,
    ...asks.map((finding) => `- ${finding.category} [${finding.risk}]: ${singleLine(finding.title ?? finding.rule)}${'path' in finding ? ` (${singleLine(finding.path)}:${finding.startLine})` : ''}`),
    ...failedChecks(review.manualChecks).map((check) => `- Failed manual check ${check.id} [${check.risk}]: ${singleLine(check.title)}${check.result?.notes ? ` (${singleLine(check.result.notes)})` : ''}`),
    ...(reportPath ? [`Full report: ${reportPath}`] : []),
    `Full report command: ${command}`,
  ].join('\n') + '\n'
}

/** A code review's web page heading and verdict line. */
export function codePageLabels(review: Review): { heading: string; verdict: string; notCodeReview: null } {
  return { heading: `Review: ${subjectLabel(review.subject)}${review.title ? `, ${review.title}` : ''}`, verdict: verdictLine(review), notCodeReview: null }
}

export function renderMain({ positionals, values }: Args): void {
  if (positionals.length !== 1) usageError('usage: reviewkit render <review.json> [--out <file>]')
  const target = positionals[0]
  // render deliberately accepts only a file; no run or database lookup.
  const review = JSON.parse(readFileSync(target, 'utf8'))
  const problems = reviewProblems(review)
  if (problems.length) throw new Error(problems.join('\n'))
  const markdown = renderReview(review)
  if (typeof values.out === 'string') writeFileSync(values.out, markdown)
  else process.stdout.write(markdown)
}
export function closeoutMain({ positionals }: Args): void {
  if (positionals.length !== 1) usageError('usage: reviewkit closeout <run|review.json>')
  const { review: read, reportPath } = readReview(positionals[0])
  const run = parseRunId(positionals[0])
  // A run's results recorded since its report (`reviewkit manual`, #158) count: a fail recorded after finish is said here too.
  const review = run && read.manualChecks?.length ? withRecordedOf(positionals[0], read) : read
  const command = run ? undefined : `reviewkit render '${resolve(positionals[0]).replaceAll("'", "'\\''")}'`
  process.stdout.write(closeoutLines(review, reportPath, command))
  if (!run) return
  // A run, not a file: what it still asks of you, which doesn't keep it open, and how to hand it to your own agent (#158).
  const waiting = waitingLine(positionals[0])
  if (waiting) console.log(waiting)
  console.log(handOffLine(positionals[0]))
}

function withRecordedOf(id: string, review: Review): Review {
  const { db, run } = openRun(id)
  try { return { ...review, manualChecks: withRecorded(db, run, review.manualChecks!) } } finally { db.close() }
}

/**
 * "Waiting for you: 1 manual check (M2) · post requested", with the commands
 * that do them, or undefined when the run asks nothing more. A run still held
 * for the reviewer (a pending hand-off) says that first: it does wait, for
 * your agent to finish it with your results. Failed checks aren't tasks:
 * closeout lists them with the verdict.
 */
export function waitingLine(id: string): string | undefined {
  const { db, run } = openRun(id)
  try {
    const tasks = openTasks(db, run)
    const text = tasksText(tasks)
    const how = [
      ...(tasks.checks.length ? [`\`reviewkit manual ${id}\``] : []),
      ...(tasks.drafts.length ? [`\`reviewkit issue ${id}\``] : []),
      ...(tasks.post ? [`\`reviewkit post ${id}\``] : []),
    ]
    const held = run.state === 'active' ? finishBlocker(db, run)?.waiting : undefined
    if (held) {
      const answer = /hand-off/.test(held)
        ? `give your agent the checklist results, and it finishes the run with them${tasks.checks.length ? ` (results you record with \`reviewkit manual ${id}\` count; the hand-off stays pending until your agent merges them)` : ''}`
        : 'your agent finishes the run'
      const rest = [...(tasks.drafts.length ? [`\`reviewkit issue ${id}\``] : []), ...(tasks.post ? [`\`reviewkit post ${id}\``] : [])]
      return `Waiting for you: ${held}: ${answer}.${rest.length ? ` Also open: ${tasksText({ ...tasks, checks: [] })}, ${rest.join(', ')} ${rest.length === 1 ? 'does it' : 'do them'}.` : ''}`
    }
    if (!text) return undefined
    return `Waiting for you: ${text}. ${how.join(', ')} ${how.length === 1 ? 'does it' : 'do them'}; the run doesn't wait for them.`
  } finally { db.close() }
}

/** The line closeout, `run finish` and a headless review end with: how to hand the run to your own agent (#158). */
export const handOffLine = (id: string): string =>
  `Discuss it in Claude or Codex: \`reviewkit guide run ${id}\` prints a prompt to paste.`
