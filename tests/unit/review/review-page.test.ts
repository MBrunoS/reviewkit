import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analyticsHtml, reviewPageLinks } from '../../../scripts/review/analytics'
import { reviewPagePath } from '../../../scripts/review/page'
import { reviewProblems, type Review } from '../../../scripts/review/check-review'
import { addFinding } from '../../../scripts/review/findings'
import { recordDecision, recordLifecycle } from '../../../scripts/review/lifecycle'
import { renderReviewPage, reviewPageDoc, reviewPageHtml, runMeta, wireReviewPage, type ReviewPageDoc, type RunMeta } from '../../../scripts/review/review-page'
import { reviewOfRun } from '../../../scripts/review/delivery'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import { recordArtifacts, type RunConfig } from '../../../scripts/review/run-records'
import { stageStep, startRun } from '../../../scripts/review/run-lifecycle'
import { statsExport } from '../../../scripts/review/stats-export'
import { NOT_A_CODE_REVIEW } from '../../../scripts/review/testing'
import { externalReferences, runPage } from './page-checks'

const fixture = (path: string): Review => JSON.parse(readFileSync(join(__dirname, '../../fixtures', path), 'utf8'))
const NOW = new Date('2026-11-25T12:00:00.000Z')
const EVIL = '</script><img src=x onerror=alert(1)><!-- \u2028\u2029 <b>&amp;'

/** The PR fixture with a finding whose text tries to break out of the page. */
function codeReview(): Review {
  const review = fixture('reviews-v0.7/pr.json')
  const finding = review.findings[0] as Extract<Review['findings'][number], { path: string }>
  Object.assign(finding, { title: `Retry ${EVIL}`, what: EVIL, fix: `Fix ${EVIL}`, path: 'src/api (v2)/task.ts' })
  review.readingGuide = [{ ...review.readingGuide![0], path: 'src/api (v2)/task.ts' }, {
    path: 'docs/a.md', kind: 'docs', line: 1, at: 'head', changed: 2, removed: false, risk: false, excluded: false, group: 'Safe to skip', evidence: ["Classified as docs by the run's path rules"],
  }]
  review.changes![0].locations[0].path = 'src/api (v2)/task.ts'
  review.coverage!.skipped = [{ stage: 'nearby', reason: 'off' }]
  return review
}

const meta = (over: Partial<RunMeta> = {}): RunMeta => ({
  id: '7-1', repository: 'github.com/example/tasks', level: 'standard', mode: 'interactive', state: 'finished',
  startedAt: '2026-11-20T10:00:00.000Z', finishedAt: '2026-11-20T10:40:00.000Z',
  routing: { source: 'automatic', automatic: 'standard', reason: '42 diff locations' },
  usage: { calls: 3, tokens: { input: 1000, cacheWrite: 2000, cacheRead: 10_000, output: 500 }, gaps: [] },
  stages: [{ stage: 'nearby', state: 'skipped', reason: 'off', model: null, inlineReason: null }],
  findingStatus: { tracked: true, findings: { '11111111-1111-4111-8111-111111111111': { status: 'new', decision: 'dismissed', reason: EVIL, dismissalKind: 'decided' } } },
  revertCheck: { applicable: true, reason: null, summary: { 'detects-change': 1 }, cases: [{ file: 'tests/task.test.ts', name: EVIL, verdict: 'detects-change', isNew: true }] },
  ...over,
})

const embedded = (html: string) => JSON.parse(/<script type="application\/json" id="reviewkit-data">([\s\S]*?)<\/script>/.exec(html)![1]) as ReviewPageDoc
/** The page's links are navigation a person clicks, never a request; everything else must pass the no-network check. */
const withoutLinks = (html: string) => html.replace(/<a ([^>]*?)href="[^"]*"/g, '<a $1')
const hrefs = (html: string) => [...html.matchAll(/<a [^>]*?href="([^"]*)"/g)].map(([, href]) => href)

describe('review page', () => {
  it('passes the analytics page\'s CSP and no-network checks, for a code review and a QA run', () => {
    for (const review of [codeReview(), fixture('reviews-v0.8/testing-final.json')]) {
      expect(reviewProblems(review)).toEqual([])
      const doc = reviewPageDoc(review, meta(), NOW)
      const html = reviewPageHtml(doc)
      expect(html).toContain(`http-equiv="Content-Security-Policy" content="default-src 'none'`)
      expect(html.match(/<\/script/gi)).toHaveLength(2)
      expect(html.match(/<script/gi)).toHaveLength(2)
      expect(html).not.toContain('<!--')
      expect(html).not.toMatch(/[\u2028\u2029]/)
      expect(externalReferences(html)).toEqual([])
      expect(embedded(html)).toEqual(JSON.parse(JSON.stringify(doc)))
      const page = runPage(html, { querySelectorAll: () => [], querySelector: () => null })
      expect(page).toBe(renderReviewPage(doc))
      expect(externalReferences(withoutLinks(page))).toEqual([])
      expect(page).not.toMatch(/<script|<\/script|<img|<b>/i)
      expect(page).not.toMatch(/NaN|undefined|Infinity/)
    }
  })

  it('shows a code review: header, findings by category with filters, reading guide, coverage', () => {
    const page = renderReviewPage(reviewPageDoc(codeReview(), meta(), NOW))
    // Header: verdict, level, routing reason and cost.
    expect(page).toContain('0 blockers · 1 should fix · 0 test improvements · 0 follow-ups: asks before approving')
    expect(page).toContain('routed automatically to standard: 42 diff locations')
    expect(page).toContain('13.5k tokens over 3 calls')
    expect(page).not.toContain(NOT_A_CODE_REVIEW)
    // Findings: escaped, collapsed, filterable, with a GitHub blob link at the head.
    expect(page).toContain('Retry &#60;/script&#62;&#60;img src=x onerror=alert(1)&#62;&#60;!-- ')
    expect(page).toContain('<details class="finding" data-category="Should fix" data-file="src/api (v2)/task.ts" data-status="new|dismissed">')
    expect(page).not.toMatch(/<details class="finding"[^>]* open/)
    expect(page).toMatch(/<select data-filter="category">[\s\S]*<select data-filter="file">[\s\S]*<select data-filter="status">/)
    expect(page).toContain('new · dismissed (decided)')
    expect(hrefs(page)).toContain('https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/api%20%28v2%29/task.ts#L12')
    expect(hrefs(page)).toContain('https://github.com/example/tasks/pull/7')
    // Reading guide: groups with a changed-lines bar on one scale.
    expect(page).toMatch(/<h3>Read closely <span class="count">1 file, 8 changed lines<\/span>/)
    expect(page).toMatch(/<h3>Safe to skip <span class="count">1 file, 2 changed lines<\/span>/)
    expect(page).toContain('<rect class="fill" x="0" y="1" width="120.0"')
    expect(page).toContain('<rect class="fill" x="0" y="1" width="30.0"')
    // Coverage and stages: collapsed, with skipped stages and revert check verdicts.
    expect(page).toMatch(/<details class="section"><summary><h2 id="coverage">/)
    expect(page).toContain('<strong>nearby</strong>: off')
    expect(page).toContain('Revert check: 1 test case')
    expect(page).toContain('detects-change 1')
    expect(page).not.toContain('Hand-off checklist')
  })

  it('shows a QA run: the banner, the plan and probes, and the hand-off checklist with ticks', () => {
    const review = fixture('reviews-v0.8/testing-final.json')
    const page = renderReviewPage(reviewPageDoc(review, meta({ revertCheck: null }), NOW))
    expect(page).toContain(`<p class="banner" role="note"><strong>QA run.</strong> ${NOT_A_CODE_REVIEW}</p>`)
    expect(page).toContain('6 cases · 2 failed · 2 worked · 1 couldn&#39;t tell · 0 left for a person · 1 not tested')
    expect(page).not.toContain('id="findings"')
    expect(page).not.toContain('id="guide"')
    expect(page).toContain('Plan and probes')
    expect(page).toContain('By hand (M1)')
    expect(page).toContain('data-storage-key="reviewkit:example/tasks:7-1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:checks"')
    expect(page).toContain('<input type="checkbox" data-tick="M1:s1">')
    expect(page).toContain('<input type="checkbox" data-tick="M1:b1">')
    expect(page).toContain('Recorded: fail: Two tasks appeared after reconnecting. (Tester)')
    expect(page).toContain('Ticks are kept in this browser only (localStorage) and never sent anywhere')
    expect(page).toContain('Revert check: no result')
  })

  it('links a path with an apostrophe, and cites one it cannot link as code', () => {
    const review = codeReview()
    const finding = review.findings[0] as Extract<Review['findings'][number], { path: string }>
    finding.path = "src/it's.ts"
    const page = renderReviewPage(reviewPageDoc(review, meta(), NOW))
    expect(hrefs(page)).toContain('https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/it%27s.ts#L12')
    // A repository name the data made unsafe never becomes a link, but keeps the location's styling.
    review.subject.repository = 'example/<x>'
    const unsafe = renderReviewPage(reviewPageDoc(review, meta(), NOW))
    expect(hrefs(unsafe).filter((href) => href.includes('/blob/'))).toEqual([])
    expect(unsafe).toContain('<code class="where">src/it&#39;s.ts:12</code>')
  })

  it('cites path:line for a head GitHub does not have, and says what was never recorded', () => {
    const review = codeReview()
    review.presentation!.localHead = review.subject.head
    const page = renderReviewPage(reviewPageDoc(review, meta({ usage: null, routing: null, findingStatus: { tracked: false, findings: {} } }), NOW))
    expect(hrefs(page).filter((href) => href.includes('/blob/'))).toEqual([])
    expect(page).toContain('<code class="where">src/api (v2)/task.ts:12</code>')
    expect(page).toContain('no usage record; reviewkit status 7-1 --verbose --record saves it')
    expect(page).toContain('not recorded (the run started before routing was recorded)')
    expect(page).toContain('This run predates finding statuses')
  })

  it('turns the report\'s Markdown lines into text, code and http(s) links only', () => {
    const review = codeReview()
    review.presentation!.stageNotes = ['Not checked: `a<b>` and **bold** and [x](javascript:alert(1)) and [ok](https://example.com/a) and \\_x\\_ &lt;']
    const page = renderReviewPage(reviewPageDoc(review, meta(), NOW))
    expect(page).toContain('Not checked: <code>a&#60;b&#62;</code> and <strong>bold</strong> and [x](javascript:alert(1)) and <a href="https://example.com/a" rel="noreferrer">ok</a> and _x_ &#60;')
    expect(hrefs(page).some((href) => href.startsWith('javascript'))).toBe(false)
  })

  it('links a review thread only on the review\'s own host, and never a javascript: address', () => {
    const review = codeReview()
    const finding = review.findings[0] as Extract<Review['findings'][number], { path: string }>
    finding.overrides = { thread: 'javascript:document.title="pwned"' }
    review.presentation!.settled = [
      { what: 'Settled on GitHub', thread: 'https://github.com/example/tasks/pull/7#discussion_r1' },
      { what: 'Settled elsewhere', thread: 'https://evil.example/thread' },
      { what: 'Hostile', thread: 'JavaScript:alert(1)' },
    ]
    const page = renderReviewPage(reviewPageDoc(review, meta(), NOW))
    expect(hrefs(page).filter((href) => !/^https:\/\/github\.com\/example\/tasks\//.test(href))).toEqual([])
    expect(hrefs(page)).toContain('https://github.com/example/tasks/pull/7#discussion_r1')
    expect(page).toContain('over an earlier review thread <code>javascript:document.title=&#34;pwned&#34;</code>')
    expect(page).toContain('review thread <code>https://evil.example/thread</code>')
    expect(page).toContain('review thread <code>JavaScript:alert(1)</code>')
  })

  it('escapes the title and heading of the page itself', () => {
    const review = codeReview()
    review.title = '<img src=x onerror=alert(1)></title><script>alert(2)</script>'
    const qa = fixture('reviews-v0.8/testing-final.json')
    qa.title = review.title
    for (const html of [reviewPageHtml(reviewPageDoc(review, meta(), NOW)), reviewPageHtml(reviewPageDoc(qa, meta(), NOW))]) {
      const head = html.slice(0, html.indexOf('<main'))
      expect(head).not.toMatch(/<img|<script|<\/title><script/)
      expect(head).toMatch(/<title>(?:Review|QA): PR #7, &#60;img src=x onerror=alert\(1\)&#62;&#60;\/title&#62;&#60;script&#62;alert\(2\)&#60;\/script&#62;<\/title>/)
      expect(head).toMatch(/<h1>(?:Review|QA): PR #7, &#60;img src=x onerror=alert\(1\)&#62;/)
    }
  })

  it('heads a review without a title by its target alone', () => {
    const review = codeReview()
    delete review.title
    expect(reviewPageDoc(review, null, NOW).labels.heading).toBe('Review: PR #7')
  })
})

interface Fake {
  dataset: Record<string, string>; hidden: boolean; open: boolean; value: string; checked: boolean; textContent: string; children: Fake[]
  addEventListener: (type: string, fn: () => void) => void; fire: (type: string) => void
  querySelectorAll: (selector: string) => Fake[]; querySelector: (selector: string) => Fake | null
}
/** A minimal element for wireReviewPage: dataset, hidden, value, checked and listeners. */
function element(dataset: Record<string, string>, children: Fake[] = []): Fake {
  const listeners: Record<string, (() => void)[]> = {}
  return {
    dataset, hidden: false, open: false, value: '', checked: false, textContent: '', children,
    addEventListener: (type: string, fn: () => void) => { (listeners[type] ??= []).push(fn) },
    fire: (type: string) => { for (const fn of listeners[type] ?? []) fn() },
    querySelectorAll: (selector: string) => children.filter((c) => matches(c, selector)),
    querySelector: (selector: string) => children.find((c) => matches(c, selector)) ?? null,
  }
}
function matches(el: Fake, selector: string): boolean {
  if (selector === 'details.finding') return 'category' in el.dataset
  const attr = /\[data-([a-z-]+)\]/.exec(selector)![1].replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
  return attr in el.dataset && (!selector.startsWith('details.finding') || 'category' in el.dataset)
}

describe('review page behaviour', () => {
  it('filters findings by category, file and status, and keeps ticks in storage only', () => {
    const a = element({ category: 'Blocker', file: 'a.ts', status: 'new|filed' })
    const b = element({ category: 'Should fix', file: 'b.ts', status: 'still there|undecided' })
    const groupA = element({ group: 'Blocker' }, [a])
    const groupB = element({ group: 'Should fix' }, [b])
    const status = element({ filter: 'status' })
    const one = element({ category: 'Blocker', file: 'a.ts', status: 'new' })
    const shown = element({ shown: '' })
    const tick = element({ tick: 'M1:s1' })
    const clear = element({ clearTicks: '' })
    const list = element({ storageKey: 'k' }, [tick, clear])
    const all = [a, b, groupA, groupB, status, shown, list]
    const doc = {
      querySelectorAll: (selector: string) => selector === 'details.finding' ? [a, b] : selector.startsWith('select') ? [status] : all.filter((el) => matches(el, selector) && !('category' in el.dataset)),
      querySelector: (selector: string) => all.find((el) => matches(el, selector)) ?? null,
    }
    const stored: Record<string, string> = { k: JSON.stringify({ 'M1:s1': true }) }
    const storage = { getItem: (k: string) => stored[k] ?? null, setItem: (k: string, v: string) => { stored[k] = v }, removeItem: (k: string) => { delete stored[k] } }
    wireReviewPage(doc as unknown as Document, storage)

    status.value = 'filed'
    status.fire('change')
    expect([a.hidden, b.hidden, groupA.hidden, groupB.hidden]).toEqual([false, true, false, true])
    expect(shown.textContent).toBe('Showing 1 of 2 findings.')
    status.value = ''
    status.fire('change')
    expect(shown.textContent).toBe('Showing all 2 findings.')

    expect(tick.checked).toBe(true)
    tick.checked = false
    tick.fire('change')
    expect(JSON.parse(stored.k)).toEqual({})
    tick.checked = true
    tick.fire('change')
    expect(JSON.parse(stored.k)).toEqual({ 'M1:s1': true })
    clear.fire('click')
    expect(stored).toEqual({})
    expect(tick.checked).toBe(false)
    // A browser that refuses storage still draws the checklist.
    expect(() => wireReviewPage(doc as unknown as Document, null)).not.toThrow()

    // One finding is "the only finding", never "all 1 findings".
    const alone = { querySelectorAll: (selector: string) => selector === 'details.finding' ? [one] : selector.startsWith('select') ? [status] : [], querySelector: (selector: string) => matches(shown, selector) ? shown : null }
    wireReviewPage(alone as unknown as Document, null)
    status.value = ''
    status.fire('change')
    expect(shown.textContent).toBe('Showing the only finding.')
    status.value = 'filed'
    status.fire('change')
    expect(shown.textContent).toBe('Showing 0 of 1 finding.')
  })
})

describe('run metadata and the analytics page', () => {
  let dir: string
  let db: Db
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reviewkit-review-page-'))
    db = openDb(join(dir, 'state.db'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads the finding statuses and stages from the run, and links each run to its review page when it exists', () => {
    const repo = ensureRepo(db, 'example.com/o/r')
    const started = startRun(db, { repo, pr: 42, root: '/repo', base: 'b', mergeBase: 'b', head: 'h1', level: 'standard', incremental: false, previous: null, skip: {} })
    if (!('started' in started)) throw new Error('expected a new run')
    const run = started.started
    const finding = addFinding(db, repo, run.id, { category: 'Should fix', risk: 'M', path: 'src/a.ts', startLine: 1, endLine: 1, quote: 'x', rule: 'retry', evidence: 'Retries may save twice.' })
    for (const stage of ['plan', 'explain', 'audit'] as const) {
      stageStep(db, run.key, 'begin', stage)
      stageStep(db, run.key, 'done', stage)
    }
    stageStep(db, run.key, 'skip', 'execute', 'no runnable app')
    stageStep(db, run.key, 'skip', 'nearby', 'off')
    stageStep(db, run.key, 'begin', 'report')
    stageStep(db, run.key, 'done', 'report')
    stageStep(db, run.key, 'skip', 'handoff', 'off')
    stageStep(db, run.key, 'begin', 'finish')
    stageStep(db, run.key, 'done', 'finish', undefined, { beforeDone: (current) => recordLifecycle(db, current) })
    recordDecision(db, run, [finding.findingId], 'dismissed', 'Settled in the design doc', 'decided')

    const info = runMeta(db, run, 'example.com/o/r')
    expect(info.findingStatus).toEqual({ tracked: true, findings: { [finding.findingId]: { status: 'new', decision: 'dismissed', reason: 'Settled in the design doc', dismissalKind: 'decided' } } })
    expect(info.stages.find((s) => s.stage === 'nearby')).toMatchObject({ state: 'skipped', reason: 'off' })
    expect(info).toMatchObject({ routing: null, usage: null, revertCheck: null })

    const env = { REVIEWKIT_DATA_DIR: dir }
    const out = join(dir, 'reports', 'analytics-example.com-o-r.html')
    expect(reviewPageLinks([{ repository: 'example.com/o/r', id: run.id }], out, env)).toEqual({})
    const page = reviewPagePath('example.com/o/r', run.id, env)
    const name = `review-example.com-o-r-${createHash('sha256').update('example.com/o/r').digest('hex').slice(0, 8)}-${run.id}.html`
    expect(page).toBe(join(dir, 'reports', name))
    // Keys that differ only in punctuation get their own pages.
    expect(reviewPagePath('example.com/o-r', run.id, env)).not.toBe(page)
    mkdirSync(join(dir, 'reports'), { recursive: true })
    writeFileSync(page, '')
    const links = reviewPageLinks([{ repository: 'example.com/o/r', id: run.id }], out, env)
    expect(links).toEqual({ [`example.com/o/r ${run.id}`]: name })
    const analytics = runPage(analyticsHtml(statsExport(db, { repo }), { reviewPages: links }))
    expect(analytics).toContain(`<a href="${name}" title="This review's page">run ${run.id}</a>`)
    expect(runPage(analyticsHtml(statsExport(db, { repo })))).not.toContain('This review')
  })

  it('reads the page\'s review from review.json alone: report.md may be edited or gone', () => {
    const repo = ensureRepo(db, 'example.com/o/r')
    const root = join(dir, 'checkout')
    const config = { schema: 1, version: '0.2.0', host: 'claude', diffBytes: 1, subagents: true, stages: {}, models: {}, purpose: 'testing' } as unknown as RunConfig
    const started = startRun(db, { repo, pr: 7, root, base: 'b'.repeat(40), mergeBase: 'b'.repeat(40), head: 'a'.repeat(40), level: 'standard', incremental: false, previous: null, skip: {}, config })
    if (!('started' in started)) throw new Error('expected a new run')
    const run = started.started
    const ws = join(root, run.workspace)
    mkdirSync(ws, { recursive: true })
    const review = { ...fixture('reviews-v0.8/testing-final.json'), reviewId: run.id }
    writeFileSync(join(ws, 'review.json'), JSON.stringify(review, null, 2) + '\n')
    writeFileSync(join(ws, 'report.md'), '# rendered\n')
    recordArtifacts(db, run, ['review.json', 'report.md'])
    writeFileSync(join(ws, 'report.md'), '# edited by hand\n')
    expect(() => reviewOfRun(db, run)).toThrow(/report\.md differs from the rendered review/)
    expect(reviewOfRun(db, run, { withReport: false }).reviewId).toBe(run.id)
    rmSync(join(ws, 'report.md'))
    expect(reviewOfRun(db, run, { withReport: false }).reviewId).toBe(run.id)
    // review.json itself is still checked.
    writeFileSync(join(ws, 'review.json'), JSON.stringify({ ...review, title: 'Changed' }, null, 2) + '\n')
    expect(() => reviewOfRun(db, run, { withReport: false })).toThrow(/review\.json differs from the rendered review/)
  })
})
