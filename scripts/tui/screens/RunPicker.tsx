/**
 * History (#124, #154): the reviews of this repository, one row per target (a
 * PR, commits, a commit, uncommitted work), those with a run still going
 * first, then the rest, last active first. A row is what was reviewed, how
 * many runs, the latest run's level and where it stands, its findings now
 * (open, and resolved by a newer run) and when it was last active; its runs,
 * as a timeline, are in a pane under the list. Enter opens its review; `n`
 * starts a new review in the start wizard; `s` opens settings and doctor; `c`
 * copies the selected review, and `C` the list; `x`, `F` and `R` cancel, finish
 * or hand back its run still going.
 */
import { useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { copiedMessage } from '../clipboard'
import { runLevelText, shortRun } from '../history'
import { matches, runDate, runSeq, runState, safeText, truncate, waitsForYou } from '../model'
import type { ReviewSource, RunSummary, TargetSummary } from '../source'
import { useRunCommands } from '../run-commands'
import { ACCENT, C, GLYPH, MUTED, STAGE_GLYPH, TONE, TONE_GLYPH } from '../theme'
import { HELP, KeyHelp } from '../components/Help'
import { Pane, PANE_X, PANE_Y } from '../components/Pane'
import { NEW_REVIEW, Shell, shellBody, useShell, type Toast } from '../components/Shell'
import { Viewport, type Row } from '../components/Viewport'
import { edited } from '../components/input'

/** The history's keys that don't work now: esc with nowhere to go back to, n where no review can start, s without settings, the run commands without a run still going. */
function hidden({ back, start, settings, going, drive = false }: { back: boolean; start: boolean; settings: boolean; going: boolean; drive?: boolean }): string[] {
  return [...(back ? [] : ['esc']), ...(start ? [] : ['n']), ...(settings ? [] : ['s']), ...(going ? [] : ['x', 'F']), ...(drive ? [] : ['R'])]
}

const GOING = ['active', 'preparing', 'interrupted']

/** A target's run still going, the newest: what x, F and R act on from history. */
export const goingRun = (target: TargetSummary): RunSummary | undefined => target.runs.find((run) => GOING.includes(run.state))

export function RunPicker({ targets, source, current, width, height, onOpen, onBack, onNew, onSettings, onChanged }: {
  targets: TargetSummary[]
  source: ReviewSource
  /** The target whose review is open, by its `pr`. */
  current?: number
  width: number
  height: number
  onOpen: (pr: number) => void
  /** Undefined when there is nothing to go back to. */
  onBack?: () => void
  /** Opens the start wizard; undefined when it can't open. */
  onNew?: () => void
  /** Opens settings and doctor; undefined when they can't open. */
  onSettings?: () => void
  /** After `x` or `F` changed a run: list the targets again. */
  onChanged: () => void
}) {
  const { exit } = useApp()
  const { active, focusNav, hasNav, copy } = useShell()
  const [toast, setShownToast] = useState<Toast>()
  const setToast = (next: Toast | undefined) => setShownToast(next && { ...next, text: safeText(next.text) })
  const [filter, setFilter] = useState('')
  const [filtering, setFiltering] = useState(false)
  const [help, setHelp] = useState(false)
  const going = (target: TargetSummary) => Boolean(goingRun(target))
  // Those with a run still going first, then the rest; each as source.targets() orders them, last active first.
  const ordered = [...targets.filter(going), ...targets.filter((target) => !going(target))]
  const listed = (by: string) => ordered.filter((target) => matches(by, target.subject, target.target, statusOf(target).text, ...target.runs.flatMap((run) => [run.id, runLevelText(run), run.head, runState(run)])))
  const shown = listed(filter)
  // The cursor follows its target, by `pr`, so a target moving sections (x, F) or the list being read again keeps it
  // selected; `index` is where it was, for when that target is no longer listed.
  const [cursor, setCursorAt] = useState<{ pr?: number; index: number }>(() => {
    const index = Math.max(0, shown.findIndex((target) => target.pr === current))
    return { pr: shown[index]?.pr, index }
  })
  const found = cursor.pr === undefined ? -1 : shown.findIndex((target) => target.pr === cursor.pr)
  const at = found >= 0 ? found : Math.min(cursor.index, Math.max(0, shown.length - 1))
  const selected = shown[at]
  const setCursor = (index: number) => setCursorAt({ pr: shown[index]?.pr, index })
  const runCommands = useRunCommands({ source, run: selected && goingRun(selected), setToast, copy, onChanged, stamp: selected })

  /** `c`: the selected review, what it reviewed and where it stands, then its runs. */
  const copyTarget = () => {
    if (!selected) return setToast({ text: 'Nothing to copy here: no review selected.' })
    const text = `${selected.subject} · ${statusOf(selected).text}\n${selected.runs.map(runLine).join('\n')}\n`
    setToast({ text: copiedMessage(`the review of ${shortRun(selected.subject)}`, copy(text, `reviewkit-${selected.target}.txt`)), tone: 'good' })
  }
  /** `C`: the list, as filtered, a review a line. */
  const copyList = () => {
    if (!shown.length) return setToast({ text: 'Nothing to copy here: no reviews listed.' })
    const text = shown.map((target) => [target.subject, runsText(target), runLevelText(target.runs[0]), runState(target.runs[0]), statusOf(target).text, runDate(target.lastActive)].join(' · ')).join('\n')
    setToast({ text: copiedMessage(`${shown.length} review${shown.length === 1 ? '' : 's'}`, copy(`${text}\n`, 'reviewkit-history.txt')), tone: 'good' })
  }

  useInput((input, key) => {
    if (help) return
    setToast(undefined)
    if (filtering) {
      if (key.return || key.escape) { if (key.escape) setFilter(''); return setFiltering(false) }
      const next = edited(filter, input, key)
      if (next !== undefined) { setFilter(next); setCursorAt({ pr: listed(next)[0]?.pr, index: 0 }) }
      return
    }
    // A run command's confirmation takes the next key, before anything else.
    if (runCommands.handle(input, key)) return
    if (input === 'q') return exit()
    if (input === '?') return setHelp(true)
    if (key.escape) return filter ? setFilter('') : hasNav ? focusNav() : onBack?.()
    if (input === '/') return setFiltering(true)
    if (input === 'n' && !key.ctrl && onNew) return onNew()
    if (input === 'c') return copyTarget()
    if (input === 'C') return copyList()
    if (input === 's' && onSettings) return onSettings()
    if (input === 'j' || key.downArrow) return setCursor(Math.min(at + 1, shown.length - 1))
    if (input === 'k' || key.upArrow) return setCursor(Math.max(at - 1, 0))
    if ((key.return || input === ' ') && selected) return onOpen(selected.pr)
  }, { isActive: active })

  const hide = hidden({ back: Boolean(onBack), start: Boolean(onNew), settings: Boolean(onSettings), going: Boolean(selected && goingRun(selected)), drive: Boolean(selected && goingRun(selected)?.drive && source.drive) })
  if (help) return <KeyHelp screen="history" width={width} height={height} hide={hide} onClose={() => setHelp(false)} />

  const body = shellBody(width, height, hasNav)
  const inner = body.width - PANE_X
  // Tall enough, the selected review's runs under the list, as its timeline.
  const split = body.height >= DETAIL_FROM
  const detailHeight = split ? Math.max(7, Math.min(10, Math.floor(body.height * 0.35))) : 0
  const listHeight = Math.max(1, body.height - detailHeight - PANE_Y)

  // One row per target: what was reviewed, its runs, the latest run's level and where it stands, its findings, and when.
  const subjectWidth = Math.min(28, Math.max(7, ...targets.map((target) => shortRun(target.subject).length))) + 2
  const runsWidth = Math.max(...targets.map((target) => runsText(target).length), 6) + 2
  const levelWidth = Math.max(8, ...targets.map((target) => runLevelText(target.runs[0]).length)) + 2
  const stateWidth = inner >= 72 ? Math.max(...targets.map((target) => standOf(target).text.length), 8) + 2 : 0
  const whenWidth = inner >= 64 ? 13 : 0
  const rows: Row[] = []
  let focusRow = 0
  const sections: [string, TargetSummary[]][] = [['Still going', shown.filter(going)], ['Finished', shown.filter((target) => !going(target))]]
  for (const [heading, list] of sections) {
    if (!list.length) continue
    if (rows.length) rows.push({ key: `gap:${heading}`, node: <Text> </Text> })
    rows.push({ key: `h:${heading}`, node: <Text bold color={heading === 'Finished' ? undefined : C.info}>{GLYPH.finding} {heading} <Text color={MUTED}>{list.length}</Text></Text> })
    for (const target of list) {
      const i = shown.indexOf(target)
      const here = i === at
      const filled = here && active
      if (here) focusRow = rows.length
      const status = statusOf(target)
      const stand = standOf(target)
      const room = Math.max(0, inner - 2 - subjectWidth - runsWidth - levelWidth - stateWidth - whenWidth)
      rows.push({
        key: String(target.pr),
        bg: filled ? C.selectedBg : undefined,
        fg: filled ? C.selectedFg : undefined,
        node: (
          <Text>
            <Text color={here && !filled ? ACCENT : undefined} bold={here}>{here ? `${GLYPH.cursor} ` : '  '}</Text>
            <Text bold={here}>{truncate(shortRun(target.subject), subjectWidth - 2).padEnd(subjectWidth)}</Text>
            <Text color={filled ? undefined : MUTED}>{runsText(target).padEnd(runsWidth)}{runLevelText(target.runs[0]).padEnd(levelWidth)}</Text>
            {stateWidth ? <Text color={filled ? undefined : stand.color}>{stand.text.padEnd(stateWidth)}</Text> : null}
            <Text color={filled ? undefined : status.color}>{truncate(`${stateWidth ? status.text : going(target) ? stand.text : status.text}${target.pr === current ? ' · viewing' : ''}`, room).padEnd(room)}</Text>
            {whenWidth ? <Text color={filled ? undefined : MUTED}>{runDate(target.lastActive).padStart(whenWidth)}</Text> : null}
          </Text>
        ),
      })
    }
  }
  if (!rows.length) rows.push({ key: 'empty', node: <Text color={MUTED}>{targets.length ? `Nothing matches /${filter}.` : `No reviews in this repository yet. ${onNew ? 'n starts one here, or run ' : 'Start one with '}reviewkit run start <N>; \`reviewkit doctor\` checks the setup first.`}</Text> })

  // The sections count the reviews; the title row says the order.
  const summary = 'last active first'
  const timeline: Row[] = selected ? selected.runs.map((run) => ({ key: run.id, node: <Text color={waitsForYou(run) ? TONE.warn : GOING.includes(run.state) ? C.info : undefined}>{truncate(runLine(run), inner)}</Text> })) : []

  return (
    <Shell
      width={width}
      height={height}
      crumb="history"
      mode={runCommands.mode ?? (runCommands.asking ? 'CONFIRM' : filtering ? 'FILTER' : 'BROWSE')}
      keys={HELP.picker}
      hide={hide}
      statusLeft={runCommands.prompt ?? (filtering ? <Text><Text color={ACCENT}>/</Text>{filter}<Text inverse> </Text></Text> : undefined)}
      statusRight={shown.length ? `${at + 1}/${shown.length}` : undefined}
      toast={toast}
      commands={[
        { id: 'new', label: NEW_REVIEW, key: 'n', ...(onNew ? {} : { reason: 'no review can start here' }), run: () => onNew?.() },
        { id: 'open', label: selected ? `Open the review of ${shortRun(selected.subject)}` : 'Open the selected review', key: 'enter', ...(selected ? {} : { reason: 'nothing selected' }), run: () => selected && onOpen(selected.pr) },
        { id: 'filter', label: 'Filter the reviews', key: '/', run: () => setFiltering(true) },
        { id: 'copy-run', label: 'Copy this review', key: 'c', ...(selected ? {} : { reason: 'nothing selected' }), run: copyTarget },
        { id: 'copy-runs', label: 'Copy the list of reviews', key: 'C', ...(shown.length ? {} : { reason: 'no reviews listed' }), run: copyList },
        ...runCommands.commands,
      ]}
      typing={filtering || runCommands.asking}
    >
      {runCommands.panel ? runCommands.panel(body.width, body.height) : <Box flexDirection="column" width={body.width} height={body.height}>
        <Pane title={`Reviews · ${targets.length}`} right={filter ? `/${filter}` : summary} width={body.width} height={body.height - detailHeight} focused={active}>
          <Viewport rows={rows} focus={[focusRow, focusRow]} height={listHeight} width={inner} />
        </Pane>
        {split && selected ? (
          <Pane title={`${shortRun(selected.subject)} · runs`} right={statusOf(selected).text} width={body.width} height={detailHeight}>
            <Viewport rows={timeline} focus={[0, 0]} height={detailHeight - PANE_Y} width={inner} />
          </Pane>
        ) : null}
      </Box>}
    </Shell>
  )
}

/** `3 runs`. */
const runsText = (target: TargetSummary): string => `${target.runs.length} run${target.runs.length === 1 ? '' : 's'}`

/**
 * One run of a target's timeline: `run 3 · standard · finished · abc1234 · 2 findings · Nov 20 10:00`, then
 * the newest thing a person did to it and through what (`posted the report via Codex`, #158).
 */
function runLine(run: RunSummary): string {
  return [
    `run ${runSeq(run.id)}`, runLevelText(run), runState(run), run.head.slice(0, 7),
    ...(run.codeFindings && run.state === 'finished' ? [`${run.findings} finding${run.findings === 1 ? '' : 's'}`] : []),
    runDate(run.finishedAt ?? run.createdAt),
    ...(run.lastAction ? [`${run.lastAction.text} via ${run.lastAction.via}`] : []),
  ].join(' · ')
}

/** Where the latest run stands, in a word, and its colour: running, interrupted, finished, cancelled. */
function standOf(target: TargetSummary): { text: string; color?: string } {
  const run = target.runs[0]
  if (waitsForYou(run)) return { text: `! ${runState(run)}`, color: TONE.warn }
  if (run.state === 'active' || run.state === 'preparing') return { text: `${STAGE_GLYPH.running} running`, color: C.info }
  if (run.state === 'finished') return { text: 'finished', color: MUTED }
  return { text: `! ${runState(run)}`, color: TONE.warn }
}

/** The body's rows from which the selected review gets a pane under the list. */
const DETAIL_FROM = 22

/**
 * Its findings now, and their colour: open, dismissed and resolved across its
 * code reviews (findingFate, as the Findings tab counts them), done for a QA
 * review, no report yet while a run goes, or how its runs stopped (cancelled,
 * interrupted) when none finished.
 */
function statusOf(target: TargetSummary): { text: string; color?: string } {
  const counts = target.findings
  if (!counts) {
    if (target.runs.some((run) => run.state === 'finished')) return { text: `${TONE_GLYPH.good} done`, color: TONE.good }
    const going = goingRun(target)
    if (going?.deliveredAt) return { text: 'report delivered', color: MUTED }
    return going ? { text: 'no report yet', color: MUTED } : { text: `no report · ${runState(target.runs[0])}`, color: MUTED }
  }
  const { open, dismissed, resolved } = counts
  if (!open && !dismissed && !resolved) return { text: `${TONE_GLYPH.good} no findings`, color: TONE.good }
  const decided = [...(dismissed ? [`${dismissed} dismissed`] : []), ...(resolved ? [`${resolved} resolved`] : [])]
  if (!open) return { text: `${TONE_GLYPH.good} ${decided.join(' · ')}`, color: TONE.good }
  return { text: [`${open} open`, ...decided].join(' · ') }
}
