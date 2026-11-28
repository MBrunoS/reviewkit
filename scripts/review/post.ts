/**
 * What other people see, sent only after a person saw it (#158): `reviewkit
 * post <run> [<finding-id>…]` puts the review, or chosen findings, on the PR as
 * a comment, and `reviewkit issue <run> <draft>` files an issue draft. Without
 * `--confirm`, each prints the exact text it would send and a short token;
 * `--confirm <token>` sends it, and only while the text and where it goes
 * still give that token. A token that was used once is refused, so a retry
 * never sends twice.
 *
 * The token proves that what is sent is exactly what was printed, not that a
 * person read it: the agent guide carries the rule "show it and get a yes".
 * What is sent is cleaned with safeText, the TUI's own cleaning, so the text a
 * person approves in a terminal is the text GitHub gets.
 *
 * Each send is claimed in `run_actions` before it is sent (status `pending`),
 * so two confirmations can't both send, and gets its URL once GitHub answers;
 * a failed send deletes its claim. The findings it sends are recorded as
 * filed there, unless the reviewer already decided on them.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { usageError, type Args } from './args'
import { actionOrigin, actionWithToken, deleteAction, recordAction, updateActionDetail, type ActionOrigin } from './actions'
import { completeSpec, subjectLabel, type Review } from './check-review'
import { transaction, type Db } from './db'
import { reviewOfRun } from './delivery'
import { findingText } from './finding-text'
import { findingsOf } from './findings'
import { recordDecision, resolvedSection, runFindings } from './lifecycle'
import { checkResults } from './manual'
import { escapeInline } from './markdown'
import { git, gh } from './proc'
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

function whereOf(run: Run, review: Review | undefined): Where {
  if (review) return { host: new URL(review.subject.origin ?? 'https://github.com').host, repository: review.subject.repository }
  // A review saved before complete reviews names no repository: the checkout's origin does.
  let remote: string
  try {
    remote = normaliseRemote(git(['remote', 'get-url', 'origin'], { cwd: run.root, stderr: 'pipe' }))
  } catch {
    throw new Refused(`run ${run.id}'s review names no repository, and this checkout has no origin remote to send it to`)
  }
  const [host, ...path] = remote.split('/')
  if (host === 'file' || path.length !== 2) throw new Refused(`run ${run.id}'s review names no repository, and the origin remote (${remote}) isn't a GitHub repository`)
  return { host, repository: path.join('/') }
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
function reportOf(db: Db, run: Run, state: Run['state']): { text: string; review?: Review } {
  if (state === 'finished') {
    const record = reviewRecordOf(db, run.key)
    const text = record && renderRecord(record)
    if (text === undefined) throw new Refused(`no finished report stored for run ${run.id}`)
    const review = record?.review && completeSpec(record.review.specVersion) ? record.review : undefined
    return { text, ...(review ? { review } : {}) }
  }
  const ws = join(run.root, run.workspace)
  if (existsSync(join(ws, 'review.json'))) {
    let review: Review
    try {
      review = reviewOfRun(db, { ...run, state })
    } catch (error) {
      throw new Refused(`run ${run.id}'s review.json can't be sent: ${(error as Error).message.split('\n')[0]}`)
    }
    return { text: renderReview(review), review }
  }
  if (existsSync(join(ws, 'report.md'))) return { text: readFileSync(join(ws, 'report.md'), 'utf8') }
  throw new Refused(`run ${run.id} has no report to send`)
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
  token: string
  /** The command that sends exactly this. */
  command: string
}

/**
 * The comment `post` would put on the run's PR. With no finding ids, the
 * whole report as `report --show` prints it, without its `Usage:` line, then
 * the findings it resolves (`finding resolved`) and the manual check results
 * recorded since. With ids, those findings, as the TUI copies them.
 */
export function postPreview(db: Db, run: Run, findingIds: readonly string[]): PostPreview {
  if (run.pr <= 0) throw new Refused(`run ${run.id} reviewed ${run.target.split('-')[0] === 'uncommitted' ? 'uncommitted work' : `a ${run.target.split('-')[0]}`}; there's no PR to post on`)
  const state = assertActionable(db, run, 'post')
  const { text, review } = reportOf(db, run, state)
  const chosen = [...new Set(findingIds)]
  const codeFindings = profileOf(run).codeFindings
  let body: string
  let shown: string[]
  if (chosen.length) {
    if (!review) throw new Refused(`run ${run.id}'s review predates complete reviews: post the whole report (reviewkit post ${run.id})`)
    if (!review.findings.length) throw new Refused(`run ${run.id} has no findings to post on their own: post the whole report (reviewkit post ${run.id})`)
    const byId = new Map(review.findings.map((finding) => [finding.findingId, finding]))
    const missing = chosen.filter((id) => !byId.has(id))
    if (missing.length) throw new Refused(`run ${run.id} has no finding ${ids(missing)}; its findings are ${ids([...byId.keys()])}`)
    body = [`## ReviewKit: ${subjectLabel(review.subject)}, run ${run.id}${review.title ? `: ${plain(review.title)}` : ''}`, '', ...chosen.map((id) => findingText(byId.get(id)!)), ''].join('\n')
    shown = chosen
  } else {
    // The Usage line is for the reviewer: it isn't posted.
    const report = text.split('\n').filter((line) => !line.startsWith('Usage: ')).join('\n').trimEnd()
    body = `${report}\n${resolvedSection(db, { ...run, state })}${recordedChecks(db, run, state)}`
    shown = !codeFindings ? [] : review ? review.findings.map((finding) => finding.findingId)
      : [...new Set([...findingsOf(db, run.key), ...runFindings(db, run.key)].map((finding) => finding.findingId))]
  }
  body = safeText(body)
  if (body.length > BODY_MAX) throw new Refused(`the comment would be ${body.length} characters, over GitHub's ${BODY_MAX}: post findings on their own (reviewkit post ${run.id} <finding-id>…)`)
  const where = whereOf(run, review)
  const done = decided(db, run)
  const token = confirmToken('post', [where.host, where.repository, String(run.pr), body])
  return {
    kind: 'post', run: run.id, pr: run.pr, ...where, findingIds: chosen, body,
    files: shown.filter((id) => !done.has(id)), token,
    command: `reviewkit post ${run.id}${chosen.map((id) => ` ${id}`).join('')} --confirm ${token}`,
  }
}

/**
 * Claim a send under `token`, inside a write transaction: refused when the
 * token was used before, whether it sent (with its URL) or never heard back.
 */
function claim(db: Db, run: Run, kind: 'post' | 'issue', subject: string | null, detail: Record<string, unknown>, who: ActionOrigin, where: string): number {
  return transaction(db, () => {
    assertActionable(db, run, kind === 'post' ? 'post' : 'file issues')
    const earlier = actionWithToken(db, kind, detail.token as string)
    if (earlier) {
      throw new Refused(typeof earlier.detail.url === 'string'
        ? `already ${kind === 'post' ? 'posted' : 'filed'} with this token: ${earlier.detail.url} (run ${earlier.run}, ${earlier.at})`
        : `a ${kind === 'post' ? 'post' : 'filing'} with this token began at ${earlier.at} and never recorded GitHub's answer: check ${where} before you preview again`)
    }
    return recordAction(db, run, kind, subject, { ...detail, status: 'pending' }, who)
  })
}

/** Send under a claim: on failure the claim is deleted, so the token can be confirmed again. Returns GitHub's `html_url`, or null if its answer had none. */
function send(db: Db, claimed: number, api: GhApi, host: string, args: string[], payload: object): string | null {
  let out: string
  try {
    out = api(host, ['--method', 'POST', ...args, '--input', '-'], JSON.stringify(payload))
  } catch (error) {
    transaction(db, () => deleteAction(db, claimed))
    throw error
  }
  try {
    const url = (JSON.parse(out) as { html_url?: unknown }).html_url
    return typeof url === 'string' && /^https?:\/\/\S+$/.test(url) ? url : null
  } catch {
    return null
  }
}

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

/** Post exactly what `postPreview` shows now, when it still gives `token`. */
export function confirmPost(db: Db, run: Run, findingIds: readonly string[], token: string, who: ActionOrigin, api: GhApi = ghApi): Sent {
  const preview = postPreview(db, run, findingIds)
  if (token !== preview.token) {
    throw new Refused(`the comment, or where it goes, changed since that token was printed, or the token is wrong: run \`reviewkit post ${run.id}${preview.findingIds.map((id) => ` ${id}`).join('')}\` again and confirm what it shows`)
  }
  const detail = { token, findingIds: preview.findingIds }
  const claimed = claim(db, run, 'post', null, detail, who, `PR #${run.pr}`)
  const url = send(db, claimed, api, preview.host, [`repos/${preview.repository}/issues/${run.pr}/comments`], { body: preview.body })
  transaction(db, () => updateActionDetail(db, claimed, { ...detail, status: 'sent', url }))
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
  return readdirSync(dir).filter((name) => DRAFT_NAME.test(name)).sort().map((name): Draft => {
    const text = readFileSync(join(dir, name), 'utf8')
    let title: string
    try { title = parseDraft(run, name, text).title } catch { title = '(no title line)' }
    const filed = FILED.exec(text)?.[1]
    return { name, title, ...(filed ? { filed } : {}), findingIds: linkedFindings(review, name) }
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
export function issuePreview(db: Db, run: Run, name: string, api: GhApi = ghApi): IssuePreview {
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
  const { review } = reportOf(db, run, state)
  const where = whereOf(run, review)
  let label: string | null = null
  try {
    api(where.host, [`repos/${where.repository}/labels/${ISSUE_LABEL}`])
    label = ISSUE_LABEL
  } catch {
    label = null
  }
  const done = decided(db, run)
  const token = confirmToken('issue', [where.host, where.repository, title, body, label ?? ''])
  return {
    kind: 'issue', run: run.id, draft: name, ...where, title, body, label,
    files: linkedFindings(review, name).filter((id) => done.get(id) !== 'dismissed'), token,
    command: `reviewkit issue ${run.id} ${name} --confirm ${token}`,
  }
}

/** File exactly what `issuePreview` shows now, when it still gives `token`; then mark the draft `Filed: <url>`. */
export function confirmIssue(db: Db, run: Run, name: string, token: string, who: ActionOrigin, api: GhApi = ghApi): Sent {
  const preview = issuePreview(db, run, name, api)
  if (token !== preview.token) {
    throw new Refused(`the draft, its label or where it goes changed since that token was printed, or the token is wrong: run \`reviewkit issue ${run.id} ${name}\` again and confirm what it shows`)
  }
  const detail = { token, title: preview.title }
  const claimed = claim(db, run, 'issue', name, detail, who, `the issues of ${preview.repository}`)
  const url = send(db, claimed, api, preview.host, [`repos/${preview.repository}/issues`], { title: preview.title, body: preview.body, ...(preview.label ? { labels: [preview.label] } : {}) })
  transaction(db, () => updateActionDetail(db, claimed, { ...detail, status: 'sent', url }))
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
    warning = `filed, but GitHub's answer had no URL: issues/${name} isn't marked filed`
  }
  const sent = fileSent(db, run, preview.files, url ?? 'issue filed', who)
  const warnings = [warning, sent.warning].filter(Boolean)
  return { url, filed: sent.filed, ...(warnings.length ? { warning: warnings.join('; ') } : {}) }
}

const POST_USAGE = 'usage: reviewkit post <run> [<finding-id>…] [--confirm <token>] [--json]'
const ISSUE_USAGE = 'usage: reviewkit issue <run> [<draft>] [--confirm <token>] [--json]'

const between = (body: string) => ['----- begin -----', body.trimEnd(), '----- end -----']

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

/** `reviewkit post <run> [<finding-id>…] [--confirm <token>] [--json]`. */
export function postMain({ positionals, values }: Args): void {
  const [id, ...findingIds] = positionals
  if (!id) usageError(POST_USAGE)
  const token = typeof values.confirm === 'string' ? values.confirm.trim() : undefined
  if (values.confirm !== undefined && !token) usageError(`${POST_USAGE}\n--confirm needs the token a preview printed`)
  const json = values.json === true
  const { db, run } = openRun(id)
  try {
    if (token !== undefined) {
      const sent = confirmPost(db, run, findingIds, token, actionOrigin())
      return printSent(sent, json, `run ${run.id}: posted on PR #${run.pr}`)
    }
    const preview = postPreview(db, run, findingIds)
    if (json) return console.log(JSON.stringify(preview, null, 2))
    console.log([
      `reviewkit post ${run.id}${preview.findingIds.map((f) => ` ${f}`).join('')} would post this comment on PR #${run.pr} in ${preview.repository}:`,
      ...between(preview.body),
      ...(preview.files.length ? [`Posting records ${ids(preview.files)} as filed (PR comment).`] : []),
      `To post exactly this, run: ${preview.command}`,
    ].join('\n'))
  } catch (error) {
    refusedAs('post', error)
  } finally {
    db.close()
  }
}

/** `reviewkit issue <run> [<draft>] [--confirm <token>] [--json]`. */
export function issueMain({ positionals, values }: Args): void {
  const [id, name, ...extra] = positionals
  if (!id || extra.length) usageError(ISSUE_USAGE)
  const token = typeof values.confirm === 'string' ? values.confirm.trim() : undefined
  if (values.confirm !== undefined && (!token || name === undefined)) usageError(`${ISSUE_USAGE}\n--confirm needs a draft and the token its preview printed`)
  const json = values.json === true
  const { db, run } = openRun(id)
  try {
    if (name === undefined) {
      const drafts = issueDrafts(db, run)
      if (json) return console.log(JSON.stringify({ run: run.id, drafts }, null, 2))
      if (!drafts.length) return console.log(`run ${run.id} has no issue drafts`)
      const open = drafts.filter((draft) => !draft.filed).length
      console.log(`run ${run.id}: ${drafts.length} issue draft${drafts.length === 1 ? '' : 's'}, ${open} not filed`)
      for (const draft of drafts) {
        console.log(`  ${draft.name}  ${safeText(draft.title)}${draft.findingIds.length ? `  (${ids(draft.findingIds)})` : ''}${draft.filed ? `  filed: ${draft.filed}` : ''}`)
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
      ...between(preview.body),
      ...(preview.files.length ? [`Filing records ${ids(preview.files)} as filed there.`] : []),
      `To file exactly this, run: ${preview.command}`,
    ].join('\n'))
  } catch (error) {
    refusedAs('issue', error)
  } finally {
    db.close()
  }
}
