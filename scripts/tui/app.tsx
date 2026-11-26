import { useMemo, useRef, useState } from 'react'
import { Box, Text, useApp, useInput, useWindowSize } from 'ink'
import { copyText, type Copied } from './clipboard'
import { sanitize } from './model'
import { safeSource, type OpenedRun, type ReviewSource, type RunSummary } from './source'
import { Home } from './screens/Home'
import { countOf, ReportBrowser, reviewCrumb, tabsOf, verdictBadges, type ReportMemory } from './screens/ReportBrowser'
import { RunPicker } from './screens/RunPicker'
import { RunProgress, type StagesMemory } from './screens/RunProgress'
import { Settings } from './screens/Settings'
import { safeSetup, type SetupSource } from './setup'
import { StartWizard } from './screens/StartWizard'
import { Usage } from './screens/Usage'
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

/**
 * The screens. A run, finished or still going, is one screen: its review, with
 * the report's tabs once it is finished, then Stages. `tab` is the open tab by
 * name, so the report's tabs arriving in front of Stages when a run finishes
 * leave you where you were.
 */
type Screen =
  | { name: 'home' }
  | { name: 'picker' }
  | { name: 'run'; id: string; tab: string }
  | { name: 'start' }
  | { name: 'settings' }
  | { name: 'usage' }

const NAV_OF: Record<Screen['name'], NavId> = { home: 'home', picker: 'history', run: 'run', start: 'start', settings: 'settings', usage: 'usage' }

/** The tab a run's review opens on: the report's first for a finished run with one, else Stages. */
const STAGES = 'Stages'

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
  /** The clipboard every screen's `c` and `C` copy to (clipboard.ts); tests give their own. */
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
      : watch !== undefined ? { name: 'run', id: watch, tab: STAGES }
        : initial ? { name: 'run', id: initial.run.id, tab: tabsOf(initial.review)[0] }
          : start && givenStarter ? { name: 'start' } : { name: 'picker' },
  ])
  /** Per run, what its review keeps while another tab is open: the report's cursors, the selected stage, the tokens measured. */
  const memories = useRef(new Map<string, { report: ReportMemory; stages: StagesMemory }>())
  const memoryOf = (id: string) => {
    if (!memories.current.has(id)) memories.current.set(id, { report: { cursors: {} }, stages: {} })
    return memories.current.get(id)!
  }
  /** The review last open, for the sidebar's Review. */
  const lastReview = useRef<string | undefined>(initial?.run.id ?? watch)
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
      if (under.name === 'run' && opened?.run.id !== under.id) {
        try { setOpened(source.open(under.id)) } catch { /* a run still going has no report yet: its Stages show */ }
      }
      setStack((all) => all.slice(0, -1))
    } else fallback()
  }
  const pick = () => { list(); setError(undefined); push({ name: 'picker' }) }
  const settings = setup ? () => push({ name: 'settings' }) : undefined
  const usage = () => { setError(undefined); push({ name: 'usage' }) }
  /**
   * Open a run's review on `tab`, or its default: the report's first tab for a
   * finished run, Stages for one still going (or one that stopped without a
   * report, which `open` refuses).
   */
  const review = (id: string, tab?: string) => {
    setError(undefined)
    lastReview.current = id
    let first = STAGES
    try {
      const run = source.open(id)
      setOpened(run)
      first = tabsOf(run.review)[0]
    } catch { /* not finished: Stages */ }
    push({ name: 'run', id, tab: tab ?? first })
  }
  const report = (id: string) => review(id)
  const follow = (id: string) => review(id, STAGES)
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

  // No New review entry: ctrl-n starts one from any screen, and Home's first entry does too.
  const nav: NavEntry[] = [
    { id: 'home', label: 'Home' },
    { id: 'run', label: 'Review', live: going.length > 0, ...(runs.length || screen.name === 'run' ? {} : { reason: 'no review yet' }) },
    { id: 'history', label: 'History' },
    { id: 'usage', label: 'Usage' },
    { id: 'settings', label: 'Settings', ...(setup ? {} : { reason: 'settings can’t be read here' }) },
  ]
  const go = (id: NavId) => {
    switch (id) {
      case 'home': return goHome()
      case 'start': return newReview?.()
      // The review last open, else the run still going, else the latest finished.
      case 'run': {
        if (screen.name === 'run') return
        const open = stack.find((s): s is Extract<Screen, { name: 'run' }> => s.name === 'run')
        if (open) return push(open)
        const id = lastReview.current ?? going[0]?.id ?? finished[0]?.id
        return id ? review(id) : undefined
      }
      case 'history': return pick()
      case 'usage': return usage()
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
    copy: copy ?? copyText,
    // ctrl-n everywhere but the start wizard itself.
    newReview: screen.name === 'start' ? undefined : { run: newReview, reason: starter ? undefined : 'no review can start here' },
    // `u` everywhere but Usage itself, the start wizard and settings, where `u` undoes a change.
    usage: screen.name === 'usage' || screen.name === 'start' || screen.name === 'settings' ? undefined : usage,
  }

  /** A run's review: the report's tabs while it has one, then Stages, all in one strip. */
  function reviewScreen(at: Extract<Screen, { name: 'run' }>) {
    const memory = memoryOf(at.id)
    const report = opened?.run.id === at.id ? opened : undefined
    const strip = [
      ...(report ? tabsOf(report.review).map((t) => ({ label: t, count: countOf(t, report.review) })) : []),
      { label: STAGES },
    ]
    const index = Math.max(0, strip.findIndex((t) => t.label === at.tab))
    const onTab = (i: number) => setStack((all) => all.map((s) => (s === at ? { ...at, tab: strip[i].label } : s)))
    const onBack = back(pick)
    if (report && strip[index].label !== STAGES) {
      return (
        <ReportBrowser
          key={report.run.id}
          opened={report}
          source={source}
          width={width}
          height={height}
          onPick={pick}
          onBack={onBack}
          onReload={() => setOpened(source.open(report.run.id))}
          onSettings={settings}
          strip={strip}
          tab={index}
          onTab={onTab}
          memory={memory.report}
        />
      )
    }
    return (
      <RunProgress
        key={at.id}
        source={source}
        id={at.id}
        width={width}
        height={height}
        pollMs={pollMs}
        measureMs={measureMs}
        onPick={pick}
        onBack={onBack}
        onSettings={settings}
        strip={strip}
        onTab={onTab}
        memory={memory.stages}
        header={report ? verdictBadges(report.review, width) : undefined}
        crumb={report ? reviewCrumb(report) : undefined}
        // Found finished (now, or when it opened): load its report once, so its tabs join the strip.
        onFinished={() => {
          if (opened?.run.id === at.id) return
          list()
          try { setOpened(source.open(at.id)) } catch { /* finished without a review.json: Stages only */ }
        }}
      />
    )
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
          onStarted={(id) => { list(); lastReview.current = id; setStack((all) => [...all.slice(0, -1), { name: 'run', id, tab: STAGES }]) }}
        />
      )
    }

    if (screen.name === 'settings' && setup) {
      return <Settings setup={setup} width={width} height={height} onBack={back(() => setStack([{ name: 'picker' }]))} onPick={pick} />
    }

    if (screen.name === 'run') return reviewScreen(screen)

    if (screen.name === 'usage') {
      return <Usage source={source} width={width} height={height} onBack={back(pick)} onPick={pick} onSettings={settings} />
    }

    {
      const under = stack[stack.length - 2]
      return (
        <Box flexDirection="column">
          <RunPicker
            runs={runs}
            current={under?.name === 'run' ? under.id : undefined}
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
  })()

  return <ShellContext.Provider value={shell}>{content}</ShellContext.Provider>
}
