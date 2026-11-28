/**
 * What a review screen can do to a run (#154): cancel it, finish it, or hand
 * it back to an agent. Cancel and finish are `reviewkit run cancel|finish`,
 * commands a person types, run in a child process (source.act) so the screen
 * never waits and the CLI's own refusals apply; each asks first. Resuming is
 * the review skill's (an agent command), so `R` only copies and shows the line
 * to give the agent. One hook, so the review's tabs and history offer the same
 * keys, palette entries and confirmation.
 */
import { useMemo, useState, type ReactNode } from 'react'
import { Text, type Key } from 'ink'
import { copiedMessage, type Copied } from './clipboard'
import { runState } from './model'
import { cancelRefusal, type ReviewSource, type RunCommand, type RunSummary } from './source'
import { resumeLines } from './start'
import { ACCENT, MUTED } from './theme'
import type { Command } from './components/Palette'
import { useShell, type Toast } from './components/Shell'

/**
 * The run commands a screen offers, by the CLI command each runs. Only
 * commands a person types (`audience: 'user'` in cli.ts) may appear; a test
 * checks it. Resuming runs no command (RUN_LOCAL_ACTIONS).
 */
export const RUN_ACTIONS = [
  { key: 'x', command: 'run cancel', does: 'cancel the run, keeping its work (asks first)' },
  { key: 'F', command: 'run finish', does: 'finish a delivered run that needs nothing more from you (asks first)' },
] as const

/** What the run commands do without a command: resuming is the agent's, so it is copied, not run. */
export const RUN_LOCAL_ACTIONS = [
  { key: 'R', does: 'copy and show how to resume the run in your agent' },
] as const

const RESUMABLE = ['active', 'preparing', 'interrupted']

/** Why a run can't be handed back to an agent, or undefined. */
export function resumeRefusal(run: Pick<RunSummary, 'id' | 'state' | 'disposition'>): string | undefined {
  return RESUMABLE.includes(run.state) ? undefined : `run ${run.id} is ${runState(run)}: there is nothing to resume`
}

export interface RunCommands {
  /** The palette's entries for the run, each with its reason when it can't run. */
  commands: Command[]
  /** Takes a key first: the y/n of a confirmation, or x, F and R. True when it took it. */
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
  const [asking, setAsking] = useState<{ id: string; command: RunCommand }>()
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
  const why = (command: RunCommand): string | undefined => (!run ? 'no run' : command === 'cancel' ? cancelRefusal(run) : finishReason)

  const ask = (command: RunCommand) => {
    if (!run) return
    if (busy) return setToast({ text: 'still running the last command' })
    // Checked again on the key, not only when the palette was drawn: the run may have moved on.
    const refused = command === 'cancel' ? cancelRefusal(run) : finishWhy()
    if (refused) return setToast({ text: `can't ${command}: ${refused}`, tone: 'warn' })
    setAsking({ id: run.id, command })
  }
  const act = (id: string, command: RunCommand) => {
    setBusy(true)
    setToast({ text: `${command === 'cancel' ? 'cancelling' : 'finishing'} run ${id}…` })
    source.act(id, command)
      .then((lines) => { setToast({ text: lines.join(' · ') || `run ${id}: ${command === 'cancel' ? 'cancelled' : 'finished'}`, tone: 'good' }); onChanged() })
      .catch((error: unknown) => setToast({ text: `refused: ${(error as Error).message}`, tone: 'bad' }))
      .finally(() => setBusy(false))
  }
  const resume = () => {
    if (!run) return
    const refused = resumeRefusal(run)
    if (refused) return setToast({ text: `can't resume: ${refused}`, tone: 'warn' })
    const lines = resumeLines(run.id).map((line) => line.trim())
    const copied = copy(`Ask your agent, in this repository:\n${lines.join('\n')}\n`, `reviewkit-${run.id}-resume.txt`)
    setToast({ text: `${copiedMessage(`how to resume run ${run.id}`, copied)}: /reviewkit:review resume run ${run.id} (Claude Code) · $review resume run ${run.id} (Codex)`, tone: 'good' })
  }

  const handle = (input: string, key: Key): boolean => {
    if (asking) {
      setAsking(undefined)
      // ctrl-y arrives as y with ctrl: only y itself confirms.
      if ((input === 'y' || input === 'Y') && !key.ctrl && !key.meta) act(asking.id, asking.command)
      else setToast({ text: `run ${asking.id} left as it is` })
      return true
    }
    if (!run || key.ctrl || key.meta) return false
    if (input === 'x') { ask('cancel'); return true }
    if (input === 'F') { ask('finish'); return true }
    if (input === 'R') { resume(); return true }
    return false
  }

  const commands: Command[] = run ? [
    { id: 'run-cancel', label: `Cancel run ${run.id}`, key: 'x', reason: why('cancel'), run: () => ask('cancel') },
    { id: 'run-finish', label: `Finish run ${run.id}`, key: 'F', reason: why('finish'), run: () => ask('finish') },
    { id: 'run-resume', label: `Copy how to resume run ${run.id} in your agent`, key: 'R', reason: resumeRefusal(run), run: resume },
  ] : []

  const prompt = asking
    ? <Text><Text bold>{asking.command === 'cancel' ? `Cancel run ${asking.id}? Its work is kept.` : `Finish run ${asking.id}?`}</Text> <Text color={ACCENT}>y</Text><Text color={MUTED}> yes · any other key no</Text></Text>
    : undefined

  return { commands, handle, prompt, asking: Boolean(asking) }
}
