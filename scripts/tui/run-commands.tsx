/**
 * What a review screen can do to a run (#154): cancel it or finish it, with
 * `reviewkit run cancel|finish`, and run it with `reviewkit run drive` (#161),
 * commands a person types, run in a child process (source.act, source.drive)
 * so the screen never waits and the CLI's own refusals apply; each asks
 * first. One hook, so the review's tabs and history offer the same keys,
 * palette entries and confirmation.
 */
import { useMemo, useState, type ReactNode } from 'react'
import { Text, type Key } from 'ink'
import type { Copied } from './clipboard'
import { cancelRefusal, type BudgetAnswer, type BudgetWait, type ReviewSource, type RunCommand, type RunSummary } from './source'
import { formatTokens } from '../review/usage-format'
import { ACCENT, MUTED } from './theme'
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
] as const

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
  /** A confirmation has the keys. */
  asking: boolean
}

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
    id: string; command: RunCommand | 'drive'; drive?: RunSummary['drive']; budget?: BudgetWait; crowded?: string
    /** After a yes to running it: the question before its PR code runs here for the first time (#185), and the budget answer given. */
    consent?: string; answer?: BudgetAnswer
  }>()
  const [busy, setBusy] = useState(false)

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
  const why = (command: RunCommand | 'drive'): string | undefined => (!run ? 'no run' : command === 'cancel' ? cancelRefusal(run) : command === 'drive' ? driveWhy() : finishReason)

  const ask = (command: RunCommand | 'drive') => {
    if (!run) return
    if (busy) return setToast({ text: 'still running the last command' })
    // Checked again on the key, not only when the palette was drawn: the run may have moved on.
    const refused = command === 'cancel' ? cancelRefusal(run) : command === 'drive' ? driveWhy() : finishWhy()
    if (refused) return setToast({ text: `can't ${command === 'drive' ? 'run it' : command}: ${refused}`, tone: 'warn' })
    // At the plan path's limit on the run's host (#161), the question says so: R asks anyway, so it asks once.
    const crowded = command === 'drive' && run.host ? planCrowded(source.planLoad?.(run.host), run.host)?.short : undefined
    setAsking({ id: run.id, command, ...(command === 'drive' ? { drive: run.drive, ...(run.budget ? { budget: run.budget } : {}) } : {}), ...(crowded ? { crowded } : {}) })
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
        if (asking.command === 'drive') driveOrAsk(asking.id, asking.drive)
        else act(asking.id, asking.command)
      } else setToast({ text: `run ${asking.id} left as it is` })
      return true
    }
    if (!run || key.ctrl || key.meta) return false
    if (input === 'x') { ask('cancel'); return true }
    if (input === 'F') { ask('finish'); return true }
    if (input === 'R') { ask('drive'); return true }
    return false
  }

  const commands: Command[] = run ? [
    { id: 'run-cancel', label: `Cancel run ${run.id}`, key: 'x', reason: why('cancel'), run: () => ask('cancel') },
    { id: 'run-finish', label: `Finish run ${run.id}`, key: 'F', reason: why('finish'), run: () => ask('finish') },
    { id: 'run-drive', label: run.drive === 'resume' ? `Run ${run.id} again` : run.drive === 'confirm' ? `Confirm and run ${run.id}` : run.drive === 'budget' ? `Answer run ${run.id}'s budget and run it on` : `Run ${run.id} with your agent`, key: 'R', reason: why('drive'), run: () => ask('drive') },
  ] : []

  const prompt = !asking ? undefined
    : asking.consent
      // The keys first: the status bar is one line, and cuts the question's end on a narrow terminal.
      ? <Text><Text color={ACCENT}>y</Text><Text color={MUTED}> allow · </Text><Text color={ACCENT}>n</Text><Text color={MUTED}> run without · other key no · </Text><Text bold>{PR_CODE_SHORT}</Text></Text>
    : asking.command === 'drive' && asking.drive === 'budget'
      ? <Text><Text bold>{`${asking.crowded ? `${asking.crowded}. ` : ''}${budgetAsk(asking.budget)}`}</Text><Text color={MUTED}> · other key no</Text></Text>
      : <Text><Text bold>{asking.command === 'cancel' ? `Cancel run ${asking.id}? Its work is kept.` : asking.command === 'drive' ? `${asking.crowded ? `${asking.crowded}. ` : ''}${DRIVE_ASK[(asking.drive ?? 'start') as keyof typeof DRIVE_ASK](asking.id)}` : `Finish run ${asking.id}?`}</Text> <Text color={ACCENT}>y</Text><Text color={MUTED}> yes · any other key no</Text></Text>

  return { commands, handle, prompt, asking: Boolean(asking) }
}
