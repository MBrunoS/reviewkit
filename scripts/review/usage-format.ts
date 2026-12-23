/**
 * A review's usage in words: the footer line, the table `status --verbose`
 * prints, and the estimate `run start` made against what the run used.
 */
import { describeTarget } from './target'
import { compareToUsual, levelName, sizeNote, TOKEN_NOTE, type InputEstimate, type ReviewLevel, type UsageSample } from './depth'
import type { ReviewEstimate } from './estimate'
import { formatAmount } from './rates'
import { addTokens, inputOf, noTokens, type Tokens } from './logs'
import { STAGES, type Stage, type UsageSummary } from './attribution'

export function formatTokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`
  return String(n)
}

const pct = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : '0%')

/** Input per stage, all models together, largest first. */
function byStage(s: UsageSummary): [Stage, number][] {
  const m = new Map<Stage, number>()
  for (const r of s.rows) m.set(r.stage, (m.get(r.stage) ?? 0) + inputOf(r.tokens))
  return [...m.entries()].sort((a, b) => b[1] - a[1])
}

/** What a review is compared with: its own level and diff size, and past reviews in this checkout. */
export interface Comparison {
  level: ReviewLevel
  diffBytes: number
  history: UsageSample[]
  /** What `run start` estimated: the stored record, or the older total-only estimate from meta.json. */
  estimate?: InputEstimate | ReviewEstimate
}

/** How the review compares, and what made it big: the words the footer and the table lead with. */
export function explainUsage(s: UsageSummary, c?: Comparison): string[] {
  const all = inputOf(s.total.tokens)
  if (!c) return [`~${formatTokens(all)} tokens read`]
  if (c.estimate) {
    const { inputTokens, samples } = c.estimate
    const basis = samples === 0 ? 'provisional, no prior reviews' : samples === 1 ? 'provisional, 1 prior review' : `${samples} prior reviews`
    return [`~${formatTokens(all)} tokens read vs ~${formatTokens(inputTokens)} estimated (${basis})`]
  }
  const usual = compareToUsual(all, c.level, c.history)
  const level = levelName(c.level)
  const size = sizeNote(c.diffBytes, c.history)
  return [
    usual ? `${usual.text} (~${formatTokens(all)} tokens read)` : `first ${level} review measured here, so it sets the baseline (~${formatTokens(all)} tokens read)`,
    ...(size ? [`${size}, so it took more tokens`] : []),
  ]
}

/** One line for the report's footer: how it compares, why, and where the tokens went. */
export function formatLine(s: UsageSummary, c?: Comparison): string {
  const all = inputOf(s.total.tokens)
  const stages = byStage(s)
    .slice(0, 3)
    .map(([stage, n]) => `${stage} ${pct(n, all)}`)
    .join(', ')
  const { calls, tokens } = s.total
  return `Usage: ${[...explainUsage(s, c), `heaviest: ${stages}`, `${calls} calls, ${formatTokens(tokens.input)} uncached input, ${pct(tokens.cacheRead, all)} cache reads, ${formatTokens(tokens.output)} output`].join(' · ')}. ${TOKEN_NOTE}`
}

export function formatTable(s: UsageSummary, c?: Comparison): string {
  const head = ['stage', 'agent', 'model', 'calls', 'input', 'uncached', 'cache write', 'cache read', 'output']
  const row = (stage: string, agent: string, model: string, calls: number, t: Tokens) => [
    stage,
    agent,
    model,
    String(calls),
    formatTokens(inputOf(t)),
    formatTokens(t.input),
    formatTokens(t.cacheWrite),
    formatTokens(t.cacheRead),
    formatTokens(t.output),
  ]
  const body = s.rows.map((r) => row(r.stage, r.role ? `${r.agent} ${r.role}` : r.agent, r.model, r.calls, r.tokens))
  const total = row('total', '', '', s.total.calls, s.total.tokens)
  const all = [head, ...body, total]
  const width = head.map((_, i) => Math.max(...all.map((r) => r[i].length)))
  const fmt = (r: string[]) => r.map((c, i) => (i >= 3 ? c.padStart(width[i]) : c.padEnd(width[i]))).join('  ').trimEnd()
  const guardians = s.sessions.guardian ?? 0
  const who = [s.sessions.claude && `${s.sessions.claude} Claude Code`, s.sessions.codex && `${s.sessions.codex} Codex`,
    guardians && `${guardians} Codex guardian`].filter(Boolean).join(', ')
  const ofRole = (role: string) => s.rows.filter((r) => r.role === role)
    .reduce((t, r) => { addTokens(t.tokens, r.tokens); t.calls += r.calls; return t }, { calls: 0, tokens: noTokens() })
  const share = (label: string, role: string) => {
    const used = ofRole(role)
    return used.calls ? [`${label}: ${used.calls} calls, ${formatTokens(inputOf(used.tokens))} input, ` +
      `${formatTokens(used.tokens.output)} output, ${pct(inputOf(used.tokens), inputOf(s.total.tokens))} of input; included in the total.`] : []
  }
  return [
    `${typeof s.pr === 'number' ? `PR #${s.pr}` : describeTarget(s.pr)} review since ${s.start} (${who} session log${s.sessions.claude + s.sessions.codex + guardians === 1 ? '' : 's'})`,
    '',
    fmt(head),
    ...body.map(fmt),
    fmt(total),
    '',
    `${explainUsage(s, c).join('; ')}.`.replace(/^./, (x) => x.toUpperCase()),
    ...share('Codex guardian (command approvals)', 'guardian'),
    ...share('Claude advisor (server tool)', 'advisor'),
    ...(c?.estimate && 'schema' in c.estimate ? estimateAgainstActual(c.estimate, s) : []),
    `input = everything the model read, cached re-reads included. ${TOKEN_NOTE} Stages are approximate: explicit markers indicate stage transitions in new reviews.`,
  ].join('\n')
}

const versus = (estimated: number, actual: number) => `~${formatTokens(estimated)} estimated, ${formatTokens(actual)} used`

/** The estimate `run start` stored, against what the run used: total, token categories, stages and the money estimate. */
export function estimateAgainstActual(estimate: ReviewEstimate, s: UsageSummary): string[] {
  const actual = inputOf(s.total.tokens)
  const basis = estimate.basis === 'stages' ? `from per-stage history, fewest samples ${estimate.samples}`
    : estimate.basis === 'fallback' ? `whole-review fallback: no history for ${estimate.missingStages.join(', ')}`
    : 'whole-review model: no per-stage history'
  const ratio = estimate.inputTokens ? ` (${(actual / estimate.inputTokens).toPrecision(2)}× the estimate)` : ''
  const lines = [`Estimate at run start (${basis}): input ${versus(estimate.inputTokens, actual)}${ratio}`]
  const t = s.total.tokens
  if (estimate.tokens) {
    const e = estimate.tokens
    lines.push(`  uncached ${versus(e.input, t.input)}; cache writes ${versus(e.cacheWrite, t.cacheWrite)}; ` +
      `cache reads ${versus(e.cacheRead, t.cacheRead)}; output ${versus(e.output, t.output)}`)
  }
  const used = new Map<Stage, number>()
  for (const row of s.rows) used.set(row.stage, (used.get(row.stage) ?? 0) + inputOf(row.tokens))
  const stages = [...new Set([...estimate.stages.map(({ stage }) => stage), ...used.keys()])]
    .sort((a, b) => STAGES.indexOf(a) - STAGES.indexOf(b))
  lines.push(`  By stage: ${stages.map((stage) => {
    const planned = estimate.stages.find((row) => row.stage === stage)
    const spent = formatTokens(used.get(stage) ?? 0)
    return !planned ? `${stage} not estimated, ${spent} used`
      : planned.tokens ? `${stage} ${versus(inputOf(planned.tokens), used.get(stage) ?? 0)}` : `${stage} no history, ${spent} used`
  }).join('; ')}`)
  if (estimate.cost) {
    const { amount, currency, source, asOf, unavailable } = estimate.cost
    lines.push(amount === null ? `  API-equivalent estimate at run start: unavailable (${unavailable}).`
      : `  API-equivalent estimate at run start: ~${formatAmount(amount)} ${currency} at rates from ${source} (${asOf}). Not a subscription charge.`)
  }
  return lines
}
