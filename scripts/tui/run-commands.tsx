/**
 * What a review screen can do to a run (#154): cancel it or finish it, with
 * `reviewkit run cancel|finish`, run it with `reviewkit run drive` (#161), and get
 * its app ready to test by hand with `reviewkit run handoff`, commands a person types, run in a child process (source.act, source.drive)
 * so the screen never waits and the CLI's own refusals apply; each asks
 * first. One hook, so the review's tabs and history offer the same keys,
 * palette entries and confirmation.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Text, type Key } from 'ink'
import { copiedMessage, type Copied } from './clipboard'
import { cancelRefusal, type BudgetAnswer, type BudgetWait, type HandoffStatus, type ReviewSource, type RunCommand, type RunSummary } from './source'
import { HandoffPanel, handoffCopy, handoffHint, handoffMaxTop, phaseOf, type HandoffView } from './components/HandoffPanel'
import { formatTokens } from '../review/usage-format'
import { ACCENT, MUTED, TONE } from './theme'
import type { Command } from './components/Palette'
import { planCrowded } from './plan-load'
import { PR_CODE_SHORT } from '../review/revert-job'
import { useShell, type Toast } from './components/Shell'

/**
 * The run commands a screen offers, by the CLI command each runs. Only
 * commands a person types (`audience: 'user'` in cli.ts) may appear; a test
 * checks it.
 */
export const RUN_ACTIONS = [
  { key: 'x', command: 'run cancel', does: 'cancel the run, keeping its work (asks first)' },
  { key: 'F', command: 'run finish', does: 'finish a delivered run that needs nothing more from you (asks first)' },
  { key: 'R', command: 'run drive', does: 'run it with your own Claude Code or Codex: one nothing runs yet, an interrupted one, one that waits for its estimate, which this confirms, or one stopped at its budget, which this answers (asks first)' },
  { key: 'H', command: 'run handoff', does: 'prepare to test: get the app running with test data for a delivered review, and write how to reach each check at the end of its checklist (asks first). A panel shows it being prepared, then how to reach it, or why it failed; H opens it again, and stops the app from there (asks first)' },
] as const

/** Why `run handoff` has nothing to do for this run, from what the summary says. */
export function handoffRefusalOf(run: Pick<RunSummary, 'id' | 'state' | 'deliveredAt' | 'handoff'>): string | undefined {
  if (run.handoff === 'preparing') return `the app for run ${run.id} is being prepared`
  return run.state === 'finished' || (run.state === 'active' && run.deliveredAt) ? undefined : `run ${run.id} has no delivered report yet: the app is prepared for a delivered review`
}

/** Why `run drive` has nothing to do for this run, as the source read it (RunSummary.drive, driveBlocked), or undefined when R can run it. */
export function driveRefusal(run: Pick<RunSummary, 'id' | 'state' | 'drive' | 'driveBlocked'>): string | undefined {
  if (run.drive) return undefined
  return run.driveBlocked ?? `run ${run.id} is ${run.state}: there is nothing to run`
}

/** The question R asks, by what it does. A budget checkpoint asks its own (budgetAsk). */
const DRIVE_ASK: Record<Exclude<NonNullable<RunSummary['drive']>, 'budget'>, (id: string) => string> = {
  start: (id) => `Run ${id} with your agent? It goes on if you quit.`,
  resume: (id) => `Run ${id} again with your agent, from where it stopped?`,
  confirm: (id) => `Confirm run ${id}'s estimate and run it with your agent?`,
}

/**
 * The budget R's `c` raises to: what the run used plus another budget like
 * the one it spent, rounded up to a thousand tokens. Another amount is
 * `reviewkit budget <run> --continue <tokens>` in a terminal.
 */
export function raisedBudget({ tokens, used }: Pick<BudgetWait, 'tokens' | 'used'>): number {
  return Math.ceil((Math.max(used ?? 0, tokens) + tokens) / 1000) * 1000
}

/**
 * R's question at a budget checkpoint, short enough for the status bar: what
 * was spent and the two answers. The stages left are in the checkpoint box.
 */
export function budgetAsk(budget: BudgetWait | undefined): string {
  if (!budget) return 'Budget spent. f skip optional work'
  const spent = budget.used === null ? formatTokens(budget.tokens) : `~${formatTokens(budget.used)} of ${formatTokens(budget.tokens)}`
  return `Budget spent: ${spent}. c raise to ${formatTokens(raisedBudget(budget))} · f skip optional work`
}

export interface RunCommands {
  /** The palette's entries for the run, each with its reason when it can't run. */
  commands: Command[]
  /** Takes a key first: the y/n of a confirmation, or x and F. True when it took it. */
  handle: (input: string, key: Key) => boolean
  /** The confirmation, for the status bar, while one is asked. */
  prompt?: ReactNode
  /** A confirmation, or the hand-off panel, has the keys. */
  asking: boolean
  /** The status bar's chip while the hand-off panel is open, without a confirmation. */
  mode?: string
  /** The hand-off panel (H), drawn in place of the screen's body, at its size; undefined while it is closed. */
  panel?: (width: number, height: number) => ReactNode
}

/** How often the open hand-off panel reads its status again. */
export const HANDOFF_POLL_MS = 1000

export function useRunCommands({ source, run, setToast, copy, onChanged, stamp }: {
  source: ReviewSource
  /** The run the commands act on; none, and there are no commands. */
  run?: RunSummary
  setToast: (toast: Toast | undefined) => void
  copy: (text: string, name: string) => Copied
  /** After a command changed the run: reload what the screen shows. */
  onChanged: () => void
  /** What the screen read last (a new object on each reload): finish's refusal is read again when it changes, as another process may have answered it. */
  stamp?: unknown
}): RunCommands {
  const [asking, setAsking] = useState<{
    id: string; command: RunCommand | 'drive' | 'handoff'; drive?: RunSummary['drive']; budget?: BudgetWait; crowded?: string
    /** After a yes to running it: the question before its PR code runs here for the first time (#185), and the budget answer given. */
    consent?: string; answer?: BudgetAnswer
    /** For H on an app that is up: the question is whether to stop it. */
    stop?: boolean
  }>()
  const [busy, setBusy] = useState(false)
  /**
   * The hand-off panel: the run it shows, from where its lines show, and, for
   * one the TUI started, when (`since`) and why the start failed (`error`).
   */
  const [panel, setPanel] = useState<{ id: string; top: number; since?: number; error?: string }>()
  const [now, setNow] = useState(() => Date.now())
  /** What the panel's own keys say (a copy, H while it is prepared), in the status bar in place of its keys until the next key: the panel's hint covers the screen's toast. */
  const [said, setSaid] = useState<Toast>()
  useEffect(() => {
    if (!panel) return
    const timer = setInterval(() => setNow(Date.now()), HANDOFF_POLL_MS)
    return () => clearInterval(timer)
  }, [panel?.id])

  /** Where run `id`'s hand-off stands, as the source reads it now (with its logs, for the open panel), else as the run's summary last said. */
  const statusOf = (id: string, logs = false): HandoffStatus => {
    try {
      const read = source.handoffStatus?.(id, { logs })
      if (read) return read
    } catch { /* Read as the summary says. */ }
    return { state: run?.id === id && run.handoff ? run.handoff : 'none', log: [] }
  }
  const view: HandoffView | undefined = panel ? (() => {
    const status = statusOf(panel.id, true)
    return { id: panel.id, status, phase: phaseOf(status, { ...(panel.since !== undefined ? { since: panel.since } : {}), ...(panel.error ? { error: panel.error } : {}) }), ...(panel.error ? { error: panel.error } : {}) }
  })() : undefined
  // `now` changing is what reads the status again: it is in the render above, not a dependency.
  void now
  // When a preparation ends while the panel shows it, the screen reads the run again: its Hand-off tab, its H.
  const phase = useRef<string | undefined>(undefined)
  useEffect(() => {
    const was = phase.current
    phase.current = view?.phase
    if ((was === 'preparing' || was === 'starting') && (view?.phase === 'ready' || view?.phase === 'failed')) onChanged()
  }, [view?.phase])
  const size = useRef({ width: 80, height: 20 })

  const finishWhy = (): string | undefined => {
    if (!run) return 'no run'
    try {
      return source.finishRefusal(run.id)
    } catch (error) {
      return (error as Error).message
    }
  }
  // Reading why finish would refuse reads the database and the workspace: once per run and state, again when the palette
  // opens, and after each reload, which another process's change (a check recorded in a shell) may have caused.
  const { active } = useShell()
  const finishReason = useMemo(finishWhy, [run?.id, run?.state, active, stamp])
  const driveWhy = (): string | undefined => (!run ? 'no run' : !source.drive ? 'nothing can run a review from here' : driveRefusal(run))
  /** The hand-off's state now: the panel and H go by it, not by the summary, which is read again only on a reload. */
  // Read once a render, without the logs: the open panel's, when it shows this run.
  const live: HandoffStatus['state'] = !run || !source.handoff ? 'none' : view?.id === run.id ? view.status.state : statusOf(run.id).state
  const liveHandoff = (): HandoffStatus['state'] => live
  const handoffWhy = (): string | undefined => {
    if (!run) return 'no run'
    if (!source.handoff) return 'nothing can prepare an app from here'
    const live = liveHandoff()
    return handoffRefusalOf({ ...run, ...(live === 'preparing' || live === 'ready' ? { handoff: live } : { handoff: undefined }) })
  }
  /** H outside the panel: a preparation going, an app up, or one that failed opens the panel on it; otherwise H asks to prepare one. */
  const handoffKey = () => {
    if (!run) return
    if (source.handoff && liveHandoff() !== 'none') return setPanel({ id: run.id, top: 0 })
    ask('handoff')
  }
  const why = (command: RunCommand | 'drive' | 'handoff'): string | undefined => (!run ? 'no run' : command === 'cancel' ? cancelRefusal(run) : command === 'drive' ? driveWhy() : command === 'handoff' ? handoffWhy() : finishReason)

  const ask = (command: RunCommand | 'drive' | 'handoff') => {
    if (!run) return
    if (busy) return setToast({ text: 'still running the last command' })
    // Checked again on the key, not only when the palette was drawn: the run may have moved on.
    const refused = command === 'cancel' ? cancelRefusal(run) : command === 'drive' ? driveWhy() : command === 'handoff' ? handoffWhy() : finishWhy()
    if (refused) return setToast({ text: `can't ${command === 'drive' ? 'run it' : command === 'handoff' ? 'prepare it' : command}: ${refused}`, tone: 'warn' })
    // At the plan path's limit on the run's host (#161), the question says so: R asks anyway, so it asks once.
    const crowded = command === 'drive' && run.host ? planCrowded(source.planLoad?.(run.host), run.host)?.short : undefined
    setAsking({ id: run.id, command, ...(command === 'handoff' && liveHandoff() === 'ready' ? { stop: true } : {}), ...(command === 'drive' ? { drive: run.drive, ...(run.budget ? { budget: run.budget } : {}) } : {}), ...(crowded ? { crowded } : {}) })
  }
  /** `run drive` detached: it goes on if the TUI quits, and the run's progress shows it. A budget checkpoint's answer is recorded first. */
  const driveIt = (id: string, kind: RunSummary['drive'], budget?: BudgetAnswer) => {
    if (!source.drive) return
    setBusy(true)
    setToast({ text: budget ? `recording the budget answer for run ${id}, then running it…` : `starting run ${id} with your agent…` })
    source.drive(id, kind === 'confirm' ? { confirm: true } : budget ? { budget } : {})
      .then((how) => { setToast({ text: how === 'done' ? `run ${id} ran to its report` : `run ${id} is running: it goes on if you quit`, tone: 'good' }); onChanged() })
      .catch((error: unknown) => { setToast({ text: `run drive stopped: ${(error as Error).message}`, tone: 'bad' }); onChanged() })
      .finally(() => setBusy(false))
  }
  /** Run it, unless this repository still has to allow its PR code: then ask that first (#185). */
  const driveOrAsk = (id: string, kind: RunSummary['drive'], budget?: BudgetAnswer) => {
    let consent: string | undefined
    try {
      consent = source.prCodeQuestion?.(id)
    } catch {
      consent = undefined // The run's own drive then records why it ran no PR code.
    }
    if (consent) return setAsking({ id, command: 'drive', drive: kind, consent, ...(budget ? { answer: budget } : {}) })
    driveIt(id, kind, budget)
  }
  /** `run handoff` detached: the app is prepared in the background and stays up until the review is finished. */
  const prepareIt = (id: string) => {
    if (!source.handoff) return
    setBusy(true)
    // The panel shows it from here: starting, then preparing, then ready or failed.
    setPanel({ id, top: 0, since: Date.now() })
    setToast({ text: `preparing the app for run ${id}…` })
    source.handoff(id)
      .then((how) => { setToast({ text: how === 'done' ? `run ${id}: the app is ready; see Hand-off` : `preparing the app for run ${id}: it goes on if you quit; Hand-off shows how to reach it when it is ready`, tone: 'good' }); onChanged() })
      .catch((error: unknown) => {
        const why = (error as Error).message
        setPanel((open) => (open?.id === id ? { ...open, error: why } : open))
        setToast({ text: `can't prepare it: ${why}`, tone: 'bad' })
        onChanged()
      })
      .finally(() => setBusy(false))
  }
  /** `run handoff --stop`: stop the app H prepared. */
  const stopIt = (id: string) => {
    if (!source.handoff) return
    setBusy(true)
    source.handoff(id, { stop: true })
      .then(() => {
        setPanel((open) => (open?.id === id ? { id, top: 0 } : open))
        setToast({ text: `run ${id}: the app is stopped`, tone: 'good' })
        onChanged()
      })
      .catch((error: unknown) => setToast({ text: `can't stop it: ${(error as Error).message}`, tone: 'bad' }))
      .finally(() => setBusy(false))
  }
  /** Prepare it, unless this repository still has to allow its PR code: then ask that first (#185). */
  const prepareOrAsk = (id: string) => {
    let consent: string | undefined
    try {
      consent = source.prCodeQuestion?.(id, true)
    } catch {
      consent = undefined // The command itself says why it could not run PR code.
    }
    if (consent) return setAsking({ id, command: 'handoff', consent })
    prepareIt(id)
  }
  const act = (id: string, command: RunCommand) => {
    setBusy(true)
    setToast({ text: `${command === 'cancel' ? 'cancelling' : 'finishing'} run ${id}…` })
    source.act(id, command)
      .then((lines) => { setToast({ text: lines.join(' · ') || `run ${id}: ${command === 'cancel' ? 'cancelled' : 'finished'}`, tone: 'good' }); onChanged() })
      .catch((error: unknown) => setToast({ text: `refused: ${(error as Error).message}`, tone: 'bad' }))
      .finally(() => setBusy(false))
  }
  const handle = (input: string, key: Key): boolean => {
    if (asking) {
      setAsking(undefined)
      // y allows PR code here and runs it; n runs it without (its revert check records why), and asks again next time.
      if (asking.consent) {
        const answer = key.ctrl || key.meta ? undefined : input.toLowerCase()
        if (answer === 'y') {
          try {
            source.allowPrCode?.()
          } catch (error) {
            setToast({ text: `run ${asking.id} left as it is: could not record your answer: ${(error as Error).message}`, tone: 'bad' })
            return true
          }
        }
        if (asking.command === 'handoff') {
          // There is no running it without PR code: only y goes on.
          if (answer === 'y') prepareIt(asking.id)
          else setToast({ text: `run ${asking.id} left as it is` })
          return true
        }
        if (answer === 'y' || answer === 'n') driveIt(asking.id, asking.drive, asking.answer)
        else setToast({ text: `run ${asking.id} left as it is` })
        return true
      }
      // A budget checkpoint takes c or f, not y: either answer runs it on.
      if (asking.command === 'drive' && asking.drive === 'budget') {
        const answer: BudgetAnswer | undefined = key.ctrl || key.meta ? undefined
          : input === 'c' ? { continue: raisedBudget(asking.budget ?? { tokens: 0, used: null }) }
          : input === 'f' ? 'finish' : undefined
        if (answer && (answer === 'finish' || asking.budget)) driveOrAsk(asking.id, asking.drive, answer)
        else setToast({ text: `run ${asking.id} left as it is` })
        return true
      }
      // ctrl-y arrives as y with ctrl: only y itself confirms.
      if ((input === 'y' || input === 'Y') && !key.ctrl && !key.meta) {
        if (asking.command === 'handoff') (asking.stop ? stopIt : prepareOrAsk)(asking.id)
        else if (asking.command === 'drive') driveOrAsk(asking.id, asking.drive)
        else act(asking.id, asking.command)
      } else setToast({ text: `run ${asking.id} left as it is` })
      return true
    }
    // The hand-off panel has every key while it is open: its own, and esc closes it.
    if (panel && view) {
      setSaid(undefined)
      if (key.escape) { setPanel(undefined); return true }
      if (key.ctrl || key.meta) return true
      const max = handoffMaxTop(view, size.current.width, size.current.height, now)
      if (input === 'j' || key.downArrow) { setPanel({ ...panel, top: Math.min(max, panel.top + 1) }); return true }
      if (input === 'k' || key.upArrow) { setPanel({ ...panel, top: Math.max(0, Math.min(max, panel.top) - 1) }); return true }
      if (input === 'c') {
        setSaid({ text: copiedMessage(view.phase === 'ready' && view.status.environment ? `how to reach run ${view.id}'s app` : `run ${view.id}'s hand-off`, copy(handoffCopy(view), `reviewkit-${view.id}-handoff.md`)), tone: 'good' })
        return true
      }
      if (input === 'H') {
        if (view.phase === 'starting' || view.phase === 'preparing') setSaid({ text: `the app for run ${view.id} is still being prepared: esc closes this, and it goes on` })
        else if (view.phase === 'ready') { if (busy) setSaid({ text: 'still running the last command' }); else setAsking({ id: view.id, command: 'handoff', stop: true }) }
        else if (run?.id === view.id) { setPanel({ id: view.id, top: 0 }); ask('handoff') }
        return true
      }
      return true
    }
    if (!run || key.ctrl || key.meta) return false
    if (input === 'x') { ask('cancel'); return true }
    if (input === 'F') { ask('finish'); return true }
    if (input === 'R') { ask('drive'); return true }
    if (input === 'H') { handoffKey(); return true }
    return false
  }

  const commands: Command[] = run ? [
    { id: 'run-cancel', label: `Cancel run ${run.id}`, key: 'x', reason: why('cancel'), run: () => ask('cancel') },
    { id: 'run-finish', label: `Finish run ${run.id}`, key: 'F', reason: why('finish'), run: () => ask('finish') },
    ...(() => {
      const live = source.handoff ? liveHandoff() : 'none'
      return live === 'none'
        ? [{ id: 'run-handoff', label: `Prepare to test run ${run.id}`, key: 'H', reason: why('handoff'), run: () => ask('handoff') }]
        : [{ id: 'run-handoff', label: live === 'ready' ? `Show the app of run ${run.id}, to reach or stop it` : live === 'preparing' ? `Show run ${run.id}'s app being prepared` : `Show why run ${run.id}'s app was not prepared`, key: 'H', run: handoffKey }]
    })(),
    { id: 'run-drive', label: run.drive === 'resume' ? `Run ${run.id} again` : run.drive === 'confirm' ? `Confirm and run ${run.id}` : run.drive === 'budget' ? `Answer run ${run.id}'s budget and run it on` : `Run ${run.id} with your agent`, key: 'R', reason: why('drive'), run: () => ask('drive') },
  ] : []

  const prompt = !asking ? undefined
    : asking.consent
      // The keys first: the status bar is one line, and cuts the question's end on a narrow terminal.
      ? asking.command === 'handoff'
        ? <Text><Text color={ACCENT}>y</Text><Text color={MUTED}> allow · other key no · </Text><Text bold>{PR_CODE_SHORT}</Text></Text>
        : <Text><Text color={ACCENT}>y</Text><Text color={MUTED}> allow · </Text><Text color={ACCENT}>n</Text><Text color={MUTED}> run without · other key no · </Text><Text bold>{PR_CODE_SHORT}</Text></Text>
    : asking.command === 'drive' && asking.drive === 'budget'
      ? <Text><Text bold>{`${asking.crowded ? `${asking.crowded}. ` : ''}${budgetAsk(asking.budget)}`}</Text><Text color={MUTED}> · other key no</Text></Text>
      : <Text><Text bold>{asking.command === 'cancel' ? `Cancel run ${asking.id}? Its work is kept.` : asking.command === 'handoff' ? (asking.stop ? `Stop the app of run ${asking.id}?` : `Prepare run ${asking.id} to test by hand? It stays up until H stops it.`) : asking.command === 'drive' ? `${asking.crowded ? `${asking.crowded}. ` : ''}${DRIVE_ASK[(asking.drive ?? 'start') as keyof typeof DRIVE_ASK](asking.id)}` : `Finish run ${asking.id}?`}</Text> <Text color={ACCENT}>y</Text><Text color={MUTED}> yes · any other key no</Text></Text>

  const hint = panel && view && !asking ? said ? <Text color={said.tone ? TONE[said.tone] : undefined} bold>{said.tone === 'good' ? '✓ ' : ''}{said.text}</Text> : <Text color={MUTED}>{handoffHint(view.phase).split(' · ').map((part, i) => {
    const space = part.indexOf(' ')
    return <Text key={part}>{i ? ' · ' : ''}<Text color={ACCENT}>{part.slice(0, space)}</Text>{part.slice(space)}</Text>
  })}</Text> : undefined

  return {
    commands, handle, prompt: prompt ?? hint, asking: Boolean(asking) || Boolean(panel),
    ...(panel && !asking ? { mode: 'HAND-OFF' } : {}),
    ...(panel && view ? {
      panel: (width: number, height: number) => {
        size.current = { width, height }
        return <HandoffPanel view={view} width={width} height={height} top={panel.top} now={now} />
      },
    } : {}),
  }
}
