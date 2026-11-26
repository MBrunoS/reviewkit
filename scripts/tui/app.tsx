import { useMemo, useState } from 'react'
import { Box, Text, useApp, useInput, useWindowSize } from 'ink'
import type { Copied } from './clipboard'
import { sanitize } from './model'
import { safeSource, type OpenedRun, type ReviewSource, type RunSummary } from './source'
import { Home } from './screens/Home'
import { ReportBrowser } from './screens/ReportBrowser'
import { RunPicker } from './screens/RunPicker'
import { RunProgress } from './screens/RunProgress'
import { Settings } from './screens/Settings'
import { safeSetup, type SetupSource } from './setup'
import { StartWizard } from './screens/StartWizard'
import { safeStarter, type Starter } from './start-preview'
import { ShellContext, type NavEntry, type NavId, type ShellState } from './components/Shell'
import { TONE } from './theme'

export interface Size { columns: number; rows: number }

/** Below this the header and footer don't fit, so the screens say so instead of drawing a garbled frame. */
export const MIN_SIZE: Size = { columns: 40, rows: 10 }

function TooSmall({ width }: { width: number }) {
  const { exit } = useApp()
  useInput((input) => { if (input === 'q') exit() })
  return <Text wrap="wrap">{`Terminal too small for the review browser: ${MIN_SIZE.columns}×${MIN_SIZE.rows} at least. Enlarge it, or q to quit.`.slice(0, width * 4)}</Text>
}

type Screen =
  | { name: 'home' }
  | { name: 'picker' }
  | { name: 'browser'; id: string }
  | { name: 'progress'; id: string }
  | { name: 'start' }
  | { name: 'settings' }

const NAV_OF: Record<Screen['name'], NavId> = { home: 'home', picker: 'history', browser: 'report', progress: 'progress', start: 'start', settings: 'settings' }

/**
 * The TUI. With `home` it opens on Home; otherwise on the report browser for
 * `initial`, run progress for `watch` (a run still going), the start wizard
 * on `start`, or history (the run picker) when there is none of them.
 * Every screen opened from there goes on a stack, and esc goes back down it.
 * `starter` is what the start wizard previews and runs with; without one
 * no new review can start. `setup` is what settings and doctor read; without
 * one they don't open. `repo` names the checkout in the header. `size` fixes
 * the screen size (tests); otherwise it follows the terminal. `pollMs` and
 * `measureMs` set how often run progress reads the database and the logs.
 */
export function App({ source: given, starter: givenStarter, setup: givenSetup, initial, watch, start, home, repo, size, pollMs, measureMs, copy }: {
  source: ReviewSource
  starter?: Starter
  setup?: SetupSource
  initial?: OpenedRun
  watch?: string
  start?: boolean
  home?: boolean
  repo?: string
  size?: Size
  pollMs?: number
  measureMs?: number
  /** The clipboard the report browser copies to (clipboard.ts); tests give their own. */
  copy?: (text: string, name: string) => Copied
}) {
  // Everything the screens draw from the source and the starter passes through sanitize, here, once.
  const source = useMemo(() => safeSource(given), [given])
  const starter = useMemo(() => givenStarter && safeStarter(givenStarter), [givenStarter])
  const setup = useMemo(() => givenSetup && safeSetup(givenSetup), [givenSetup])
  const terminal = useWindowSize()
  const width = size?.columns ?? terminal.columns ?? 80
  const height = size?.rows ?? terminal.rows ?? 24
  const [opened, setOpened] = useState(() => initial && sanitize(initial))
  const [stack, setStack] = useState<Screen[]>(() => [
    home ? { name: 'home' }
      : watch !== undefined ? { name: 'progress', id: watch }
        : initial ? { name: 'browser', id: initial.run.id }
          : start && givenStarter ? { name: 'start' } : { name: 'picker' },
  ])
  const screen = stack[stack.length - 1]
  const [runs, setRuns] = useState<RunSummary[]>(() => [...source.active(), ...source.recent()])
  const [error, setError] = useState<string>()
  const [navFocused, setNavFocused] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)

  const list = () => setRuns([...source.active(), ...source.recent()])
  /**
   * Open a screen over this one. The stack holds one screen of each kind: a
   * screen already on it moves to the top, so esc never walks through the
   * same screen twice and still goes back to where you came from. Settings is
   * a look aside: leaving it for another screen takes it off the stack.
   */
  const push = (next: Screen) => {
    setNavFocused(false)
    setStack((all) => {
      const base = all[all.length - 1].name === 'settings' && next.name !== 'settings' ? all.slice(0, -1) : all
      return [...base.filter((s) => s.name !== next.name), next]
    })
  }
  /** Back to the screen underneath, or to `fallback` when this is the first. */
  const back = (fallback: () => void) => () => {
    if (stack.length > 1) {
      const under = stack[stack.length - 2]
      if (under.name === 'picker' || under.name === 'home') list()
      if (under.name === 'browser' && opened?.run.id !== under.id) {
        try { setOpened(source.open(under.id)) } catch { /* history shows the error when it opens */ }
      }
      setStack((all) => all.slice(0, -1))
    } else fallback()
  }
  const pick = () => { list(); setError(undefined); push({ name: 'picker' }) }
  const settings = setup ? () => push({ name: 'settings' }) : undefined
  const report = (id: string) => {
    try {
      setOpened(source.open(id))
      setError(undefined)
      push({ name: 'browser', id })
    } catch (e) {
      setError((e as Error).message)
      list()
      push({ name: 'picker' })
    }
  }
  const follow = (id: string) => { setError(undefined); push({ name: 'progress', id }) }
  const newReview = starter ? () => { setError(undefined); push({ name: 'start' }) } : undefined
  const goHome = () => {
    list()
    setNavFocused(false)
    setStack((all) => {
      const at = all.findIndex((s) => s.name === 'home')
      return at >= 0 ? all.slice(0, at + 1) : [{ name: 'home' }]
    })
  }

  const going = runs.filter((run) => run.state !== 'finished')
  const finished = runs.filter((run) => run.state === 'finished')
  const latest = useMemo(() => {
    if (!finished[0]) return undefined
    if (opened?.run.id === finished[0].id) return opened
    try { return source.open(finished[0].id) } catch { return undefined }
  }, [finished[0]?.id, opened, source])

  const nav: NavEntry[] = [
    { id: 'home', label: 'Home' },
    { id: 'start', label: 'New review', ...(starter ? {} : { reason: 'no review can start here' }) },
    { id: 'report', label: 'Report', ...(finished.length || opened ? {} : { reason: 'no finished review yet' }) },
    { id: 'progress', label: 'Progress', live: going.length > 0, ...(going.length || screen.name === 'progress' ? {} : { reason: 'no run is going' }) },
    { id: 'history', label: 'History' },
    { id: 'settings', label: 'Settings', ...(setup ? {} : { reason: 'settings can’t be read here' }) },
  ]
  const go = (id: NavId) => {
    switch (id) {
      case 'home': return goHome()
      case 'start': return newReview?.()
      case 'report': return opened && screen.name !== 'browser' ? push({ name: 'browser', id: opened.run.id }) : finished[0] && report(finished[0].id)
      case 'progress': return going[0] && follow(going[0].id)
      case 'history': return pick()
      case 'settings': return settings?.()
    }
  }
  const shell: ShellState = {
    nav: width >= 80 ? nav : [],
    current: NAV_OF[screen.name],
    go,
    navFocused,
    setNavFocused,
    paletteOpen,
    setPaletteOpen,
    repo,
  }

  const content = (() => {
    if (width < MIN_SIZE.columns || height < MIN_SIZE.rows) return <TooSmall width={width} />

    if (screen.name === 'home') {
      return (
        <Home
          runs={runs}
          latest={latest}
          canStart={Boolean(starter)}
          canSettings={Boolean(setup)}
          width={width}
          height={height}
          onStart={() => newReview?.()}
          onFollow={follow}
          onReport={report}
          onHistory={pick}
          onSettings={() => settings?.()}
        />
      )
    }

    if (screen.name === 'start' && starter) {
      return (
        <StartWizard
          starter={starter}
          width={width}
          height={height}
          onBack={back(() => { list(); setStack([{ name: 'picker' }]) })}
          onStarted={(id) => { list(); setStack((all) => [...all.slice(0, -1), { name: 'progress', id }]) }}
        />
      )
    }

    if (screen.name === 'settings' && setup) {
      return <Settings setup={setup} width={width} height={height} onBack={back(() => setStack([{ name: 'picker' }]))} onPick={pick} />
    }

    if (screen.name === 'progress') {
      return <RunProgress key={screen.id} source={source} id={screen.id} width={width} height={height} pollMs={pollMs} measureMs={measureMs} onReport={report} onPick={pick} onBack={back(pick)} onSettings={settings} />
    }

    if (screen.name === 'picker' || !opened) {
      const under = stack[stack.length - 2]
      return (
        <Box flexDirection="column">
          <RunPicker
            runs={runs}
            current={under?.name === 'progress' ? under.id : under?.name === 'browser' ? under.id : undefined}
            width={width}
            height={error ? height - 1 : height}
            onOpen={(id) => {
              const run = runs.find((r) => r.id === id)
              if (run && run.state !== 'finished') return follow(id)
              report(id)
            }}
            onBack={stack.length > 1 && under?.name !== 'start' ? back(() => {}) : undefined}
            onNew={newReview}
            onSettings={settings}
          />
          {error ? <Text color={TONE.bad} wrap="truncate-end">{error}</Text> : null}
        </Box>
      )
    }
    return (
      <ReportBrowser
        key={opened.run.id}
        opened={opened}
        source={source}
        width={width}
        height={height}
        onPick={pick}
        onBack={back(pick)}
        onReload={() => setOpened(source.open(opened.run.id))}
        onSettings={settings}
        copy={copy}
      />
    )
  })()

  return <ShellContext.Provider value={shell}>{content}</ShellContext.Provider>
}
