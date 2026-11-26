/**
 * Start a review (#124): what to review, code review or QA, and how deep, with
 * the level routing picks and the estimate at each level, then the advanced
 * options under a fold. It ends on the exact `reviewkit run start …` command,
 * runs that command with its argument array on enter, and hands over to run
 * progress. The preview and run start each run in a child process
 * (start-preview.ts), so the keys keep answering while git and gh work.
 *
 * run start only sets the run up: an agent session reviews it. The last step
 * says how to hand the run to one (start.ts, nextSteps).
 */
import { DEFAULT_PURPOSE, levelTraits } from '../../review/profiles'
import { useEffect, useRef, useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { LEVELS, levelName, type ReviewLevel } from '../../review/depth'
import { safeText, truncate, wrap } from '../model'
import {
  commandLine, commandRows, estimateText, excludeGlobProblem, fixedLevel, fullProblem, intentProblem, levelProblem, levelText, nextSteps, prProblem,
  purposeFor, purposeOptions, purposeText, rangeProblem, revProblem, startArgv, startedRun, targetText,
  type Existing, type Problem, type Purpose, type StartChoice, type TargetChoice,
} from '../start'
import type { PreviewInput, StartOutcome, StartPreview, Starter } from '../start-preview'
import { ACCENT, C, GLYPH, MUTED, TONE, TONE_GLYPH } from '../theme'
import { HELP, KeyHelp } from '../components/Help'
import { Pane, PANE_X, PANE_Y } from '../components/Pane'
import { Shell, shellBody, useShell } from '../components/Shell'
import { Viewport, type Row } from '../components/Viewport'
import { edited } from '../components/input'

export const STEPS = ['target', 'purpose', 'level', 'confirm'] as const
type Step = (typeof STEPS)[number] | 'starting' | 'done'

type Field = 'pr' | 'commit' | 'range' | 'intent' | 'exclude'
interface Prompt { field: Field; ask: string; text: string; staged?: boolean; error?: string }

/** A row the cursor can rest on. */
interface Option {
  id: string
  label: string
  /** Right of the label, muted. */
  note?: string
  /** Shown under the selected option. */
  details?: string[]
  /** Why it can't be picked; it still shows, with the reason. */
  disabled?: string
}

type Detected = { state: 'looking' } | { state: 'found'; preview: StartPreview } | { state: 'none'; why: string }
type Previewed = { data?: StartPreview; error?: string }

const EXISTING: Existing[] = ['refuse', 'join', 'replace']
const EXISTING_TEXT: Record<Existing, string> = { refuse: 'stop and say so (default)', join: 'join it (--join)', replace: 'replace it (--replace)' }

/** What the preview depends on: not the level (every level is estimated) nor the intent. */
const previewInput = (choice: Pick<StartChoice, 'target' | 'purpose' | 'full' | 'exclude'>): PreviewInput => ({
  target: choice.target.kind === 'uncommitted' ? { kind: 'uncommitted', staged: choice.target.staged } : choice.target,
  purpose: choice.purpose, full: choice.full, exclude: choice.exclude,
})
const keyOf = (input: PreviewInput) => JSON.stringify(input)

const FIELD: Record<Field, { ask: string; check: (text: string) => Problem }> = {
  pr: { ask: 'PR number', check: prProblem },
  commit: { ask: 'Commit (a SHA, HEAD~1, a branch)', check: (text) => revProblem(text) },
  range: { ask: 'Range <base>..<head>', check: rangeProblem },
  intent: { ask: 'What it is for, one line (enter alone: Lite only)', check: intentProblem },
  exclude: { ask: 'Leave out files matching (a glob such as vendor/**)', check: excludeGlobProblem },
}

export function StartWizard({ starter, width, height, onBack, onStarted }: {
  /** Already passed through safeStarter. */
  starter: Starter
  width: number
  height: number
  onBack: () => void
  onStarted: (id: string) => void
}) {
  const { exit } = useApp()
  const { active, hasNav } = useShell()
  const [step, setStep] = useState<Step>('target')
  const [cursor, setCursor] = useState(0)
  const [detected, setDetected] = useState<Detected>({ state: 'looking' })
  const [target, setTarget] = useState<TargetChoice>()
  const [purpose, setPurpose] = useState<Purpose>(DEFAULT_PURPOSE)
  const [level, setLevel] = useState<'auto' | ReviewLevel>('auto')
  const [full, setFull] = useState(false)
  const [existing, setExisting] = useState<Existing>('refuse')
  const [exclude, setExclude] = useState<string[]>([])
  const [advanced, setAdvanced] = useState(false)
  /** The whole command in the body, when the rows under it can't hold it all. */
  const [showCommand, setShowCommand] = useState(false)
  const [commandTop, setCommandTop] = useState(0)
  const [help, setHelp] = useState(false)
  const [prompt, setShownPrompt] = useState<Prompt>()
  // The prompt as the keys left it: keys that arrive together (a paste, a fast typist) each see the one before.
  const live = useRef<Prompt>(undefined)
  const setPrompt = (next: Prompt | undefined) => { live.current = next; setShownPrompt(next) }
  const [previews, setPreviews] = useState<Record<string, Previewed>>({})
  const [outcome, setOutcome] = useState<StartOutcome & { error?: string }>()
  const [runsApp] = useState(() => starter.runsApp())
  const abort = useRef(new AbortController())
  /** The last row the done step can scroll to, from its last draw. */
  const lastRow = useRef(0)
  useEffect(() => () => abort.current.abort(), [])

  const remember = (input: PreviewInput, entry: Previewed) => setPreviews((all) => ({ ...all, [keyOf(input)]: entry }))

  // Find the target as run start with no target does, and preview it, as soon as the wizard opens.
  useEffect(() => {
    starter.preview({ purpose: DEFAULT_PURPOSE, full: false, exclude: [] }, abort.current.signal).then(
      (preview) => {
        if (abort.current.signal.aborted) return
        setDetected({ state: 'found', preview })
        remember(previewInput({ target: preview.target, purpose: DEFAULT_PURPOSE, full: false, exclude: [] }), { data: preview })
      },
      (error: unknown) => { if (!abort.current.signal.aborted) setDetected({ state: 'none', why: safeText((error as Error).message) }) },
    )
  }, [starter])

  const choiceSoFar = target && { target, purpose, full, exclude }
  const wanted = choiceSoFar && previewInput(choiceSoFar)
  const current = wanted && previews[keyOf(wanted)]
  // Preview each new combination of target, purpose, --full and excludes once; the level needs none.
  useEffect(() => {
    if (!wanted || previews[keyOf(wanted)]) return
    remember(wanted, {})
    starter.preview(wanted, abort.current.signal).then(
      (data) => { if (!abort.current.signal.aborted) remember(wanted, { data }) },
      (error: unknown) => { if (!abort.current.signal.aborted) remember(wanted, { error: safeText((error as Error).message) }) },
    )
  }, [wanted && keyOf(wanted)])

  const choice: StartChoice | undefined = target && { target, level, purpose, full, existing, exclude }
  let argv: string[] | undefined
  let argvProblem: string | undefined
  try {
    argv = choice && startArgv(choice)
  } catch (error) {
    argvProblem = (error as Error).message
  }

  const go = (next: Step) => { setStep(next); setCursor(0) }
  const pickTarget = (picked: TargetChoice) => {
    setTarget(picked)
    // A choice the new target rules out goes back to its default.
    if (fullProblem(picked)) setFull(false)
    if (levelProblem(level, picked, purpose)) setLevel('auto')
    setPurpose(purposeFor(purpose, runsApp, picked))
    go('purpose')
  }

  // ── the options of each step ──
  const options = ((): Option[] => {
    if (step === 'target') {
      const found: Option = detected.state === 'looking'
        ? { id: 'detected', label: 'Looking for what to review…', note: 'git and gh, in the background', disabled: 'still looking: the branch\'s open PR, else uncommitted work, else its commits', details: [] }
        : detected.state === 'none'
          ? { id: 'detected', label: 'Nothing found to review on its own', disabled: detected.why }
          : { id: 'detected', label: `${detected.preview.label} (found)`, details: detected.preview.notes.length ? detected.preview.notes : ['What run start with no target would review.'] }
      return [
        found,
        { id: 'pr', label: 'A pull request…', details: ['Its description, linked issues and review threads come with it.'] },
        { id: 'commit', label: 'One commit…', details: ['Against its first parent; its message is the intent.'] },
        { id: 'range', label: 'A range of commits…', details: ['The commits in <head> that <base> lacks, as git log <base>..<head> lists them.'] },
        { id: 'uncommitted', label: 'Uncommitted work', details: ['Staged and unstaged changes, and new files, against HEAD. Snapshotted, so later edits don\'t change it.'] },
        { id: 'staged', label: 'Only what is staged', details: ['The index against HEAD.'] },
      ]
    }
    if (step === 'purpose') {
      return purposeOptions(runsApp, target)
    }
    if (step === 'level') {
      const data = current?.data
      const fixed = target && fixedLevel(target, purpose)
      const estimate = (of: ReviewLevel) => data?.estimates.find((e) => e.level === of)
      const auto = fixed?.level ?? data?.route?.level
      const autoEstimate = auto && estimate(auto)
      return [
        {
          id: 'auto', label: auto ? `Automatic → ${levelName(auto)}` : 'Automatic',
          note: autoEstimate ? estimateText(autoEstimate) : undefined,
          details: [
            fixed ? `Why: ${fixed.why}.` : data?.route ? `Why: ${data.route.reason}.` : current?.error ? 'Routing waits for the preview.' : 'Working out the route…',
            ...(data?.unchanged && !full ? [`No commits since run ${data.unchanged}: run start only points at that review. Pick a level, or Full review under Advanced, to review it again in full.`] : []),
          ],
        },
        ...LEVELS.map((of): Option => {
          const e = estimate(of)
          const problem = target && levelProblem(of, target, purpose)
          return {
            id: of, label: levelName(of), note: e ? estimateText(e) : undefined,
            details: [
              ...(e?.usual ? [`${levelName(of)} estimate: ${e.usual}.`] : []),
              ...(e?.confirm && e.why ? [`run start asks you to confirm first: ${e.why}.`] : []),
              ...(e?.cost?.unavailable ? [`No amount: ${e.cost.unavailable}.`] : []),
              ...(levelTraits(of).about ? [levelTraits(of).about!] : []),
            ],
            ...(problem ? { disabled: problem } : {}),
          }
        }),
      ]
    }
    if (step === 'confirm') {
      const fullWhy = target && fullProblem(target)
      return [
        { id: 'start', label: 'Start the review', details: argvProblem ? [argvProblem] : ['Runs the command below, then says how to hand the run to your agent.'], ...(argvProblem ? { disabled: argvProblem } : {}) },
        { id: 'advanced', label: `${advanced ? GLYPH.open : GLYPH.closed} Advanced`, note: advanced ? undefined : 'exclude files, full review, a run already going' },
        ...(advanced ? [
          { id: 'exclude', label: '  Exclude', note: exclude.length ? exclude.join(' ') : 'none', details: ['enter adds a glob; x removes the last. Added to the project\'s own exclude, for this run only.'] },
          { id: 'full', label: '  Full review', note: full ? 'on (--full)' : 'off', details: ['A reviewed PR gets only the commits since its last finished review; --full reviews all of it again.'], ...(fullWhy ? { disabled: fullWhy } : {}) },
          { id: 'existing', label: '  A run already going', note: EXISTING_TEXT[existing], details: ['For the same head of this change. Replace only once you know its agent has stopped.'] },
        ] : []),
      ]
    }
    return []
  })()
  const at = Math.min(cursor, Math.max(0, options.length - 1))
  const selected = options[at]

  const begin = () => {
    if (!argv) return
    go('starting')
    starter.start(argv).then(
      (result) => { setOutcome(result); go('done') },
      (error: unknown) => { setOutcome({ code: 1, stdout: '', stderr: '', error: safeText((error as Error).message) }); go('done') },
    )
  }
  const started = outcome && outcome.code === 0 ? startedRun(outcome.stdout) : undefined

  const choose = () => {
    if (!selected || selected.disabled) return
    if (step === 'target') {
      if (selected.id === 'detected' && detected.state === 'found') {
        const found = detected.preview.target
        return found.kind === 'uncommitted' ? setPrompt({ field: 'intent', ask: FIELD.intent.ask, text: '', staged: found.staged }) : pickTarget(found)
      }
      if (selected.id === 'pr' || selected.id === 'commit' || selected.id === 'range') return setPrompt({ field: selected.id, ask: FIELD[selected.id].ask, text: '' })
      if (selected.id === 'uncommitted' || selected.id === 'staged') return setPrompt({ field: 'intent', ask: FIELD.intent.ask, text: '', staged: selected.id === 'staged' })
    }
    if (step === 'purpose') {
      setPurpose(selected.id as Purpose)
      if (target && levelProblem(level, target, selected.id as Purpose)) setLevel('auto')
      return go('level')
    }
    if (step === 'level') {
      setLevel(selected.id as 'auto' | ReviewLevel)
      return go('confirm')
    }
    if (step === 'confirm') {
      if (selected.id === 'start') return begin()
      if (selected.id === 'advanced') return setAdvanced((open) => !open)
      if (selected.id === 'exclude') return setPrompt({ field: 'exclude', ask: FIELD.exclude.ask, text: '' })
      if (selected.id === 'full') return setFull((on) => !on)
      if (selected.id === 'existing') return setExisting((now) => EXISTING[(EXISTING.indexOf(now) + 1) % EXISTING.length])
    }
  }

  const submit = (entry: Prompt) => {
    const text = entry.text.trim()
    const problem = FIELD[entry.field].check(text)
    if (problem) return setPrompt({ ...entry, error: problem })
    setPrompt(undefined)
    if (entry.field === 'pr') return pickTarget({ kind: 'pr', pr: Number(text) })
    if (entry.field === 'commit') return pickTarget({ kind: 'commit', rev: text })
    if (entry.field === 'range') return pickTarget({ kind: 'range', range: text })
    if (entry.field === 'intent') return pickTarget({ kind: 'uncommitted', staged: entry.staged === true, ...(text ? { intent: text } : {}) })
    if (entry.field === 'exclude' && !exclude.includes(text)) setExclude([...exclude, text])
  }

  useInput((input, key) => {
    if (help) return
    if (live.current) {
      const now = live.current
      if (key.escape) return setPrompt(undefined)
      if (key.return) return submit(now)
      const next = edited(now.text, input, key)
      if (next !== undefined) setPrompt({ ...now, text: next, error: undefined })
      return
    }
    if (step === 'starting') return
    if (input === '?') return setHelp(true)
    if (showCommand) {
      if (input === 'q') return exit()
      if (input === 'c' || key.escape || key.return) return setShowCommand(false)
      if (input === 'j' || key.downArrow) return setCommandTop((top) => Math.min(top + 1, lastRow.current))
      if (input === 'k' || key.upArrow) return setCommandTop((top) => Math.max(0, top - 1))
      return
    }
    if (input === 'c' && argv && step !== 'done') { setCommandTop(0); return setShowCommand(true) }
    if (step === 'done') {
      if (input === 'q') return exit()
      if (key.return && started) return onStarted(started.id)
      if (key.escape || key.return) return go('confirm')
      if (input === 'j' || key.downArrow) return setCursor((c) => Math.min(c + 1, lastRow.current))
      if (input === 'k' || key.upArrow) return setCursor((c) => Math.max(0, c - 1))
      return
    }
    if (input === 'q') return exit()
    if (key.escape) {
      const index = STEPS.indexOf(step)
      return index === 0 ? onBack() : go(STEPS[index - 1])
    }
    if (input === 'j' || key.downArrow) return setCursor(Math.min(at + 1, options.length - 1))
    if (input === 'k' || key.upArrow) return setCursor(Math.max(at - 1, 0))
    if (input === 'x' && step === 'confirm' && selected?.id === 'exclude') return setExclude(exclude.slice(0, -1))
    if (key.return || input === ' ') return choose()
  }, { isActive: active })

  // ── drawing ──
  if (help) return <KeyHelp screen="start" width={width} height={height} hide={step === 'confirm' && selected?.id === 'exclude' ? [] : ['x']} onClose={() => setHelp(false)} />

  const body = shellBody(width, height, hasNav)
  const W = Math.max(10, body.width - PANE_X)


  const inner = Math.max(10, W - 4)
  const summary = [
    target ? targetText(target) : undefined,
    STEPS.indexOf(step as (typeof STEPS)[number]) > 0 || step === 'starting' || step === 'done' ? purposeText(purpose) : undefined,
    step === 'confirm' || step === 'starting' || step === 'done' ? levelText(level) : undefined,
  ].filter(Boolean).join(' · ')

  const rows: Row[] = []
  const text = (key: string, line: string, color?: string, bold = false) => rows.push({ key, node: <Text color={color} bold={bold}>{line}</Text> })
  let focus: [number, number] = [0, 0]

  // The command exactly as it runs: cut at the W, every character kept, so the rows joined are the command.
  const commandText = argv ? `$ ${commandLine(argv)}` : target ? '' : '$ reviewkit run start'
  const allCommandRows = commandText ? commandRows(commandText, W) : []
  const commandRoom = Math.max(1, Math.min(3, body.height - (body.height < 16 ? 6 : 12)))

  if (showCommand && argv) {
    for (const [i, line] of allCommandRows.entries()) text(`cmd:${i}`, line, ACCENT)
    lastRow.current = Math.max(0, rows.length - 1)
    const top = Math.min(commandTop, lastRow.current)
    focus = [top, Math.min(rows.length - 1, top + Math.max(1, body.height - (body.height < 16 ? 6 : 10)) - 1)]
  } else if (step === 'level' || step === 'confirm') {
    const data = current?.data
    if (!current || (!current.data && !current.error)) text('pending', 'Working out the level and estimates: git and gh run in the background…', MUTED)
    else if (current.error) for (const [i, line] of wrap(`Couldn't preview: ${current.error}`, W - 2).entries()) text(`err:${i}`, `${i ? '  ' : `${TONE_GLYPH.warn} `}${line}`, TONE.warn)
    else if (data) {
      if (data.problem) for (const [i, line] of wrap(data.problem, W - 2).entries()) text(`problem:${i}`, `${i ? '  ' : `${TONE_GLYPH.warn} `}${line}`, TONE.warn)
      if (data.asOf) for (const [i, line] of wrap(data.asOf, W - 2).entries()) text(`asof:${i}`, line, MUTED)
      if (data.change) {
        const since = data.incremental ? ` · incremental: the commits since run ${data.incremental.run} (${data.incremental.since})` : ''
        text('change', truncate(`${data.label}: ${data.change.files} file${data.change.files === 1 ? '' : 's'}, ${data.change.lines} lines changed${data.change.excluded ? `, ${data.change.excluded} excluded` : ''}${since}`, W), MUTED)
      }
    }
    if (step === 'confirm' && data?.estimates.length) {
      const effective = level === 'auto' ? (target && fixedLevel(target, purpose)?.level) ?? data.route?.level : level
      const e = effective && data.estimates.find((x) => x.level === effective)
      if (e) text('estimate', truncate(`${levelText(level)}${level === 'auto' && effective ? ` → ${levelName(effective)}` : ''}: ${estimateText(e)}`, W), MUTED)
    }
    text('gap', ' ')
  }

  if (showCommand && argv) {
    // Drawn above.
  } else if (step === 'starting') {
    text('running', 'Running the command below.', ACCENT, true)
    for (const [i, line] of wrap('run start fetches a PR first, captures the diff, routes it and writes the run\'s workspace. It takes a few seconds; nothing reviews it yet.', W - 2).entries()) text(`about:${i}`, line, MUTED)
  } else if (step === 'done' && outcome) {
    const ok = outcome.code === 0
    const head = started ? `${TONE_GLYPH.good} ${started.joined ? 'Joined' : 'Started'} run ${started.id}` : ok ? `${TONE_GLYPH.warn} run start made no run` : `${TONE_GLYPH.bad} run start refused (exit ${outcome.code})`
    text('head', head, started ? TONE.good : ok ? TONE.warn : TONE.bad, true)
    // What to do next comes first: run start only set the run up. Then what run start printed.
    if (started) {
      for (const [n, entry] of nextSteps(started.id, { waiting: /Confirmation required/.test(outcome.stdout) }).entries()) {
        const command = entry.startsWith('  ')
        for (const [w, line] of wrap(entry.trim(), W - (command ? 6 : 2)).entries()) text(`next:${n}:${w}`, `${command ? '    ' : ''}${line}`, command ? ACCENT : undefined)
      }
      text('gap2', ' ')
    }
    const printed = [outcome.error, outcome.stderr, outcome.stdout].filter(Boolean).join('\n').trim()
    for (const [i, line] of printed.split('\n').flatMap((l) => wrap(l, W - 2)).entries()) text(`out:${i}`, line, started ? MUTED : undefined)
    // j/k scroll what run start printed.
    lastRow.current = Math.max(0, rows.length - 1)
    const top = Math.min(cursor, lastRow.current)
    focus = [top, Math.min(rows.length - 1, top + Math.max(1, body.height - (body.height < 16 ? 6 : 10)) - 1)]
  } else {
    for (const [i, option] of options.entries()) {
      const isAt = i === at
      const first = rows.length
      const labelWidth = Math.min(28, Math.max(14, ...options.map((o) => o.label.length + 2)))
      rows.push({
        key: `o:${option.id}`,
        node: (
          <Text>
            <Text color={isAt ? ACCENT : undefined} bold={isAt}>{isAt ? `${GLYPH.cursor} ` : '  '}</Text>
            <Text color={option.disabled ? MUTED : isAt ? ACCENT : undefined} bold={isAt && !option.disabled}>{option.label.padEnd(labelWidth)}</Text>
            <Text color={MUTED}>{option.disabled ? (option.id === 'detected' && option.note) || 'unavailable' : option.note ?? ''}</Text>
          </Text>
        ),
      })
      if (isAt) {
        const lines = [...(option.disabled ? [`Unavailable: ${option.disabled}`] : []), ...(option.details ?? [])]
        for (const [d, detail] of lines.entries()) {
          for (const [w, line] of wrap(detail, inner).entries()) rows.push({ key: `d:${option.id}:${d}:${w}`, node: <Text color={d === 0 && option.disabled ? TONE.warn : MUTED}>{`    ${line}`}</Text> })
        }
        focus = [first, rows.length - 1]
      }
    }
  }

  // Under the body: the whole command when it fits, else its first rows and a marker that says how to see the rest.
  const room = allCommandRows.length > commandRoom ? Math.max(2, commandRoom) : commandRoom
  const elided = allCommandRows.length > room
  const commandLines = !commandText ? [truncate(argvProblem ?? '', W)]
    : showCommand ? [truncate(`the whole command, above: ${allCommandRows.length} rows`, W)]
      : elided ? [...allCommandRows.slice(0, room - 1), truncate(`… ${allCommandRows.length - room + 1} more row${allCommandRows.length - room + 1 === 1 ? '' : 's'}: c shows the whole command`, W)]
        : allCommandRows
  const stepIndex = STEPS.indexOf(step as (typeof STEPS)[number])
  const right = stepIndex >= 0 ? `step ${stepIndex + 1}/${STEPS.length} · ${step}` : step === 'starting' ? 'starting' : 'started'
  // A refused value gets a line of its own above the prompt, so it is never cut off.
  const promptError = prompt?.error ? truncate(`${TONE_GLYPH.bad} ${prompt.error}`, W) : undefined
  // A short terminal drops the stepper and the command's frame, so the options keep their rows.
  const compact = body.height < 16
  const commandHeight = commandLines.length + (compact ? 0 : PANE_Y)
  const bodyHeight = Math.max(1, body.height - commandHeight - PANE_Y - (compact ? 1 : 2) - (promptError ? 1 : 0))

  const statusLeft = prompt
    ? <Text><Text bold>{prompt.ask}:</Text> {prompt.text}<Text inverse>{' '}</Text><Text color={MUTED}>  enter ok · esc cancel</Text></Text>
    : step === 'starting' ? <Text color={MUTED}>run start is working…</Text> : undefined
  const statusKeys = showCommand ? HELP.startCommand : step === 'done' ? (started ? HELP.startDone : HELP.startFailed) : HELP.start
  const statusHide = showCommand || step === 'done' ? [] : [...(step === 'confirm' && selected?.id === 'exclude' ? [] : ['x']), ...(elided ? [] : ['c'])]
  const stepper = STEPS.map((name, i) => ({ name, i, here: name === step, past: stepIndex > i || step === 'starting' || step === 'done' }))

  return (
    <Shell
      width={width}
      height={height}
      crumb={`new review  ›  ${right}`}
      mode={prompt ? 'TYPE' : step === 'starting' ? 'STARTING' : step === 'done' ? 'DONE' : 'START'}
      keys={statusKeys}
      hide={statusHide}
      statusLeft={statusLeft}
      typing={Boolean(prompt)}
      commands={argv ? [{ id: 'command', label: 'Show the whole command', key: 'c', run: () => { setCommandTop(0); setShowCommand(true) } }] : []}
    >
      <Pane title={`Start a review · ${right}`} width={body.width} height={body.height - commandHeight} focused={active}>
        {compact ? null : <Text wrap="truncate-end">
          {stepper.map(({ name, i, here, past }) => (
            <Text key={name}>
              {i ? <Text color={past ? TONE.good : C.border}>{' ── '}</Text> : null}
              <Text color={here ? ACCENT : past ? TONE.good : MUTED} bold={here}>{past && !here ? TONE_GLYPH.good : here ? '●' : '○'} {name}</Text>
            </Text>
          ))}
        </Text>}
        <Text color={MUTED} wrap="truncate-end">{summary || 'What to review, code review or QA, and how deep.'}</Text>
        <Viewport rows={rows} focus={focus} height={bodyHeight} width={W} />
        {promptError ? <Box height={1} width={W} flexShrink={0}><Text color={TONE.bad} wrap="truncate-end">{promptError}</Text></Box> : null}
      </Pane>
      {compact ? (
        <Box flexDirection="column" width={body.width} paddingX={2}>
          {commandLines.map((line, i) => (
            <Box key={`cmd:${i}`} height={1} width={W} flexShrink={0}><Text color={argv && !(elided && i === commandLines.length - 1) && !showCommand ? ACCENT : MUTED} wrap="truncate-end">{line}</Text></Box>
          ))}
        </Box>
      ) : (
        <Pane title="The command it runs" width={body.width} height={commandHeight}>
          {commandLines.map((line, i) => (
            <Box key={`cmd:${i}`} height={1} width={W} flexShrink={0}><Text color={argv && !(elided && i === commandLines.length - 1) && !showCommand ? ACCENT : MUTED} wrap="truncate-end">{line}</Text></Box>
          ))}
        </Pane>
      )}
    </Shell>
  )
}
