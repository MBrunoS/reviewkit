/**
 * Where a run's wall time goes, beyond its stages' last attempt (#152): spans
 * of `{ name, startedAt, endedAt }` in `run_timings`, one `Date.now()` pair
 * each. Nothing here times an agent's thinking beyond its stage spans.
 *
 *   setup             `run start`, from its arguments to activation
 *   setup/<step>      its steps: args (the arguments, the inferred target,
 *                     the database), target (resolved), housekeeping, fetch (a
 *                     PR's head), baseline, diff, routing and estimate
 *                     (planReview), context (what the PR says, the Lite run
 *                     it escalates) and workspace (written and installed)
 *   stage             one stage attempt, with its stage, attempt id and
 *                     outcome; a retry adds a span instead of replacing one
 *   script/<step>     script work: render and checks in `submit`, for its
 *                     stage attempt; usage, reading the host logs at the
 *                     budget checkpoint (between stages: no stage) and at
 *                     closeout (stage finish)
 *   revert-check      the revert check, holding its lock; steps install, head
 *                     and reverted (its passes)
 *   mutation          Ultra's mutation check, inside the revert check
 *   prepare           `prepare`; step install
 *   session           a headless stage session, launch to exit; step launch
 *                     is the launcher's own part, up to the agent's spawn
 *
 * A step is a span named `<parent>/<step>`, and belongs to the parent span of
 * that name running when it started; a step that ran in parts is summed. Run
 * start runs before the run row exists, so its spans wait in a SpanBuffer and are written with the run's
 * activation (run-lifecycle.ts startRun): a start that fails writes none.
 * Recording never refuses or fails the work it times.
 */
import type { Db } from './db'

export interface Span {
  name: string
  /** The stage the span belongs to: a stage attempt's, a script step's, a session's stages (comma-separated). */
  stage?: string | null
  /** The stage attempt id, for stage and script spans. */
  attempt?: string | null
  startedAt: string
  /** Null while it runs, or when its process died before it ended. */
  endedAt: string | null
  /** How it ended: done, failed or skipped for a stage; failed for script work or a check that threw. */
  outcome?: string | null
}

const iso = (ms: number) => new Date(ms).toISOString()

/** Spans held in memory until the run they belong to has a key: run start's setup. */
export class SpanBuffer {
  readonly spans: Span[] = []
  private current?: { name: string; start: number }
  /**
   * When `setup` began: `run start`'s argument parsing, or the call that
   * started the review. With `first`, that step runs from then until the next.
   */
  constructor(readonly startedAt = Date.now(), first?: string) {
    if (first !== undefined) this.current = { name: first, start: startedAt }
  }

  /**
   * End the step running, if any, and begin `setup/<name>`: for code that runs
   * its steps one after another. Without a name, only end it. A step that
   * throws is never ended: the start fails, and the buffer with it.
   */
  step(name?: string): void {
    const at = Date.now()
    if (this.current) this.spans.push({ name: `setup/${this.current.name}`, startedAt: iso(this.current.start), endedAt: iso(at) })
    this.current = name === undefined ? undefined : { name, start: at }
  }

  /** Every buffered span, and `setup` itself, ending now. */
  close(at = Date.now()): Span[] {
    this.step()
    return [{ name: 'setup', startedAt: iso(this.startedAt), endedAt: iso(at) }, ...this.spans]
  }
}

/** Spans a process keeps until it can write them: the revert check writes its own as it exits. */
export class SpanLog {
  readonly spans: Span[] = []

  /** Time `fn` as `name`, with outcome `failed` when it throws (and rethrow). */
  time<T>(name: string, fn: () => T): T {
    const start = Date.now()
    let outcome: string | null = 'failed'
    try {
      const result = fn()
      outcome = null
      return result
    } finally {
      this.spans.push({ name, startedAt: iso(start), endedAt: iso(Date.now()), outcome })
    }
  }
}

/** Write spans for run `key`. Never throws: timing is not a reason to refuse anything. */
export function recordSpans(db: Db, key: number, spans: Span[]): void {
  try {
    const insert = db.prepare('INSERT INTO run_timings (run, name, stage, attempt, started_at, ended_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?)')
    for (const span of spans) insert.run(key, span.name, span.stage ?? null, span.attempt ?? null, span.startedAt, span.endedAt, span.outcome ?? null)
  } catch {
    // The work is done regardless: its time stays unknown.
  }
}

/**
 * Time `fn` for run `key` and write the span when it ends, with outcome
 * `failed` when it throws (and rethrow). For work in a process that has the
 * database open: script work, the revert check, prepare.
 */
export function timed<T>(db: Db, key: number, name: string, fn: () => T, { stage, attempt }: Pick<Span, 'stage' | 'attempt'> = {}): T {
  const start = Date.now()
  let outcome: string | null = 'failed'
  try {
    const result = fn()
    outcome = null
    return result
  } finally {
    recordSpans(db, key, [{ name, stage, attempt, startedAt: iso(start), endedAt: iso(Date.now()), outcome }])
  }
}

/** A stage attempt begins: called by stageStep's begin, under its write lock. */
export function beginAttempt(db: Db, key: number, stage: string, attempt: string, at: string): void {
  // A begin that replaces an attempt still open (adoption aside, none should be) closes it first.
  endAttempts(db, key, stage, at, 'replaced')
  recordSpans(db, key, [{ name: 'stage', stage, attempt, startedAt: at, endedAt: null }])
}

/** End `stage`'s open attempt, or every open attempt of the run without a stage (interruptStages). */
export function endAttempts(db: Db, key: number, stage: string | undefined, at: string, outcome: string): void {
  try {
    db.prepare(`UPDATE run_timings SET ended_at = ?, outcome = ? WHERE run = ? AND name = 'stage' AND ended_at IS NULL${stage === undefined ? '' : ' AND stage = ?'}`)
      .run(at, outcome, key, ...(stage === undefined ? [] : [stage]))
  } catch {
    // As recordSpans: never refuses the step.
  }
}

/** An adopted stage keeps its open attempt span, under the attempt id that took it over. */
export function adoptAttempt(db: Db, key: number, stage: string, attempt: string): void {
  try {
    db.prepare("UPDATE run_timings SET attempt = ? WHERE run = ? AND name = 'stage' AND stage = ? AND ended_at IS NULL").run(attempt, key, stage)
  } catch {
    // As recordSpans: never refuses the step.
  }
}

interface SpanRow { name: string; stage: string | null; attempt: string | null; started_at: string; ended_at: string | null; outcome: string | null }

/** A run's spans, oldest first. */
export function spansOf(db: Db, key: number): Span[] {
  const rows = db.prepare('SELECT name, stage, attempt, started_at, ended_at, outcome FROM run_timings WHERE run = ? ORDER BY started_at, id').all(key) as unknown as SpanRow[]
  return rows.map((row) => ({ name: row.name, stage: row.stage, attempt: row.attempt, startedAt: row.started_at, endedAt: row.ended_at, outcome: row.outcome }))
}

export interface TimedSpan {
  /** For a step, its name under the parent (`target`, not `setup/target`). */
  name: string
  stage: string | null
  attempt: string | null
  /** For a step that ran in parts (run start's estimate), the first part's start and the last part's end. */
  startedAt: string
  endedAt: string | null
  /** Null while it runs or when its end wasn't recorded. For a step in parts, the parts' time summed, not endedAt − startedAt. */
  elapsedMs: number | null
  outcome: string | null
}

export interface SpanGroup extends TimedSpan {
  steps: TimedSpan[]
}

export interface SessionTiming extends SpanGroup {
  /**
   * From the session's launch to its first stage attempt's begin: the agent's
   * start-up and its first `work`. A session that names no stages (a whole
   * Phase A in one session) counts the first attempt of any stage from its launch.
   */
  firstWorkMs: number | null
}

/** A run's timings as `status --json` and the stats export show them. */
export interface RunTimings {
  /** `setup`'s elapsed time; null when run start recorded none (runs before #152). */
  setupMs: number | null
  /** Every script span's time summed; null when none was recorded. */
  scriptMs: number | null
  setup: SpanGroup | null
  /** Each revert check this run ran (a `--rerun` adds one), with its passes as steps. */
  revertCheck: SpanGroup[]
  mutation: TimedSpan[]
  prepare: SpanGroup[]
  /** Every stage attempt, retries and failures included, oldest first. */
  attempts: TimedSpan[]
  /** Script work in work and submit, by stage and attempt; `name` is the step (render, checks, usage). */
  scripts: TimedSpan[]
  /** Headless stage sessions: `stage` lists the stages each ran. */
  sessions: SessionTiming[]
}

const elapsed = (start: string, end: string | null): number | null => {
  const from = Date.parse(start)
  const to = end === null ? NaN : Date.parse(end)
  return Number.isFinite(from) && Number.isFinite(to) && to >= from ? to - from : null
}

const timedSpan = (span: Span, name = span.name): TimedSpan => ({
  name, stage: span.stage ?? null, attempt: span.attempt ?? null, startedAt: span.startedAt, endedAt: span.endedAt,
  elapsedMs: elapsed(span.startedAt, span.endedAt), outcome: span.outcome ?? null,
})

/** Known times summed; null when none is known, never zero. */
export const sumKnown = (values: (number | null | undefined)[]): number | null => {
  const known = values.filter((v): v is number => v !== null && v !== undefined)
  return known.length ? known.reduce((a, b) => a + b, 0) : null
}

/** The run's spans grouped: setup with its steps, the checks, each stage attempt, script work and sessions. Null when none were recorded. */
export function runTimings(spans: Span[]): RunTimings | null {
  if (!spans.length) return null
  const parents = (name: string): SpanGroup[] => spans.filter((s) => s.name === name).map((s) => ({ ...timedSpan(s), steps: [] }))
  const groups = { setup: parents('setup'), 'revert-check': parents('revert-check'), prepare: parents('prepare'), session: parents('session') }
  for (const span of spans) {
    const slash = span.name.indexOf('/')
    const parent = slash < 0 ? undefined : span.name.slice(0, slash)
    if (!parent || !(parent in groups)) continue
    // The parent of that name running when the step started: the latest one begun by then.
    const start = Date.parse(span.startedAt)
    const owner = groups[parent as keyof typeof groups].filter((g) => Date.parse(g.startedAt) <= start).at(-1)
    if (!owner) continue
    const step = timedSpan(span, span.name.slice(slash + 1))
    // A step that ran in parts (run start's estimate) is one step: its parts' time summed, from the first's start to the last's end.
    const same = owner.steps.find((s) => s.name === step.name)
    if (!same) owner.steps.push(step)
    else Object.assign(same, { endedAt: step.endedAt, elapsedMs: sumKnown([same.elapsedMs, step.elapsedMs]) })
  }
  const attempts = spans.filter((s) => s.name === 'stage').map((s) => timedSpan(s))
  const scripts = spans.filter((s) => s.name.startsWith('script/')).map((s) => timedSpan(s, s.name.slice('script/'.length)))
  const sessions = groups.session.map((session): SessionTiming => {
    const stages = (session.stage ?? '').split(',').filter(Boolean)
    const first = attempts.find((a) => a.stage !== null && (!stages.length || stages.includes(a.stage)) && Date.parse(a.startedAt) >= Date.parse(session.startedAt))
    return { ...session, firstWorkMs: first ? elapsed(session.startedAt, first.startedAt) : null }
  })
  const setup = groups.setup.at(-1) ?? null
  return {
    setupMs: setup?.elapsedMs ?? null,
    scriptMs: sumKnown(scripts.map((s) => s.elapsedMs)),
    setup,
    revertCheck: groups['revert-check'],
    mutation: spans.filter((s) => s.name === 'mutation').map((s) => timedSpan(s)),
    prepare: groups.prepare,
    attempts,
    scripts,
    sessions,
  }
}

/** A run's timings, read from the database. */
export const timingsOf = (db: Db, key: number): RunTimings | null => runTimings(spansOf(db, key))

/** 12ms, 4.2s, 2m 05s: rounded to whole seconds before minutes are split off, so never "1m 60s". */
export function seconds(ms: number | null): string {
  if (ms === null) return '?'
  if (ms < 1000) return `${ms}ms`
  // Below this, one decimal can't round up to 60.0s.
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`
  const whole = Math.round(ms / 1000)
  return `${Math.floor(whole / 60)}m ${String(whole % 60).padStart(2, '0')}s`
}

/**
 * One line for `reviewkit status <run>`: setup and its steps, the revert
 * check, script work, and the stages that took more than one attempt.
 * Undefined when nothing was recorded.
 */
export function timingLine(timings: RunTimings | null): string | undefined {
  if (!timings) return undefined
  const parts: string[] = []
  const { setup } = timings
  if (setup) parts.push(`setup ${seconds(setup.elapsedMs)}${setup.steps.length ? ` (${setup.steps.map((s) => `${s.name} ${seconds(s.elapsedMs)}`).join(', ')})` : ''}`)
  for (const check of timings.revertCheck) parts.push(`revert check ${seconds(check.elapsedMs)}${check.outcome ? ` ${check.outcome}` : ''}`)
  for (const mutation of timings.mutation) parts.push(`mutation ${seconds(mutation.elapsedMs)}`)
  for (const prepare of timings.prepare) parts.push(`prepare ${seconds(prepare.elapsedMs)}`)
  if (timings.scriptMs !== null) parts.push(`script work ${seconds(timings.scriptMs)}`)
  const counts = new Map<string, number>()
  for (const { stage } of timings.attempts) if (stage) counts.set(stage, (counts.get(stage) ?? 0) + 1)
  const retried = [...counts].filter(([, n]) => n > 1)
  if (retried.length) parts.push(`attempts: ${retried.map(([stage, n]) => `${stage} ${n}`).join(', ')}`)
  return parts.length ? parts.join(' · ') : undefined
}
