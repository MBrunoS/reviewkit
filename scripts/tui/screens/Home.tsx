/**
 * Home: where `reviewkit ui` opens with no run named. The wordmark, the
 * question, and the five things to do, always in the same order: start a new
 * review, follow the one running (or, once it is delivered and waits for you,
 * finish it: #153), open the latest report, the history, and settings. One with nothing to do yet (no run going, no review) is greyed out
 * and says why; the cursor and its number key pass it by. Home changes nothing.
 */
import { useState, type ReactNode } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { runLevelText } from '../history'
import { truncate, verdictOf, waitsForYou, type Review } from '../model'
import type { RunSummary } from '../source'
import { C, GRADIENT, MODE, MUTED, mix, PLAIN, TONE, TONE_GLYPH } from '../theme'
import { Shell, shellBody, useShell } from '../components/Shell'
import { HalfRow } from '../components/Pane'
import { HELP, KeyHelp } from '../components/Help'
import type { Command } from '../components/Palette'

/**
 * What Home offers, by the command each stands for. Only commands a person
 * types (`audience: 'user'` in cli.ts) may appear; a test checks it.
 */
export const HOME_ACTIONS = [
  { key: 'enter', command: 'run start', does: 'start a review in the start wizard: it copies the command that runs it' },
  { key: 'enter', command: 'status', does: 'follow a run, open a report, or history' },
  { key: 's', command: 'settings', does: 'settings and doctor' },
] as const

/** The wordmark, three rows of box-drawing letters: "reviewkit". */
export const WORDMARK = [
  '┏━┓ ┏━╸ ╻ ╻ ╻ ┏━╸ ╻ ╻ ╻┏  ╻ ╺┳╸',
  '┣┳┛ ┣╸  ┃┏┛ ┃ ┣╸  ┃╻┃ ┣┻┓ ┃  ┃ ',
  '╹┗╸ ┗━╸ ┗┛  ╹ ┗━╸ ┗┻┛ ╹ ╹ ╹  ╹ ',
] as const

type Kind = 'start' | 'follow' | 'report' | 'history' | 'settings'

interface Entry {
  kind: Kind
  label: string
  /** Right of the label. */
  detail: ReactNode
  /** Why it can't open now; it shows greyed out. */
  off?: string
}

const when = (iso: string | null) => (iso ? iso.slice(0, 16).replace('T', ' ') : '-')

/** The entry Home selects when it opens: always the first that can open, so the cursor starts in the same place every time. */
export function defaultEntry(entries: Pick<Entry, 'kind' | 'off'>[]): number {
  return Math.max(0, entries.findIndex((entry) => !entry.off))
}

function Wordmark({ width }: { width: number }) {
  if (width < WORDMARK[0].length + 2) return <Text bold color={C.brand}>reviewkit</Text>
  const last = WORDMARK[0].length - 1
  return (
    <Box flexDirection="column" alignItems="center">
      {WORDMARK.map((row, r) => (
        <Text key={r} bold>
          {MODE === 'truecolor' && !PLAIN
            ? [...row].map((ch, i) => <Text key={i} color={mix(GRADIENT[0], GRADIENT[1], i / last)}>{ch}</Text>)
            : <Text color={C.brand}>{row}</Text>}
        </Text>
      ))}
    </Box>
  )
}

export function Home({ runs, latest, canStart, canSettings, width, height, onStart, onFollow, onReport, onHistory, onSettings, release }: {
  /** The runs still going, then the finished ones, newest first. */
  runs: RunSummary[]
  /** The latest finished review, for its verdict. */
  latest?: { run: RunSummary; review?: Review; tasks?: string }
  canStart: boolean
  canSettings: boolean
  width: number
  height: number
  onStart: () => void
  onFollow: (id: string) => void
  onReport: (id: string) => void
  onHistory: () => void
  onSettings: () => void
  /** A newer ReviewKit release, in one line, when there is one (update.ts). */
  release?: string
}) {
  const { exit } = useApp()
  const { active } = useShell()
  // A run that waits for you comes first: the one running goes on without you.
  const going = runs.find((run) => run.state !== 'finished' && waitsForYou(run)) ?? runs.find((run) => run.state !== 'finished')
  const waiting = going && waitsForYou(going)
  const finished = runs.find((run) => run.state === 'finished')
  const verdict = latest?.review && verdictOf(latest.review)
  const entries: Entry[] = [
    { kind: 'start', label: 'Start a new review', detail: 'a PR, commits or uncommitted work', ...(canStart ? {} : { off: 'no review can start here' }) },
    // A delivered run or a headless draft is finished with F (#158); an estimate to confirm or a spent budget is answered.
    going && waiting
      ? { kind: 'follow', label: going.waitingFor === 'confirmation' || going.waitingFor === 'budget' ? 'Answer the review waiting for you' : 'Finish the review waiting for you', detail: <Text>{going.subject} · {waiting} <Text color={TONE.warn}>!</Text></Text> }
      : going
        ? { kind: 'follow', label: 'Follow the running review', detail: <Text>{going.subject} · {runLevelText(going)} · since {when(going.createdAt).slice(11)} <Text color={C.info}>●</Text></Text> }
        : { kind: 'follow', label: 'Follow the running review', detail: '', off: 'nothing running' },
    finished
      // What the latest review still asks of you (#158) follows its verdict: the run is finished, so nothing else says it.
      ? { kind: 'report', label: 'Open latest report', detail: <Text>
        {verdict ? <Text color={TONE[verdict.tone]}>{TONE_GLYPH[verdict.tone]} {verdict.text.split(' · ')[0].toLowerCase()}</Text> : `${finished.subject} · ${when(finished.finishedAt)}`}
        {latest?.tasks && latest.run.id === finished.id ? <Text> · <Text color={TONE.warn}>!</Text> for you: {latest.tasks}</Text> : null}
      </Text> }
      : { kind: 'report', label: 'Open latest report', detail: '', off: 'no review yet' },
    { kind: 'history', label: 'See review history', detail: `${runs.length} run${runs.length === 1 ? '' : 's'}` },
    { kind: 'settings', label: 'Settings', detail: 'and doctor', ...(canSettings ? {} : { off: 'settings can’t be read here' }) },
  ]
  const [cursor, setCursor] = useState(() => defaultEntry(entries))
  const [help, setHelp] = useState(false)
  const at = entries[cursor]?.off ? defaultEntry(entries) : cursor

  const open = (entry: Entry | undefined) => {
    if (!entry || entry.off) return
    switch (entry.kind) {
      case 'start': return onStart()
      case 'follow': return going && onFollow(going.id)
      case 'report': return finished && onReport(finished.id)
      case 'history': return onHistory()
      case 'settings': return onSettings()
    }
  }
  /** The next entry that can open, `step` away: greyed-out ones are passed by. */
  const move = (step: 1 | -1) => {
    for (let i = at + step; i >= 0 && i < entries.length; i += step) if (!entries[i].off) return setCursor(i)
  }

  useInput((input, key) => {
    if (help) return
    if (input === 'q') return exit()
    if (input === '?') return setHelp(true)
    if (input === 'j' || key.downArrow) return move(1)
    if (input === 'k' || key.upArrow) return move(-1)
    if (key.return || input === ' ') return open(entries[at])
    if (/^[1-5]$/.test(input)) return open(entries[Number(input) - 1])
    if (input === 'r') return onHistory()
    if (input === 'n' && !key.ctrl && canStart) return onStart()
    if (input === 's' && canSettings) return onSettings()
  }, { isActive: active })

  const hide = [...(canStart ? [] : ['n']), ...(canSettings ? [] : ['s'])]
  if (help) return <KeyHelp screen="home" width={width} height={height} hide={hide} onClose={() => setHelp(false)} />

  const body = shellBody(width, height, false)
  const buttonWidth = Math.min(72, body.width - 2)
  const inner = buttonWidth - 4
  // A blank row between the entries where there is room for it, else one row each.
  const spaced = body.height >= 5 * 2 + 1 + WORDMARK.length + 4
  const question = runs.length ? 'What do you want to do now?' : 'No reviews here yet. What do you want to do now?'

  const line = (entry: Entry, i: number, selected: boolean) => {
    const number = `${selected ? '›' : ' '} ${i + 1}  `
    const right = entry.off ?? entry.detail
    return (
      <Box width={inner} justifyContent="space-between">
        <Box flexShrink={0}>
          <Text wrap="truncate-end" color={entry.off ? MUTED : selected ? C.selectedFg : undefined} dimColor={Boolean(entry.off)} bold={selected}>
            {number}{entry.label}
          </Text>
        </Box>
        <Box flexShrink={1} marginLeft={2}>
          <Text wrap="truncate-end" color={entry.off ? MUTED : selected ? C.selectedFg : MUTED} dimColor={Boolean(entry.off)}>{right}</Text>
        </Box>
      </Box>
    )
  }

  return (
    <Shell width={width} height={height} crumb="home" mode="HOME" keys={HELP.home} hide={hide} commands={commands(entries, open)} bare>
      <Box flexDirection="column" width={body.width} height={body.height} alignItems="center" justifyContent="center">
        <Wordmark width={body.width} />
        <Box marginTop={1} marginBottom={1} flexShrink={0}><Text color={MUTED}>{truncate(question, body.width - 2)}</Text></Box>
        {entries.flatMap((entry, i) => {
          const selected = i === at && !entry.off
          const fill = (j: number) => (j === at && !entries[j]?.off && !PLAIN ? C.selectedBg : undefined)
          const row = (
            <Box key={entry.kind} width={buttonWidth} height={1} flexShrink={0} paddingX={2} backgroundColor={selected ? C.selectedBg : undefined}>
              {line(entry, i, selected)}
            </Box>
          )
          // Spaced, a blank row over each entry and under the last: the selected one's fill reaches into them.
          const gap = (key: string, above?: string, below?: string) => <Box key={key} width={buttonWidth} height={1} flexShrink={0}><HalfRow width={buttonWidth} above={above} below={below} /></Box>
          if (!spaced) return [row]
          return [gap(`gap:${entry.kind}`, i ? fill(i - 1) : undefined, fill(i)), row, ...(i === entries.length - 1 ? [gap('gap:end', fill(i))] : [])]
        })}
        {release ? <Box marginTop={1} flexShrink={0}><Text color={C.info} wrap="truncate-end">{truncate(release, body.width - 2)}</Text></Box> : null}
      </Box>
    </Shell>
  )
}

function commands(entries: Entry[], open: (entry: Entry) => void): Command[] {
  return entries.map((entry, i) => ({ id: `home:${entry.kind}`, label: entry.label, key: String(i + 1), ...(entry.off ? { reason: entry.off } : {}), run: () => open(entry) }))
}
