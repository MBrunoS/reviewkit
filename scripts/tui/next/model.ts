/**
 * What the new TUI (the walkthrough, the walkthrough design) decides from
 * the review data, with no Ink in it: the steps of a review, the inbox's cards
 * and each card's next step, and the findings in the order you should look at
 * them. The screens only draw what this says.
 */
import {
  findingFate, handoff, layoutOf, SECTIONS, verdictOf, waitsForYou, mergedTitle, type MergedLike, type Review, type Tone,
} from '../model'
import type { OpenedTarget, RunSummary, TargetSummary } from '../source'
import type { RunProgress } from '../progress'

export const STEP_NAMES = ['Understand', 'Read', 'Findings', 'Test', 'Send'] as const
export type StepName = (typeof STEP_NAMES)[number]

/** One entry of the stepper: where it is, and the count it carries ("2/5"). */
export interface StepState {
  name: StepName
  /** ✓ visited and done, ● the step open, ○ not yet. */
  mark: '✓' | '●' | '○'
  count?: string
}

/** The finding as the queue and the lists name it: its track, which stays the same when a newer run raises it again. */
export const keyOf = (finding: MergedLike): string => finding.track

/** Why a finding is dismissed (`finding dismiss --kind`): the key that picks it, what it means, and what to say about it. */
export const DISMISS_KINDS = [
  { key: 'c', kind: 'contradicted', means: 'the code handles it', short: 'handled', ask: 'Where the code handles it, as path:line', required: true },
  { key: 'd', kind: 'decided', means: 'decided elsewhere', short: 'decided', ask: 'Where it was decided: a link or a note', required: true },
  { key: 'n', kind: 'not-worth-it', means: 'not worth acting on', short: 'skip', ask: 'Why (optional)', required: false },
] as const

/** A finding's results of its merged state: what the list's mark says. */
export const fateMark = (finding: MergedLike): string => {
  const fate = findingFate(finding)
  if (fate === 'dismissed') return '◌'
  if (finding.decision?.status === 'filed') return '◆'
  return ''
}

/** Whether a manual check still waits for a person's result. */
const unchecked = (review: Review | undefined): number =>
  (review?.manualChecks ?? []).filter((check) => !check.result || check.result.status === 'pending').length

/**
 * A target's findings as you walk them: the ones still in play (open or
 * decided), the highest risk first, in the report's own order (Blockers, Should
 * fix, Also noted) within it. Resolved ones are left out: a newer run no
 * longer raises them. A finding whose review.json couldn't be read has no
 * category and goes last.
 */
export function walkOrder(target: Pick<OpenedTarget, 'findings'>): MergedLike[] {
  const live = target.findings.filter((finding) => findingFate(finding) !== 'resolved')
  const rank = (finding: MergedLike) => {
    const category = finding.detail?.category
    const at = SECTIONS.findIndex((section) => (section.categories as readonly string[]).includes(category ?? ''))
    return at < 0 ? SECTIONS.length : at
  }
  const risk = (finding: MergedLike) => ['H', 'M', 'L'].indexOf(finding.detail?.risk ?? 'L')
  return live
    .map((finding, index) => ({ finding, index }))
    .sort((a, b) => rank(a.finding) - rank(b.finding) || risk(a.finding) - risk(b.finding) || a.index - b.index)
    .map(({ finding }) => finding)
}

/** The group a finding sits in, for the picker and the list. */
export const sectionOf = (finding: MergedLike): string =>
  SECTIONS.find((section) => (section.categories as readonly string[]).includes(finding.detail?.category ?? ''))?.name ?? 'Other'

/** Findings whose title, rule, path or text contain every word of `text`, case ignored. */
export function matching(findings: MergedLike[], text: string): MergedLike[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return findings
  return findings.filter((finding) => {
    const hay = [mergedTitle(finding), finding.rule, finding.detail?.category, finding.detail && 'path' in finding.detail ? finding.detail.path : '', finding.detail?.what, finding.detail?.reason]
      .filter(Boolean).join(' ').toLowerCase()
    return words.every((word) => hay.includes(word))
  })
}

/**
 * The stepper of a review. Test is there only when the review has cases or
 * manual checks to do, Read only when it has a reading guide; Understand,
 * Findings and Send always. `visited` are the steps you have been on this
 * session: they get a tick.
 */
export function stepsOf(target: OpenedTarget, current: StepName, visited: ReadonlySet<StepName>): StepState[] {
  const review = target.latest?.review
  const names = STEP_NAMES.filter((name) => {
    if (name === 'Read') return Boolean(review?.readingGuide?.length)
    if (name === 'Test') return Boolean(review?.testing?.cases.length || review?.manualChecks?.length)
    if (name === 'Findings') return target.codeReview
    return true
  })
  const live = walkOrder(target)
  const decided = live.filter((finding) => findingFate(finding) === 'dismissed' || finding.decision?.status === 'filed').length
  return names.map((name): StepState => {
    const count = name === 'Findings' ? `${decided}/${live.length}`
      : name === 'Test' ? `${(review?.manualChecks?.length ?? 0) - unchecked(review)}/${review?.manualChecks?.length ?? 0}`
        : undefined
    return { name, mark: name === current ? '●' : visited.has(name) ? '✓' : '○', ...(count && !(name === 'Test' && count.endsWith('/0')) ? { count } : {}) }
  })
}

/** Next step in a review's stepper, wrapping neither way. */
export function stepBy(steps: StepState[], current: StepName, by: 1 | -1): StepName {
  const at = steps.findIndex((step) => step.name === current)
  return steps[Math.min(steps.length - 1, Math.max(0, at + by))]?.name ?? current
}

/** An inbox card: one review, what is left of it, and the one thing to do next. */
export interface Card {
  pr: number
  subject: string
  /** The PR's title, when a review has been read. */
  title?: string
  group: 'needs' | 'running' | 'done'
  /** Request changes / Nothing blocks …, with its tone, when a review was read. */
  verdict?: { text: string; tone: Tone }
  /** The review's overall risk (H, M, L), for a code review. */
  risk?: string
  qa: boolean
  /** The line under the title: where to start, and what is there. */
  headline: string
  /** The primary button: a verb and where it goes. */
  next: { label: string; step: StepName }
  /** The secondary button, when there are findings to look through. */
  browse?: string
  /** A run still going that the primary button watches (its running screen), when that is where the next step is. */
  run?: string
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** A run's stage line while it goes: "Audit · stage 3 of 8" (the stage running, else the next one ready). */
export function stageLine(progress: Pick<RunProgress, 'stages' | 'activity' | 'waitingReason'> | undefined): string {
  if (!progress?.stages.length) return 'starting'
  const total = progress.stages.length
  const at = progress.stages.findIndex((stage) => stage.state === 'running')
  const index = at >= 0 ? at : progress.stages.findIndex((stage) => stage.state === 'pending')
  if (index < 0) return 'finishing'
  const name = progress.stages[index].stage
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} · stage ${index + 1} of ${total}`
}

/** What one target's card says. `opened` is its review (undefined when it has no finished run to read); `running` is its run still going. */
export function cardOf(summary: TargetSummary, opened: OpenedTarget | undefined, running: RunSummary | undefined, progress?: RunProgress, closed?: string): Card {
  const card = cardWithoutClosing(summary, opened, running, progress)
  // Finished without posting at the latest run: what is left is not waiting for you. A newer run opens it again.
  if (closed && card.group === 'needs' && !running && closed === opened?.latest?.run.id) {
    const open = card.headline
    return { ...card, group: 'done', headline: `Finished without posting · ${open}`, next: { label: 'Open', step: 'Understand' } }
  }
  return card
}

function cardWithoutClosing(summary: TargetSummary, opened: OpenedTarget | undefined, running: RunSummary | undefined, progress?: RunProgress): Card {
  const review = opened?.latest?.review
  const qa = review ? !opened!.codeReview || layoutOf(review) === 'cases' : summary.runs[0]?.label === 'QA'
  const verdict = review ? verdictOf(review) : undefined
  const base = {
    pr: summary.pr,
    subject: summary.subject,
    ...(review?.title ? { title: review.title } : {}),
    qa,
    ...(verdict && !qa ? { verdict: { ...verdict, text: verdict.text.split(' · ')[0] } } : {}),
    ...(review && !qa ? { risk: review.verdict.risk } : {}),
  }
  const live = opened ? walkOrder(opened) : []
  const browse = live.length ? `Browse ${plural(live.length, 'finding')}` : undefined
  const waiting = running ? waitsForYou(running) : undefined

  if (running && !waiting) {
    return { ...base, group: 'running', headline: stageLine(progress), next: { label: 'Watch', step: 'Understand' }, run: running.id, ...(browse ? { browse: `Last run: ${plural(live.length, 'finding')}` } : {}) }
  }
  if (running?.state === 'interrupted') {
    return { ...base, group: 'needs', headline: 'Interrupted before it finished', next: { label: 'Open', step: 'Understand' }, run: running.id, ...(browse ? { browse } : {}) }
  }
  if (waiting) {
    return { ...base, group: 'needs', headline: `Waiting for you: ${waiting}`, next: { label: 'Open', step: 'Understand' }, run: running!.id, ...(browse ? { browse } : {}) }
  }
  const open = live.filter((finding) => findingFate(finding) === 'open')
  const checks = unchecked(review)
  if (open.length) {
    const first = open[0]
    const section = sectionOf(first)
    const tally = SECTIONS.map((one) => ({ name: one.name, n: open.filter((finding) => sectionOf(finding) === one.name).length })).filter((one) => one.n)
      .map((one) => (one.name === 'Blockers' ? plural(one.n, 'blocker') : `${one.n} ${one.name === 'Should fix' ? 'should fix' : 'noted'}`)).join(' · ')
    const start = section === 'Blockers' ? 'Start with the blocker' : section === 'Should fix' ? 'Start with a should-fix' : 'Only notes are left'
    return { ...base, group: 'needs', headline: `${start} · ${tally}`, next: { label: `Decide ${plural(open.length, 'finding')}`, step: 'Findings' }, ...(browse ? { browse } : {}) }
  }
  if (checks) {
    const cases = review ? handoff(review).cases : []
    const worked = cases.filter((item) => item.outcome === 'worked').length
    const head = cases.length ? `${worked} of ${cases.length} cases worked · ` : ''
    return { ...base, group: 'needs', headline: `${head}${plural(checks, 'check')} ${checks === 1 ? 'is' : 'are'} yours`, next: { label: `Record ${plural(checks, 'check')}`, step: 'Test' }, ...(browse ? { browse } : {}) }
  }
  const failed = (review?.manualChecks ?? []).filter((check) => check.result?.status === 'fail').length
  if (failed) {
    return { ...base, group: 'needs', headline: `${plural(failed, 'manual check')} failed`, next: { label: `See the failed ${failed === 1 ? 'check' : 'checks'}`, step: 'Test' }, ...(browse ? { browse } : {}) }
  }
  const counts = summary.findings
  const parts = counts ? [counts.dismissed && `${counts.dismissed} dismissed`, counts.resolved && `${counts.resolved} resolved`].filter(Boolean) : []
  const headline = review ? parts.join(' · ') || 'Nothing left to decide' : 'No report yet'
  return { ...base, group: 'done', headline, next: { label: 'Open', step: 'Understand' }, ...(browse ? { browse } : {}) }
}

/** The cards in the inbox's order: those that need you first, then the ones running, then done; each by when last active. */
export function sortCards(cards: { card: Card; lastActive: string }[]): Card[] {
  const order = { needs: 0, running: 1, done: 2 } as const
  return [...cards].sort((a, b) => order[a.card.group] - order[b.card.group] || b.lastActive.localeCompare(a.lastActive)).map(({ card }) => card)
}

/** "2 reviews need you · 1 is running", or what there is instead. */
export function inboxTitle(cards: Card[]): string {
  const needs = cards.filter((card) => card.group === 'needs').length
  const running = cards.filter((card) => card.group === 'running').length
  const parts = [
    needs ? `${plural(needs, 'review')} ${needs === 1 ? 'needs' : 'need'} you` : cards.length ? 'Nothing needs you' : 'No reviews yet',
    ...(running ? [`${running} ${running === 1 ? 'is' : 'are'} running`] : []),
  ]
  return parts.join(' · ')
}

