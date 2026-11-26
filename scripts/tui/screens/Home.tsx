/**
 * Home: where `reviewkit ui` opens with no run named. What you can do here,
 * the run still going first when there is one, then the latest reviews, and
 * beside them a summary of this repository. Every entry opens a screen the
 * sidebar and the palette also reach; Home itself changes nothing.
 */
import { useState, type ReactElement } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { runLevelText } from '../history'
import { truncate, verdictOf, type Review } from '../model'
import type { RunSummary } from '../source'
import { C, MUTED, NAV_ICON, STAGE_GLYPH, TONE, TONE_GLYPH } from '../theme'
import { Badge, Pane, PANE_X, PANE_Y } from '../components/Pane'
import { Shell, shellBody, useShell } from '../components/Shell'
import { HELP, KeyHelp } from '../components/Help'
import type { Command } from '../components/Palette'

/**
 * What Home offers, by the command each stands for. Only commands a person
 * types (`audience: 'user'` in cli.ts) may appear; a test checks it.
 */
export const HOME_ACTIONS = [
  { key: 'enter', command: 'run start', does: 'start a review in the start wizard' },
  { key: 'enter', command: 'status', does: 'follow a run, open a report, or history' },
  { key: 's', command: 'settings', does: 'settings and doctor, read-only' },
] as const

type Action =
  | { kind: 'start' }
  | { kind: 'follow'; run: RunSummary }
  | { kind: 'report'; run: RunSummary }
  | { kind: 'history' }
  | { kind: 'settings' }
  | { kind: 'run'; run: RunSummary }

const when = (iso: string | null) => (iso ? iso.slice(0, 16).replace('T', ' ') : '-')

/** The entry Home selects when it opens: the run still going, else starting one when there is no review yet, else the latest report. */
export function defaultAction(actions: Action[]): number {
  const pick = (kind: Action['kind']) => actions.findIndex((action) => action.kind === kind)
  for (const kind of ['follow', 'start', 'report'] as const) {
    const i = pick(kind)
    if (i >= 0 && (kind !== 'start' || !actions.some((a) => a.kind === 'report'))) return i
  }
  return Math.max(0, pick('report'), pick('history'))
}

export function Home({ runs, latest, canStart, canSettings, width, height, onStart, onFollow, onReport, onHistory, onSettings }: {
  /** The runs still going, then the finished ones, newest first. */
  runs: RunSummary[]
  /** The latest finished review, for the summary. */
  latest?: { run: RunSummary; review?: Review }
  canStart: boolean
  canSettings: boolean
  width: number
  height: number
  onStart: () => void
  onFollow: (id: string) => void
  onReport: (id: string) => void
  onHistory: () => void
  onSettings: () => void
}) {
  const { exit } = useApp()
  const { active, focusNav, hasNav } = useShell()
  const going = runs.filter((run) => run.state !== 'finished')
  const finished = runs.filter((run) => run.state === 'finished')
  const actions: Action[] = [
    ...(canStart ? [{ kind: 'start' } as Action] : []),
    ...(going[0] ? [{ kind: 'follow', run: going[0] } as Action] : []),
    ...(finished[0] ? [{ kind: 'report', run: finished[0] } as Action] : []),
    { kind: 'history' },
    ...(canSettings ? [{ kind: 'settings' } as Action] : []),
  ]
  const recent: Action[] = runs.slice(0, 5).map((run) => ({ kind: 'run', run }))
  const all = [...actions, ...recent]
  const [cursor, setCursor] = useState(() => defaultAction(actions))
  const [help, setHelp] = useState(false)
  const at = Math.min(cursor, all.length - 1)

  const open = (action: Action | undefined) => {
    if (!action) return
    switch (action.kind) {
      case 'start': return onStart()
      case 'follow': return onFollow(action.run.id)
      case 'report': return onReport(action.run.id)
      case 'history': return onHistory()
      case 'settings': return onSettings()
      case 'run': return action.run.state === 'finished' ? onReport(action.run.id) : onFollow(action.run.id)
    }
  }

  useInput((input, key) => {
    if (help) return
    if (input === 'q') return exit()
    if (input === '?') return setHelp(true)
    if (input === 'j' || key.downArrow) return setCursor(Math.min(at + 1, all.length - 1))
    if (input === 'k' || key.upArrow) return setCursor(Math.max(at - 1, 0))
    if (key.return || input === ' ') return open(all[at])
    if (/^[1-9]$/.test(input) && Number(input) <= actions.length) return open(actions[Number(input) - 1])
    if (input === 'r') return onHistory()
    if (input === 'n' && canStart) return onStart()
    if (input === 's' && canSettings) return onSettings()
    if ((key.tab && key.shift) || (key.tab && hasNav)) return focusNav()
  }, { isActive: active })

  const hide = [...(canStart ? [] : ['n']), ...(canSettings ? [] : ['s'])]
  if (help) return <KeyHelp screen="home" width={width} height={height} hide={hide} onClose={() => setHelp(false)} />

  const body = shellBody(width, height, hasNav)
  const twoPanes = body.width >= 76
  const mainWidth = twoPanes ? Math.floor(body.width * 0.58) : body.width
  const sideWidth = body.width - mainWidth
  const inner = mainWidth - PANE_X

  const verdict = latest?.review && verdictOf(latest.review)
  const counts = latest?.review?.verdict.counts
  const describe = (action: Action): { icon: string; title: string; detail: string; badge?: { tone: 'bad' | 'warn' | 'good'; text: string } } => {
    switch (action.kind) {
      case 'start': return { icon: NAV_ICON.start, title: 'Start a review', detail: 'pick the target, level and purpose, with estimates' }
      case 'follow': return { icon: NAV_ICON.progress, title: 'Follow the running review', detail: `${action.run.subject} · ${runLevelText(action.run)} · ${action.run.state === 'active' ? 'running' : action.run.state} since ${when(action.run.createdAt)}` }
      case 'report': {
        const v = latest?.run.id === action.run.id && verdict
        return { icon: NAV_ICON.report, title: 'Open the latest report', detail: `${action.run.subject} · ${runLevelText(action.run)} · ${when(action.run.finishedAt)}`, ...(v ? { badge: { tone: v.tone, text: v.text.split(' · ')[0].toLowerCase() } } : {}) }
      }
      case 'history': return { icon: NAV_ICON.history, title: 'History', detail: `${runs.length} run${runs.length === 1 ? '' : 's'} in this repository` }
      case 'settings': return { icon: NAV_ICON.settings, title: 'Settings and doctor', detail: 'read-only: what a review here runs, and the setup check' }
      case 'run': return { icon: '', title: action.run.id, detail: '' }
    }
  }

  const rows: ReactElement[] = []
  actions.forEach((action, i) => {
    const d = describe(action)
    const selected = i === at
    rows.push(
      <Box key={`a:${i}`} width={inner} height={1} backgroundColor={selected ? C.selectedBg : undefined}>
        <Text wrap="truncate-end" color={selected ? C.selectedFg : undefined}>
          <Text color={selected ? undefined : C.accent}>{selected ? '›' : ' '}</Text>
          <Text color={selected ? undefined : MUTED}>{` ${i + 1} `}</Text>
          <Text bold>{d.icon} {d.title}</Text>
          {d.badge ? <Text>  <Badge tone={d.badge.tone}>{d.badge.text}</Badge></Text> : null}
        </Text>
      </Box>,
      <Box key={`d:${i}`} width={inner} height={1}><Text color={MUTED} wrap="truncate-end">{'     '}{truncate(d.detail, inner - 5)}</Text></Box>,
    )
  })
  if (recent.length) {
    rows.push(<Box key="gap" height={1}><Text> </Text></Box>, <Box key="recent" height={1}><Text color={MUTED}>RECENT RUNS</Text></Box>)
    recent.forEach((action, j) => {
      if (action.kind !== 'run') return
      const run = action.run
      const i = actions.length + j
      const selected = i === at
      const state = run.state === 'finished'
        ? <Text color={selected ? undefined : MUTED}>{when(run.finishedAt)}{run.codeFindings ? ` · ${run.findings} finding${run.findings === 1 ? '' : 's'}` : ''}</Text>
        : <Text color={selected ? undefined : C.info}>{STAGE_GLYPH.running} {run.state === 'active' ? 'running' : run.state}</Text>
      rows.push(
        <Box key={`r:${run.id}`} width={inner} height={1} backgroundColor={selected ? C.selectedBg : undefined}>
          <Text wrap="truncate-end" color={selected ? C.selectedFg : undefined}>
            <Text color={selected ? undefined : C.accent}>{selected ? '›' : ' '}</Text>
            {' '}<Text bold={selected}>{run.subject.padEnd(12)}</Text>
            <Text color={selected ? undefined : MUTED}>{runLevelText(run).padEnd(14)}</Text>{state}
          </Text>
        </Box>,
      )
    })
  }
  const visible = Math.max(1, body.height - PANE_Y)

  const facts: [string, ReactElement][] = []
  if (verdict && latest) {
    facts.push(['Latest', <Text color={TONE[verdict.tone]}>{TONE_GLYPH[verdict.tone]} {verdict.text.split(' · ')[0]}</Text>])
    facts.push(['Subject', <Text>{latest.run.subject}</Text>])
    if (counts) {
      facts.push(['Blockers', <Text color={counts.Blocker ? TONE.bad : MUTED}>{String(counts.Blocker)}</Text>])
      facts.push(['Should fix', <Text color={counts['Should fix'] ? TONE.warn : MUTED}>{String(counts['Should fix'])}</Text>])
      facts.push(['Also noted', <Text>{String((counts['Test improvement'] ?? 0) + (counts['Follow-up'] ?? 0))}</Text>])
      facts.push(['Risk', <Badge tone={latest.review!.verdict.risk === 'H' ? 'bad' : latest.review!.verdict.risk === 'M' ? 'warn' : 'neutral'}>{latest.review!.verdict.risk}</Badge>])
    }
    facts.push(['Finished', <Text>{when(latest.run.finishedAt)}</Text>])
  } else {
    facts.push(['Latest', <Text color={MUTED}>no finished review yet</Text>])
  }
  facts.push(['Running', going.length ? <Text color={C.info}>{going.length} review{going.length === 1 ? '' : 's'}</Text> : <Text color={MUTED}>none</Text>])
  facts.push(['Runs', <Text>{String(runs.length)}</Text>])
  const sideInner = sideWidth - PANE_X

  return (
    <Shell width={width} height={height} crumb="home" mode="HOME" keys={HELP.home} hide={hide} statusRight={`${at + 1}/${all.length}`} commands={commands(actions, open, describe)}>
      <Box flexDirection="row" width={body.width} height={body.height}>
        <Pane title={runs.length ? 'What do you want to do?' : 'No reviews here yet'} width={mainWidth} height={body.height} focused>
          {rows.slice(Math.max(0, rowOf(at, actions.length) - visible + 2), Math.max(0, rowOf(at, actions.length) - visible + 2) + visible)}
        </Pane>
        {twoPanes ? (
          <Pane title="This repository" width={sideWidth} height={body.height}>
            {facts.slice(0, Math.max(1, body.height - PANE_Y)).map(([label, value]) => (
              <Box key={label} width={sideInner} height={1} justifyContent="space-between">
                <Text color={MUTED}>{label}</Text>
                {value}
              </Box>
            ))}
          </Pane>
        ) : null}
      </Box>
    </Shell>
  )
}

/** The row an entry starts on: two rows per action, then a gap and a heading, then one per run. */
function rowOf(index: number, actions: number): number {
  return index < actions ? index * 2 + 1 : actions * 2 + 2 + (index - actions)
}

function commands(actions: Action[], open: (a: Action) => void, describe: (a: Action) => { title: string }): Command[] {
  return actions.map((action, i) => ({ id: `home:${action.kind}`, label: describe(action).title, key: String(i + 1), run: () => open(action) }))
}
