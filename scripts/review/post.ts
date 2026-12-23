/**
 * What other people see, sent only after a person saw it (#158): `reviewkit
 * post <run> [<finding-id>…]` puts the review, or chosen findings, on the PR as
 * a comment, and `reviewkit issue <run> <draft>` files an issue draft. Without
 * `--confirm`, each prints the exact text it would send and a short token;
 * `--confirm <token>` sends it, and only while the text, where it goes and
 * the findings it records as filed still give that token. A token that sent
 * once is refused, so a retry never sends twice.
 *
 * The token proves that what is sent is exactly what was printed, not that a
 * person read it: the agent guide carries the rule "show it and get a yes".
 * What is sent is cleaned with safeText, the TUI's own cleaning, so the text a
 * person approves in a terminal is the text GitHub gets.
 *
 * A post can carry the person's own text (`--body-file`, what the TUI's editor
 * wrote) in place of the generated one, and a verdict (`--event approve |
 * request-changes | comment`): the first two are submitted as a GitHub review
 * on the PR, a plain `comment` stays a PR comment. The token covers both.
 *
 * Each send is claimed in `run_actions` before it is sent (status `pending`),
 * so two confirmations can't both send, and gets its URL once GitHub answers.
 * A send GitHub surely refused (a 4xx, gh missing or logged out) deletes its
 * claim. One that may have arrived (a timeout, a lost connection, a 5xx, a
 * killed process) keeps it: confirming again looks for it on GitHub, records
 * it when found, and sends again only once it can no longer be on its way and
 * isn't there. The findings it sends are recorded as filed there, unless the
 * reviewer already decided on them.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { usageError, type Args } from './args'
import { actionOrigin, beginMarker, endMarker, actionsOf, actionWithToken, deleteAction, recordAction, updateActionDetail, type ActionOrigin, type RunAction } from './actions'
import { completeSpec, subjectLabel, type Review } from './check-review'
import { transaction, type Db } from './db'
import { reviewOfRun } from './delivery'
import { findingText } from './finding-text'
import { findingsOf } from './findings'
import { recordDecision, resolvedSection, resolveFindingIds, runFindings } from './lifecycle'
import { checkResults, withRecorded } from './manual'
import { escapeInline } from './markdown'
import { git, gh, ProcError } from './proc'
import { profileOf } from './profiles'
import { normaliseRemote } from './repo'
import { renderRecord, renderReview } from './report'
import { openRun } from './run-context'
import { Refused } from './run-lifecycle'
import { reportDone, reviewRecordOf, type Run } from './run-records'
import { safeText } from './safe-text'

/** `gh api --hostname <host> <args…>` with `input` on stdin; returns what it printed. Injected in tests: nothing here may reach the real GitHub. */
export type GhApi = (host: string, args: string[], input?: string) => string

export const ghApi: GhApi = (host, args, input) =>
  gh(['api', '--hostname', host, ...args], { trim: false, ...(input === undefined ? {} : { input }), stderr: 'pipe', timeout: 60_000 })

/** GitHub's limit on a comment's or an issue's body, in characters. */
export const BODY_MAX = 65_536

/** The label a filed draft gets, when the repository has it. It is never created. */
export const ISSUE_LABEL = 'found-in-review'

/** A short token for exactly this text sent exactly there: the first 10 hex digits of a SHA-256. */
export function confirmToken(kind: 'post' | 'issue', fields: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify([kind, ...fields])).digest('hex').slice(0, 10)
}

/** Where a run's text goes: the GitHub host and `owner/name`. */
interface Where { host: string; repository: string }

/**
 * The URL of PR `pr` as `gh pr view` finds it from the run's checkout: the PR
 * `run start` reviewed, upstream's in a fork's checkout. Injected in tests.
 */
export type PrLookup = (root: string, pr: number) => string

export const ghPrUrl: PrLookup = (root, pr) =>
  (JSON.parse(gh(['pr', 'view', String(pr), '--json', 'url'], { cwd: root, stderr: 'pipe', timeout: 60_000 })) as { url?: unknown }).url as string

/** One path segment of `owner/name`: what GitHub allows, never `.` or `..`. */
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/

/** `host/owner/name` from a remote or PR URL, or undefined when it isn't one. */
function whereFromUrl(url: string): Where | undefined {
  const [host, owner, name] = normaliseRemote(url).split('/')
  if (!host || host === 'file' || !owner || !name || !SEGMENT.test(owner) || !SEGMENT.test(name)) return undefined
  return { host, repository: `${owner}/${name}` }
}

const keyOf = (where: Where) => `${where.host}/${where.repository}`.toLowerCase()

function prWhere(run: Run, lookup: PrLookup): Where | undefined {
  try {
    const url = lookup(run.root, run.pr)
    return typeof url === 'string' ? whereFromUrl(url) : undefined
  } catch {
    return undefined
  }
}

/**
 * Where the run's text goes. A complete review names its repository, but an
 * agent wrote that file: it is sent there only when that is the repository the
 * run belongs to (its key, from the checkout's origin when it started), the
 * checkout's origin now, or the repository `gh pr view` finds the PR in, as a
 * fork's checkout does. A review saved before complete reviews names none:
 * the PR's repository, as `gh pr view` finds it, is used.
 */
function whereOf(db: Db, run: Run, review: Review | undefined, lookup: PrLookup): Where {
  if (!review) {
    const found = prWhere(run, lookup)
    if (!found) throw new Refused(`run ${run.id}'s review names no repository, and \`gh pr view ${run.pr}\` didn't find the PR from ${run.root}`)
    return found
  }
  let host: string
  try {
    host = new URL(review.subject.origin ?? 'https://github.com').host.toLowerCase()
  } catch {
    throw new Refused(`run ${run.id}'s review names an origin that isn't a URL: ${review.subject.origin}`)
  }
  const [owner, name, ...rest] = review.subject.repository.split('/')
  if (rest.length || !owner || !name || !SEGMENT.test(owner) || !SEGMENT.test(name)) throw new Refused(`run ${run.id}'s review names a repository that isn't \`owner/name\`: ${review.subject.repository}`)
  const where = { host, repository: `${owner}/${name}` }
  const repoKey = (db.prepare('SELECT key FROM repos WHERE id = ?').get(run.repo) as { key: string } | undefined)?.key.toLowerCase()
  if (repoKey === keyOf(where)) return where
  let origin: Where | undefined
  try {
    origin = whereFromUrl(git(['remote', 'get-url', 'origin'], { cwd: run.root, stderr: 'pipe' }))
  } catch {
    origin = undefined
  }
  if (origin && keyOf(origin) === keyOf(where)) return where
  const pr = prWhere(run, lookup)
  if (pr && keyOf(pr) === keyOf(where)) return where
  throw new Refused(`run ${run.id}'s review names ${keyOf(where)}, but the run belongs to ${repoKey ?? 'another repository'}${pr ? `, and its PR is in ${keyOf(pr)}` : ''}: nothing is sent to a repository the run didn't review`)
}

/** Refuses unless people may act on the run now: finished, or active with its report done and no headless launcher holding it. */
function assertActionable(db: Db, run: Run, what: string): Run['state'] {
  const current = db.prepare('SELECT state, headless_lease_until FROM runs WHERE key = ?').get(run.key) as
    { state: Run['state']; headless_lease_until: number | null } | undefined
  if (!current || (current.state !== 'active' && current.state !== 'finished')) throw new Refused(`run ${run.id} is ${current?.state ?? 'missing'}`)
  if (current.state === 'active' && current.headless_lease_until !== null) throw new Refused(`headless Phase A cannot ${what}; the reviewer does`)
  if (current.state === 'active' && !reportDone(db, run.key)) throw new Refused(`run ${run.id} has no completed report yet`)
  return current.state
}

/**
 * The run's report as Markdown, and its complete review when it has one: a
 * finished run's stored review (what `report --show` prints), else the
 * workspace's review.json, else a pre-v0.7 draft's report.md.
 */
function reportOf(db: Db, run: Run, state: Run['state']): { text: string; review?: Review; recordedIn?: boolean } {
  if (state === 'finished') {
    const record = reviewRecordOf(db, run.key)
    const stored = record?.review && completeSpec(record.review.specVersion) ? record.review : undefined
    // A result recorded since the report is rendered into it: its verdict never says "nothing blocks" over a check that failed since.
    const review = stored && recordedInto(db, run, stored)
    const text = review ? renderReview(review) : record && renderRecord(record)
    if (text === undefined) throw new Refused(`no finished report stored for run ${run.id}`)
    return { text, ...(review ? { review, recordedIn: true } : {}) }
  }
  const ws = join(run.root, run.workspace)
  const legacy = join(ws, 'report.md')
  if (existsSync(join(ws, 'review.json')) && !(olderExport(join(ws, 'review.json')) && existsSync(legacy))) {
    let review: Review
    try {
      review = reviewOfRun(db, { ...run, state })
    } catch (error) {
      throw new Refused(`run ${run.id}'s review.json can't be sent: ${(error as Error).message.split('\n')[0]}`)
    }
    const merged = recordedInto(db, { ...run, state }, review)
    return { text: renderReview(merged), review: merged, recordedIn: true }
  }
  if (existsSync(legacy)) return { text: readFileSync(legacy, 'utf8') }
  throw new Refused(`run ${run.id} has no report to send`)
}

/**
 * The run's report as `post` starts from it, for a person to read where
 * ReviewKit can't run: what `guide run <run> --with-report` carries (#158).
 * Refuses as `post` does: a run without a report, or one a headless launcher holds.
 */
export function runReportText(db: Db, run: Run): string {
  return reportOf(db, run, assertActionable(db, run, 'hand its report on')).text
}

/** `review` with the manual check results recorded since its report in place of its own (`withRecorded`). */
function recordedInto(db: Db, run: Run, review: Review): Review {
  return review.manualChecks?.length ? { ...review, manualChecks: withRecorded(db, run, review.manualChecks) } : review
}

/** Whether review.json is an export from before complete reviews (v0.7): its draft is report.md, as the finish skill posts it. */
function olderExport(file: string): boolean {
  try {
    const version = (JSON.parse(readFileSync(file, 'utf8')) as { specVersion?: unknown }).specVersion
    return version === undefined || (typeof version === 'string' && !completeSpec(version as Review['specVersion']))
  } catch {
    return false
  }
}

const decided = (db: Db, run: Run): Map<string, string> => new Map((db.prepare("SELECT finding_id, status FROM finding_status WHERE run = ? AND kind = 'decision'")
  .all(run.key) as { finding_id: string; status: string }[]).map((row) => [row.finding_id, row.status]))

const plain = (text: string) => escapeInline(text, { collapse: true, trim: true })

/** The manual check results recorded since the report (`reviewkit manual`), as a section a post ends with, or ''. */
function recordedChecks(db: Db, run: Run, state: Run['state']): string {
  const recorded = checkResults(db, { ...run, state }).filter((check) => check.from === 'recorded')
  if (!recorded.length) return ''
  return ['', '## Checked by hand since the report', '',
    ...recorded.map((check) => `- **${check.id}** [${check.risk}] ${plain(check.title)}: ${check.status}${check.note ? ` (${plain(check.note)})` : ''}`), ''].join('\n')
}

const ids = (list: readonly string[]) => list.join(', ')

/** How a post lands on the PR: a comment, or a review that approves or asks for changes. */
export const REVIEW_EVENTS = ['comment', 'approve', 'request-changes'] as const
export type ReviewEvent = (typeof REVIEW_EVENTS)[number]

/** What a post may carry besides the findings it names. */
export interface PostOptions {
  /** Default `comment`. */
  event?: ReviewEvent
  /** The person's own text, sent in place of the generated one (empty is allowed only for `approve`). */
  text?: string
}

/** What `post` would send, and the token that sends exactly that. */
export interface PostPreview {
  kind: 'post'
  run: string
  pr: number
  host: string
  repository: string
  /** The findings posted on their own; empty for the whole report. */
  findingIds: string[]
  body: string
  /** The findings a confirmed post records as filed (`PR comment <url>`): those it shows that you haven't decided on. */
  files: string[]
  /** How it lands on the PR. */
  event: ReviewEvent
  token: string
  /** The command that sends exactly this. */
  command: string
}

/**
 * The comment `post` would put on the run's PR. With no finding ids, the
 * whole report as `report --show` prints it, without its `Usage:` line, then
 * the findings it resolves (`finding resolved`) and the manual check results
 * recorded since. With ids, those findings, as the TUI copies them. With
 * `options.text`, that text instead of either; the findings named then are
 * recorded as filed only when the text still carries their title.
 */
export function postPreview(db: Db, run: Run, findingIds: readonly string[], lookup: PrLookup = ghPrUrl, options: PostOptions = {}): PostPreview {
  const event = options.event ?? 'comment'
  if (!REVIEW_EVENTS.includes(event)) throw new Refused(`not a verdict: ${String(event)} (comment, approve or request-changes)`)
  if (run.pr <= 0) throw new Refused(`run ${run.id} reviewed ${run.target.split('-')[0] === 'uncommitted' ? 'uncommitted work' : `a ${run.target.split('-')[0]}`}; there's no PR to post on`)
  const state = assertActionable(db, run, 'post')
  const { text, review, recordedIn } = reportOf(db, run, state)
  let chosen = [...new Set(findingIds)]
  const codeFindings = profileOf(run).codeFindings
  let body: string
  let shown: string[]
  let own = false
  if (chosen.length) {
    if (!review) throw new Refused(`run ${run.id}'s review predates complete reviews: post the whole report (reviewkit post ${run.id})`)
    if (!review.findings.length) throw new Refused(`run ${run.id} has no findings to post on their own: post the whole report (reviewkit post ${run.id})`)
    const byId = new Map(review.findings.map((finding) => [finding.findingId, finding]))
    chosen = [...new Set(resolveFindingIds(byId.keys(), chosen, run.id))]
    const missing = chosen.filter((id) => !byId.has(id))
    if (missing.length) throw new Refused(`run ${run.id} has no finding ${ids(missing)}; its findings are ${ids([...byId.keys()])}`)
    body = [`## ReviewKit: ${subjectLabel(review.subject)}, run ${run.id}${review.title ? `: ${plain(review.title)}` : ''}`, '', chosen.map((id) => findingText(byId.get(id)!)).join('\n\n'), ''].join('\n')
    shown = chosen
  } else if (options.text !== undefined) {
    body = ''
    shown = []
  } else {
    // The Usage line is for the reviewer: it isn't posted.
    const report = text.split('\n').filter((line) => !line.startsWith('Usage: ')).join('\n').trimEnd()
    body = `${report}\n${resolvedSection(db, { ...run, state })}${recordedIn ? '' : recordedChecks(db, run, state)}`
    shown = !codeFindings ? [] : review ? review.findings.map((finding) => finding.findingId)
      : [...new Set([...findingsOf(db, run.key), ...runFindings(db, run.key)].map((finding) => finding.findingId))]
  }
  if (options.text !== undefined) {
    own = true
    body = options.text
    const byTitle = new Map((review?.findings ?? []).map((finding) => [finding.findingId, finding.title]))
    // A finding whose title the person cut out of the text isn't said to be filed.
    shown = shown.filter((id) => { const title = byTitle.get(id); return !title || safeText(body).includes(safeText(title)) })
  }
  body = safeText(body)
  if (own) body = body.replace(/\s+$/, '')
  if (own && !body.trim() && event !== 'approve') throw new Refused(`a ${event === 'comment' ? 'comment' : 'review that asks for changes'} needs some text: write it, or approve without one`)
  if (body.length > BODY_MAX) throw new Refused(`the comment would be ${body.length} characters, over GitHub's ${BODY_MAX}: post findings on their own (reviewkit post ${run.id} <finding-id>…)`)
  const where = whereOf(db, run, review, lookup)
  const done = decided(db, run)
  const files = shown.filter((id) => !done.has(id))
  // What it records is part of what was approved: a decision undone since the preview changes the token. A verdict, or your own text, is part of it too, with the run: the same few words (or an empty approval) on a later run are another send.
  const token = confirmToken('post', [where.host, where.repository, String(run.pr), body, files.join(','), ...(event === 'comment' && !own ? [] : [event, run.id])])
  return {
    kind: 'post', run: run.id, pr: run.pr, ...where, findingIds: chosen, body,
    files, event, token,
    command: `reviewkit post ${run.id}${chosen.map((id) => ` ${id}`).join('')}${event === 'comment' ? '' : ` --event ${event}`}${own ? ' --body-file <file>' : ''} --confirm ${token}`,
  }
}

/** How long a send may still be on its way: gh's timeout and some. A claim older than this, with nothing on GitHub, was never sent. */
export const IN_FLIGHT_MS = 120_000

/** What a send is: where it goes and how to find it on GitHub when its answer was lost. */
interface Sending {
  kind: 'post' | 'issue'
  host: string
  /** `PR #7`, or `the issues of owner/name`: what to check by hand. */
  place: string
  /** The `gh api` endpoint it is POSTed to. */
  endpoint: string
  payload: Record<string, unknown>
  /** The endpoint that lists what was created since an ISO time, newest last or first. */
  listSince: (since: string) => string
  /** Whether an item GitHub lists is this send; `since` is the ISO time its search starts from, `me` your login when `needsAuthor`. */
  isIt: (item: Record<string, unknown>, since: string, me?: string) => boolean
  /** The list has no `since` and many pages: read all of them, and only items you wrote count. */
  needsAuthor?: true
  /** The URL of what was created, from GitHub's answer for it. */
  urlOf: (item: Record<string, unknown>) => string | null
}

const sameText = (a: unknown, b: string) => typeof a === 'string' && a.replace(/\r\n?/g, '\n').trimEnd() === b.replace(/\r\n?/g, '\n').trimEnd()

/**
 * Whether GitHub surely refused a send, so nothing was created: gh wasn't
 * there to run, isn't logged in, or GitHub answered 4xx. A timeout, a lost
 * connection or a 5xx may come after GitHub created it.
 */
export function surelyRefused(error: unknown): boolean {
  if (error instanceof ProcError && error.code === 'ENOENT') return true
  const text = error instanceof ProcError ? `${error.reason}\n${error.stderr}` : error instanceof Error ? error.message : String(error)
  return /\bHTTP 4\d\d\b/.test(text) || /gh auth login/.test(text)
}

/**
 * Look on GitHub for an earlier send under this token whose answer was lost:
 * its URL when found, null when it isn't there. Throws when GitHub can't be asked.
 */
function findSent(api: GhApi, sending: Sending, since: string): string | null {
  // A few minutes early, for a clock that differs from GitHub's.
  const from = new Date(Date.parse(since) - 5 * 60_000).toISOString()
  let me: string | undefined
  let items: unknown
  if (sending.needsAuthor) {
    me = (JSON.parse(api(sending.host, ['user'])) as { login?: unknown }).login as string | undefined
    if (typeof me !== 'string') throw new Error('GitHub did not say who you are')
    // `--slurp` wraps each page in one list.
    const pages = JSON.parse(api(sending.host, ['--paginate', '--slurp', sending.listSince(from)])) as unknown
    items = Array.isArray(pages) ? pages.flatMap((page) => (Array.isArray(page) ? page : [page])) : pages
  } else {
    items = JSON.parse(api(sending.host, [sending.listSince(from)]))
  }
  if (!Array.isArray(items)) throw new Error('GitHub answered with something other than a list')
  const found = items.find((item) => item && typeof item === 'object' && sending.isIt(item as Record<string, unknown>, from, me)) as Record<string, unknown> | undefined
  return found ? sending.urlOf(found) ?? sending.place : null
}

/**
 * Refuse a token that already sent, with its URL. Checked before the preview
 * is compared: a send records its findings as filed, which changes the token
 * a new preview gives.
 */
function refuseSent(db: Db, kind: 'post' | 'issue', token: string, place: string): void {
  const earlier = actionWithToken(db, kind, token)
  if (earlier?.detail.status !== 'sent') return
  const verb = kind === 'post' ? 'posted' : 'filed'
  throw new Refused(typeof earlier.detail.url === 'string'
    ? `already ${verb} with this token: ${earlier.detail.url} (run ${earlier.run}, ${earlier.at})`
    : `already ${verb} with this token (run ${earlier.run}, ${earlier.at}); GitHub's answer had no URL: see ${place}`)
}

type Claimed = { claimed: number } | { url: string | null; already: string }

/**
 * Claim a send under `token`, in a write transaction. A token that sent
 * before is refused, with its URL. One whose send never recorded GitHub's
 * answer (a timeout, a lost connection, a killed process) is looked for on
 * GitHub first: found, it is recorded as sent and nothing is sent again; not
 * there once the send can no longer be on its way, the token is claimed anew.
 */
function claim(db: Db, run: Run, sending: Sending, subject: string | null, detail: Record<string, unknown>, who: ActionOrigin, api: GhApi, now = Date.now()): Claimed {
  const verb = sending.kind === 'post' ? 'posted' : 'filed'
  const token = detail.token as string
  const earlier = actionWithToken(db, sending.kind, token)
  let stale: number | undefined
  if (earlier) {
    refuseSent(db, sending.kind, token, sending.place)
    let found: string | null
    try {
      found = findSent(api, sending, earlier.at)
    } catch (error) {
      throw new Refused(`a send with this token began at ${earlier.at} and never recorded GitHub's answer, and GitHub couldn't be asked whether it arrived (${(error as Error).message.split('\n')[0]}): check ${sending.place}, then confirm again`)
    }
    if (found !== null) {
      transaction(db, () => updateActionDetail(db, earlier.id, { ...earlier.detail, status: 'sent', url: found.startsWith('http') ? found : null }))
      return { url: found.startsWith('http') ? found : null, already: `it was already ${verb} (${earlier.at}), though its answer was lost: recorded it, and sent nothing again` }
    }
    if (now - Date.parse(earlier.at) < IN_FLIGHT_MS) {
      throw new Refused(`a send with this token began at ${earlier.at} and may still be on its way: confirm again in a couple of minutes, or check ${sending.place}`)
    }
    stale = earlier.id
  }
  return transaction(db, () => {
    assertActionable(db, run, sending.kind === 'post' ? 'post' : 'file issues')
    const current = actionWithToken(db, sending.kind, token)
    if (current && current.id !== stale) throw new Refused(`another send with this token began at ${current.at}: see ${sending.place}`)
    if (current) deleteAction(db, current.id)
    return { claimed: recordAction(db, run, sending.kind, subject, { ...detail, status: 'pending' }, who) }
  })
}

/**
 * Send under a claim, and record GitHub's answer. When GitHub surely refused
 * it, the claim is deleted, so the token can be confirmed again. Otherwise it
 * may have arrived: the claim stays, and confirming again looks for it first.
 */
function send(db: Db, claimed: number, api: GhApi, sending: Sending, detail: Record<string, unknown>): string | null {
  let out: string
  try {
    out = api(sending.host, ['--method', 'POST', sending.endpoint, '--input', '-'], JSON.stringify(sending.payload))
  } catch (error) {
    if (surelyRefused(error)) {
      transaction(db, () => deleteAction(db, claimed))
      throw error
    }
    const why = (error as Error).message.split('\n')[0]
    transaction(db, () => updateActionDetail(db, claimed, { ...detail, status: 'unknown', error: why }))
    throw new Refused(`${why}. GitHub may have received it: confirm again with the same token, which looks for it on GitHub first and sends only if it isn't there, or check ${sending.place}`)
  }
  let url: string | null = null
  try {
    url = sending.urlOf(JSON.parse(out) as Record<string, unknown>)
  } catch {
    url = null
  }
  transaction(db, () => updateActionDetail(db, claimed, { ...detail, status: 'sent', url }))
  return url
}

const httpUrl = (value: unknown) => typeof value === 'string' && /^https?:\/\/\S+$/.test(value) ? value : null

/** Record the findings a send showed as filed there; a refusal is a warning, since the send itself went through. */
function fileSent(db: Db, run: Run, findingIds: string[], reason: string, who: ActionOrigin): { filed: string[]; warning?: string } {
  if (!findingIds.length) return { filed: [] }
  try {
    recordDecision(db, run, findingIds, 'filed', reason, undefined, who)
    return { filed: findingIds }
  } catch (error) {
    return { filed: [], warning: `sent, but ${ids(findingIds)} weren't recorded as filed: ${(error as Error).message}` }
  }
}

export interface Sent { url: string | null; filed: string[]; warning?: string }

/** The state GitHub gives a review of each verdict. */
const REVIEW_STATE = { approve: 'APPROVED', 'request-changes': 'CHANGES_REQUESTED' } as const

/** Post exactly what `postPreview` shows now, when it still gives `token`. */
export function confirmPost(db: Db, run: Run, findingIds: readonly string[], token: string, who: ActionOrigin, api: GhApi = ghApi, lookup: PrLookup = ghPrUrl, options: PostOptions = {}): Sent {
  refuseSent(db, 'post', token, `PR #${run.pr}`)
  const preview = postPreview(db, run, findingIds, lookup, options)
  if (token !== preview.token) {
    throw new Refused(`the comment, where it goes or what it records changed since that token was printed, or the token is wrong: run \`reviewkit post ${run.id}${preview.findingIds.map((id) => ` ${id}`).join('')}\` again and confirm what it shows`)
  }
  const repo = `repos/${preview.repository}`
  const place = `PR #${run.pr} in ${preview.repository}`
  const asComment: Sending = {
    kind: 'post', host: preview.host, place,
    endpoint: `${repo}/issues/${run.pr}/comments`, payload: { body: preview.body },
    listSince: (since) => `${repo}/issues/${run.pr}/comments?since=${encodeURIComponent(since)}&per_page=100`,
    isIt: (item) => sameText(item.body, preview.body),
    urlOf: (item) => httpUrl(item.html_url) ?? (typeof item.id === 'number' ? `https://${preview.host}/${preview.repository}/pull/${run.pr}#issuecomment-${item.id}` : null),
  }
  // A verdict is a review on the PR, which GitHub lists without a "since": a review counts as this send only if it was submitted after the claim.
  const asReview: Sending = preview.event === 'comment' ? asComment : {
    ...asComment,
    endpoint: `${repo}/pulls/${run.pr}/reviews`,
    payload: { event: preview.event === 'approve' ? 'APPROVE' : 'REQUEST_CHANGES', ...(preview.body ? { body: preview.body } : {}) },
    listSince: () => `${repo}/pulls/${run.pr}/reviews?per_page=100`,
    needsAuthor: true,
    isIt: (item, since, me) => item.state === REVIEW_STATE[preview.event as keyof typeof REVIEW_STATE] && sameText(item.body ?? '', preview.body)
      && (item.user as { login?: unknown } | undefined)?.login === me
      && typeof item.submitted_at === 'string' && Date.parse(item.submitted_at) >= Date.parse(since),
    urlOf: (item) => httpUrl(item.html_url),
  }
  const detail = { token, findingIds: preview.findingIds, ...(preview.event === 'comment' ? {} : { event: preview.event }) }
  const claimed = claim(db, run, asReview, null, detail, who, api)
  if ('already' in claimed) {
    const sent = fileSent(db, run, preview.files, claimed.url ? `PR comment ${claimed.url}` : 'PR comment', who)
    return { url: claimed.url, filed: sent.filed, warning: [claimed.already, sent.warning].filter(Boolean).join('; ') }
  }
  const url = send(db, claimed.claimed, api, asReview, detail)
  return { url, ...fileSent(db, run, preview.files, url ? `PR comment ${url}` : 'PR comment', who) }
}

/** A draft's file name: one file in the run's `issues/`, never a path. */
const DRAFT_NAME = /^[A-Za-z0-9_][\w.-]*\.md$/
const FILED = /^Filed: (https?:\/\/\S+)/m

/** One issue draft of a run, as `issue <run>` lists it. */
export interface Draft {
  name: string
  title: string
  /** Its issue's URL, once filed. */
  filed?: string
  /** The findings that link to it (their `draft` names `issues/<name>`). */
  findingIds: string[]
  /** You chose not to file it (`issue <run> <draft> --decline`): no longer a task. */
  declined?: true
}

const draftsDir = (run: Run) => join(run.root, run.workspace, 'issues')

function linkedFindings(review: Review | undefined, name: string): string[] {
  return (review?.findings ?? []).filter((finding) => typeof finding.draft === 'string' && finding.draft.includes(`issues/${name}`)).map((finding) => finding.findingId)
}

/** The draft's title (its `# ` first line) and the body under it. */
function parseDraft(run: Run, name: string, text: string): { title: string; body: string } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const first = lines.findIndex((line) => line.trim() !== '')
  const heading = first < 0 ? undefined : /^#\s+(.+)$/.exec(lines[first].trim())
  if (!heading) throw new Refused(`issues/${name} of run ${run.id} doesn't start with a \`# <title>\` line`)
  const title = safeText(heading[1]).replace(/\s+/g, ' ').trim()
  const body = safeText(lines.slice(first + 1).join('\n')).replace(/^\s*\n/, '').trimEnd()
  if (!title) throw new Refused(`issues/${name} of run ${run.id} has an empty title`)
  return { title, body: `${body}\n` }
}

/** A run's issue drafts, by name. Empty when it has none, or its workspace is gone. */
export function issueDrafts(db: Db, run: Run): Draft[] {
  const dir = draftsDir(run)
  if (!existsSync(dir)) return []
  let review: Review | undefined
  try { review = reportOf(db, run, run.state).review } catch { review = undefined }
  const declinedDrafts = new Set(declined(db, run, 'issue').map((action) => action.subject))
  return readdirSync(dir).filter((name) => DRAFT_NAME.test(name)).sort().map((name): Draft => {
    const text = readFileSync(join(dir, name), 'utf8')
    let title: string
    try { title = parseDraft(run, name, text).title } catch { title = '(no title line)' }
    const filed = FILED.exec(text)?.[1]
    return { name, title, ...(filed ? { filed } : {}), findingIds: linkedFindings(review, name), ...(declinedDrafts.has(name) ? { declined: true as const } : {}) }
  })
}

/** The drafts and post a person chose not to send (#158): recorded as a `post` or `issue` action with status "declined", and no token. */
export const declined = (db: Db, run: Pick<Run, 'key'>, kind: 'post' | 'issue'): RunAction[] =>
  actionsOf(db, run, [kind]).filter((action) => action.detail.status === 'declined')

/**
 * Decline what the run asks you to send, so it is no longer a task: the post
 * a run started with `--post` asked for, or an issue draft. Nothing is sent,
 * and it can still be sent later with a preview and its token.
 */
export function declineSend(db: Db, run: Run, kind: 'post' | 'issue', draft: string | undefined, who: ActionOrigin): string {
  return transaction(db, () => {
    assertActionable(db, run, kind === 'post' ? 'decline the post' : 'decline an issue draft')
    if (kind === 'post') {
      if (!run.config?.post || run.pr <= 0) throw new Refused(`run ${run.id} wasn't started with --post: there's no post to decline`)
      if (declined(db, run, 'post').length) return `run ${run.id}: the post was already declined`
      recordAction(db, run, 'post', null, { status: 'declined', findingIds: [] }, who)
      return `run ${run.id}: declined the post; \`reviewkit post ${run.id}\` can still post it`
    }
    const name = draft!
    const file = join(draftsDir(run), name)
    if (!DRAFT_NAME.test(name) || !existsSync(file)) {
      const left = issueDrafts(db, run).map((entry) => entry.name)
      throw new Refused(left.length ? `run ${run.id} has no draft ${name}; its drafts are ${ids(left)}` : `run ${run.id} has no issue drafts here`)
    }
    const filed = FILED.exec(readFileSync(file, 'utf8'))?.[1]
    if (filed) throw new Refused(`issues/${name} is already filed: ${filed}`)
    if (declined(db, run, 'issue').some((action) => action.subject === name)) return `run ${run.id}: issues/${name} was already declined`
    recordAction(db, run, 'issue', name, { status: 'declined' }, who)
    return `run ${run.id}: declined issues/${name}; \`reviewkit issue ${run.id} ${name}\` can still file it`
  })
}

/** What `issue` would file, and the token that files exactly that. */
export interface IssuePreview {
  kind: 'issue'
  run: string
  draft: string
  host: string
  repository: string
  title: string
  body: string
  /** `found-in-review` when the repository has that label, else null: it is never created. */
  label: string | null
  /** The findings a confirmed filing records as filed (the issue's URL): those linking to the draft that you haven't dismissed. */
  files: string[]
  token: string
  command: string
}

/** The issue `issue` would file from a draft of the run. Asks GitHub whether the repository has the `found-in-review` label. */
export function issuePreview(db: Db, run: Run, name: string, api: GhApi = ghApi, lookup: PrLookup = ghPrUrl): IssuePreview {
  if (!DRAFT_NAME.test(name)) throw new Refused(`not a draft's name: ${name}. \`reviewkit issue ${run.id}\` lists them`)
  const state = assertActionable(db, run, 'file issues')
  const file = join(draftsDir(run), name)
  if (!existsSync(file)) {
    const left = issueDrafts(db, run).map((draft) => draft.name)
    throw new Refused(left.length ? `run ${run.id} has no draft ${name}; its drafts are ${ids(left)}`
      : `run ${run.id} has no issue drafts here: they go with its workspace when it's cleaned up, and \`reviewkit report ${run.id} --show\` still lists what it found`)
  }
  const text = readFileSync(file, 'utf8')
  const filed = FILED.exec(text)?.[1]
  if (filed) throw new Refused(`issues/${name} is already filed: ${filed}`)
  const { title, body } = parseDraft(run, name, text)
  if (body.length > BODY_MAX) throw new Refused(`issues/${name} is ${body.length} characters, over GitHub's ${BODY_MAX}`)
  // Filing needs the review only for the findings that link to the draft and where it goes: a report
  // that can't be rendered (an older export) doesn't stop it.
  let review: Review | undefined
  try {
    review = reportOf(db, run, state).review
  } catch {
    review = undefined
  }
  const where = whereOf(db, run, review, lookup)
  let label: string | null = null
  try {
    api(where.host, [`repos/${where.repository}/labels/${ISSUE_LABEL}`])
    label = ISSUE_LABEL
  } catch {
    label = null
  }
  const done = decided(db, run)
  const files = linkedFindings(review, name).filter((id) => done.get(id) !== 'dismissed')
  const token = confirmToken('issue', [where.host, where.repository, title, body, label ?? '', files.join(',')])
  return {
    kind: 'issue', run: run.id, draft: name, ...where, title, body, label,
    files, token,
    command: `reviewkit issue ${run.id} ${name} --confirm ${token}`,
  }
}

/** File exactly what `issuePreview` shows now, when it still gives `token`; then mark the draft `Filed: <url>`. */
export function confirmIssue(db: Db, run: Run, name: string, token: string, who: ActionOrigin, api: GhApi = ghApi, lookup: PrLookup = ghPrUrl): Sent {
  refuseSent(db, 'issue', token, 'the issues of the repository')
  const preview = issuePreview(db, run, name, api, lookup)
  if (token !== preview.token) {
    throw new Refused(`the draft, its label, where it goes or what it records changed since that token was printed, or the token is wrong: run \`reviewkit issue ${run.id} ${name}\` again and confirm what it shows`)
  }
  const repo = `repos/${preview.repository}`
  const sending: Sending = {
    kind: 'issue', host: preview.host, place: `the issues of ${preview.repository}`,
    endpoint: `${repo}/issues`, payload: { title: preview.title, body: preview.body, ...(preview.label ? { labels: [preview.label] } : {}) },
    listSince: (since) => `${repo}/issues?state=all&since=${encodeURIComponent(since)}&per_page=100`,
    isIt: (item) => item.title === preview.title && sameText(item.body, preview.body),
    urlOf: (item) => httpUrl(item.html_url) ?? (typeof item.number === 'number' ? `https://${preview.host}/${preview.repository}/issues/${item.number}` : null),
  }
  const detail = { token, title: preview.title }
  const claimed = claim(db, run, sending, name, detail, who, api)
  const already = 'already' in claimed ? claimed.already : undefined
  const url = 'already' in claimed ? claimed.url : send(db, claimed.claimed, api, sending, detail)
  let warning: string | undefined
  if (url) {
    const file = join(draftsDir(run), name)
    try {
      const text = readFileSync(file, 'utf8')
      appendFileSync(file, `${text.endsWith('\n') ? '' : '\n'}\nFiled: ${url}\n`)
    } catch (error) {
      warning = `filed, but issues/${name} couldn't be marked filed: ${(error as Error).message}`
    }
  } else {
    warning = `filed, but GitHub's answer had no URL: find the issue in ${preview.repository} and add a \`Filed: <url>\` line to issues/${name}`
  }
  const sent = fileSent(db, run, preview.files, url ?? 'issue filed', who)
  const warnings = [already, warning, sent.warning].filter(Boolean)
  return { url, filed: sent.filed, ...(warnings.length ? { warning: warnings.join('; ') } : {}) }
}

const POST_USAGE = 'usage: reviewkit post <run> [<finding-id>…] [--event comment|approve|request-changes] [--body-file <file>] [--confirm <token> | --decline] [--json]'
const ISSUE_USAGE = 'usage: reviewkit issue <run> [<draft>] [--confirm <token> | --decline] [--json]'

/** The exact text between markers that carry its token (`beginMarker`, `endMarker`). */
const between = (body: string, token: string) => [beginMarker(token), body.trimEnd(), endMarker(token)]

function refusedAs(command: string, error: unknown): void {
  if (!(error instanceof Refused)) throw error
  console.error(`reviewkit ${command} refused: ${error.message}`)
  process.exitCode = 1
}

function printSent(sent: Sent, json: boolean, what: string): void {
  if (json) console.log(JSON.stringify(sent, null, 2))
  else {
    console.log(`${what}${sent.url ? `: ${sent.url}` : ''}`)
    if (sent.filed.length) console.log(`recorded ${ids(sent.filed)} as filed`)
  }
  if (sent.warning) console.error(`reviewkit: ${sent.warning}`)
}

/** `reviewkit post <run> [<finding-id>…] [--event …] [--body-file <file>] [--confirm <token> | --decline] [--json]`. */
export function postMain({ positionals, values }: Args): void {
  const [id, ...findingIds] = positionals
  if (!id) usageError(POST_USAGE)
  const token = typeof values.confirm === 'string' ? values.confirm.trim() : undefined
  if (values.confirm !== undefined && !token) usageError(`${POST_USAGE}\n--confirm needs the token a preview printed`)
  const json = values.json === true
  if (values.decline === true && (token !== undefined || findingIds.length)) usageError(`${POST_USAGE}\n--decline declines the whole report's post, without --confirm or finding ids`)
  const event = values.event === undefined ? undefined : String(values.event)
  if (event !== undefined && !(REVIEW_EVENTS as readonly string[]).includes(event)) usageError(`${POST_USAGE}\n--event is comment, approve or request-changes`)
  if (values.decline === true && (event !== undefined || values['body-file'] !== undefined)) usageError(`${POST_USAGE}\n--decline goes without --event or --body-file`)
  let text: string | undefined
  if (values['body-file'] !== undefined) {
    const file = String(values['body-file'])
    try { text = readFileSync(file, 'utf8') } catch (error) { usageError(`${POST_USAGE}\n--body-file ${file}: ${(error as Error).message}`) }
  }
  const options: PostOptions = { ...(event ? { event: event as ReviewEvent } : {}), ...(text !== undefined ? { text } : {}) }
  const { db, run } = openRun(id)
  try {
    if (values.decline === true) return console.log(declineSend(db, run, 'post', undefined, actionOrigin()))
    if (token !== undefined) {
      const sent = confirmPost(db, run, findingIds, token, actionOrigin(), ghApi, ghPrUrl, options)
      return printSent(sent, json, `run ${run.id}: posted on PR #${run.pr}`)
    }
    const preview = postPreview(db, run, findingIds, ghPrUrl, options)
    if (json) return console.log(JSON.stringify(preview, null, 2))
    console.log([
      `reviewkit post ${run.id}${preview.findingIds.map((f) => ` ${f}`).join('')} would ${preview.event === 'approve' ? 'approve PR' : preview.event === 'request-changes' ? 'ask for changes on PR' : 'post this comment on PR'} #${run.pr} in ${preview.repository}${preview.event === 'comment' ? '' : ' with this text'}:`,
      ...between(preview.body, preview.token),
      ...(preview.files.length ? [`Posting records ${ids(preview.files)} as filed (PR comment).`] : []),
      `To post exactly this, run: ${preview.command}`,
    ].join('\n'))
  } catch (error) {
    refusedAs('post', error)
  } finally {
    db.close()
  }
}

/** `reviewkit issue <run> [<draft>] [--confirm <token> | --decline] [--json]`. */
export function issueMain({ positionals, values }: Args): void {
  const [id, name, ...extra] = positionals
  if (!id || extra.length) usageError(ISSUE_USAGE)
  const token = typeof values.confirm === 'string' ? values.confirm.trim() : undefined
  if (values.confirm !== undefined && (!token || name === undefined)) usageError(`${ISSUE_USAGE}\n--confirm needs a draft and the token its preview printed`)
  const json = values.json === true
  if (values.decline === true && (token !== undefined || name === undefined)) usageError(`${ISSUE_USAGE}\n--decline needs a draft, without --confirm`)
  const { db, run } = openRun(id)
  try {
    if (values.decline === true) return console.log(declineSend(db, run, 'issue', name, actionOrigin()))
    if (name === undefined) {
      const drafts = issueDrafts(db, run)
      if (json) return console.log(JSON.stringify({ run: run.id, drafts }, null, 2))
      if (!drafts.length) return console.log(`run ${run.id} has no issue drafts`)
      const open = drafts.filter((draft) => !draft.filed && !draft.declined).length
      console.log(`run ${run.id}: ${drafts.length} issue draft${drafts.length === 1 ? '' : 's'}, ${open} not filed`)
      for (const draft of drafts) {
        console.log(`  ${draft.name}  ${safeText(draft.title)}${draft.findingIds.length ? `  (${ids(draft.findingIds)})` : ''}${draft.filed ? `  filed: ${safeText(draft.filed)}` : draft.declined ? '  declined' : ''}`)
      }
      return
    }
    if (token !== undefined) {
      const sent = confirmIssue(db, run, name, token, actionOrigin())
      return printSent(sent, json, `run ${run.id}: filed issues/${name}`)
    }
    const preview = issuePreview(db, run, name)
    if (json) return console.log(JSON.stringify(preview, null, 2))
    console.log([
      `reviewkit issue ${run.id} ${name} would file this issue in ${preview.repository}, ${preview.label ? `with the label ${preview.label}` : `without a label (it has no ${ISSUE_LABEL} label, and none is created)`}:`,
      `Title: ${preview.title}`,
      ...between(preview.body, preview.token),
      ...(preview.files.length ? [`Filing records ${ids(preview.files)} as filed there.`] : []),
      `To file exactly this, run: ${preview.command}`,
    ].join('\n'))
  } catch (error) {
    refusedAs('issue', error)
  } finally {
    db.close()
  }
}
