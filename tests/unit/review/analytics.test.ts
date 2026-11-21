import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  analyticsHtml, defaultReportPath, openFile, pageViews, platformOpener, renderViews, scriptJson, trackedTreeProblem,
} from '../../../scripts/review/analytics'
import { addFinding, type FindingInput } from '../../../scripts/review/findings'
import { recordDecision, recordLifecycle } from '../../../scripts/review/lifecycle'
import { liteStats } from '../../../scripts/review/lite-misses'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { ensureRepo, openDb, saveReviewRecord, saveUsageCollection, stageStep, startRun, type Db, type Run, type RunConfig, type StartRun } from '../../../scripts/review/state'
import { statsExport, statsProblems, type StatsExport } from '../../../scripts/review/stats-export'
import type { UsageCollection } from '../../../scripts/review/usage'

let dir: string
let db: Db
let repo: number
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-analytics-'))
  db = openDb(join(dir, 'state.db'))
  repo = ensureRepo(db, 'example.com/o/r')
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const config = (diffBytes: number): RunConfig => ({
  schema: 1, version: '0.2.0', host: 'claude', diffBytes, subagents: true,
  stages: DEFAULT_SETTINGS.stages, models: DEFAULT_SETTINGS.models,
  budget: { tokens: 500_000, limits: DEFAULT_SETTINGS.budget.limits, headless: DEFAULT_SETTINGS.budget.headless },
})
const start = (over: Partial<StartRun> = {}): Run => {
  const result = startRun(db, {
    repo, pr: 42, root: '/repo', base: 'b', mergeBase: 'b', head: 'h1', level: 'standard', incremental: false, previous: null, skip: {}, ...over,
  })
  if (!('started' in result)) throw new Error('expected a new run')
  return result.started
}
function finish(run: Run, { track = true, fail }: { track?: boolean; fail?: string } = {}) {
  for (const stage of ['plan', 'explain', 'audit'] as const) {
    stageStep(db, run.key, 'begin', stage)
    stageStep(db, run.key, 'done', stage, undefined, { model: 'claude-test' })
  }
  stageStep(db, run.key, 'skip', 'execute', 'no runnable app')
  stageStep(db, run.key, 'skip', 'nearby', 'off')
  stageStep(db, run.key, 'begin', 'report')
  stageStep(db, run.key, 'done', 'report')
  stageStep(db, run.key, 'skip', 'handoff', 'off')
  stageStep(db, run.key, 'begin', 'finish')
  stageStep(db, run.key, 'done', 'finish', undefined, { beforeDone: (current) => track && recordLifecycle(db, current) })
  if (fail) db.prepare("UPDATE stages SET state = 'failed', reason = ? WHERE run = ? AND stage = 'execute'").run(fail, run.key)
}
const input = (over: Partial<FindingInput> = {}): FindingInput => ({
  category: 'Should fix', risk: 'M', path: 'src/task.ts', startLine: 3, endLine: 4, quote: 'task.save()',
  rule: 'retry', evidence: 'Verify that retries do not create extra tasks.', ...over,
})
const tokens = (n: number) => ({ input: n, cacheWrite: n * 2, cacheRead: n * 10, output: n })
const usage = (rows: NonNullable<UsageCollection['summary']>['rows']): UsageCollection => {
  const total = { calls: 0, tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 } }
  for (const row of rows) {
    total.calls += row.calls
    for (const key of ['input', 'cacheWrite', 'cacheRead', 'output'] as const) total.tokens[key] += row.tokens[key]
  }
  return {
    schema: 1, collectedAt: '2026-11-10T12:00:00.000Z', phase: 'closeout',
    summary: { pr: 42, start: '2026-11-10T10:00:00.000Z', sessions: { claude: 1, codex: 0 }, rows, total },
    gaps: [],
  }
}

/** A history with every gap: an old run without settings, usage or statuses, a Markdown-only one, and tracked runs. */
function history() {
  const old = start({ pr: 40 })
  addFinding(db, repo, old.id, input({ rule: 'errors' }))
  finish(old, { track: false })
  const md = start({ pr: 41 })
  finish(md, { track: false })
  saveReviewRecord(db, md.key, { markdown: '# Review\n' })

  const first = start({ config: config(2048) })
  const kept = addFinding(db, repo, first.id, input())
  const fixed = addFinding(db, repo, first.id, input({ rule: 'tests', category: 'Test improvement', quote: '</script><script>alert(1)</script><!-- x' }))
  const noise = addFinding(db, repo, first.id, input({ rule: 'naming', path: 'src/ui.ts', quote: 'let x' }))
  saveUsageCollection(db, first.key, usage([
    { stage: 'audit', agent: 'claude', model: 'claude-test', calls: 3, tokens: tokens(1000) },
    { stage: 'plan', agent: 'codex', model: 'codex-test', calls: 1, tokens: tokens(100) },
  ]))
  finish(first)
  recordDecision(db, first, [kept.findingId], 'filed', 'https://example.com/issues/1')
  recordDecision(db, first, [noise.findingId], 'dismissed', 'Intended </script> style', 'decided')

  const second = start({ head: 'h2', base: 'h1', incremental: true, previous: first.id, config: config(512), level: 'quick' })
  addFinding(db, repo, second.id, input({ startLine: 9, endLine: 10 }))
  finish(second, { fail: 'app did not start' })
  return { old, md, first, second, kept, fixed, noise }
}

/** Whatever in the page could make the browser fetch something. */
function externalReferences(html: string): string[] {
  const patterns = [
    /\b(?:src|href|action|poster|srcset|data)\s*=\s*["']?\s*(?:https?:)?\/\//gi,
    /url\(\s*["']?\s*(?:https?:)?\/\//gi,
    /@import/gi,
    /\bfetch\s*\(/g,
    /\bimport\s*\(/g,
    /^\s*import\s/gm,
    /XMLHttpRequest|WebSocket|EventSource|sendBeacon/g,
    /<(?:link|img|iframe|object|embed|audio|video|source)\b/gi,
  ]
  return patterns.flatMap((re) => html.match(re) ?? [])
}

/** Run the page's own script against a minimal document and return what it rendered. */
function runPage(html: string): string {
  const data = /<script type="application\/json" id="reviewkit-data">([\s\S]*?)<\/script>/.exec(html)![1]
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]
  const main = { innerHTML: '' }
  const document = { getElementById: (id: string) => id === 'reviewkit-data' ? { textContent: data } : id === 'reviewkit-report' ? main : null }
  new Function('document', script)(document)
  return main.innerHTML
}

const embedded = (html: string) => JSON.parse(/<script type="application\/json" id="reviewkit-data">([\s\S]*?)<\/script>/.exec(html)![1]) as StatsExport

describe('analytics page', () => {
  it('works on an empty database: every view says there is nothing yet', () => {
    const doc = statsExport(db, { repo })
    const html = analyticsHtml(doc)
    expect(externalReferences(html)).toEqual([])
    const page = runPage(html)
    expect(page).toBe(renderViews(pageViews(doc)))
    expect(page.match(/<h2 /g)).toHaveLength(8)
    expect(page.match(/No finished reviews to show\./g)).toHaveLength(7)
    expect(page).not.toMatch(/NaN|undefined|Infinity/)
  })

  it('embeds the export as JSON that no quote can break out of, and carries no external reference', () => {
    const { fixed } = history()
    const doc = statsExport(db, { repo })
    expect(statsProblems(doc)).toEqual([])
    const html = analyticsHtml(doc)
    // Two script elements, each closed once: nothing in the data ends one early or opens a comment.
    expect(html.match(/<\/script/gi)).toHaveLength(2)
    expect(html.match(/<script/gi)).toHaveLength(2)
    expect(html).not.toContain('<!--')
    expect(embedded(html)).toEqual(doc)
    expect(embedded(html).runs.flatMap((run) => run.findings?.items ?? []).find((f) => f.findingId === fixed.findingId)?.quote)
      .toBe('</script><script>alert(1)</script><!-- x')
    expect(externalReferences(html)).toEqual([])
    expect(html).toContain(`http-equiv="Content-Security-Policy" content="default-src 'none'`)
    const page = runPage(html)
    expect(externalReferences(page)).toEqual([])
    expect(page).not.toMatch(/<script|<\/script/i)
    expect(page).toContain('Intended &#60;/script&#62; style')
  })

  it('escapes script-closing text and line separators in JSON', () => {
    const text = scriptJson({ q: '</script><!-- & \u2028\u2029' })
    expect(text).not.toMatch(/[<>&\u2028\u2029]/)
    expect(JSON.parse(text)).toEqual({ q: '</script><!-- & \u2028\u2029' })
  })

  it('never draws a missing measurement as zero, and says what is missing', () => {
    const { old, md, first, second } = history()
    const doc = statsExport(db, { repo })
    const model = pageViews(doc)

    // Tokens against diff size: runs without usage or settings stay null.
    const standard = model.tokens.levels.find(({ level }) => level === 'standard')!.runs
    expect(standard.map(({ label, diffBytes, total }) => [label, diffBytes, total])).toEqual([
      [`run ${first.id}`, 2048, 15_400],
      [`run ${old.id}`, null, null],
      [`run ${md.id}`, null, null],
    ])
    expect(model.tokens).toMatchObject({ measured: 1, unmeasured: 3, noDiffSize: 2 })
    expect(model.breakdown.runs.map(({ byStage }) => byStage)).toEqual([null, null, [14_000, 1400], null])
    expect(model.breakdown.stages).toEqual(['audit', 'plan'])
    expect(model.breakdown.models).toEqual(['claude/claude-test', 'codex/codex-test'])

    // Timeline: one finding keeps its row across runs; a fixed one is resolved; untracked runs stand alone.
    const pr42 = model.timeline.prs.find(({ title }) => title === 'PR #42')!
    expect(pr42.runs.map(({ id, tracked }) => [id, tracked])).toEqual([[first.id, true], [second.id, true]])
    expect(pr42.rows.map(({ rule, cells }) => [rule, cells.map((c) => c && `${c.status}${c.decision ? `/${c.decision}` : ''}`)])).toEqual([
      ['retry', ['new/filed', 'still there']],
      ['tests', ['new', 'resolved']],
      ['naming', ['new/dismissed', null]],
    ])
    expect(model.timeline).toMatchObject({ markdownOnly: 1, untracked: 2 })
    expect(model.timeline.prs.find(({ title }) => title === 'PR #41')!.runs[0].recorded).toBe(false)

    // Rates: a rule with only unknown findings has no rate, not 0%.
    expect(model.rules.byRule.map(({ name, findings, dismissed, unknown, rate, raisedIn }) => [name, findings, dismissed, unknown, rate, raisedIn])).toEqual([
      ['errors', 0, 0, 1, null, 1],
      ['naming', 1, 1, 0, 1, 1],
      ['retry', 1, 0, 0, 0, 2],
      ['tests', 1, 0, 0, 0, 1],
    ])
    expect(model.rules).toMatchObject({ runsWithFindings: 3, runsWithoutFindings: 1, tracked: 2, untracked: 2 })
    expect(model.rules.byRule.find(({ name }) => name === 'naming')!.byKind).toEqual({ contradicted: 0, decided: 1, 'not-worth-it': 0, unknown: 0 })
    expect(pr42.rows.find(({ rule }) => rule === 'naming')!.cells[0]).toMatchObject({ decision: 'dismissed', dismissalKind: 'decided' })

    // Stages: the failure and the skips keep their reasons.
    expect(model.stages.failures).toEqual([{ run: `run ${second.id} (incremental)`, stage: 'execute', reason: 'app did not start' }])
    expect(model.stages.skips.map(({ stage, reason, runs }) => [stage, reason, runs.length])).toEqual([
      ['handoff', 'off', 4], ['nearby', 'off', 4], ['execute', 'no runnable app', 3],
    ])
    expect(model.stages.rows.find(({ stage }) => stage === 'execute')!.counts).toEqual([0, 1, 3, 0, 0])

    // Yield: only the run with usage and statuses counts; findings without recorded stages are unattributed.
    expect(model.yield!.runs).toEqual({ measured: 1, noUsage: 1, noStatuses: 2 })
    expect(model.yield!.levels.map(({ level, total }) => [level, total.findings, total.accepted, total.dismissed, total.inputTokens])).toEqual([
      ['standard', 3, 2, 1, 14_300],
    ])

    const page = renderViews(model)
    expect(page.match(/<h2 /g)).toHaveLength(8)
    expect(page.match(/<strong>What this counts:<\/strong>/g)).toHaveLength(7)
    expect(page).toContain('4 reviews from before routing was recorded are left out.')
    expect(page).toContain('No review in this range recorded how its level was chosen.')
    expect(page).toContain('Accepted findings per 1k input tokens, by level and stage')
    expect(page).toContain('count under &#34;unattributed&#34;, which has no tokens')
    expect(page).toContain('1 review without a usage record is left out.')
    expect(page).toContain('3 reviews of 4 have no usage record')
    expect(page).toContain('2 reviews predate stored settings, so their diff size is unknown')
    expect(page).toContain('no usage record</text>')
    expect(page).toContain('no tracked findings</text>')
    expect(page).toContain('2 reviews finished before ReviewKit recorded statuses')
    expect(page).toContain('1 review is kept only as Markdown')
    expect(page).toContain('app did not start')
    // Charts have text alternatives.
    const charts = page.match(/<svg [^>]*>/g)!
    expect(charts.length).toBeGreaterThan(0)
    for (const svg of charts) expect(svg).toMatch(/role="img" aria-labelledby="chart-\d+-t chart-\d+-d"/)
    expect(page).not.toMatch(/NaN|undefined|Infinity/)
    expect(runPage(analyticsHtml(doc))).toBe(page)
  })

  it('shows Lite’s routed share and the misses of each escalation', () => {
    history()
    const doc = statsExport(db, { repo })
    const onCovered = { Blocker: 1, 'Should fix': 0, 'Test improvement': 2, 'Follow-up': 0 }
    const lite = liteStats([
      { repository: 'example.com/o/r', id: '9-1', level: 'lite', routing: { source: 'automatic', automatic: 'lite', reason: '1 separate diff locations' }, liteSuggestion: null },
      { repository: 'example.com/o/r', id: '9-2', level: 'deep', routing: { source: 'override', automatic: 'lite', reason: '1 separate diff locations' },
        escalates: { run: '9-1', sameHead: false, liteSuggestion: null, onCovered, misses: 1 } },
    ])
    const page = renderViews(pageViews({ ...doc, lite }))
    expect(page).toContain('Lite: routed share and misses')
    expect(page).toContain('<th scope="row">Routed</th><td class="num">1</td><td class="num">1 (100%)</td>')
    expect(page).toContain('<th scope="row">Lite</th><td class="num">1</td>')
    expect(page).toContain('<th scope="row">example.com/o/r 9-1</th><td>9-2</td><td>deep</td><td>no</td><td>no</td><td class="num">1</td>')
    expect(page).not.toMatch(/NaN|undefined|Infinity/)
  })

  it('names the repository on each run when the page covers several', () => {
    history()
    const other = ensureRepo(db, 'example.com/o/other')
    const run = startRun(db, { repo: other, pr: 7, root: '/other', base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, previous: null, skip: {} })
    if (!('started' in run)) throw new Error('expected a new run')
    finish(run.started)
    const model = pageViews(statsExport(db, {}))
    expect(model.header.allRepos).toBe(true)
    expect(model.timeline.prs.map(({ title }) => title)).toContain('example.com/o/other PR #7')
    expect(renderViews(model)).toContain('every repository in the database (2 repositories)')
  })
})

describe('writing and opening the page', () => {
  it('defaults to the data folder', () => {
    expect(defaultReportPath('github.com/Acme/App', { REVIEWKIT_DATA_DIR: '/data' })).toBe('/data/reports/analytics-github.com-acme-app.html')
    expect(defaultReportPath(null, { XDG_DATA_HOME: '/xdg' })).toBe('/xdg/reviewkit/reports/analytics-all-repos.html')
  })

  it('refuses a path in the checkout that git does not ignore', () => {
    const checkout = join(dir, 'checkout')
    mkdirSync(checkout)
    execFileSync('git', ['init', '--quiet', checkout])
    writeFileSync(join(checkout, '.gitignore'), 'out/\n')
    expect(trackedTreeProblem(join(checkout, 'page.html'), checkout)).toMatch(/inside this repository and git does not ignore it/)
    expect(trackedTreeProblem(join(checkout, 'docs', 'new', 'page.html'), checkout)).toMatch(/inside this repository/)
    expect(trackedTreeProblem(join(checkout, 'out', 'page.html'), checkout)).toBeUndefined()
    expect(trackedTreeProblem(join(dir, 'elsewhere', 'page.html'), checkout)).toBeUndefined()
    expect(trackedTreeProblem(join(checkout, 'page.html'), undefined)).toBeUndefined()
  })

  it('picks the platform opener, and none on a Linux machine without a display', () => {
    expect(platformOpener('darwin', {})).toEqual({ command: 'open', args: [] })
    expect(platformOpener('win32', {})).toEqual({ command: 'cmd', args: ['/c', 'start', '""'], verbatim: true })
    expect(platformOpener('linux', { DISPLAY: ':0' })).toEqual({ command: 'xdg-open', args: [] })
    expect(platformOpener('linux', {})).toBeUndefined()
    expect(platformOpener('linux', { REVIEWKIT_OPENER: '/bin/true' })).toEqual({ command: '/bin/true', args: [] })
    expect(platformOpener('darwin', { REVIEWKIT_OPENER: '' })).toBeUndefined()
  })

  it('reports why the opener did not run, so the caller can print the path', () => {
    const calls: unknown[][] = []
    const spawn = (result: object) => (...args: unknown[]) => {
      calls.push(args)
      return { status: null, signal: null, error: undefined, ...result }
    }
    expect(openFile('/p/page.html', { platform: 'darwin', env: {}, spawn: spawn({ status: 0 }) })).toEqual({ opened: true })
    expect(calls[0].slice(0, 2)).toEqual(['open', ['/p/page.html']])
    expect(openFile('C:\\p\\page.html', { platform: 'win32', env: {}, spawn: spawn({ status: 0 }) })).toEqual({ opened: true })
    expect(calls[1].slice(0, 2)).toEqual(['cmd', ['/c', 'start', '""', '"C:\\p\\page.html"']])
    expect(openFile('/p/page.html', { platform: 'linux', env: { DISPLAY: ':0' }, spawn: spawn({ error: Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' }) }) }))
      .toEqual({ opened: false, why: 'xdg-open could not run (ENOENT)' })
    expect(openFile('/p/page.html', { platform: 'linux', env: { DISPLAY: ':0' }, spawn: spawn({ status: 4 }) }))
      .toEqual({ opened: false, why: 'xdg-open exited with 4' })
    expect(openFile('/p/page.html', { platform: 'linux', env: {}, spawn: spawn({ status: 0 }) }))
      .toEqual({ opened: false, why: 'no display to open a browser on' })
    expect(calls).toHaveLength(4)
  })
})
