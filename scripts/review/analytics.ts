/**
 * `reviewkit status --html`: one self-contained HTML page of review analytics.
 *
 *   analyticsHtml(doc)    the page for a stats export document (stats-export.ts)
 *   pageViews(doc)        what each view shows, computed from the document
 *   renderViews(model)    the views as HTML and inline SVG
 *   openFile(path, ...)   the platform opener, or why it could not run
 *
 * The page embeds the export document as JSON and draws it with inline
 * JavaScript. pageViews and renderViews run in the browser: the page carries
 * their source, so each must be self-contained. They may use only their
 * arguments, their own locals and browser globals, never another binding of
 * this module. Tests call them directly, and run the page's script too.
 *
 * Nothing loads from the network: no CDN, no fonts, no images. A
 * Content-Security-Policy meta tag also blocks every request.
 */
import { describeTarget } from './target'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { usageError, type Args } from './args'
import { dataDir, dbPath } from './repo'
import { repoRoot } from './run-context'
import { openDb, openRepoDb, type Db } from './db'
import type { RunFilter } from './history'
import { parseSince } from './stats'
import { statsExport, type StatsExport } from './stats-export'
import type { LiteStats } from './lite-misses'
import type { StageYield } from './stage-yield'

export const ANALYTICS_USAGE = 'usage: reviewkit status --html [--out <file>] | status --open [--out <file>] [--all-repos] [--since <date>] [--pr <n>]'

/** The flags that select the analytics page instead of a run's report. */
export const ANALYTICS_FLAGS = ['html', 'open', 'out', 'all-repos', 'since', 'pr'] as const

// ---- the view model ----

type Tokens = { input: number; cacheWrite: number; cacheRead: number; output: number }

export interface TokenRun {
  label: string
  diffBytes: number | null
  tokens: Tokens | null
  total: number | null
  estimatedInput: number | null
  gaps: string[]
}

export interface Cell { status: string; decision: string | null; reason: string | null; dismissalKind?: string | null }

/** Outcomes of one rule or model. `byKind` splits `dismissed` by dismissal kind, when the export has it. */
interface RuleCounts {
  name: string; findings: number; filed: number; dismissed: number; resolved: number; unknown: number; rate: number | null
  byKind: Record<string, number> | null
}

export interface PageModel {
  header: {
    repositories: string[]
    allRepos: boolean
    since: string | null
    pr: number | null
    generatedAt: string
    version: string
    runs: number
    first: string | null
    last: string | null
  }
  tokens: {
    levels: { level: string; runs: TokenRun[] }[]
    measured: number
    unmeasured: number
    noDiffSize: number
    partial: number
    gaps: { text: string; runs: number }[]
    max: number
  }
  breakdown: {
    stages: string[]
    models: string[]
    runs: { label: string; finishedAt: string | null; byStage: number[] | null; byModel: number[] | null; total: number | null }[]
    unmeasured: number
    folded: { stages: string[]; models: string[] }
    max: number
  }
  timeline: {
    prs: {
      title: string
      runs: { id: string; repository: string; head: string; incremental: boolean; tracked: boolean; recorded: boolean }[]
      rows: { rule: string; category: string | null; where: string; cells: (Cell | null)[] }[]
    }[]
    markdownOnly: number
    untracked: number
  }
  rules: {
    byRule: (RuleCounts & { raisedIn: number })[]
    byModel: RuleCounts[]
    runsWithFindings: number
    runsWithoutFindings: number
    tracked: number
    untracked: number
  }
  stages: {
    states: string[]
    rows: { stage: string; counts: number[] }[]
    failures: { run: string; stage: string; reason: string | null }[]
    skips: { stage: string; reason: string | null; runs: string[] }[]
  }
  /** Accepted findings per 1k input tokens by level and stage; null for a document without it. */
  yield: StageYield | null
  /** Routing shares and Lite misses; null for a document without them. */
  lite: LiteStats | null
}

/**
 * What each view shows. Runs in the browser (see the file comment): keep it
 * self-contained. A measurement a run never recorded stays null, never 0.
 */
export function pageViews(doc: StatsExport): PageModel {
  const runs = doc.runs
  const sum = (t: Tokens) => t.input + t.cacheWrite + t.cacheRead + t.output
  const several = doc.repositories.length > 1
  const label = (run: StatsExport['runs'][number]) => `${several ? `${run.repository} ` : ''}run ${run.id}${run.incremental ? ' (incremental)' : ''}`
  const finished = runs.map((run) => run.finishedAt).filter((at): at is string => typeof at === 'string').sort()

  // Tokens by category against diff size, per level.
  const levels = [...new Set(runs.map((run) => run.level))].sort()
  const tokenRuns = (level: string): TokenRun[] => runs.filter((run) => run.level === level).map((run) => ({
    label: label(run),
    diffBytes: run.settings ? run.settings.diffBytes : null,
    tokens: run.usage ? run.usage.total.tokens : null,
    total: run.usage ? sum(run.usage.total.tokens) : null,
    estimatedInput: run.estimate ? run.estimate.inputTokens : null,
    gaps: run.gaps,
  })).sort((a, b) => Number(a.diffBytes === null) - Number(b.diffBytes === null) || (a.diffBytes ?? 0) - (b.diffBytes ?? 0))
  const gapCounts = new Map<string, number>()
  for (const run of runs) if (run.usage) for (const gap of run.gaps) gapCounts.set(gap, (gapCounts.get(gap) ?? 0) + 1)
  const measured = runs.filter((run) => run.usage)
  const tokens = {
    levels: levels.map((level) => ({ level, runs: tokenRuns(level) })),
    measured: measured.length,
    unmeasured: runs.length - measured.length,
    noDiffSize: runs.filter((run) => !run.settings).length,
    partial: measured.filter((run) => run.gaps.length).length,
    gaps: [...gapCounts].map(([text, n]) => ({ text, runs: n })).sort((a, b) => b.runs - a.runs || a.text.localeCompare(b.text)),
    max: Math.max(0, ...measured.map((run) => sum(run.usage!.total.tokens))),
  }

  // Stage and model breakdown over time. More than eight series fold the smallest into one.
  const totals = (key: (row: NonNullable<StatsExport['runs'][number]['usage']>['rows'][number]) => string) => {
    const out = new Map<string, number>()
    for (const run of runs) for (const row of run.usage?.rows ?? []) out.set(key(row), (out.get(key(row)) ?? 0) + sum(row.tokens))
    return [...out].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name)
  }
  const OTHERS = 'all others'
  const fold = (names: string[]) => names.length <= 8 ? { series: names, folded: [] as string[] } : { series: [...names.slice(0, 7), OTHERS], folded: names.slice(7) }
  const stageSeries = fold(totals((row) => row.stage))
  const modelSeries = fold(totals((row) => `${row.agent}/${row.model}`))
  const split = (run: StatsExport['runs'][number], series: string[], key: (row: NonNullable<StatsExport['runs'][number]['usage']>['rows'][number]) => string) => {
    if (!run.usage) return null
    const values = series.map(() => 0)
    for (const row of run.usage.rows) {
      const at = series.indexOf(key(row))
      values[at < 0 ? series.length - 1 : at] += sum(row.tokens)
    }
    return values
  }
  const breakdown = {
    stages: stageSeries.series,
    models: modelSeries.series,
    runs: runs.map((run) => ({
      label: label(run),
      finishedAt: run.finishedAt,
      byStage: split(run, stageSeries.series, (row) => row.stage),
      byModel: split(run, modelSeries.series, (row) => `${row.agent}/${row.model}`),
      total: run.usage ? sum(run.usage.total.tokens) : null,
    })),
    unmeasured: runs.length - measured.length,
    folded: { stages: stageSeries.folded, models: modelSeries.folded },
    max: Math.max(0, ...measured.map((run) => run.usage!.rows.reduce((n, row) => n + sum(row.tokens), 0))),
  }

  // Findings timeline per PR: one row per finding, linked across runs by its lifecycle track.
  const prs = new Map<string, StatsExport['runs']>()
  for (const run of runs) {
    const key = `${run.repository}#${run.target ?? run.pr}`
    prs.set(key, [...(prs.get(key) ?? []), run])
  }
  const timeline = {
    prs: [...prs.values()].map((prRuns) => {
      const rows = new Map<string, { rule: string; category: string | null; where: string; cells: (Cell | null)[] }>()
      const row = (key: string, rule: string, category: string | null, where: string) => {
        let entry = rows.get(key)
        if (!entry) {
          entry = { rule, category, where, cells: prRuns.map(() => null) }
          rows.set(key, entry)
        }
        return entry
      }
      prRuns.forEach((run, column) => {
        for (const item of run.findings?.items ?? []) {
          const where = item.path ? `${item.path}${item.startLine ? `:${item.startLine}` : ''}` : '(no file)'
          const entry = row(item.track ?? `${run.id}/${item.findingId}`, item.rule, item.category, where)
          entry.category = item.category
          entry.where = where
          entry.cells[column] = { status: item.status, decision: item.decision, reason: item.reason, dismissalKind: item.dismissalKind ?? null }
        }
        for (const gone of run.resolvedFindings ?? []) {
          row(gone.track, gone.rule, null, '(raised before this window)').cells[column] = { status: 'resolved', decision: null, reason: null }
        }
      })
      const first = prRuns[0]
      return {
        title: `${several ? `${first.repository} ` : ''}${first.pr === null ? describeTarget(first.target ?? '') : `PR #${first.pr}`}`,
        runs: prRuns.map((run) => ({
          id: run.id, repository: run.repository, head: run.head.slice(0, 7), incremental: run.incremental, tracked: run.outcomes !== null, recorded: run.findings !== null,
        })),
        rows: [...rows.values()],
      }
    }),
    markdownOnly: runs.filter((run) => run.findings === null).length,
    untracked: runs.filter((run) => run.outcomes === null).length,
  }

  // Rule hit and dismissal rates.
  const withFindings = runs.filter((run) => run.findings !== null)
  const rate = (dismissed: number, findings: number) => findings ? dismissed / findings : null
  const rules = {
    byRule: doc.findingOutcomes.byRule.map(({ rule, findings, filed, dismissed, resolved, unknown, dismissedByKind }) => ({
      name: rule, findings, filed, dismissed, resolved, unknown, rate: rate(dismissed, findings), byKind: dismissedByKind ?? null,
      raisedIn: withFindings.filter((run) => run.findings!.items.some((item) => item.rule === rule)).length,
    })),
    byModel: doc.findingOutcomes.byModel.map(({ model, findings, filed, dismissed, resolved, unknown, dismissedByKind }) => ({
      name: model, findings, filed, dismissed, resolved, unknown, rate: rate(dismissed, findings), byKind: dismissedByKind ?? null,
    })),
    runsWithFindings: withFindings.length,
    runsWithoutFindings: runs.length - withFindings.length,
    tracked: doc.findingOutcomes.runs.tracked,
    untracked: doc.findingOutcomes.runs.untracked,
  }

  // Stage failures and skips, with their reasons.
  const states = ['done', 'failed', 'skipped', 'pending', 'running']
  const stageNames: string[] = []
  for (const run of runs) for (const { stage } of run.stages) if (!stageNames.includes(stage)) stageNames.push(stage)
  const skips = new Map<string, { stage: string; reason: string | null; runs: string[] }>()
  const failures: { run: string; stage: string; reason: string | null }[] = []
  for (const run of runs) {
    for (const stage of run.stages) {
      if (stage.state === 'failed') failures.push({ run: label(run), stage: stage.stage, reason: stage.reason })
      if (stage.state === 'skipped') {
        const key = JSON.stringify([stage.stage, stage.reason])
        const entry = skips.get(key) ?? { stage: stage.stage, reason: stage.reason, runs: [] }
        entry.runs.push(run.id)
        skips.set(key, entry)
      }
    }
  }
  const stages = {
    states,
    rows: stageNames.map((stage) => ({
      stage,
      counts: states.map((state) => runs.filter((run) => run.stages.some((s) => s.stage === stage && s.state === state)).length),
    })),
    failures,
    skips: [...skips.values()].sort((a, b) => b.runs.length - a.runs.length || a.stage.localeCompare(b.stage)),
  }

  return {
    header: {
      repositories: doc.repositories, allRepos: doc.filters.allRepos, since: doc.filters.since, pr: doc.filters.pr,
      generatedAt: doc.generatedAt, version: doc.generatedBy.version, runs: runs.length,
      first: finished[0] ?? null, last: finished.at(-1) ?? null,
    },
    tokens, breakdown, timeline, rules, stages,
    yield: doc.stageYield ?? null,
    lite: doc.lite ?? null,
  }
}

/**
 * The views as HTML with inline SVG charts. Runs in the browser (see the file
 * comment): keep it self-contained. Every text from the data is escaped.
 * `reviewPages` links a run (`<repository> <run>`) to its review page.
 */
export function renderViews(model: PageModel, reviewPages: Record<string, string> = {}): string {
  const esc = (value: unknown) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
  const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`
  const tokens = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n)
  const bytes = (n: number) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`
  const percent = (r: number) => `${Math.round(r * 100)}%`
  const time = (at: string) => at.replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, ' UTC')
  let ids = 0

  const legend = (series: string[]) => `<ul class="legend">${series.map((name, i) =>
    `<li><span class="swatch s${i}" aria-hidden="true"></span>${esc(name)}</li>`).join('')}</ul>`

  /** Horizontal stacked bars. A row with null segments is drawn as text, never as a zero-length bar. */
  const bars = (title: string, description: string, series: string[], rows: { label: string; segments: number[] | null; value: string; missing: string }[], max: number, format: (n: number) => string = tokens) => {
    const id = `chart-${++ids}`
    const labelWidth = 230
    const plot = 420
    const width = labelWidth + plot + 110
    const rowHeight = 26
    const height = rows.length * rowHeight + 8
    const marks = rows.map((row, i) => {
      const y = 4 + i * rowHeight
      const name = `<text class="label" x="${labelWidth - 8}" y="${y + 17}" text-anchor="end">${esc(row.label)}</text>`
      if (!row.segments) return `${name}<text class="missing" x="${labelWidth}" y="${y + 17}">${esc(row.missing)}</text>`
      let x = labelWidth
      const rects = row.segments.map((value, s) => {
        if (value <= 0 || max <= 0) return ''
        const w = (value / max) * plot
        const rect = `<rect class="s${s}" x="${x.toFixed(1)}" y="${y + 5}" width="${Math.max(1, w - (w > 3 ? 2 : 0)).toFixed(1)}" height="14" rx="2"><title>${esc(`${row.label}: ${series[s]} ${format(value)}`)}</title></rect>`
        x += w
        return rect
      }).join('')
      return `${name}${rects}<text class="value" x="${(x + 6).toFixed(1)}" y="${y + 17}">${esc(row.value)}</text>`
    }).join('')
    return `<figure><svg role="img" aria-labelledby="${id}-t ${id}-d" viewBox="0 0 ${width} ${height}" width="100%" preserveAspectRatio="xMinYMin meet">` +
      `<title id="${id}-t">${esc(title)}</title><desc id="${id}-d">${esc(description)}</desc>` +
      `<line class="axis" x1="${labelWidth}" x2="${labelWidth}" y1="0" y2="${height}"/>${marks}</svg>` +
      `${series.length > 1 ? legend(series) : ''}</figure>`
  }

  const table = (caption: string, head: string[], body: (string | number)[][], numeric: number[] = []) =>
    `<div class="scroll"><table><caption>${esc(caption)}</caption><thead><tr>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead>` +
    `<tbody>${body.map((row) => `<tr>${row.map((cell, i) => i === 0 ? `<th scope="row">${esc(cell)}</th>` : `<td${numeric.includes(i) ? ' class="num"' : ''}>${esc(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
  const details = (summary: string, body: string) => `<details><summary>${esc(summary)}</summary>${body}</details>`

  const section = (id: string, title: string, counts: string, missing: string[], body: string) =>
    `<section aria-labelledby="${id}"><h2 id="${id}">${esc(title)}</h2>` +
    `<p class="counts"><strong>What this counts:</strong> ${esc(counts)}</p>` +
    `<div class="gaps"><strong>Missing measurements:</strong>${missing.length ? `<ul>${missing.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>` : model.header.runs ? ' none in these reviews.' : ' nothing to measure yet.'}</div>` +
    `${body}</section>`
  const nothing = (what: string) => `<p class="empty">${esc(what)}</p>`
  const noRuns = 'No finished reviews to show.'

  const { header, tokens: tv, breakdown: bv, timeline: fv, rules: rv, stages: sv, yield: yv, lite: lv } = model
  const parts: string[] = []

  const scope = header.allRepos
    ? `every repository in the database (${plural(header.repositories.length, 'repository', 'repositories')})`
    : header.repositories.join(', ')
  const filters = [header.pr !== null ? `PR #${header.pr}` : '', header.since ? `finished since ${time(header.since)}` : ''].filter(Boolean)
  parts.push(`<section aria-labelledby="about"><h2 id="about">About this page</h2><dl class="about">` +
    `<dt>Scope</dt><dd>${esc(scope)}${filters.length ? esc(`, ${filters.join(', ')}`) : ''}</dd>` +
    `<dt>Finished reviews</dt><dd>${header.runs}${header.first ? esc(`, finished from ${time(header.first)} to ${time(header.last!)}`) : ''}</dd>` +
    `<dt>Generated</dt><dd>${esc(`${time(header.generatedAt)} by ReviewKit ${header.version}`)}</dd></dl>` +
    `<p>Tokens are what the host logs recorded: uncached input, cache writes, cache reads and output. ` +
    `A measurement a run never recorded is shown as missing, not as zero. ` +
    `<code>reviewkit status --json</code> prints the same data.</p></section>`)

  // 1. Tokens by category against diff size, per level.
  const categories = ['uncached input', 'cache writes', 'cache reads', 'output']
  const split = (t: Tokens) => [t.input, t.cacheWrite, t.cacheRead, t.output]
  parts.push(section('tokens', 'Tokens by category against diff size, per level',
    `Each finished review's saved usage, split into uncached input, cache writes, cache reads and output, with the size of the diff it reviewed. Reviews are grouped by review level and sorted by diff size. Bars share one scale across levels.`,
    [
      ...(tv.unmeasured ? [`${plural(tv.unmeasured, 'review')} of ${header.runs} ${tv.unmeasured === 1 ? 'has' : 'have'} no usage record. ${tv.unmeasured === 1 ? 'It is' : 'They are'} listed as "no usage record", not drawn as zero. reviewkit status <run> --verbose --record saves usage while host logs exist.`] : []),
      ...(tv.noDiffSize ? [`${plural(tv.noDiffSize, 'review')} predate${tv.noDiffSize === 1 ? 's' : ''} stored settings, so ${tv.noDiffSize === 1 ? 'its' : 'their'} diff size is unknown; ${tv.noDiffSize === 1 ? 'it is' : 'they are'} listed last.`] : []),
      ...(tv.partial ? [`${plural(tv.partial, 'review')} with usage ${tv.partial === 1 ? 'has' : 'have'} collection gaps, so the totals may be low:`] : []),
      ...tv.gaps.map((gap) => `${gap.text} (${plural(gap.runs, 'review')})`),
    ],
    header.runs ? tv.levels.map(({ level, runs }) => `<h3>Level: ${esc(level)}</h3>` +
      bars(`Tokens by category for ${level} reviews, by diff size`,
        `Stacked bars, one per review, of uncached input, cache writes, cache reads and output tokens. Reviews without a usage record are labelled instead of drawn.`,
        categories,
        runs.map((run) => ({
          label: `${run.label} · ${run.diffBytes === null ? 'diff size unknown' : bytes(run.diffBytes)}`,
          segments: run.tokens ? split(run.tokens) : null,
          value: run.total === null ? '' : tokens(run.total),
          missing: 'no usage record',
        })), tv.max) +
      details(`Table: ${level} reviews`, table(`Tokens by category for ${level} reviews`,
        ['Review', 'Diff size', 'Uncached input', 'Cache writes', 'Cache reads', 'Output', 'Total', 'Tokens per KB of diff', 'Estimated input at start'],
        runs.map((run) => {
          const t = run.tokens
          const perKb = run.total !== null && run.diffBytes ? tokens(Math.round(run.total / (run.diffBytes / 1024))) : 'not measured'
          return [run.label, run.diffBytes === null ? 'unknown' : bytes(run.diffBytes),
            ...(t ? split(t).map(String) : ['not measured', 'not measured', 'not measured', 'not measured']),
            run.total === null ? 'not measured' : String(run.total), perKb,
            run.estimatedInput === null ? 'no estimate stored' : String(run.estimatedInput)]
        }), [2, 3, 4, 5, 6, 7, 8]))).join('') : nothing(noRuns)))

  // 2. Stage and model breakdown over time.
  const overTime = (key: 'byStage' | 'byModel', series: string[], noun: string) => bars(
    `Tokens by ${noun} per review, oldest first`,
    `Stacked bars, one per review in finish order, of tokens by ${noun}. Reviews without a usage record are labelled instead of drawn.`,
    series,
    bv.runs.map((run) => ({
      label: `${run.finishedAt ? run.finishedAt.slice(0, 10) : 'unfinished'} · ${run.label}`,
      segments: run[key],
      value: run.total === null ? '' : tokens(run.total),
      missing: 'no usage record',
    })), bv.max)
  const breakdownTable = (key: 'byStage' | 'byModel', series: string[], noun: string) => details(`Table: tokens by ${noun}`, table(`Tokens by ${noun} per review`,
    ['Review', 'Finished', ...series, 'Total'],
    bv.runs.map((run) => [run.label, run.finishedAt ? time(run.finishedAt) : 'unknown',
      ...(run[key] ? run[key]!.map(String) : series.map(() => 'not measured')), run.total === null ? 'not measured' : String(run.total)]),
    series.map((_, i) => i + 2).concat(series.length + 2)))
  parts.push(section('breakdown', 'Stage and model breakdown over time',
    `All four token categories added together, per review in the order reviews finished, split by the stage the host logs attributed each call to, and by host and model. "setup" is work before the first stage; "other" is calls the logs could not attach to a stage.`,
    [
      ...(bv.unmeasured ? [`${plural(bv.unmeasured, 'review')} ${bv.unmeasured === 1 ? 'has' : 'have'} no usage record; ${bv.unmeasured === 1 ? 'its row says so' : 'their rows say so'} instead of showing zero.`] : []),
      ...(bv.folded.stages.length ? [`"all others" adds up the smaller stages: ${bv.folded.stages.join(', ')}.`] : []),
      ...(bv.folded.models.length ? [`"all others" adds up the smaller models: ${bv.folded.models.join(', ')}.`] : []),
      ...(tv.partial ? [`${plural(tv.partial, 'review')} with usage ${tv.partial === 1 ? 'has' : 'have'} collection gaps (see the first view).`] : []),
    ],
    header.runs
      ? (bv.stages.length
        ? `<h3>By stage</h3>${overTime('byStage', bv.stages, 'stage')}${breakdownTable('byStage', bv.stages, 'stage')}` +
          `<h3>By host and model</h3>${overTime('byModel', bv.models, 'model')}${breakdownTable('byModel', bv.models, 'model')}`
        : nothing('No review in this range has a usage record, so there is nothing to break down.'))
      : nothing(noRuns)))

  // 3. Findings timeline per PR.
  const cell = (c: Cell | null) => {
    if (!c) return '<td class="none">not raised</td>'
    const text = [c.status, c.decision && c.dismissalKind ? `${c.decision} (${c.dismissalKind})` : c.decision].filter(Boolean).join(' · ')
    const title = c.reason ? ` title="${esc(c.reason)}"` : ''
    return `<td class="status st-${esc(c.decision ?? c.status).replace(/ /g, '-')}"${title}>${esc(text)}${c.reason ? `<span class="reason">${esc(c.reason)}</span>` : ''}</td>`
  }
  parts.push(section('timeline', 'Findings timeline per PR',
    `Each finding a review raised, one row per finding and one column per finished review of the PR, oldest first. A cell shows the finding's lifecycle status in that review (new, still there, resolved) and the reviewer's decision (filed, or dismissed and why: contradicted, decided, not-worth-it, or unknown when recorded before kinds) with its reason. A finding keeps its row across reviews through its lifecycle track.`,
    [
      ...(fv.untracked ? [`${plural(fv.untracked, 'review')} finished before ReviewKit recorded statuses: ${fv.untracked === 1 ? 'its' : 'their'} findings show "unknown" and cannot be linked across reviews, so each gets its own row.`] : []),
      ...(fv.markdownOnly ? [`${plural(fv.markdownOnly, 'review')} ${fv.markdownOnly === 1 ? 'is' : 'are'} kept only as Markdown, with no structured findings; ${fv.markdownOnly === 1 ? 'its column says' : 'their columns say'} "not recorded".`] : []),
    ],
    fv.prs.length ? fv.prs.map((pr) => `<h3>${esc(pr.title)}</h3>` + (pr.rows.length || pr.runs.some((r) => !r.recorded)
      ? `<div class="scroll"><table class="timeline"><caption>${esc(`Findings of ${pr.title} by review`)}</caption><thead><tr><th scope="col">Finding</th>` +
        pr.runs.map((run) => {
          const page = Object.hasOwn(reviewPages, `${run.repository} ${run.id}`) ? reviewPages[`${run.repository} ${run.id}`] : null
          return `<th scope="col">${page ? `<a href="${esc(page)}" title="This review's page">${esc(`run ${run.id}`)}</a>` : esc(`run ${run.id}`)}<span class="sub">${esc(`${run.head}${run.incremental ? ', incremental' : ''}${run.recorded ? '' : ', not recorded'}`)}</span></th>`
        }).join('') +
        `</tr></thead><tbody>${pr.rows.map((row) => `<tr><th scope="row">${esc(row.rule)}<span class="sub">${esc(`${row.category ? `${row.category} · ` : ''}${row.where}`)}</span></th>` +
          row.cells.map((c, i) => pr.runs[i].recorded ? cell(c) : '<td class="none">not recorded</td>').join('') + '</tr>').join('')}</tbody></table></div>`
      : nothing('No findings raised.'))).join('') : nothing(noRuns)))

  // 4. Rule hit and dismissal rates.
  const rateLabel = (r: { rate: number | null; dismissed: number; findings: number }) => r.rate === null ? '' : `${percent(r.rate)} (${r.dismissed} of ${r.findings})`
  const kindLabel = (r: RuleCounts) => {
    if (!r.byKind) return 'not recorded'
    const parts = Object.entries(r.byKind).filter(([, n]) => n).map(([kind, n]) => `${kind === 'unknown' ? 'untyped' : kind} ${n}`)
    return parts.length ? parts.join(', ') : ''
  }
  const counts = (r: RuleCounts) =>
    [r.name, r.findings, r.filed, r.dismissed, kindLabel(r), r.resolved, r.unknown, r.rate === null ? 'no tracked findings' : percent(r.rate)]
  parts.push(section('rules', 'Rule hit and dismissal rates',
    `Per rule: how many reviews raised it, and each PR finding counted once by its latest decision and lifecycle status. The dismissal rate is dismissed findings divided by tracked findings of that rule. Dismissals are split by kind: contradicted (the code handles it), decided (settled outside the code), not-worth-it, and untyped (recorded before kinds). These are inputs for judging a rule, not a quality score.`,
    [
      ...(rv.untracked ? [`${plural(rv.untracked, 'review')} finished before statuses existed. ${rv.untracked === 1 ? 'Its' : 'Their'} findings count as "unknown" and are left out of the rate. A rule with only unknown findings has no rate, not 0%.`] : []),
      ...(rv.runsWithoutFindings ? [`${plural(rv.runsWithoutFindings, 'review')} ${rv.runsWithoutFindings === 1 ? 'has' : 'have'} no structured findings (Markdown only) and ${rv.runsWithoutFindings === 1 ? 'is' : 'are'} left out of "raised in".`] : []),
      ...(rv.byModel.some((m) => m.name === 'unknown') ? ['Findings without recorded source models count under the model "unknown".'] : []),
    ],
    rv.byRule.length
      ? bars('Dismissal rate per rule', 'One bar per rule: dismissed findings as a share of tracked findings. Rules with no tracked findings are labelled instead of drawn.',
          ['dismissed'], rv.byRule.map((r) => ({ label: r.name, segments: r.rate === null ? null : [r.rate], value: rateLabel(r), missing: 'no tracked findings' })), 1, percent) +
        table(`Hits and outcomes per rule (over ${plural(rv.runsWithFindings, 'review')} with structured findings)`,
          ['Rule', 'Raised in reviews', 'PR findings', 'Filed', 'Dismissed', 'Dismissed by kind', 'Resolved', 'Unknown', 'Dismissal rate'],
          rv.byRule.map((r) => { const [name, ...rest] = counts(r); return [name, `${r.raisedIn} of ${rv.runsWithFindings}`, ...rest] }), [1, 2, 3, 4, 6, 7, 8]) +
        details('Table: outcomes per model', table('Outcomes per source model',
          ['Model', 'PR findings', 'Filed', 'Dismissed', 'Dismissed by kind', 'Resolved', 'Unknown', 'Dismissal rate'], rv.byModel.map(counts), [1, 2, 3, 5, 6, 7]))
      : nothing(header.runs ? 'No findings recorded in these reviews.' : noRuns)))

  // 5. Stage failures and skips.
  parts.push(section('stages', 'Stage failures and skips',
    `Each stage's final state in each finished review: done, left failed, skipped, or never started. A failed stage that was retried counts as its final state, so only failures left in place show here. Skips are listed with the reason recorded when the stage was skipped.`,
    [
      ...(sv.failures.some((f) => !f.reason) ? ['Some failures have no recorded reason.'] : []),
      ...(sv.skips.some((s) => !s.reason) ? ['Some skips have no recorded reason.'] : []),
    ],
    sv.rows.length
      ? bars('Final stage states across reviews', 'Stacked bars, one per stage, counting reviews where the stage ended done, failed, skipped, pending or running.',
          sv.states, sv.rows.map((row) => ({ label: row.stage, segments: row.counts, value: `${row.counts.reduce((a, b) => a + b, 0)}`, missing: '' })),
          Math.max(1, ...sv.rows.map((row) => row.counts.reduce((a, b) => a + b, 0))), String) +
        details('Table: stage states', table('Final stage states per stage', ['Stage', ...sv.states], sv.rows.map((row) => [row.stage, ...row.counts]), sv.states.map((_, i) => i + 1))) +
        `<h3>Failures</h3>${sv.failures.length ? table('Stages left failed', ['Review', 'Stage', 'Reason'], sv.failures.map((f) => [f.run, f.stage, f.reason ?? 'no reason recorded'])) : nothing('No stage was left failed.')}` +
        `<h3>Skips</h3>${sv.skips.length ? table('Skipped stages by reason', ['Stage', 'Reason', 'Reviews', 'Which'], sv.skips.map((s) => [s.stage, s.reason ?? 'no reason recorded', s.runs.length, s.runs.join(', ')]), [2]) : nothing('No stage was skipped.')}`
      : nothing(header.runs ? 'No stage records in these reviews.' : noRuns)))

  // 6. Accepted findings per 1k input tokens, by level and stage.
  const per1k = (r: number | null) => r === null ? 'no tokens' : r.toFixed(3)
  parts.push(section('yield', 'Accepted findings per 1k input tokens, by level and stage',
    `Per review level and stage: input tokens (uncached input, cache writes and cache reads), findings the stage raised for the first time, and what became of them. Accepted is filed or resolved by a later head, and not dismissed. A finding that more than one stage raised counts under each, and once in "all stages". Only reviews with both a usage record and finding statuses count. This is the measurement for deciding what each level keeps, not a quality score.`,
    yv ? [
      ...(yv.runs.noUsage ? [`${plural(yv.runs.noUsage, 'review')} without a usage record ${yv.runs.noUsage === 1 ? 'is' : 'are'} left out.`] : []),
      ...(yv.runs.noStatuses ? [`${plural(yv.runs.noStatuses, 'review')} that predate${yv.runs.noStatuses === 1 ? 's' : ''} finding statuses ${yv.runs.noStatuses === 1 ? 'is' : 'are'} left out.`] : []),
      ...(yv.levels.some((l) => l.stages.some((r) => r.stage === 'unattributed')) ? ['Findings whose review did not record a source stage count under "unattributed", which has no tokens.'] : []),
    ] : ['This document has no stage measurements.'],
    !header.runs ? nothing(noRuns)
      : yv && yv.levels.length ? yv.levels.map(({ level, total, stages }) => `<h3>Level: ${esc(level)}</h3>` +
        table(`Findings per input token by stage, ${level} reviews (over ${plural(total.runs, 'review')})`,
          ['Stage', 'Reviews', 'Input tokens', 'Findings', 'Accepted', 'Filed', 'Resolved', 'Dismissed', 'Open', 'Confirmed', 'Disputed', 'Accepted per 1k input'],
          [...stages, { stage: 'all stages', ...total }].map((r) => [r.stage, r.runs, r.inputTokens === null ? 'not measured' : tokens(r.inputTokens),
            r.findings, r.accepted, r.filed, r.resolved, r.dismissed, r.open, r.confirmed, r.disputed, per1k(r.acceptedPer1kInputTokens)]),
          [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])).join('')
        : nothing('No review in this range has both a usage record and finding statuses.')))

  // 7. Lite's share of routed reviews, and what it missed.
  const levelNames = ['lite', 'standard', 'deep', 'ultra'] as const
  const share = (n: number, total: number) => total ? `${n} (${percent(n / total)})` : String(n)
  const up = lv ? lv.escalations : null
  parts.push(section('lite', 'Lite: routed share and misses',
    'Reviews by level, routed automatically or overridden by a flag (counted apart). A Lite review is escalated when a full review at a deeper level of the same PR follows it, on its head or a head that only adds commits. A Blocker or Should fix that review raised on a line Lite\'s diff covered is a Lite miss.',
    lv ? (lv.runs.unrecorded ? [`${plural(lv.runs.unrecorded, 'review')} from before routing was recorded ${lv.runs.unrecorded === 1 ? 'is' : 'are'} left out.`] : [])
      : ['This document has no routing measurements.'],
    !header.runs ? nothing(noRuns)
      : lv && lv.runs.recorded && up ? table('Reviews by level, and Lite misses', ['How the level was chosen', 'Reviews', ...levelNames, 'Lite reviews suggesting deeper', 'Escalated', 'Escalated as suggested', 'Lite misses'], [
        ['Routed', lv.routed.total, ...levelNames.map((l) => share(lv.routed[l], lv.routed.total)), '', '', '', ''],
        ['Overridden', lv.overridden.total, ...levelNames.map((l) => share(lv.overridden[l], lv.overridden.total)), '', '', '', ''],
        ['Lite', lv.liteRuns.total, '', '', '', '', lv.liteRuns.suggested, up.total, up.suggested, up.misses],
      ], [1, 2, 3, 4, 5, 6, 7, 8, 9]) +
        (up.items.length ? table('Escalations: the deeper review\'s findings on lines Lite covered', ['Lite review', 'Deeper review', 'Level', 'Same head', 'Suggested by Lite', 'Blocker', 'Should fix', 'Test improvement', 'Follow-up', 'Misses'],
          up.items.map((e) => [`${e.repository} ${e.lite}`, e.run, e.level, e.sameHead ? 'yes' : 'no', e.suggested ? 'yes' : 'no',
            e.onCovered.Blocker, e.onCovered['Should fix'], e.onCovered['Test improvement'], e.onCovered['Follow-up'], e.misses]), [5, 6, 7, 8, 9]) : '')
        : nothing('No review in this range recorded how its level was chosen.')))

  return parts.join('\n')
}

// ---- the page ----

/**
 * JSON for a `<script type="application/json">` element. `<`, `>` and `&` are
 * escaped as \u003c and friends, so `</script>` or `<!--` in a quote cannot end
 * the element, and U+2028 and U+2029 cannot end a line.
 */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}

const STYLE = `
:root { color-scheme: light dark;
  --surface: #fcfcfb; --raised: #f4f3f0; --text: #0b0b0b; --muted: #52514e; --rule: #d9d8d3; --link: #1c5cab;
  --s0: #2a78d6; --s1: #eb6834; --s2: #1baf7a; --s3: #eda100; --s4: #e87ba4; --s5: #008300; --s6: #6250d6; --s7: #e34948; }
@media (prefers-color-scheme: dark) { :root {
  --surface: #1a1a19; --raised: #242423; --text: #f0efec; --muted: #c3c2b7; --rule: #3c3c39; --link: #86b6ef;
  --s0: #3987e5; --s1: #d95926; --s2: #199e70; --s3: #c98500; --s4: #d55181; --s5: #0ca30c; --s6: #9085e9; --s7: #e66767; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--surface); color: var(--text); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
header, main { max-width: 1040px; margin: 0 auto; padding: 0 20px; }
header { padding-top: 24px; }
h1 { font-size: 1.6rem; margin: 0 0 4px; }
h2 { font-size: 1.25rem; margin: 40px 0 8px; padding-top: 16px; border-top: 1px solid var(--rule); }
h3 { font-size: 1.05rem; margin: 24px 0 8px; }
a { color: var(--link); }
code { font: 0.9em ui-monospace, SFMono-Regular, Menlo, monospace; }
.counts, .gaps { color: var(--muted); max-width: 75ch; }
.gaps ul { margin: 4px 0 0; padding-left: 20px; }
.empty { font-style: italic; color: var(--muted); }
dl.about { display: grid; grid-template-columns: max-content 1fr; gap: 2px 16px; }
dl.about dt { color: var(--muted); }
dl.about dd { margin: 0; }
figure { margin: 8px 0 12px; }
svg { display: block; max-width: 100%; height: auto; font: 12px system-ui, sans-serif; }
svg .label, svg .value { fill: var(--text); }
svg .missing { fill: var(--muted); font-style: italic; }
svg .axis { stroke: var(--rule); }
.s0 { fill: var(--s0); background: var(--s0); } .s1 { fill: var(--s1); background: var(--s1); }
.s2 { fill: var(--s2); background: var(--s2); } .s3 { fill: var(--s3); background: var(--s3); }
.s4 { fill: var(--s4); background: var(--s4); } .s5 { fill: var(--s5); background: var(--s5); }
.s6 { fill: var(--s6); background: var(--s6); } .s7 { fill: var(--s7); background: var(--s7); }
.legend { list-style: none; display: flex; flex-wrap: wrap; gap: 4px 16px; padding: 0; margin: 4px 0 0; color: var(--muted); font-size: 13px; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 6px; vertical-align: baseline; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; margin: 8px 0 16px; font-size: 13px; }
caption { text-align: left; color: var(--muted); padding-bottom: 4px; }
th, td { border-bottom: 1px solid var(--rule); padding: 4px 10px; text-align: left; vertical-align: top; }
thead th { background: var(--raised); }
td.num { text-align: right; font-variant-numeric: tabular-nums; }
.sub { display: block; color: var(--muted); font-weight: normal; font-size: 12px; }
.reason { display: block; color: var(--muted); font-size: 12px; max-width: 32ch; }
td.none { color: var(--muted); font-style: italic; }
td.status { border-left: 4px solid var(--rule); }
td.st-new { border-left-color: var(--s0); } td.st-still-there { border-left-color: var(--s3); }
td.st-resolved { border-left-color: var(--s2); } td.st-filed { border-left-color: var(--s6); }
td.st-dismissed { border-left-color: var(--s1); }
details { margin: 4px 0 12px; }
summary { cursor: pointer; color: var(--link); }
@media (forced-colors: active) { .swatch { forced-color-adjust: none; } }
`

/** What every self-contained page carries: a title, a heading, its data and the script that draws it. */
export interface SelfContainedPage {
  /** The `<title>`, as text. */
  title: string
  /** ReviewKit's version, for the generator meta tag. */
  version: string
  /** Extra CSS after the shared style. */
  style?: string
  /** The `<header>` contents, as HTML. */
  header: string
  /** What the page says with JavaScript turned off, as HTML. */
  noscript: string
  /** Embedded as JSON in the `reviewkit-data` element. */
  data: unknown
  /** The inline script: reads `reviewkit-data` and fills `reviewkit-report`. */
  script: string
}

/** HTML-escaped text. */
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/**
 * One HTML file with no external references: the data embedded as JSON, inline
 * CSS and JavaScript, light and dark themes, and a Content-Security-Policy that
 * blocks every request. The analytics page and a review's page share it.
 */
export function selfContainedPage({ title, version, style = '', header, noscript, data, script }: SelfContainedPage): string {
  // The script must not be able to close its own element.
  if (/<\/script|<!--/i.test(script)) throw new Error('page script contains a closing script tag or comment opener')
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="color-scheme" content="light dark">
<meta name="generator" content="ReviewKit ${escapeHtml(version)}">
<title>${escapeHtml(title)}</title>
<style>${STYLE}${style}</style>
</head>
<body>
<header>${header}</header>
<main id="reviewkit-report"><noscript>${noscript}</noscript></main>
<script type="application/json" id="reviewkit-data">${scriptJson(data)}</script>
<script>${script}</script>
</body>
</html>
`
}

/**
 * The page for a stats export document: one HTML file, with no external references.
 * `reviewPages` maps `<repository> <run>` to a link to that run's review page, for the runs that have one.
 */
export function analyticsHtml(doc: StatsExport, { reviewPages = {} }: { reviewPages?: Record<string, string> } = {}): string {
  const scope = doc.filters.allRepos ? 'all repositories' : doc.repositories.join(', ')
  return selfContainedPage({
    title: `Review analytics: ${scope}`,
    version: doc.generatedBy.version,
    header: `<h1>Review analytics</h1><p>${escapeHtml(scope)}</p>`,
    noscript: '<p>This page draws its views with JavaScript, which is turned off. The data is in this file as JSON, in the element <code>reviewkit-data</code>; <code>reviewkit status --json</code> prints the same document.</p>',
    data: doc,
    script: `(function () {
  var data = JSON.parse(document.getElementById('reviewkit-data').textContent);
  var reviewPages = ${scriptJson(reviewPages)};
  var pageViews = (${pageViews.toString()});
  var renderViews = (${renderViews.toString()});
  document.getElementById('reviewkit-report').innerHTML = renderViews(pageViews(data), reviewPages);
})();`,
  })
}

// ---- writing and opening ----

/** A repository key as a file-name part. */
const fileName = (repository: string) => repository.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'repository'

/** Where the page goes by default: the per-user data folder, never a checkout. */
export function defaultReportPath(repository: string | null, env: NodeJS.ProcessEnv = process.env): string {
  return join(dataDir(env), 'reports', `analytics-${repository === null ? 'all-repos' : fileName(repository)}.html`)
}

/**
 * Where a run's review page goes by default (`reviewkit report <run> --html`): beside the analytics page, so it can link there.
 * A short hash of the repository key keeps keys that differ only in punctuation (`a/b`, `a-b`) apart.
 */
export function reviewPagePath(repository: string, run: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = createHash('sha256').update(repository).digest('hex').slice(0, 8)
  return join(dataDir(env), 'reports', `review-${fileName(repository)}-${key}-${fileName(run)}.html`)
}

/**
 * Links from the analytics page at `out` to the review pages that exist at
 * their default path, keyed `<repository> <run>` as renderViews reads them.
 */
export function reviewPageLinks(runs: { repository: string; id: string }[], out: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const links: Record<string, string> = {}
  for (const { repository, id } of runs) {
    const page = reviewPagePath(repository, id, env)
    if (existsSync(page)) links[`${repository} ${id}`] = relative(dirname(out), page).split(sep).map(encodeURIComponent).join('/')
  }
  return links
}

/** `path` with its deepest existing folder resolved through symlinks. */
function realTarget(path: string): string {
  let dir = dirname(path)
  const rest = [basename(path)]
  while (!existsSync(dir) && dirname(dir) !== dir) {
    rest.unshift(basename(dir))
    dir = dirname(dir)
  }
  return join(realpathSync(dir), ...rest)
}

/**
 * Why `path` may not be written: it lies inside the checkout at `root` and git
 * does not ignore it, so it would land in the reviewed repository's tree.
 * Undefined when it is outside, or ignored.
 */
export function trackedTreeProblem(path: string, root: string | undefined): string | undefined {
  if (!root) return undefined
  const target = realTarget(path)
  const inside = relative(realpathSync(root), target)
  if (inside.startsWith('..') || isAbsolute(inside)) return undefined
  const ignored = spawnSync('git', ['check-ignore', '--quiet', '--no-index', '--', inside], { cwd: root, stdio: 'ignore' })
  if (ignored.status === 0) return undefined
  return `${path} is inside this repository and git does not ignore it. Write the page outside the checkout (the default is the data folder), or to an ignored path`
}

export interface Opener { command: string; args: string[]; verbatim?: boolean }

/**
 * The platform's file opener: `open` on macOS, `start` on Windows, `xdg-open`
 * elsewhere when a display is available. REVIEWKIT_OPENER names another
 * program, for tests or an unusual desktop; set it empty for none.
 */
export function platformOpener(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Opener | undefined {
  if (env.REVIEWKIT_OPENER !== undefined) return env.REVIEWKIT_OPENER ? { command: env.REVIEWKIT_OPENER, args: [] } : undefined
  if (platform === 'darwin') return { command: 'open', args: [] }
  if (platform === 'win32') return { command: 'cmd', args: ['/c', 'start', '""'], verbatim: true }
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return undefined
  return { command: 'xdg-open', args: [] }
}

type Spawn = (command: string, args: string[], options: { stdio: 'ignore'; timeout: number; windowsVerbatimArguments?: boolean }) => Pick<SpawnSyncReturns<Buffer>, 'status' | 'error' | 'signal'>

/** Open `path` with the platform opener. Says why not when there is none, or it failed. */
export function openFile(path: string, { platform = process.platform, env = process.env, spawn = spawnSync as unknown as Spawn } = {}): { opened: true } | { opened: false; why: string } {
  const opener = platformOpener(platform, env)
  if (!opener) return { opened: false, why: env.REVIEWKIT_OPENER === '' ? 'REVIEWKIT_OPENER is empty' : 'no display to open a browser on' }
  const target = opener.verbatim ? `"${path}"` : path
  const result = spawn(opener.command, [...opener.args, target], { stdio: 'ignore', timeout: 15_000, ...(opener.verbatim ? { windowsVerbatimArguments: true } : {}) })
  if (result.error) return { opened: false, why: `${opener.command} could not run (${(result.error as NodeJS.ErrnoException).code ?? result.error.message})` }
  if (result.status !== 0) return { opened: false, why: `${opener.command} exited with ${result.status ?? result.signal}` }
  return { opened: true }
}

/**
 * Write a page to `out`, refusing a path in the checkout at `root` that git
 * doesn't ignore, and with `open` show it. Logs where it went, with `what`.
 */
export function writePage(out: string, html: string, { root, open = false, what, command, log, opener = openFile }: {
  root: string | undefined; open?: boolean; what: string; command: string; log: (line: string) => void; opener?: typeof openFile
}): void {
  const problem = trackedTreeProblem(out, root)
  if (problem) usageError(`${command}: ${problem}`)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, html)
  log(`Wrote ${out} (${what})`)
  if (!open) return
  const opened = opener(out)
  if (!opened.opened) log(`Could not open a browser: ${opened.why}. Open the file yourself: ${out}`)
}

export const tryRepoRoot = () => {
  try {
    return repoRoot()
  } catch {
    return undefined
  }
}

/** `reviewkit status --html`: write the page, and with --open show it. */
export function analyticsMain({ positionals, values }: Args, deps: { open?: typeof openFile; log?: (line: string) => void } = {}): void {
  const log = deps.log ?? ((line: string) => console.log(line))
  if (positionals.length) usageError(`reviewkit status: the analytics page takes no arguments, only flags\n${ANALYTICS_USAGE}`)
  if (values.out !== undefined && (typeof values.out !== 'string' || !values.out)) usageError(`reviewkit status: --out takes a file\n${ANALYTICS_USAGE}`)
  const filter: RunFilter = {}
  if (values.since !== undefined) {
    filter.since = parseSince(String(values.since))
    if (!filter.since) usageError(`reviewkit status: --since takes a date (2026-11-01) or an ISO time (2026-11-01T09:00Z)\n${ANALYTICS_USAGE}`)
  }
  if (values.pr !== undefined) {
    if (!/^[1-9]\d*$/.test(String(values.pr))) usageError(`reviewkit status: --pr takes a pull request number\n${ANALYTICS_USAGE}`)
    filter.pr = Number(values.pr)
  }
  const root = tryRepoRoot()
  if (!values['all-repos'] && !root) usageError(`reviewkit status: run it inside a repository, or pass --all-repos\n${ANALYTICS_USAGE}`)
  let db: Db
  if (values['all-repos']) db = openDb(dbPath())
  else {
    const opened = openRepoDb(root!)
    db = opened.db
    filter.repo = opened.repo
  }
  let doc: StatsExport
  try {
    doc = statsExport(db, filter)
  } finally {
    db.close()
  }
  const out = values.out ? resolve(String(values.out)) : defaultReportPath(values['all-repos'] ? null : doc.repositories[0])
  writePage(out, analyticsHtml(doc, { reviewPages: reviewPageLinks(doc.runs, out) }), {
    root, open: values.open === true, what: `${doc.runs.length} finished review${doc.runs.length === 1 ? '' : 's'}`,
    command: 'reviewkit status', log, opener: deps.open,
  })
}
