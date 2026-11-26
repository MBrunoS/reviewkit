import { useMemo, useState } from 'react'
import { Box, Text, useApp, useInput, useWindowSize } from 'ink'
import { sanitize } from './model'
import { safeSource, type OpenedRun, type ReviewSource, type RunSummary } from './source'
import { ReportBrowser } from './screens/ReportBrowser'
import { RunPicker } from './screens/RunPicker'
import { RunProgress } from './screens/RunProgress'
import { TONE } from './theme'

export interface Size { columns: number; rows: number }

/** Below this the header and footer don't fit, so the screens say so instead of drawing a garbled frame. */
export const MIN_SIZE: Size = { columns: 40, rows: 10 }

function TooSmall({ width }: { width: number }) {
  const { exit } = useApp()
  useInput((input) => { if (input === 'q') exit() })
  return <Text wrap="wrap">{`Terminal too small for the review browser: ${MIN_SIZE.columns}×${MIN_SIZE.rows} at least. Enlarge it, or q to quit.`.slice(0, width * 4)}</Text>
}

type Screen = { name: 'picker' } | { name: 'browser' } | { name: 'progress'; id: string }

/**
 * The TUI: the report browser on `initial`, run progress on `watch` (a run
 * still going), or the run picker when there is neither. `size` fixes the
 * screen size (tests); otherwise it follows the terminal. `pollMs` and
 * `measureMs` set how often run progress reads the database and the logs.
 */
export function App({ source: given, initial, watch, size, pollMs, measureMs }: {
  source: ReviewSource
  initial?: OpenedRun
  watch?: string
  size?: Size
  pollMs?: number
  measureMs?: number
}) {
  // Everything the screens draw from the source passes through sanitize, here, once.
  const source = useMemo(() => safeSource(given), [given])
  const terminal = useWindowSize()
  const width = size?.columns ?? terminal.columns ?? 80
  const height = size?.rows ?? terminal.rows ?? 24
  const [opened, setOpened] = useState(() => initial && sanitize(initial))
  const [screen, setScreen] = useState<Screen>(() => (watch !== undefined ? { name: 'progress', id: watch } : initial ? { name: 'browser' } : { name: 'picker' }))
  const [runs, setRuns] = useState<RunSummary[]>(() => (screen.name === 'picker' ? [...source.active(), ...source.recent()] : []))
  const [error, setError] = useState<string>()
  // Where esc in the picker goes back to: the screen it was opened from.
  const [back, setBack] = useState<Screen>()

  const list = () => setRuns([...source.active(), ...source.recent()])
  const pick = () => { list(); setBack(screen); setScreen({ name: 'picker' }) }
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

  if (screen.name === 'progress') {
    return <RunProgress key={screen.id} source={source} id={screen.id} width={width} height={height} pollMs={pollMs} measureMs={measureMs} onReport={report} onPick={pick} />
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
          onBack={back && back.name !== 'picker' ? () => setScreen(back) : undefined}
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
    />
  )
}
