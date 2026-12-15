import { useEffect, useMemo, useRef, useState } from 'react'
import { Box, Text, useApp, useInput, useWindowSize } from 'ink'
import { copyText, type Copied } from './clipboard'
import { waitsForYou } from './model'
import { finishedText, notify } from './notify'
import { safeSource, type OpenedTarget, type ReviewSource, type RunSummary, type TargetSummary } from './source'
import { Home } from './screens/Home'
import { countOf, ReportBrowser, RUNS, STAGES, targetCrumb, targetTabs, verdictBadges, type ReportMemory } from './screens/ReportBrowser'
import { RunPicker } from './screens/RunPicker'
import { POLL_MS, RunProgress, type StagesMemory } from './screens/RunProgress'
import { Settings } from './screens/Settings'
import { safeSetup, type SetupSource } from './setup'
import { StartWizard, type StartedNote } from './screens/StartWizard'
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
 * The screens. A target (a PR, commits, a commit, uncommitted work) is one
 * screen, its review (#154): the findings of all its runs, merged, the newest
 * finished run's report tabs, its runs, then Stages, of the run `run` (the
 * newest when unset). `tab` is the open tab by name, so the report's tabs
 * arriving in front of Runs when a run finishes leave you where you were.
 */
type Screen =
  | { name: 'home' }
  | { name: 'picker' }
  | { name: 'run'; pr: number; tab: string; run?: string }
  | { name: 'start' }
  | { name: 'settings' }
  | { name: 'usage' }

const NAV_OF: Record<Screen['name'], NavId> = { home: 'home', picker: 'history', run: 'run', start: 'start', settings: 'settings', usage: 'usage' }

/** A run still going, as history and the run commands read it. */
const going_ = (run: RunSummary) => run.state !== 'finished' && run.state !== 'abandoned'

/**
 * The tab a target's review opens on. With a run named: its stages while it
 * goes, else Runs with it selected. Otherwise Stages while its newest run
 * goes, else its first tab (Findings, or a QA run's hand-off).
 */
function defaultTab(target: OpenedTarget, run?: string): string {
  const named = run && target.runs.find((one) => one.id === run)
  if (named) return going_(named) ? STAGES : RUNS
  const newest = target.runs.at(-1)
  return newest && going_(newest) ? STAGES : targetTabs(target)[0]
}

/**
 * The TUI. With `home` it opens on Home; otherwise on the review of the
 * target `initial` (with its run `run` selected), the start wizard on
 * `start`, or history when there is none of them.
 * Every screen opened from there goes on a stack, and esc goes back down it.
 * `starter` is what the start wizard previews and runs with; without one
 * no new review can start. `setup` is what settings and doctor read; without
 * one they don't open. `repo` names the checkout in the header. `size` fixes
 * the screen size (tests); otherwise it follows the terminal. `pollMs` and
 * `measureMs` set how often run progress reads the database and the logs;
 * `pollMs` is also how often home, history and the review check whether
 * anything else (a shell, an agent, a run) changed the database, and read
 * again when it did (`changeMark`).
 */
export function App({ source: given, starter: givenStarter, setup: givenSetup, initial, start, home, repo, size, pollMs, measureMs, copy, notify: notifyWith, release }: {
  source: ReviewSource
  starter?: Starter
  setup?: SetupSource
  /** The target whose review opens first, by its `pr`, and the run to select in it. */
  initial?: { pr: number; run?: string }
  start?: boolean
  home?: boolean
  repo?: string
  size?: Size
  pollMs?: number
  measureMs?: number
  /** The clipboard every screen's `c` and `C` copy to (clipboard.ts); tests give their own. */
  copy?: (text: string, name: string) => Copied
  /** How the terminal is told a review you watched finished (notify.ts); tests give their own. */
  notify?: (text: string) => void
  /** Whether a newer ReviewKit release is out, as one line for Home (update.ts); tests give their own. Absent: not checked. */
  release?: () => Promise<string | undefined>
}) {
  const notifyFinished = notifyWith ?? notify
  // A newer release is said once, on Home, when the check answers; it never holds anything up.
  const [newRelease, setNewRelease] = useState<string | undefined>(undefined)
  useEffect(() => {
    let live = true
    release?.().then((line) => { if (live) setNewRelease(line) }, () => {})
    return () => { live = false }
  }, [release])
  // Everything the screens draw from the source and the starter passes through sanitize, here, once.
  const source = useMemo(() => safeSource(given), [given])
  const starter = useMemo(() => givenStarter && safeStarter(givenStarter), [givenStarter])
  const setup = useMemo(() => givenSetup && safeSetup(givenSetup), [givenSetup])
  const terminal = useWindowSize()
  const width = size?.columns ?? terminal.columns ?? 80
  const height = size?.rows ?? terminal.rows ?? 24
  /** The review open: its target, read again after a decision, a run command, or a run finishing. */
  const [opened, setOpened] = useState<OpenedTarget | undefined>(() => {
    if (!initial) return undefined
    try { return source.openTarget(initial.pr) } catch { return undefined }
  })
  const [stack, setStack] = useState<Screen[]>(() => [
    home ? { name: 'home' }
      : initial && opened ? { name: 'run', pr: initial.pr, tab: defaultTab(opened, initial.run), ...(initial.run ? { run: initial.run } : {}) }
        : start && givenStarter ? { name: 'start' } : { name: 'picker' },
  ])
  /** Per target, what its review keeps while another tab is open: each list tab's cursor, and each run's selected stage and tokens measured. */
  const memories = useRef(new Map<number, { report: ReportMemory; stages: Map<string, StagesMemory> }>())
  const memoryOf = (pr: number) => {
    if (!memories.current.has(pr)) memories.current.set(pr, { report: { cursors: {} }, stages: new Map() })
    return memories.current.get(pr)!
  }
  const stagesMemory = (pr: number, id: string) => {
    const { stages } = memoryOf(pr)
    if (!stages.has(id)) stages.set(id, {})
    return stages.get(id)!
  }
  /** The review last open, by its target, for the sidebar's Review. */
  const lastReview = useRef<number | undefined>(initial?.pr)
  const screen = stack[stack.length - 1]
  const [runs, setRuns] = useState<RunSummary[]>(() => [...source.active(), ...source.recent()])
  const [targets, setTargets] = useState<TargetSummary[]>(() => source.targets())
  const [error, setError] = useState<string>()
  const [navFocused, setNavFocused] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)

  // Counts each read of the lists, so what Home derives from a finished run (its tasks) is read again with them.
  const [listings, setListings] = useState(0)
  const list = () => {
    setRuns([...source.active(), ...source.recent()])
    setTargets(source.targets())
    setListings((n) => n + 1)
  }
  /** Read a target's review again, or say why it can't be read. */
  const load = (pr: number): OpenedTarget | undefined => {
    try {
      const target = source.openTarget(pr)
      setOpened(target)
      return target
    } catch (failed) {
      setError((failed as Error).message)
      return undefined
    }
  }
  /**
   * Open a screen over this one. The stack holds one screen of each kind: a
   * screen already on it moves to the top, so esc never walks through the
   * same screen twice and still goes back to where you came from. Settings is
   * a look aside: leaving it for another screen takes it off the stack.
   */
  const push = (next: Screen) => {
    setNavFocused(false)
    setStack((all) => {
      // Empty when the start wizard was the first screen and its run replaces it (started).
      const base = all.at(-1)?.name === 'settings' && next.name !== 'settings' ? all.slice(0, -1) : all
      return [...base.filter((s) => s.name !== next.name), next]
    })
  }
  /** Back to the screen underneath, or to `fallback` when this is the first. */
  const back = (fallback: () => void) => () => {
    if (stack.length > 1) {
      const under = stack[stack.length - 2]
      if (under.name === 'picker' || under.name === 'home') list()
      if (under.name === 'run' && opened?.pr !== under.pr) load(under.pr)
      setStack((all) => all.slice(0, -1))
    } else fallback()
  }
  const pick = () => { list(); setError(undefined); push({ name: 'picker' }) }
  const settings = setup ? () => push({ name: 'settings' }) : undefined
  const usage = () => { setError(undefined); push({ name: 'usage' }) }
  /**
   * Open a target's review, on `tab` or its default (defaultTab), with the run
   * `run` selected; `report` opens it on its first report tab (Findings, or a
   * QA run's hand-off), even while a newer run goes. When it can't be read,
   * history opens, with why under it, wherever this was asked from.
   */
  const review = (pr: number, { run, tab, report }: { run?: string; tab?: string; report?: boolean } = {}) => {
    setError(undefined)
    const target = load(pr)
    if (!target) {
      // Not through pick, which clears the error load just set.
      list()
      return push({ name: 'picker' })
    }
    lastReview.current = pr
    push({ name: 'run', pr, tab: tab ?? (report ? targetTabs(target)[0] : defaultTab(target, run)), ...(run ? { run } : {}) })
  }
  /** A run's target, from the runs listed. */
  const prOf = (id: string) => runs.find((run) => run.id === id)?.pr
  const report = (id: string) => { const pr = prOf(id); if (pr !== undefined) review(pr, { report: true }) }
  const follow = (id: string) => { const pr = prOf(id); if (pr !== undefined) review(pr, { run: id, tab: STAGES }) }
  const newReview = starter ? () => { setError(undefined); push({ name: 'start' }) } : undefined
  /** What the wizard said about the run it started, for that run's Stages to show once (#161). */
  const startedNote = useRef<{ id: string; note: StartedNote }>(undefined)
  /** The wizard set a run up: its Stages replace the wizard, with what it said. */
  const started = (id: string, note: StartedNote) => {
    list()
    const pr = source.active().find((run) => run.id === id)?.pr ?? source.recent().find((run) => run.id === id)?.pr
    startedNote.current = { id, note }
    setStack((all) => all.filter((s) => s.name !== 'start'))
    if (pr === undefined) { setError(`${note.text} (run ${id} isn't listed yet: r opens history)`); return push({ name: 'picker' }) }
    review(pr, { run: id, tab: STAGES })
  }
  const goHome = () => {
    list()
    setNavFocused(false)
    setStack((all) => {
      const at = all.findIndex((s) => s.name === 'home')
      return at >= 0 ? all.slice(0, at + 1) : [{ name: 'home' }]
    })
  }

  // Another process changed the database: an agent dismissed a finding, a shell recorded a check, a run moved on.
  // Home, history and the open review read again, so what they show is never stale for long (#158).
  const watched = screen.name === 'home' || screen.name === 'picker' || screen.name === 'run'
  const refresh = useRef<() => void>(() => {})
  refresh.current = () => {
    list()
    if (screen.name === 'run' && opened?.pr === screen.pr) load(screen.pr)
  }
  // The mark last seen outlives the watch: a change made while Usage, Settings or the wizard was open shows on the way back.
  const seen = useRef<{ source: ReviewSource; mark: string } | undefined>(undefined)
  useEffect(() => {
    if (!watched || !source.changeMark) return
    const check = () => {
      let now: string
      try { now = source.changeMark!() } catch { return }
      const last = seen.current
      seen.current = { source, mark: now }
      if (last?.source === source && last.mark !== now) refresh.current()
    }
    check()
    const timer = setInterval(check, pollMs ?? POLL_MS)
    return () => clearInterval(timer)
  }, [watched, source, pollMs])

  /**
   * The runs whose stages you saw going (RunProgress says so, from what it
   * read, never from a target read earlier), and those the terminal already
   * told you finished. One you watched tells you when it finishes even if you
   * moved to another screen meanwhile (seen when the lists are read again);
   * only one you still watch also opens its report (onFinished). The text
   * names the run's subject as the runs list it, whichever way it is seen.
   */
  const watching = useRef(new Set<string>())
  const told = useRef(new Set<string>())
  const tell = (id: string, subject: string) => {
    if (told.current.has(id)) return
    told.current.add(id)
    notifyFinished(finishedText(subject))
  }
  useEffect(() => {
    for (const run of runs) if (run.state === 'finished' && watching.current.has(run.id)) tell(run.id, run.subject)
  }, [runs])

  const going = runs.filter((run) => run.state !== 'finished')
  const finished = runs.filter((run) => run.state === 'finished')
  /** The targets with a run still going, each once, as the runs list them. */
  const goingTargets = [...new Set(going.filter(going_).map((run) => run.pr))]
  /** On a review, the next target with a run still going after it, so Review reaches each of them (two reviews at once). */
  const nextGoing = (() => {
    if (screen.name !== 'run') return undefined
    const after = goingTargets.slice(goingTargets.indexOf(screen.pr) + 1)
    return [...after, ...goingTargets].find((pr) => pr !== screen.pr)
  })()
  const latest = useMemo(() => {
    if (!finished[0]) return undefined
    if (opened?.latest?.run.id === finished[0].id) return opened.latest
    try { return source.open(finished[0].id) } catch { return undefined }
  }, [finished[0]?.id, opened, source, listings])

  // No New review entry: ctrl-n starts one from any screen, and Home's first entry does too.
  const nav: NavEntry[] = [
    { id: 'home', label: 'Home' },
    // Live while a run works; one that only waits for you isn't running (#153).
    {
      id: 'run',
      label: 'Review',
      live: going.some((run) => !waitsForYou(run)),
      // The reviews Review goes through, so the count and the key agree.
      liveCount: goingTargets.length,
      ...(nextGoing !== undefined ? { again: `Go to the next review still going: ${targets.find((t) => t.pr === nextGoing)?.subject ?? `#${nextGoing}`}` } : {}),
      ...(runs.length || screen.name === 'run' ? {} : { reason: 'no review yet' }),
    },
    { id: 'history', label: 'History' },
    { id: 'usage', label: 'Usage' },
    { id: 'settings', label: 'Settings', ...(setup ? {} : { reason: 'settings can’t be read here' }) },
  ]
  const go = (id: NavId) => {
    switch (id) {
      case 'home': return goHome()
      case 'start': return newReview?.()
      // The review last open, else the target of the run still going, else of the latest finished.
      // On a review already: the next one with a run working, when there is one.
      case 'run': {
        if (screen.name === 'run') return nextGoing !== undefined ? review(nextGoing) : undefined
        const open = stack.find((s): s is Extract<Screen, { name: 'run' }> => s.name === 'run')
        if (open) {
          if (opened?.pr !== open.pr) load(open.pr)
          return push(open)
        }
        const pr = lastReview.current ?? going[0]?.pr ?? finished[0]?.pr
        return pr !== undefined ? review(pr) : undefined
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

  /** A target's review: Findings, the report's tabs, Runs, then Stages of the selected run, all in one strip. */
  function reviewScreen(at: Extract<Screen, { name: 'run' }>) {
    const target = opened?.pr === at.pr ? opened : undefined
    // A review that can't be read now: history, with why under it.
    if (!target) return undefined
    const memory = memoryOf(at.pr)
    const reload = () => { list(); load(at.pr) }
    const strip = targetTabs(target).map((label) => ({ label, count: countOf(label, target) }))
    const index = Math.max(0, strip.findIndex((t) => t.label === at.tab))
    const setAt = (change: Partial<Extract<Screen, { name: 'run' }>>) => setStack((all) => all.map((s) => (s === at ? { ...at, ...change } : s)))
    const onTab = (i: number) => setAt({ tab: strip[i].label })
    const onBack = back(pick)
    // Stages shows the run selected on Runs, else the newest.
    const stagesRun = target.runs.find((run) => run.id === at.run) ?? target.runs.at(-1)!
    // Off Runs, x, F and R act on the newest run still going, else on the run whose stages are open.
    const commandRun = [...target.runs].reverse().find(going_) ?? stagesRun
    if (strip[index].label !== STAGES) {
      return (
        <ReportBrowser
          key={`target:${at.pr}`}
          target={target}
          source={source}
          width={width}
          height={height}
          onPick={pick}
          onBack={onBack}
          onReload={reload}
          onSettings={settings}
          strip={strip}
          tab={index}
          onTab={onTab}
          memory={memory.report}
          stagesRun={stagesRun.id}
          onStages={(id) => setAt({ run: id, tab: STAGES })}
          commandRun={commandRun}
        />
      )
    }
    return (
      <RunProgress
        key={`stages:${stagesRun.id}`}
        source={source}
        id={stagesRun.id}
        width={width}
        height={height}
        pollMs={pollMs}
        measureMs={measureMs}
        onPick={pick}
        onBack={onBack}
        onSettings={settings}
        // With more than one run, the Stages tab names whose they are.
        strip={strip.map((tab) => (tab.label === STAGES ? { label: STAGES, ...(target.runs.length > 1 ? { count: `run ${stagesRun.id.split('-').pop()}` } : {}) } : tab))}
        onTab={onTab}
        memory={stagesMemory(at.pr, stagesRun.id)}
        header={target.latest?.review ? verdictBadges(target.latest.review, width) : undefined}
        crumb={targetCrumb(target)}
        // Found finished (now, or when it opened) before the review knew: read the target again, so its findings and report join.
        // Seen finishing while you watched its stages: its report opens on its first tab, and the terminal tells you.
        onFinished={(watched) => {
          if (!watched) return stagesRun.state !== 'finished' ? reload() : undefined
          list()
          const fresh = load(at.pr)
          const first = fresh && targetTabs(fresh)[0]
          if (first && first !== RUNS && first !== STAGES) setAt({ tab: first })
          tell(stagesRun.id, stagesRun.subject)
        }}
        onGoing={() => { watching.current.add(stagesRun.id) }}
        notice={takeNote(stagesRun.id)}
        onChanged={reload}
      />
    )
  }

  /** The wizard's note for this run's Stages, once: the next draw has none. */
  function takeNote(id: string): StartedNote | undefined {
    const held = startedNote.current
    if (held?.id !== id) return undefined
    // RunProgress takes it as its first toast, when it mounts: a later visit to the tab doesn't say it again.
    startedNote.current = undefined
    return held.note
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
          release={newRelease}
        />
      )
    }

    if (screen.name === 'start' && starter) {
      return (
        <StartWizard
          starter={starter}
          drive={source.drive}
          runOf={(id) => source.active().find((run) => run.id === id)}
          planLoad={source.planLoad}
          prCodeQuestion={source.prCodeQuestion && (() => source.prCodeQuestion!())}
          allowPrCode={source.allowPrCode}
          onStarted={started}
          width={width}
          height={height}
          onBack={back(() => { list(); setStack([{ name: 'picker' }]) })}
        />
      )
    }

    if (screen.name === 'settings' && setup) {
      return <Settings setup={setup} width={width} height={height} onBack={back(() => setStack([{ name: 'picker' }]))} onPick={pick} />
    }

    if (screen.name === 'run') {
      const shown = reviewScreen(screen)
      if (shown) return shown
    }

    if (screen.name === 'usage') {
      return <Usage source={source} width={width} height={height} onBack={back(pick)} onPick={pick} onSettings={settings} />
    }

    {
      const under = stack[stack.length - 2]
      return (
        <Box flexDirection="column">
          <RunPicker
            targets={targets}
            source={source}
            current={under?.name === 'run' ? under.pr : undefined}
            width={width}
            height={error ? height - 1 : height}
            onOpen={(pr) => review(pr)}
            onChanged={list}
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
