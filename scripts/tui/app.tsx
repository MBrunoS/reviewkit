import { useMemo, useState } from 'react'
import { Box, Text, useApp, useInput, useWindowSize } from 'ink'
import { sanitize } from './model'
import { safeSource, type OpenedRun, type ReviewSource, type RunSummary } from './source'
import { ReportBrowser } from './screens/ReportBrowser'
import { RunPicker } from './screens/RunPicker'
import { RunProgress } from './screens/RunProgress'
import { Settings } from './screens/Settings'
import { safeSetup, type SetupSource } from './setup'
import { StartWizard } from './screens/StartWizard'
import { safeStarter, type Starter } from './start-preview'
import { TONE } from './theme'

export interface Size { columns: number; rows: number }

/** Below this the header and footer don't fit, so the screens say so instead of drawing a garbled frame. */
export const MIN_SIZE: Size = { columns: 40, rows: 10 }

function TooSmall({ width }: { width: number }) {
  const { exit } = useApp()
  useInput((input) => { if (input === 'q') exit() })
  return <Text wrap="wrap">{`Terminal too small for the review browser: ${MIN_SIZE.columns}×${MIN_SIZE.rows} at least. Enlarge it, or q to quit.`.slice(0, width * 4)}</Text>
}

type Screen = { name: 'picker' } | { name: 'browser' } | { name: 'progress'; id: string } | { name: 'start' } | { name: 'settings' }

/**
 * The TUI: the report browser on `initial`, run progress on `watch` (a run
 * still going), the start wizard on `start`, or history (the run picker) when
 * there is none of them. `starter` is what the start wizard previews and runs
 * with; without one history offers no new review. `setup` is what settings
 * and doctor read; without one `s` opens nothing. `size` fixes the screen size
 * (tests); otherwise it follows the terminal. `pollMs` and `measureMs` set
 * how often run progress reads the database and the logs.
 */
export function App({ source: given, starter: givenStarter, setup: givenSetup, initial, watch, start, size, pollMs, measureMs }: {
  source: ReviewSource
  starter?: Starter
  setup?: SetupSource
  initial?: OpenedRun
  watch?: string
  start?: boolean
  size?: Size
  pollMs?: number
  measureMs?: number
}) {
  // Everything the screens draw from the source and the starter passes through sanitize, here, once.
  const source = useMemo(() => safeSource(given), [given])
  const starter = useMemo(() => givenStarter && safeStarter(givenStarter), [givenStarter])
  const setup = useMemo(() => givenSetup && safeSetup(givenSetup), [givenSetup])
  const terminal = useWindowSize()
  const width = size?.columns ?? terminal.columns ?? 80
  const height = size?.rows ?? terminal.rows ?? 24
  const [opened, setOpened] = useState(() => initial && sanitize(initial))
  const [screen, setScreen] = useState<Screen>(() => (watch !== undefined ? { name: 'progress', id: watch } : initial ? { name: 'browser' }
    : start && givenStarter ? { name: 'start' } : { name: 'picker' }))
  const [runs, setRuns] = useState<RunSummary[]>(() => (screen.name === 'picker' || screen.name === 'start' ? [...source.active(), ...source.recent()] : []))
  const [error, setError] = useState<string>()
  // Where esc in the picker goes back to: the screen it was opened from.
  const [back, setBack] = useState<Screen>()
  // Where esc in settings goes back to.
  const [settingsBack, setSettingsBack] = useState<Screen>()

  const list = () => setRuns([...source.active(), ...source.recent()])
  const pick = () => {
    list()
    // From settings, history goes back where settings came from; settings opened from history keeps history's own way back.
    const from = screen.name === 'settings' ? settingsBack : screen
    if (from?.name !== 'picker') setBack(from)
    setScreen({ name: 'picker' })
  }
  const settings = setup ? () => { setSettingsBack(screen); setScreen({ name: 'settings' }) } : undefined
  const report = (id: string) => {
    try {
      setOpened(source.open(id))
      setBack(undefined)
      setScreen({ name: 'browser' })
      setError(undefined)
    } catch (e) {
      setError((e as Error).message)
      list()
      setScreen({ name: 'picker' })
    }
  }

  if (width < MIN_SIZE.columns || height < MIN_SIZE.rows) return <TooSmall width={width} />

  if (screen.name === 'start' && starter) {
    return (
      <StartWizard
        starter={starter}
        width={width}
        height={height}
        onBack={() => { list(); setBack(undefined); setScreen({ name: 'picker' }) }}
        onStarted={(id) => { setBack(undefined); setScreen({ name: 'progress', id }) }}
      />
    )
  }

  if (screen.name === 'settings' && setup) {
    return (
      <Settings
        setup={setup}
        width={width}
        height={height}
        onBack={() => { if (settingsBack?.name === 'picker') list(); setScreen(settingsBack ?? { name: 'picker' }) }}
        onPick={pick}
      />
    )
  }

  if (screen.name === 'progress') {
    return <RunProgress key={screen.id} source={source} id={screen.id} width={width} height={height} pollMs={pollMs} measureMs={measureMs} onReport={report} onPick={pick} onSettings={settings} />
  }

  if (screen.name === 'picker' || !opened) {
    return (
      <Box flexDirection="column">
        <RunPicker
          runs={runs}
          current={back?.name === 'progress' ? back.id : back?.name === 'browser' ? opened?.run.id : undefined}
          width={width}
          height={error ? height - 1 : height}
          onOpen={(id) => {
            const run = runs.find((r) => r.id === id)
            if (run && run.state !== 'finished') {
              setError(undefined)
              setBack(undefined)
              return setScreen({ name: 'progress', id })
            }
            report(id)
          }}
          onBack={back && back.name !== 'picker' && back.name !== 'start' ? () => setScreen(back) : undefined}
          onNew={starter ? () => { setError(undefined); setScreen({ name: 'start' }) } : undefined}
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
      onReload={() => setOpened(source.open(opened.run.id))}
      onSettings={settings}
    />
  )
}
