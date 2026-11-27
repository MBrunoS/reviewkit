/**
 * Which calls in the session logs (logs.ts) belong to a review, and to which
 * of its stages: the slices of each log that joined the review
 * (`reviewSlices`), their usage added up per stage and model (`summarize`),
 * and the review session a Codex guardian call served (`guardianOwner`).
 *
 * **Which calls belong to the review.** The latest `reviewkit run start N`
 * call that built a workspace (`reviewkit context N` in older logs) marks the
 * start: a `--since-last` run that found no new commits, a refused start and a
 * `--join` start nothing. A `--join` makes its session take part. Only conversations that took part count: the one that ran
 * it, and a later `/review-pr N --finish` (asked for, or running
 * `check-report N-<seq> --final`), each with its subagents (linked by the session
 * id they share). A conversation joins at that call or `--finish` prompt, and
 * each of its logs counts from the prompt that led to its first event after
 * that: the joining one, or a subagent's first touch of the PR (`.review/pr-N/`,
 * or a `reviewkit <command> N` or `N-<seq>` call). A log stops counting at the first prompt after the close-out's
 * `reviewkit cleanup --trim N-<seq>` (the reply that delivers the report still counts), or
 * at a `reviewkit run start M` for another PR.
 *
 * **Stages are approximate.** `reviewkit stage begin N-<seq> <stage>` calls
 * (`reviewkit stage N <stage>` in older logs), and `reviewkit work|submit N-<seq>`
 * calls whose output names the stage they began, delimit the stages.
 * Older logs fall back to skill reads and check-report/cleanup calls.
 * An explicit marker moves to its stage whatever came before (a Standard
 * review runs inline explain before plan, and a coordinator claims a subagent
 * stage before the inline one it works on next); the older fallbacks only
 * move forward. Work before the first marker is "setup" in the main session;
 * in other sessions it goes to the first stage they open.
 *
 * **The Codex guardian.** `codex exec` approves commands through a separate
 * auto-review session (`session_meta.source.subagent.other = "guardian"`).
 * Its usage counts as role `guardian`, under the stage of the review session
 * it served at the time (`guardianOwner`).
 */
import { STAGES as RUN_STAGES } from './runs'
import type { Run } from './run-records'
import { addTokens, noTokens, RUN_ID, RUN_STEM, STAGE_NAMES, type LogEvent, type LogStream, type Tokens } from './logs'

export const STAGES = ['setup', 'plan', 'explain', 'second-explain', 'nearby', 'audit', 'execute', 'lenses', 'report', 'handoff', 'finish', 'other'] as const
export type Stage = (typeof STAGES)[number]

export interface UsageRow {
  stage: Stage
  agent: LogStream['tool']
  /**
   * Calls that aren't the agent's own turns, counted apart: `guardian`, Codex's
   * command-approval session, under the stage it approved commands for, and
   * `advisor`, a Claude server tool's model call inside a reply (#86). Absent
   * for the agents' own calls.
   */
  role?: string
  model: string
  calls: number
  tokens: Tokens
}

export interface UsageSummary {
  /** The PR number, or the target key of a commit, range or uncommitted review. */
  pr: Stem
  start: string
  /** `guardian`: Codex guardian sessions that served the review, when any did. */
  sessions: { claude: number; codex: number; guardian?: number }
  rows: UsageRow[]
  total: { calls: number; tokens: Tokens }
}

const RANK: Record<Stage, number> = Object.fromEntries(STAGES.map((s, i) => [s, i])) as Record<Stage, number>

/**
 * What a target's run ids start with: the PR number, or the target key of a
 * commit, range or uncommitted review (`commit-0123456789ab`).
 */
export type Stem = number | string
export const stemOf = (run: Pick<Run, 'pr' | 'target'>): Stem => (run.pr > 0 ? run.pr : run.target)
const folderOf = (pr: Stem) => (typeof pr === 'number' ? `pr-${pr}` : pr)

// A command can quote its absolute path, including inside serialized tool arguments.
// The CLI, named (`reviewkit`, `…/bin/reviewkit"`) or through a variable bound
// to its path (`$cli`, `"${p}"`, as stage specs tell agents to bind it).
export const CLI = String.raw`(?:reviewkit|\$\{?[A-Za-z_]\w*\}?)(?:\\?["'])?`

/**
 * A stage's start: `reviewkit stage begin N-<seq> <stage>`, or `reviewkit stage N <stage>` in older logs,
 * or a `reviewkit work|submit N-<seq>` call whose output says which stage it claimed (`"began":"<stage>"`).
 */
function explicitStage(text: string, pr: Stem, result?: string): Stage | undefined {
  const begun = new RegExp(`${CLI}\\s+stage\\s+(?:begin\\s+${pr}-\\d+|${pr})\\s+(${STAGE_NAMES})(?=\\s|["'\`;&|)]|$)`).exec(text)?.[1] as Stage | undefined
  return begun ?? claimedStage(text, pr, result)?.stage
}

/**
 * The run and stage a `reviewkit work` or `submit` call claimed (of PR `pr`, or any), read from its output.
 * The output may arrive JSON-encoded inside the host's own envelope (a Codex
 * shell result that was cut short, or an older `{"output": …}` result), so the
 * quotes around `began` may be escaped.
 */
export function claimedStage(text: string, pr: Stem | undefined, result?: string): { run: string; stage: Stage } | undefined {
  return claimedStages(text, pr, result).at(-1)
}

/** Every stage a call's `work` or `submit` claimed, in order: a script may submit one stage and then claim another. */
export function claimedStages(text: string, pr: Stem | undefined, result?: string): { run: string; stage: Stage }[] {
  const call = new RegExp(`${CLI}\\s+(?:work|submit)\\s+(${pr ?? RUN_STEM}-\\d+)(?!\\d)`).exec(text)
  if (!call || !result) return []
  const began = new RegExp(`(?:\\\\*")began(?:\\\\*"):\\s*(?:\\\\*")(${STAGE_NAMES})(?:\\\\*")`, 'g')
  return [...result.matchAll(began)].map((m) => ({ run: call[1], stage: m[1] as Stage }))
}

/**
 * A stage's skill being read marks it begun. Report and finish have skills too,
 * but their markers are their own commands below, not the skill.
 */
const SKILL_MARKER = new RegExp(String.raw`skills\/review-(${RUN_STAGES.filter((s) => s !== 'report' && s !== 'finish').join('|')})\/SKILL\.md`)

/** Which stage a tool call moves the review to, if any. */
export function stageMarker(text: string, pr: Stem): Stage | null {
  const explicit = explicitStage(text, pr)
  if (explicit) return explicit
  const skill = text.match(SKILL_MARKER)
  if (skill) return skill[1] as Stage
  const n = `${pr}(?!\\d)`
  if (new RegExp(`\\.review/${folderOf(pr)}(?!\\d)/runs/\\d+/verification-input\\.json`).test(text)) return 'report'
  if (new RegExp(`check(?:-|\\s+)report\\s+${n}[^"\\n]*--final`).test(text)) return 'finish'
  if (new RegExp(`cleanup\\s+(?:--trim\\s+)?${n}`).test(text)) return 'finish'
  if (new RegExp(`check(?:-|\\s+)report\\s+${n}(?!\\s+--head)`).test(text)) return 'report'
  return null
}

/** What `reviewkit run start N --since-last` prints when there's nothing new: it built no workspace, so no review started. */
const NOTHING_NEW = /has no commits since the last completed review/
/** A start that built nothing: refused, because another session's run has this head, or a `--join` of that run. */
const NOT_STARTED = /reviewkit run refused:|joined run /
// A commit or range start names a revision, not its key: its printed run id tells which run it started.
const LOCAL_START = String.raw`${CLI}\s+run\s+start\b[^\n;&|]*?\s(--(?:commit|range|uncommitted))\b`
const contextCall = (pr: Stem) => typeof pr === 'string'
  ? new RegExp(LOCAL_START)
  : new RegExp(`${CLI}\\s+(?:context|run\\s+start)\\s+${pr}(?!\\d)|review/context\\.ts\\s+${pr}(?!\\d)`)
const otherContext = new RegExp(String.raw`${CLI}\s+(?:context|run\s+start)\s+(\d+)|${LOCAL_START}`)
/** `run start` with no target picks one itself: only its printed run id tells which. */
const ANY_START = new RegExp(String.raw`${CLI}\s+run\s+start\b`)
const startedIn = (e?: LogEvent) =>
  e?.kind === 'call' ? new RegExp(`→ run (${RUN_STEM})-\\d+, workspace`).exec(e.result ?? '')?.[1] : undefined
/** A start this review's target came from: named in the command, or picked by a bare `run start` and printed. */
const startsTarget = (contextOf: RegExp, pr: Stem, text: string, e?: LogEvent) =>
  contextOf.test(text) || (ANY_START.test(text) && !otherContext.test(text) && startedIn(e) === String(pr))
/** A Phase B session: asked for with `--finish`, or running the finish's final check. */
const finishOf = (pr: Stem) => ({
  // Claude Code logs a slash command as `<command-name>/review-pr</command-name>\n<command-args>7 --finish</command-args>`.
  prompt: new RegExp(`review(?:-pr)?\\b[\\s\\S]{0,60}?\\b${pr}(?!\\d)[^\\n]{0,40}?--finish`),
  call: new RegExp(`${CLI}\\s+check(?:-|\\s+)report\\s+${pr}(?!\\d)[^"\\n]*--final`),
})
const touches = (pr: Stem) =>
  new RegExp(`\\.review/${folderOf(pr)}(?!\\d)|${CLI}\\s+[a-z-]+(?:\\s+(?:begin|done|fail|skip|start|report|review|trace|--trim))?\\s+${pr}(?!\\d)`)

/** The part of one log that belongs to a review. */
export interface ReviewSlice {
  stream: LogStream
  events: LogEvent[]
  /** The log that launched the review, or one of its stage sessions. */
  main: boolean
  /** The stage a headless stage session was launched for (#91). */
  stage?: Stage
}

/**
 * A headless launch prompt's first line: the run, and for a stage session its
 * stage, and the run's creation time when the launcher named it. Older
 * launches name the run only.
 */
export function headlessLaunch(text: string): { run: string; stage?: Stage; created?: string } | undefined {
  const m = /^Run ReviewKit headless Phase A (?:stage ([a-z]+) )?for existing run ((\d+)-\d+) of PR #\3(?: \(created ([^)\s]+)\))?\./.exec(text)
  if (!m) return undefined
  const stage = STAGES.find((s) => s === m[1] && s !== 'setup' && s !== 'other')
  if (m[1] && !stage) return undefined
  return { run: m[2], ...(stage ? { stage } : {}), ...(m[4] ? { created: m[4] } : {}) }
}

/**
 * Find the logs that joined this review, and the part of each that belongs to
 * it. For a recorded run, identify its launch from the CLI result or headless
 * prompt. Older interactive runs use the latest start marker at or before
 * their creation time.
 */
export function reviewSlices(streams: LogStream[], pr: Stem, startedBy?: string, run?: Pick<Run, 'id' | 'mode' | 'config'>): { start: string; slices: ReviewSlice[] } | null {
  const contextOf = contextCall(pr)
  // Only a run that built the workspace starts a review.
  const builtNothing = (e?: LogEvent) => e?.kind === 'call' && NOTHING_NEW.test(e.result ?? '')
  const isContext = { test: (text: string, e?: LogEvent) => startsTarget(contextOf, pr, text, e) && !builtNothing(e) && !/--join\b/.test(text) && !(e?.kind === 'call' && NOT_STARTED.test(e.result ?? '')) }
  // A join or resume adds a session to an existing review.
  const joinsRun = (e: LogEvent) => e.kind === 'call' && contextOf.test(e.text) && /--join\b/.test(e.text) && !/reviewkit run refused:/.test(e.result ?? '')
  const touchesPr = touches(pr)
  const closesPr = new RegExp(`${CLI}\\s+cleanup\\s+(?:--trim\\s+)?${pr}(?!\\d)`)
  const headlessRun = (e: LogEvent) => (e.kind === 'prompt' ? headlessLaunch(e.text)?.run : undefined)
  const headless = run?.mode === 'headless'
  // A launch names its run's creation time (#91): another state database's run with the
  // same id in the same workspace, such as an earlier failed attempt, has its own.
  const launchesHeadless = (e: LogEvent) => {
    const launch = e.kind === 'prompt' ? headlessLaunch(e.text) : undefined
    return !!launch && launch.run === run?.id && (!launch.created || !startedBy || launch.created === startedBy)
  }
  const startsRun = (e: LogEvent) => {
    if (headless) return launchesHeadless(e)
    if (e.kind !== 'call' || !isContext.test(e.text, e) || (startedBy !== undefined && e.ts > startedBy)) return false
    if (!run) return true
    const loggedRun = new RegExp(`→ run (${RUN_ID}), workspace`).exec(e.result ?? '')?.[1]
    return loggedRun ? loggedRun === run.id : !run.config
  }
  let start = ''
  for (const s of streams)
    for (const e of s.events) {
      // A headless launch comes after its run record: an earlier one is
      // another attempt that reused the workspace with its own record.
      if (headless && startedBy !== undefined && e.ts < startedBy) continue
      if (startsRun(e) && (!start || (headless ? e.ts < start : e.ts > start))) start = e.ts
    }
  if (!start) return null

  // Attribute the launch, successful resumes, and finish sessions. Their subagents come along. Merely naming the PR, like a
  // later `reviewkit usage N`, doesn't make a session part of the review.
  // Each one joins at that event: what it did earlier, like a cost lookup
  // before a `--finish` in the same chat, isn't part of the review.
  const isFinish = finishOf(pr)
  const finishRun = new RegExp(`${CLI}\\s+stage\\s+begin\\s+(${pr}-\\d+)\\s+finish\\b|${CLI}\\s+check(?:-|\\s+)report\\s+(${pr}-\\d+)(?!\\d)[^"\\n]*--final`)
  const resumeRun = new RegExp(`${CLI}\\s+run\\s+resume\\s+(${pr}-\\d+)(?!\\d)`)
  const isLaunch = (event: LogEvent) => headless ? launchesHeadless(event) : event.ts === start && startsRun(event)
  let newerStart: string | undefined
  if (run) {
    for (const { events } of streams) {
      for (const e of events) {
        if (e.ts > (startedBy ?? start) && (newerStart === undefined || e.ts < newerStart) &&
            e.kind === 'call' && isContext.test(e.text, e)) newerStart = e.ts
      }
    }
  }
  const joinsLegacy = (e: LogEvent) =>
    e.kind === 'prompt' ? isFinish.prompt.test(e.text) : e.kind === 'call' && (joinsRun(e) || isFinish.call.test(e.text))
  const joinsRecordedRun = (record: NonNullable<typeof run>, e: LogEvent, allowLegacy: boolean) => {
    if (e.kind === 'call') {
      if (joinsRun(e)) return !!e.result?.includes(`joined run ${record.id},`)
      const resumed = resumeRun.exec(e.text)
      if (resumed) return resumed[1] === record.id && !!e.result?.includes(`run ${record.id}: resumed`)
      const explicit = finishRun.exec(e.text)
      if (explicit) return (explicit[1] ?? explicit[2]) === record.id && !e.result?.includes('reviewkit stage refused:')
      const claimed = claimedStage(e.text, pr, e.result)
      if (claimed?.stage === 'finish') return claimed.run === record.id
    }
    return allowLegacy && (!newerStart || e.ts < newerStart) && joinsLegacy(e)
  }
  // Match legacy PR-only finish markers within their turn so a prompt cannot
  // also join an older run when the same turn names a different exact run ID.
  const anchors = new Set<LogEvent>()
  for (const { events } of streams) {
    const hasHeadlessLaunch = events.some((event) => headlessRun(event) !== undefined)
    let turn: LogEvent[] = []
    const addAnchors = () => {
      const allowLegacy = !run || (!hasHeadlessLaunch && !turn.some((event) => event.kind === 'call' &&
        (isContext.test(event.text, event) || finishRun.test(event.text) || claimedStage(event.text, pr, event.result)?.stage === 'finish' || resumeRun.test(event.text))))
      for (const event of turn) {
        if (event.ts < start) continue
        if (isLaunch(event) ||
            (run ? joinsRecordedRun(run, event, allowLegacy) : joinsLegacy(event))) anchors.add(event)
      }
    }
    for (const event of events) {
      if (event.kind === 'prompt') {
        addAnchors()
        turn = []
      }
      turn.push(event)
    }
    addAnchors()
  }
  const joined = new Map<string, string>()
  for (const s of streams) {
    const e = s.events.find((event) => anchors.has(event))
    const was = joined.get(s.session)
    if (e && (was === undefined || e.ts < was)) joined.set(s.session, e.ts)
  }

  const slices: ReviewSlice[] = []
  for (const s of streams) {
    const since = joined.get(s.session)
    if (since === undefined) continue
    // From the event that joined it, or (a subagent) its first touch of the PR after that.
    const anchor = s.events.findIndex((e) => e.ts >= since && (anchors.has(e) || (e.kind === 'call' && touchesPr.test(e.text))))
    if (anchor < 0) continue
    let from = 0
    for (let i = anchor; i >= 0; i--) {
      if (s.events[i].kind === 'prompt') {
        from = i
        break
      }
    }
    let to = s.events.length
    // The close-out trims the workspace and then replies with the report: stop at the next prompt.
    const closed = s.events.findIndex((e, i) => i >= anchor && e.kind === 'call' && closesPr.test(e.text))
    if (closed >= 0) {
      const next = s.events.findIndex((e, i) => i > closed && e.kind === 'prompt')
      if (next >= 0) to = next
    }
    // A review of another PR, or a newer run of this PR, in the same session ends this one, from the prompt that asked for it.
    const other = s.events.findIndex((e, i) => {
      if (i <= anchor || i >= to) return false
      const launched = headlessRun(e)
      if (launched && run && launched !== run.id) return true
      if (e.kind !== 'call' || NOTHING_NEW.test(e.result ?? '')) return false
      const m = e.text.match(otherContext)
      if (m === null && !(ANY_START.test(e.text) && startedIn(e))) return false
      // Another target's review, or a newer run of this one (only possible when measuring an older run).
      const started = startedIn(e) ?? m?.[1] ?? m?.[2]
      return started !== String(pr) || (isContext.test(e.text, e) && e.ts > start)
    })
    if (other >= 0) {
      to = other
      for (let i = other; i > anchor; i--) {
        if (s.events[i].kind === 'prompt') {
          to = i
          break
        }
      }
    }
    const launch = s.events.find(isLaunch)
    const stage = launch?.kind === 'prompt' ? headlessLaunch(launch.text)?.stage : undefined
    slices.push({ stream: s, events: s.events.slice(from, to), main: launch !== undefined, ...(stage ? { stage } : {}) })
  }
  return { start, slices }
}

/** Add up the logs that joined this review (`reviewSlices`), per stage and model. */
export function summarize(streams: LogStream[], pr: Stem, startedBy?: string, run?: Pick<Run, 'id' | 'mode' | 'config'>): UsageSummary | null {
  return attribute(streams, pr, startedBy, run)?.summary ?? null
}

/** `summarize`, and the streams it took the review's usage from: the review's own, and the guardian sessions that served it. */
export function attribute(streams: LogStream[], pr: Stem, startedBy?: string, run?: Pick<Run, 'id' | 'mode' | 'config'>): { summary: UsageSummary; streams: Set<LogStream> } | null {
  const guardians = streams.filter((s) => s.guardian)
  const review = reviewSlices(streams.filter((s) => !s.guardian), pr, startedBy, run)
  if (!review) return null
  const used = new Set(review.slices.map(({ stream }) => stream))
  const { start } = review
  const rows = new Map<string, UsageRow>()
  const sessions: UsageSummary['sessions'] = { claude: 0, codex: 0 }
  const count = (agent: LogStream['tool'], stage: Stage, e: Extract<LogEvent, { kind: 'usage' }>, role = e.role) => {
    const key = `${agent}\u0000${role ?? ''}\u0000${stage}\u0000${e.model}`
    let r = rows.get(key)
    if (!r) rows.set(key, (r = { stage, agent, ...(role ? { role } : {}), model: e.model, calls: 0, tokens: noTokens() }))
    r.calls++
    addTokens(r.tokens, e.tokens)
  }
  /** Each slice's stage over time, for the guardian: [time, stage] from each move. */
  const timelines = new Map<ReviewSlice, [string, Stage][]>()

  for (const slice of review.slices) {
    const { stream: s, events, main } = slice
    // A stage session is its stage from its prompt on; the one session of a whole review starts in setup.
    const first: Stage | null = slice.stage ?? (main ? 'setup' : null)
    const timeline: [string, Stage][] = first && events.length ? [[events[0].ts, first]] : []
    timelines.set(slice, timeline)
    let stage = first as Stage | null // widened: `move` changes it
    let rank = stage === null ? -1 : RANK[stage]
    const before: Extract<LogEvent, { kind: 'usage' }>[] = []
    let used = false
    // Runs that only mark nearby or report predate explicit stage tracking.
    const explicitTracking = events.some((event) => {
      if (event.kind !== 'call') return false
      const marker = explicitStage(event.text, pr, event.result)
      return marker !== undefined && marker !== 'nearby' && marker !== 'report'
    })
    const move = (event: Extract<LogEvent, { kind: 'call' }>) => {
      const explicit = explicitStage(event.text, pr, event.result)
      if (explicit && event.result?.includes('reviewkit stage refused:')) return
      const next = explicitTracking ? explicit : stageMarker(event.text, pr)
      // An explicit begin or claim is the stage from then on, in any order: inline
      // explain runs before plan at Standard, and a coordinator claims a subagent
      // stage before the inline one it works on next. Inline nearby may follow audit
      // or execute. Older logs' markers only move forward.
      const lateNearby = explicit === 'nearby' && rank < RANK.report
      if (next && (RANK[next] > rank || lateNearby || (explicitTracking && next !== stage))) {
        if (stage === null) before.splice(0).forEach((u) => count(s.tool, next, u))
        stage = next
        rank = Math.max(rank, RANK[next])
        timeline.push([event.ts, next])
      }
    }
    // A reply that opens a stage's instructions is that stage's work: apply its
    // calls before counting it (a streamed reply logs its usage before its calls).
    const callsOf = new Map<string, Extract<LogEvent, { kind: 'call' }>[]>()
    for (const e of events) if (e.kind === 'call' && e.msg) callsOf.set(e.msg, [...(callsOf.get(e.msg) ?? []), e])
    const applied = new Set<LogEvent>()
    for (const e of events) {
      if (e.kind === 'call') {
        if (!applied.has(e)) move(e)
      } else if (e.kind === 'prompt') {
        if (stage === 'handoff') { // the reviewer is back from the checklist
          stage = 'finish'
          rank = RANK.finish
          timeline.push([e.ts, 'finish'])
        }
      } else {
        for (const c of (e.msg && callsOf.get(e.msg)) || []) {
          if (applied.has(c)) continue
          applied.add(c)
          move(c)
        }
        used = true
        if (stage === null) before.push(e)
        else count(s.tool, stage, e)
      }
    }
    before.forEach((u) => count(s.tool, 'other', u))
    if (used) sessions[s.tool]++
  }

  // The guardian's calls, each under the stage of the review session it served then.
  for (const g of guardians) {
    let served = false
    for (const e of g.events) {
      if (e.kind !== 'usage') continue
      const owner = guardianOwner(g, e.ts, review.slices)
      if (!owner) continue
      const timeline = timelines.get(owner) ?? []
      const at = lastOf(timeline, ([ts]) => ts <= e.ts) ?? timeline[0]
      count('codex', at?.[1] ?? 'other', e, 'guardian')
      served = true
    }
    if (served) {
      sessions.guardian = (sessions.guardian ?? 0) + 1
      used.add(g)
    }
  }

  const list = [...rows.values()].sort((a, b) => RANK[a.stage] - RANK[b.stage] || (a.role ?? '').localeCompare(b.role ?? '') ||
    a.model.localeCompare(b.model) || a.agent.localeCompare(b.agent))
  const total = { calls: 0, tokens: noTokens() }
  for (const r of list) {
    total.calls += r.calls
    addTokens(total.tokens, r.tokens)
  }
  return { summary: { pr, start, sessions, rows: list, total }, streams: used }
}

function lastOf<T>(list: T[], keep: (item: T) => boolean): T | undefined {
  for (let i = list.length - 1; i >= 0; i--) if (keep(list[i])) return list[i]
  return undefined
}

/** How long after a review log's last event a guardian call may still be its approval. */
const GUARDIAN_GRACE_MS = 2 * 60 * 1000

/**
 * The review session a guardian call at `ts` served, if any. A guardian that
 * names a parent thread serves only that conversation. Otherwise it serves a
 * Codex review log in the same working directory whose part of the review
 * spans `ts` (up to a short grace after its last event, since an approval
 * comes before the command's output): the one whose latest event before `ts`
 * is newest, which is the one waiting on that approval.
 */
export function guardianOwner(guardian: LogStream, ts: string, slices: ReviewSlice[]): ReviewSlice | undefined {
  const at = Date.parse(ts)
  const parent = guardian.guardian?.parent
  let best: { slice: ReviewSlice; last: string } | undefined
  for (const slice of slices) {
    const { stream, events } = slice
    if (stream.tool !== 'codex' || !events.length) continue
    if (parent ? stream.thread !== parent && stream.session !== parent
      : guardian.cwd && stream.cwd && guardian.cwd !== stream.cwd) continue
    const first = events[0].ts
    const end = Date.parse(events.at(-1)!.ts)
    if (ts < first || !(at <= end + GUARDIAN_GRACE_MS)) continue
    const last = lastOf(events, (e) => e.ts <= ts)?.ts ?? first
    if (!best || last > best.last || (last === best.last && slice.main && !best.slice.main)) best = { slice, last }
  }
  return best?.slice
}
