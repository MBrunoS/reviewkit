/**
 * `reviewkit report <run|pr> --html`: one self-contained HTML page for one review.
 *
 *   reviewPageDoc(review, run)   what the page embeds: review.json, run metadata and the report's own labels
 *   runMeta(db, run, repository) the run metadata: routing, usage, stages, finding statuses, revert check
 *   renderReviewPage(doc)        the page body as HTML
 *   wireReviewPage(document)     the filters, expand and collapse, and the checklist's ticks
 *   reviewPageHtml(doc)          the page: analytics.ts's selfContainedPage around the above
 *
 * The page is built from review.json and the run's metadata only, so it says
 * what report.md and the adapters say. Like the analytics page it embeds its
 * data as JSON and draws it with inline JavaScript; a Content-Security-Policy
 * blocks every request. renderReviewPage and wireReviewPage run in the
 * browser: the page carries their source, so each must be self-contained and
 * use only its arguments, its own locals and browser globals.
 *
 * Checklist ticks are kept in the browser's localStorage only, never sent
 * anywhere, and never written back to review.json or checklist.md.
 *
 * Every text from the data is HTML-escaped. A link is made only to an http(s)
 * address: source locations and the PR on the review's origin, http(s) links in
 * the report's Markdown lines, and review threads on that origin. Any other
 * address, such as javascript:, is shown as text. Following a link is a
 * navigation the reader starts, not a request the page makes.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import versionInfo from '../../package.json'
import { escapeHtml, reviewPagePath, selfContainedPage, writePage, type openFile } from './analytics'
import { usageError, type Args } from './args'
import { subjectLabel, type Review } from './check-review'
import { reviewOfRun, verdictLine } from './delivery'
import { runStatus } from './lifecycle'
import type { RouteRecord } from './lite-misses'
import { repoRoot } from './run-context'
import { parseRunId } from './runs'
import { getRun, openRepoDb, reviewRecordOf, runsOf, stagesOf, usageCollectionOf, type Db, type Run } from './state'
import { caseOutcome, isTestingReview, testingHeading, testingOutcome } from './testing-report'
import { NOT_A_CODE_REVIEW } from './testing'
import type { Tokens } from './usage'

export const REVIEW_PAGE_USAGE = 'usage: reviewkit report <run|pr> --html [--open] [--out <file>]'

/** The flags that select the review page instead of rendering report.md. */
export const REVIEW_PAGE_FLAGS = ['html', 'open', 'out'] as const

/** What the run recorded beyond review.json. Null fields were never recorded. */
export interface RunMeta {
  id: string
  /** The repository key in the state database, as the analytics page names it. */
  repository: string
  level: string
  mode: 'interactive' | 'headless'
  state: string
  startedAt: string
  finishedAt: string | null
  /** How the level was chosen; null for runs started before routing was recorded. */
  routing: RouteRecord | null
  /** The saved usage record; null when none was saved. */
  usage: { calls: number; tokens: Tokens; gaps: string[] } | null
  stages: { stage: string; state: string; reason: string | null; model: string | null; inlineReason: string | null }[]
  /** Each finding's lifecycle status and the reviewer's decision. `tracked` is false for runs that predate statuses. */
  findingStatus: {
    tracked: boolean
    findings: Record<string, { status: string; decision: string | null; reason: string | null; dismissalKind: string | null }>
  }
  /** The revert check's verdicts at this run's head; null when the run has none (or cleanup removed it). */
  revertCheck: {
    applicable: boolean
    reason: string | null
    summary: Record<string, number> | null
    cases: { file: string; name: string; verdict: string; isNew: boolean }[]
  } | null
}

export interface ReviewPageDoc {
  version: 1
  generatedAt: string
  generatedBy: { tool: 'reviewkit'; version: string }
  /** Lines the Markdown report and closeout print, so the page says the same. */
  labels: {
    heading: string
    subject: string
    verdict: string
    /** The QA banner; null for a code review. */
    notCodeReview: string | null
    /** A QA case's outcome in words, by case id. */
    outcomes: Record<string, string>
  }
  review: Review
  run: RunMeta | null
}

/** The document a review page embeds. */
export function reviewPageDoc(review: Review, run: RunMeta | null, now = new Date()): ReviewPageDoc {
  const testing = isTestingReview(review)
  return {
    version: 1,
    generatedAt: now.toISOString(),
    generatedBy: { tool: 'reviewkit', version: versionInfo.version },
    labels: {
      heading: testing ? testingHeading(review).replace(/^# /, '').replace(/, $/, '').replace(/\\([\\`*_[\]|])/g, '$1').replace(/&(amp|lt|gt);/g, (_, e: string) => ({ amp: '&', lt: '<', gt: '>' })[e]!)
        : `Review: ${subjectLabel(review.subject)}${review.title ? `, ${review.title}` : ''}`,
      subject: subjectLabel(review.subject),
      verdict: testing ? testingOutcome(review) : verdictLine(review),
      notCodeReview: testing ? NOT_A_CODE_REVIEW : null,
      outcomes: Object.fromEntries((review.testing?.cases ?? []).map((item) => [item.id, caseOutcome(item, review.manualChecks ?? [])])),
    },
    review,
    run,
  }
}

/** The revert check's verdicts, when its report in the workspace is for this run's head. */
function revertCheckOf(run: Run): RunMeta['revertCheck'] {
  const file = join(run.root, run.workspace, 'revert-check.json')
  if (!existsSync(file)) return null
  try {
    const report = JSON.parse(readFileSync(file, 'utf8'))
    if (report?.head !== run.head || (report.base !== run.base && report.base !== run.mergeBase)) return null
    const counts = report.summary && typeof report.summary === 'object' ? Object.fromEntries(Object.entries(report.summary).filter(([, n]) => typeof n === 'number')) as Record<string, number> : null
    return {
      applicable: report.applicable === true,
      reason: typeof report.reason === 'string' ? report.reason : null,
      summary: counts,
      cases: Array.isArray(report.cases) ? report.cases.filter((c: unknown) => c && typeof c === 'object').map((c: Record<string, unknown>) => ({
        file: String(c.file ?? ''), name: String(c.name ?? ''), verdict: String(c.verdict ?? ''), isNew: c.isNew === true,
      })) : [],
    }
  } catch {
    return null
  }
}

/** The run metadata a review page shows beside review.json. */
export function runMeta(db: Db, run: Run, repository: string): RunMeta {
  const collection = usageCollectionOf(db, run.key)
  const summary = collection?.summary
  const status = runStatus(db, run)
  return {
    id: run.id, repository, level: run.level, mode: run.mode, state: run.state, startedAt: run.createdAt, finishedAt: run.finishedAt,
    routing: run.config?.routing ?? null,
    usage: summary && collection ? { calls: summary.total.calls, tokens: summary.total.tokens, gaps: collection.gaps } : null,
    stages: stagesOf(db, run.key).map(({ stage, state, reason, model, inlineReason }) => ({ stage, state, reason: reason ?? null, model, inlineReason })),
    findingStatus: {
      tracked: status.tracked,
      findings: Object.fromEntries(status.findings.map((f) => [f.findingId, {
        status: f.status, decision: f.decision, reason: 'reason' in f && typeof f.reason === 'string' ? f.reason : null,
        dismissalKind: 'dismissalKind' in f && typeof f.dismissalKind === 'string' ? f.dismissalKind : null,
      }])),
    },
    revertCheck: revertCheckOf(run),
  }
}

/**
 * The page body. Runs in the browser (see the file comment): keep it
 * self-contained. Every text from the data is escaped; Markdown in the
 * report's own lines becomes code, bold and links to http(s) addresses only.
 */
export function renderReviewPage(doc: ReviewPageDoc): string {
  const esc = (value: unknown) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
  const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`
  const tokens = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n)
  const time = (at: string) => at.replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, ' UTC')
  const short = (sha: string) => sha.slice(0, 12)
  /** Text the report escaped for Markdown, back to what it says. */
  const unmark = (text: string) => text.replace(/\\([\\`*_[\]|.])/g, '$1').replace(/&#80;/g, 'P')
    .replace(/&(amp|lt|gt);/g, (_, e: string) => (e === 'amp' ? '&' : e === 'lt' ? '<' : '>'))
  /** Whether `href` may be a link: an http(s) address with nothing that could leave the attribute. Anything else stays text. */
  const linkable = (href: string) => /^https?:\/\/[^\s"'<>\\]+$/i.test(href)
  /** A link to `href`, or `text` alone when `href` isn't an http(s) address (a javascript: URL in the data never becomes a link). */
  const link = (href: string, text: string, attrs = '') => linkable(href) ? `<a${attrs} href="${esc(href)}" rel="noreferrer">${text}</a>` : text
  /** One line of the report's Markdown: code spans, bold and http(s) links; everything else is text. */
  const inline = (md: string) => {
    let out = ''
    let last = 0
    for (const m of md.matchAll(/(`+) ?([^`]|[^`][\s\S]*?[^`]) ?\1(?!`)|\[((?:\\.|[^\]\\])+)\]\((https?:\/\/[^\s)]+)\)|\*\*((?:\\.|[^*\\])+)\*\*/g)) {
      out += esc(unmark(md.slice(last, m.index)))
      last = m.index! + m[0].length
      if (m[1]) out += `<code>${esc(m[2])}</code>`
      else if (m[4]) out += link(m[4], esc(unmark(m[3])))
      else out += `<strong>${esc(unmark(m[5]))}</strong>`
    }
    return out + esc(unmark(md.slice(last)))
  }
  /** A block of the report's Markdown: headings, bullets and paragraphs. */
  const blocks = (md: string) => {
    const out: string[] = []
    let list: string[] = []
    const flush = () => { if (list.length) out.push(`<ul>${list.join('')}</ul>`); list = [] }
    for (const line of md.split(/\r?\n/)) {
      const bullet = /^\s*[-*] (.*)$/.exec(line)
      if (bullet) { list.push(`<li>${inline(bullet[1])}</li>`); continue }
      flush()
      const heading = /^#{1,6} (.*)$/.exec(line)
      if (heading) out.push(`<h4>${inline(heading[1])}</h4>`)
      else if (line.trim()) out.push(`<p>${inline(line)}</p>`)
    }
    flush()
    return out.join('')
  }

  const { review, run, labels } = doc
  const subject = review.subject
  const origin = subject.origin ?? 'https://github.com'
  const testing = review.purpose === 'testing'
  const presentation = review.presentation ?? { stageNotes: [], scopeUnknown: false }
  const local = Boolean(presentation.localHead) || subject.kind === 'uncommitted'
  const RISKS = ['H', 'M', 'L']
  const byRisk = <T extends { risk: string }>(items: T[]) => [...items].sort((a, b) => RISKS.indexOf(a.risk) - RISKS.indexOf(b.risk))

  /** A source location: a GitHub blob link at the reviewed revision, or `path:line` for a head GitHub doesn't have. */
  const source = (path: string, start: number, end: number, at: 'head' | 'base' = 'head') => {
    const label = `${path}:${start}${end !== start ? `-${end}` : ''}`
    const plain = `<code class="where">${esc(label)}</code>`
    if (local || !linkable(origin)) return plain
    // encodeURIComponent leaves ( ) and ', which link() would refuse.
    const encoded = path.split('/').map((part) => encodeURIComponent(part).replace(/[()']/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/')
    const href = `${origin}/${subject.repository}/blob/${subject[at]}/${encoded}#L${start}${end !== start ? `-L${end}` : ''}`
    return linkable(href) ? link(href, esc(label), ' class="where"') : plain
  }
  /** A review thread: a link only to an http(s) address on the review's own host; otherwise its address as text. */
  const thread = (href: string) => linkable(href) && href.toLowerCase().startsWith(`${origin.toLowerCase()}/`) ? link(href, 'review thread') : `review thread <code>${esc(href)}</code>`
  const facts = (rows: [string, string][]) => `<dl class="about">${rows.map(([dt, dd]) => `<dt>${esc(dt)}</dt><dd>${dd}</dd>`).join('')}</dl>`
  const section = (id: string, title: string, body: string, intro = '') =>
    `<section aria-labelledby="${id}"><h2 id="${id}">${esc(title)}</h2>${intro ? `<p class="counts">${esc(intro)}</p>` : ''}${body}</section>`
  const nothing = (what: string) => `<p class="empty">${esc(what)}</p>`
  const parts: string[] = []

  // ---- header ----
  if (labels.notCodeReview) parts.push(`<p class="banner" role="note"><strong>QA run.</strong> ${esc(labels.notCodeReview)}</p>`)
  const pr = subject.kind === undefined || subject.kind === 'pullRequest'
  const target = `${esc(labels.subject)} in ${esc(subject.repository)}` +
    (pr && subject.pullRequest && linkable(origin) ? ` · ${link(`${origin}/${subject.repository}/pull/${subject.pullRequest}`, 'pull request')}` : '') +
    `<span class="sub">base <code>${esc(short(subject.base))}</code> · head <code>${esc(short(subject.head))}</code>${local ? ' (not on GitHub: locations are path:line)' : ''}</span>`
  const level = review.level ?? run?.level ?? 'unknown'
  const routing = run?.routing
    ? routingText(run.routing, level)
    : run ? 'not recorded (the run started before routing was recorded)' : 'no run metadata'
  function routingText(r: NonNullable<RunMeta['routing']>, chosen: string) {
    return r.source === 'automatic' ? `routed automatically to ${r.automatic}: ${r.reason}`
      : `${chosen} chosen by a flag; routing would have picked ${r.automatic} (${r.reason})`
  }
  const usage = run?.usage
  const all = usage ? usage.tokens.input + usage.tokens.cacheWrite + usage.tokens.cacheRead + usage.tokens.output : 0
  const budget = review.coverage?.budget
  const cost = (usage
    ? `${esc(tokens(all))} tokens over ${esc(plural(usage.calls, 'call'))}<span class="sub">${esc(`uncached input ${tokens(usage.tokens.input)} · cache writes ${tokens(usage.tokens.cacheWrite)} · cache reads ${tokens(usage.tokens.cacheRead)} · output ${tokens(usage.tokens.output)}`)}</span>` +
      (usage.gaps.length ? `<span class="sub">${esc(`Collection gaps, so the total may be low: ${usage.gaps.join(' ')}`)}</span>` : '')
    : `<span class="missing">${esc(run ? `no usage record; reviewkit status ${run.id} --verbose --record saves it while host logs exist` : 'no run metadata')}</span>`) +
    (budget ? `<span class="sub">${esc(`Budget ${tokens(budget.tokens)} tokens${budget.used !== null ? `, ${tokens(budget.used)} used` : ''}${budget.decision ? `, decided to ${budget.decision}` : ''}`)}</span>` : '')
  const verdictClass = testing ? 'qa' : review.verdict.blocking ? 'blocking' : review.verdict.counts['Should fix'] ? 'asks' : 'clear'
  const verdictNotes = presentation.stageNotes.filter((note) => /^(?:Removed behaviour|Deep suggested|Incomplete|Not checked):/.test(note))
  parts.push(`<section aria-labelledby="about"><h2 id="about" class="visually-hidden">About this review</h2>` +
    `<p class="verdict v-${verdictClass}">${esc(labels.verdict)}</p>` +
    (review.verdict.fastApproval ? `<p>${esc(`Fast approval: ${review.verdict.fastApproval.outcome}`)}</p>` : '') +
    (verdictNotes.length || presentation.scopeUnknown ? `<ul class="notes">${verdictNotes.map((note) => `<li>${inline(note)}</li>`).join('')}${presentation.scopeUnknown ? '<li>Scope unknown: no expected paths were stated.</li>' : ''}</ul>` : '') +
    (presentation.header ? `<div class="prose">${blocks(presentation.header)}</div>` : '') +
    facts([
      ['Target', target],
      ['Level', `${esc(level)}${review.mode === 'headless' ? ' · headless, advisory' : ''} · ${esc(review.phase)}`],
      ['Purpose', testing ? 'QA: the change tried on the running app' : 'Code review'],
      ['Routing', esc(routing)],
      ['Cost', cost],
      ['Run', esc(`${review.reviewId}${run?.finishedAt ? `, finished ${time(run.finishedAt)}` : run ? `, ${run.state}` : ''}`)],
      ['Generated', esc(`${time(doc.generatedAt)} by ReviewKit ${doc.generatedBy.version}`)],
    ]) + '</section>')

  // ---- what the change does ----
  const summary = review.summary ?? []
  parts.push(section('summary', testing ? 'What it should do' : 'What this change does',
    (summary.length ? `<ul>${summary.map((line) => `<li>${inline(line)}</li>`).join('')}</ul>` : nothing('No summary.')) +
    ((review.changes ?? []).length ? `<details><summary>${esc(`How it's built: ${plural(review.changes!.length, 'change')}`)}</summary><div class="scroll"><table><thead><tr><th scope="col">Change</th><th scope="col">Where</th><th scope="col">${esc(presentation.changesLabel ?? 'Explained by')}</th></tr></thead><tbody>` +
      review.changes!.map((c) => `<tr><td>${inline(c.change)}</td><td>${c.locations.map((l) => source(l.path, l.startLine, l.endLine, l.revision)).join('<br>')}</td><td>${inline(c.explainedBy)}</td></tr>`).join('') +
      '</tbody></table></div></details>' : '') +
    (presentation.summaryNotes ? `<details><summary>More about the change</summary><div class="prose">${blocks(presentation.summaryNotes)}</div></details>` : '')))

  // ---- findings (code review) ----
  const CATEGORIES = ['Blocker', 'Should fix', 'Test improvement', 'Follow-up']
  const SECTIONS: Record<string, string> = { Blocker: 'Blockers', 'Should fix': 'Should fix', 'Test improvement': 'Test improvements', 'Follow-up': 'Follow-ups' }
  const WHY: Record<string, string> = { Blocker: 'Why this is a blocker', 'Should fix': 'Why ask before approving' }
  const statusOf = (id: string) => run?.findingStatus.findings[id]
  if (!testing) {
    const findings = review.findings
    const statuses = (f: typeof findings[number]) => {
      const s = statusOf(f.findingId)
      const disputed = 'verification' in f && f.verification?.outcome === 'disputed'
      return [s ? s.status : 'unknown', s?.decision ?? 'undecided', ...(disputed ? ['disputed'] : [])]
    }
    const fileOf = (f: typeof findings[number]) => 'path' in f ? f.path : '(no file)'
    const options = (name: string, label: string, values: string[]) =>
      `<label>${esc(label)} <select data-filter="${name}"><option value="">All</option>${values.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('')}</select></label>`
    const files = [...new Set(findings.map(fileOf))].sort()
    const order = ['new', 'still there', 'unknown', 'filed', 'dismissed', 'undecided', 'disputed']
    const statusValues = [...new Set(findings.flatMap(statuses))].sort((a, b) => order.indexOf(a) - order.indexOf(b))
    const finding = (f: typeof findings[number]) => {
      const code = 'path' in f
      const s = statusOf(f.findingId)
      const disputed = code && f.verification?.outcome === 'disputed'
      const tags = [
        ...(disputed ? ['<span class="tag t-disputed">disputed</span>'] : []),
        ...(s && s.status !== 'unknown' ? [`<span class="tag t-${esc(s.status.replace(/ /g, '-'))}">${esc(s.status)}</span>`] : []),
        ...(s?.decision ? [`<span class="tag t-${esc(s.decision)}">${esc(s.decision)}</span>`] : []),
      ]
      const where = code ? source(f.path, f.startLine, f.endLine) : '<span class="where">no file</span>'
      const rows: [string, string][] = [
        ...(f.what ? [['What happens', esc(f.what)] as [string, string]] : []),
        ['Evidence', `${esc(f.evidence.text)}<span class="sub">${esc(f.evidence.kind === 'red-green' ? 'red-green: fails at the base, passes at the head' : f.evidence.kind)}</span>`],
        ...(f.reason ? [[WHY[f.category] ?? 'Why', esc(f.reason)] as [string, string]] : []),
        ...(f.fix ? [['Fix', esc(f.fix)] as [string, string]] : []),
        ...(f.draft ? [['Draft', `<div class="prose">${blocks(f.draft)}</div>`] as [string, string]] : []),
        ['Source', where],
        ...(code && f.verification ? [['Verification', esc(`${f.verification.outcome}${f.verification.model ? ` on ${f.verification.model}` : ''}${f.verification.reason ? `: ${f.verification.reason}` : ''}`)] as [string, string]] : []),
        ...(code && (f.sourceStages?.length || f.sourceModels?.length) ? [['Raised by', esc([...(f.sourceStages ?? []), ...(f.sourceModels ?? [])].join(', '))] as [string, string]] : []),
        ...(f.overrides ? [['Raised again', f.overrides.thread ? `over an earlier ${thread(f.overrides.thread)}` : esc(`over the non-findings entry "${f.overrides.nonFinding ?? ''}"`)] as [string, string]] : []),
        ['Status', esc(s ? [s.status === 'unknown' ? 'lifecycle not recorded' : s.status, s.decision ? `${s.decision}${s.dismissalKind ? ` (${s.dismissalKind})` : ''}` : 'no decision yet', s.reason ?? ''].filter(Boolean).join(' · ') : 'not recorded')],
      ]
      return `<details class="finding" data-category="${esc(f.category)}" data-file="${esc(fileOf(f))}" data-status="${esc(statuses(f).join('|'))}">` +
        `<summary><span class="risk r-${esc(f.risk)}" title="${esc(`risk ${f.risk}`)}">${esc(f.risk)}</span> <span class="title">${esc(f.title ?? f.rule)}</span> ${code ? `<code class="where">${esc(`${f.path}:${f.startLine}`)}</code>` : ''}${tags.join('')}</summary>` +
        `${facts(rows)}<p class="sub">${esc(`Rule ${f.rule} · finding ${f.findingId}`)}</p></details>`
    }
    const groups = CATEGORIES.map((category) => {
      const items = byRisk(findings.filter((f) => f.category === category))
      if (!items.length) return ''
      return `<div class="group" data-group="${esc(category)}"><h3>${esc(SECTIONS[category])} <span class="count">${items.length}</span></h3>${items.map(finding).join('')}</div>`
    }).join('')
    parts.push(section('findings', 'Findings',
      findings.length
        ? `<div class="toolbar" role="group" aria-label="Filter findings">${options('category', 'Category', CATEGORIES.filter((c) => findings.some((f) => f.category === c)))}` +
          `${options('file', 'File', files)}${options('status', 'Status', statusValues)}` +
          `<button type="button" data-expand="open">Expand all</button><button type="button" data-expand="close">Collapse all</button></div>` +
          `<p class="counts" data-shown aria-live="polite">${esc(findings.length === 1 ? 'Showing the only finding.' : `Showing all ${findings.length} findings.`)}</p>${groups}` +
          (run && !run.findingStatus.tracked ? `<p class="counts">This run predates finding statuses: each status reads "unknown".</p>` : '')
        : nothing('No findings.'),
      'Grouped by category and sorted by risk (H, M, L). Each title expands to its evidence, fix and source. Status is the finding\'s lifecycle across this PR\'s reviews (new, still there) and the reviewer\'s decision (filed, dismissed).'))
  }

  // ---- reading guide (code review) ----
  if (!testing) {
    const guide = review.readingGuide ?? []
    const GROUPS = ['Read closely', 'Skim', 'Safe to skip']
    const max = Math.max(1, ...guide.map((entry) => entry.changed))
    const total = guide.reduce((n, entry) => n + entry.changed, 0)
    const bar = (n: number) => `<svg class="lines" viewBox="0 0 120 10" width="120" height="10" aria-hidden="true"><rect class="track" x="0" y="1" width="120" height="8" rx="2"/>` +
      (n > 0 ? `<rect class="fill" x="0" y="1" width="${Math.max(2, (n / max) * 120).toFixed(1)}" height="8" rx="2"/>` : '') + '</svg>'
    parts.push(section('guide', 'Reading guide',
      guide.length ? GROUPS.map((group) => {
        const entries = guide.filter((entry) => entry.group === group)
        if (!entries.length) return ''
        const lines = entries.reduce((n, entry) => n + entry.changed, 0)
        return `<h3>${esc(group)} <span class="count">${esc(`${plural(entries.length, 'file')}, ${plural(lines, 'changed line')}`)}</span></h3>` +
          `<div class="scroll"><table class="guide"><thead><tr><th scope="col">File</th><th scope="col">Changed lines</th><th scope="col">Evidence</th></tr></thead><tbody>` +
          entries.map((entry) => `<tr><th scope="row">${source(entry.path, entry.line, entry.line, entry.at)}<span class="sub">${esc([entry.kind, entry.risk ? 'risk path' : '', entry.excluded ? 'excluded from the diffs' : '', entry.removed ? (entry.removedLines ? `removes ${plural(entry.removedLines, 'line')}` : 'removes lines') : ''].filter(Boolean).join(' · '))}</span></th>` +
            `<td class="num">${bar(entry.changed)} ${esc(entry.changed)}</td>` +
            `<td>${entry.evidence.length ? `<ul>${entry.evidence.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}${entry.why ? `<p class="why">${esc(entry.why)}</p>` : ''}</td></tr>`).join('') +
          '</tbody></table></div>'
      }).join('') : nothing('No reading guide in this review.'),
      guide.length ? `Every changed file, by where attention goes: ${plural(guide.length, 'file')}, ${plural(total, 'changed line')}. Bars share one scale; a file's evidence says why it is in its group.` : ''))
  }

  // ---- QA: the plan and its probes ----
  if (testing) {
    const cases = byRisk(review.testing?.cases ?? [])
    const checks = review.manualChecks ?? []
    parts.push(section('cases', 'Plan and probes',
      cases.length ? `<div class="scroll"><table><thead><tr><th scope="col">Risk</th><th scope="col">Case</th><th scope="col">How</th><th scope="col">Result</th></tr></thead><tbody>` +
        cases.map((item) => {
          const check = item.manualCheck ? checks.find((c) => c.id === item.manualCheck) : undefined
          const outcome = labels.outcomes[item.id] ?? item.probe
          const detail = item.evidence ?? check?.result?.notes ?? ''
          const how = item.probe !== 'notProbed' ? `Probe on the local app (${item.probe})` : item.manualCheck ? `By hand (${item.manualCheck})` : 'Not tested'
          return `<tr><td><span class="risk r-${esc(item.risk)}">${esc(item.risk)}</span></td><th scope="row">${esc(item.title)}<span class="sub">${esc(item.scenario)}</span></th>` +
            `<td>${esc(how)}</td><td><span class="outcome o-${esc(outcome.toLowerCase().replace(/[^a-z]+/g, '-'))}">${esc(outcome)}</span>${detail.trim() ? `<span class="sub">${esc(detail)}</span>` : ''}</td></tr>`
        }).join('') + '</tbody></table></div>' : nothing('The plan has no cases.'),
      'Each case of the plan, sorted by risk, with how it was tried and what happened: a probe on the locally running app, or a manual check left for a person.'))
  }

  // ---- manual checks: the hand-off checklist ----
  const checks = byRisk(review.manualChecks ?? [])
  if (checks.length || testing) {
    const key = `reviewkit:${subject.repository}:${review.reviewId}:${subject.head}:checks`
    const tick = (id: string, text: string) => `<li><label><input type="checkbox" data-tick="${esc(id)}"> <span>${esc(text)}</span></label></li>`
    parts.push(section('checks', testing ? 'Hand-off checklist' : 'Check manually',
      checks.length ? `<div class="checklist" data-storage-key="${esc(key)}">` +
        `<p class="counts">Ticks are kept in this browser only (localStorage) and never sent anywhere; they don't change the review or checklist.md. <button type="button" data-clear-ticks>Clear ticks</button></p>` +
        checks.map((check) => {
          const result = check.result && check.result.status !== 'pending' ? `<p class="result s-${esc(check.result.status)}">${esc(`Recorded: ${check.result.status}${check.result.notes ? `: ${check.result.notes}` : ''}${check.result.checkedBy ? ` (${check.result.checkedBy})` : ''}`)}</p>` : ''
          const brk = 'notApplicable' in check.breakCondition
            ? `<p class="sub">${esc(`Break it: not applicable (${check.breakCondition.notApplicable})`)}</p>`
            : `<h4>Try to break it</h4><ol>${check.breakCondition.steps.map((step, i) => tick(`${check.id}:b${i + 1}`, step)).join('')}</ol><p><strong>Expected:</strong> ${esc(check.breakCondition.expected)}</p>`
          return `<article class="check"><h3><span class="risk r-${esc(check.risk)}">${esc(check.risk)}</span> ${esc(`${check.id}: ${check.title}`)} <span class="count">${esc(check.kind)}</span></h3>` +
            `<p><strong>Start from:</strong> ${esc(check.startingState)}</p><ol>${check.steps.map((step, i) => tick(`${check.id}:s${i + 1}`, step)).join('')}</ol>` +
            `<p><strong>Expected:</strong> ${esc(check.expected)}</p>${brk}${result}<ul class="done">${tick(`${check.id}:done`, 'Checked')}</ul></article>`
        }).join('') + '</div>'
        : nothing('No manual checks were handed off.')))
  }

  // ---- coverage and stages ----
  const coverage = review.coverage
  const box = (title: string, body: string) => `<details><summary>${esc(title)}</summary>${body}</details>`
  const cov: string[] = []
  if (coverage) {
    cov.push(`<p>${coverage.complete ? 'All required work was done.' : '<strong>Incomplete:</strong> required work was not done.'}</p>`)
    cov.push(box(`Not checked: ${coverage.unchecked.length}`, coverage.unchecked.length
      ? `<ul>${coverage.unchecked.map((u) => `<li>${esc(u.what)}<span class="sub">${esc(`${u.stage}, ${u.reason}${u.required ? ', required' : ''}`)}</span></li>`).join('')}</ul>` : nothing('Nothing was left unchecked.')))
    const skipped = coverage.skipped ?? []
    cov.push(box(`Skipped stages: ${skipped.length}`, skipped.length
      ? `<ul>${skipped.map((s) => `<li><strong>${esc(s.stage)}</strong>: ${esc(s.reason || 'no reason recorded')}</li>`).join('')}</ul>` : nothing('No stage was skipped.')))
  } else cov.push(nothing('This review predates coverage records: completeness is unknown.'))
  if (run) {
    cov.push(box(`Stages: ${run.stages.length}`, run.stages.length
      ? `<div class="scroll"><table><thead><tr><th scope="col">Stage</th><th scope="col">State</th><th scope="col">Model</th><th scope="col">Reason</th></tr></thead><tbody>` +
        run.stages.map((s) => `<tr><th scope="row">${esc(s.stage)}</th><td class="state st-${esc(s.state)}">${esc(s.state)}</td><td>${esc(s.model ?? '')}</td><td>${esc([s.reason, s.inlineReason ? `ran inline: ${s.inlineReason}` : ''].filter(Boolean).join('; '))}</td></tr>`).join('') +
        '</tbody></table></div>' : nothing('No stage records.')))
    const rc = run.revertCheck
    cov.push(box(`Revert check: ${rc ? (rc.applicable ? plural(rc.cases.length, 'test case') : 'not applicable') : 'no result'}`, rc
      ? (rc.applicable ? '' : `<p>${esc(`Not applicable: ${rc.reason ?? 'no reason recorded'}`)}</p>`) +
        (rc.summary ? `<p>${esc(Object.entries(rc.summary).map(([verdict, n]) => `${verdict} ${n}`).join(' · '))}</p>` : '') +
        (rc.cases.length ? `<div class="scroll"><table><thead><tr><th scope="col">Test</th><th scope="col">Verdict</th></tr></thead><tbody>` +
          rc.cases.map((c) => `<tr><th scope="row">${esc(c.file)}<span class="sub">${esc(c.name)}</span></th><td class="verdict-cell rv-${esc(c.verdict)}">${esc(`${c.verdict}${c.verdict === 'still-passes' ? (c.isNew ? ' (new case)' : ' (edited case)') : ''}`)}</td></tr>`).join('') +
          '</tbody></table></div>' : '')
      : nothing('No revert-check result for this head in the run\'s workspace (it did not run, or cleanup removed it).')))
  }
  const v = review.verification
  if (v && !testing) cov.push(`<p>${esc(`Verification: ${v.checked} checked, ${v.refuted} refuted${v.model ? ` on ${v.model}` : ''}${v.notRun ? `; not run (${v.notRun})` : ''}${v.scope === 'all' ? '; every finding in scope' : ''}`)}</p>`)
  const notes = presentation.stageNotes.filter(Boolean)
  if (notes.length) cov.push(box(`Coverage notes: ${notes.length}`, `<ul>${notes.map((note) => `<li>${inline(note)}</li>`).join('')}</ul>`))
  if (presentation.exclusions) cov.push(`<p>${inline(presentation.exclusions)}</p>`)
  if (presentation.mechanical) cov.push(box('Mechanical changes', `<div class="prose">${blocks(presentation.mechanical.replace(/^## Mechanical changes\s*/, ''))}</div>`))
  parts.push(`<section aria-labelledby="coverage"><details class="section"><summary><h2 id="coverage">Coverage and stages</h2></summary>${cov.join('')}</details></section>`)

  // ---- also noted ----
  const also: string[] = []
  if (presentation.explainerDisagreements?.length) also.push(`<h3>Explainer disagreements</h3><ul>${presentation.explainerDisagreements.map((q) => `<li>${esc(q)}</li>`).join('')}</ul>`)
  if (presentation.settled?.length) also.push(`<h3>Settled earlier</h3><ul>${presentation.settled.map((n) => `<li>${esc(n.what)}${n.thread ? ` · ${thread(n.thread)}` : n.nonFinding ? esc(` · non-findings entry "${n.nonFinding}"`) : ''}</li>`).join('')}</ul>`)
  if (presentation.notes) also.push(`<div class="prose">${blocks(presentation.notes)}</div>`)
  if (also.length) parts.push(section('notes', 'Also noted', also.join('')))
  return parts.join('\n')
}

/**
 * The page's behaviour: filters, expand and collapse, and the checklist's
 * ticks in localStorage. Runs in the browser (see the file comment): keep it
 * self-contained. `storage` is null where the browser refuses localStorage.
 */
export function wireReviewPage(document: Pick<Document, 'querySelectorAll' | 'querySelector'>, storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null): void {
  const filters = Array.from(document.querySelectorAll<HTMLSelectElement>('select[data-filter]'))
  const findings = Array.from(document.querySelectorAll<HTMLDetailsElement>('details.finding'))
  const shown = document.querySelector('[data-shown]')
  const apply = () => {
    const want: Record<string, string> = {}
    for (const select of filters) want[select.dataset.filter!] = select.value
    let count = 0
    for (const item of findings) {
      const match = (!want.category || item.dataset.category === want.category) && (!want.file || item.dataset.file === want.file) &&
        (!want.status || (item.dataset.status ?? '').split('|').includes(want.status))
      item.hidden = !match
      if (match) count++
    }
    for (const group of Array.from(document.querySelectorAll<HTMLElement>('[data-group]'))) {
      group.hidden = !Array.from(group.querySelectorAll<HTMLElement>('details.finding')).some((item) => !item.hidden)
    }
    if (shown) {
      shown.textContent = count === findings.length ? (count === 1 ? 'Showing the only finding.' : `Showing all ${count} findings.`)
        : `Showing ${count} of ${findings.length} finding${findings.length === 1 ? '' : 's'}.`
    }
  }
  for (const select of filters) select.addEventListener('change', apply)
  for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-expand]'))) {
    button.addEventListener('click', () => { for (const item of findings) if (!item.hidden) item.open = button.dataset.expand === 'open' })
  }

  const list = document.querySelector<HTMLElement>('[data-storage-key]')
  if (!list) return
  const key = list.dataset.storageKey!
  const boxes = Array.from(list.querySelectorAll<HTMLInputElement>('input[data-tick]'))
  let ticks: Record<string, boolean> = {}
  try {
    ticks = JSON.parse((storage && storage.getItem(key)) || '{}') || {}
  } catch {
    ticks = {}
  }
  const save = () => {
    try {
      if (storage) storage.setItem(key, JSON.stringify(ticks))
    } catch {
      // A full or refused storage only loses the ticks.
    }
  }
  for (const box of boxes) {
    box.checked = ticks[box.dataset.tick!] === true
    box.addEventListener('change', () => {
      if (box.checked) ticks[box.dataset.tick!] = true
      else delete ticks[box.dataset.tick!]
      save()
    })
  }
  const clear = list.querySelector<HTMLButtonElement>('button[data-clear-ticks]')
  if (clear) {
    clear.addEventListener('click', () => {
      ticks = {}
      for (const box of boxes) box.checked = false
      try {
        if (storage) storage.removeItem(key)
      } catch {
        // Nothing to clear.
      }
    })
  }
}

const STYLE = `
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
header .sub { color: var(--muted); margin: 0; }
.banner { border: 1px solid var(--s3); border-left-width: 6px; background: var(--raised); padding: 10px 14px; border-radius: 4px; margin: 16px 0 0; }
.verdict { font-size: 1.1rem; font-weight: 600; margin: 16px 0 8px; padding: 8px 12px; border-left: 6px solid var(--rule); background: var(--raised); border-radius: 4px; }
.v-blocking { border-left-color: var(--s7); } .v-asks { border-left-color: var(--s3); } .v-clear { border-left-color: var(--s2); } .v-qa { border-left-color: var(--s0); }
.notes { color: var(--muted); }
.toolbar { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; margin: 8px 0; }
.toolbar select, .toolbar button, .checklist button { font: inherit; font-size: 13px; }
select { max-width: 22rem; }
.count { color: var(--muted); font-weight: normal; font-size: 0.9em; }
details.finding { border: 1px solid var(--rule); border-radius: 6px; margin: 6px 0; padding: 0 12px; background: var(--surface); }
details.finding[open] { background: var(--raised); padding-bottom: 8px; }
details.finding > summary { color: var(--text); padding: 8px 0; }
details.finding .title { font-weight: 600; }
.where { color: var(--muted); font-size: 12px; }
a.where { color: var(--link); }
.risk { display: inline-block; min-width: 1.5em; text-align: center; border-radius: 3px; font-size: 12px; font-weight: 700; color: #fff; padding: 0 4px; }
.r-H { background: #b3261e; } .r-M { background: #8a5a00; } .r-L { background: #4f5b62; }
.tag { display: inline-block; margin-left: 6px; padding: 0 6px; border: 1px solid var(--rule); border-radius: 10px; font-size: 12px; color: var(--muted); }
.t-disputed { border-color: var(--s1); } .t-new { border-color: var(--s0); } .t-still-there { border-color: var(--s3); } .t-filed { border-color: var(--s6); } .t-dismissed { border-color: var(--s1); }
dl.about dd .sub, td .sub, th .sub { display: block; }
.missing { color: var(--muted); font-style: italic; }
svg.lines { display: inline-block; vertical-align: middle; margin-right: 6px; }
svg.lines .track { fill: var(--raised); stroke: var(--rule); } svg.lines .fill { fill: var(--s0); }
table.guide { width: 100%; } table.guide th[scope="row"] { width: 40%; } table.guide td.num { width: 170px; white-space: nowrap; }
table.guide td ul { margin: 0; padding-left: 18px; }
.why { margin: 4px 0 0; color: var(--muted); }
.outcome { font-weight: 600; }
.o-failed { color: var(--s7); } .o-worked { color: var(--s5); }
article.check { border: 1px solid var(--rule); border-radius: 6px; padding: 4px 14px 8px; margin: 10px 0; }
article.check h3 { margin-top: 10px; }
article.check ol, ul.done { padding-left: 22px; } ul.done { list-style: none; padding-left: 0; }
article.check label { cursor: pointer; }
.result { padding: 4px 8px; border-left: 4px solid var(--rule); background: var(--raised); }
.s-fail { border-left-color: var(--s7); } .s-pass { border-left-color: var(--s2); }
details.section > summary { list-style: none; } details.section > summary::-webkit-details-marker { display: none; }
details.section > summary { cursor: pointer; } details.section > summary h2 { color: var(--text); } details.section > summary h2::after { content: " (show)"; font-size: 0.8rem; color: var(--link); font-weight: normal; }
details.section[open] > summary h2::after { content: " (hide)"; }
td.st-failed, td.rv-still-passes, td.rv-broken-at-head { color: var(--s7); } td.st-skipped { color: var(--muted); }
.prose p { margin: 4px 0; }
@media (forced-colors: active) { .risk { forced-color-adjust: none; } }
`

/** The page for one review: one HTML file, with no external references. */
export function reviewPageHtml(doc: ReviewPageDoc): string {
  const { labels, review } = doc
  return selfContainedPage({
    title: labels.heading,
    version: doc.generatedBy.version,
    style: STYLE,
    header: `<h1>${escapeHtml(labels.heading)}</h1><p class="sub">${escapeHtml(`${review.subject.repository} · ${labels.subject} · run ${review.reviewId}`)}</p>`,
    noscript: `<p>This page draws the review with JavaScript, which is turned off. The review is in this file as JSON, in the element <code>reviewkit-data</code>; <code>reviewkit report ${escapeHtml(review.reviewId)} --show</code> prints it as Markdown.</p>`,
    data: doc,
    script: `(function () {
  var data = JSON.parse(document.getElementById('reviewkit-data').textContent);
  var renderReviewPage = (${renderReviewPage.toString()});
  var wireReviewPage = (${wireReviewPage.toString()});
  document.getElementById('reviewkit-report').innerHTML = renderReviewPage(data);
  var storage = null;
  try { storage = window.localStorage; } catch (e) { storage = null; }
  wireReviewPage(document, storage);
})();`,
  })
}

// ---- the command ----

/** The run a `report <run|pr> --html` argument names: the run, or the PR's newest run that has a review. */
function runOf(db: Db, repo: number, target: string): Run {
  if (parseRunId(target)) {
    const run = getRun(db, repo, target)
    if (!run) throw new Error(`no run ${target} in this repository; \`reviewkit status\` lists the runs`)
    return run
  }
  const runs = runsOf(db, repo, Number(target))
  const run = runs.find((r) => r.state === 'finished') ?? runs.find(hasReview(db))
  if (!run) throw new Error(`no review of PR #${target} in this repository yet; \`reviewkit status ${target}\` lists its runs`)
  return run
}

const hasReview = (db: Db) => (run: Run) => existsSync(join(run.root, run.workspace, 'review.json')) || Boolean(reviewRecordOf(db, run.key)?.review)

/** `reviewkit report <run|pr> --html`: write a review's page, and with --open show it. */
export function reviewPageMain({ positionals, values }: Args, deps: { open?: typeof openFile; log?: (line: string) => void } = {}): void {
  const log = deps.log ?? ((line: string) => console.log(line))
  if (process.env.REVIEWKIT_HEADLESS_RUN) usageError('reviewkit report: --html writes a file, which a headless review doesn\'t do')
  if (positionals.length !== 1 || !(parseRunId(positionals[0]) || /^[1-9]\d*$/.test(positionals[0]))) usageError(`reviewkit report: name one run or PR\n${REVIEW_PAGE_USAGE}`)
  const other = ['final', 'show', 'verification-input', 'host'].find((flag) => values[flag] !== undefined)
  if (other) usageError(`reviewkit report: --${other} renders report.md; the page takes only --open and --out\n${REVIEW_PAGE_USAGE}`)
  if (values.out !== undefined && (typeof values.out !== 'string' || !values.out)) usageError(`reviewkit report: --out takes a file\n${REVIEW_PAGE_USAGE}`)
  const root = repoRoot()
  const { db, repo } = openRepoDb(root)
  let doc: ReviewPageDoc
  let out: string
  try {
    const run = runOf(db, repo, positionals[0])
    if (!hasReview(db)(run)) throw new Error(`run ${run.id} has no review.json yet: its report stage writes it`)
    const repository = (db.prepare('SELECT key FROM repos WHERE id = ?').get(repo) as { key: string }).key
    // review.json and the run's metadata only: report.md may be edited or gone (#125).
    doc = reviewPageDoc(reviewOfRun(db, run, { withReport: false, needs: 'the web page' }), runMeta(db, run, repository))
    out = values.out ? resolve(String(values.out)) : reviewPagePath(repository, run.id)
  } finally {
    db.close()
  }
  writePage(out, reviewPageHtml(doc), {
    root, open: values.open === true, what: `review page for run ${doc.review.reviewId}`, command: 'reviewkit report', log, opener: deps.open,
  })
}

