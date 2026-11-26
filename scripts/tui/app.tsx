import { useMemo, useState } from 'react'
import { Box, Text, useApp, useInput, useWindowSize } from 'ink'
import { sanitize } from './model'
import { safeSource, type OpenedRun, type ReviewSource } from './source'
import { ReportBrowser } from './screens/ReportBrowser'
import { RunPicker } from './screens/RunPicker'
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
 * The TUI: the report browser on `initial`, or the run picker when there is
 * none. `size` fixes the screen size (tests); otherwise it follows the terminal.
 */
export function App({ source: given, initial, size }: { source: ReviewSource; initial?: OpenedRun; size?: Size }) {
  // Everything the screens draw from the source passes through sanitize, here, once.
  const source = useMemo(() => safeSource(given), [given])
  const terminal = useWindowSize()
  const width = size?.columns ?? terminal.columns ?? 80
  const height = size?.rows ?? terminal.rows ?? 24
  const [opened, setOpened] = useState(() => initial && sanitize(initial))
  const [picking, setPicking] = useState(!initial)
  const [recent, setRecent] = useState(() => (initial ? [] : source.recent()))
  const [error, setError] = useState<string>()

  if (width < MIN_SIZE.columns || height < MIN_SIZE.rows) return <TooSmall width={width} />

  if (picking || !opened) {
    return (
      <Box flexDirection="column">
        <RunPicker
          runs={recent}
          current={opened?.run.id}
          width={width}
          height={error ? height - 1 : height}
          onOpen={(id) => {
            try {
              setOpened(source.open(id))
              setPicking(false)
              setError(undefined)
            } catch (e) {
              setError((e as Error).message)
            }
          }}
          onBack={opened ? () => setPicking(false) : undefined}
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
      onPick={() => { setRecent(source.recent()); setPicking(true) }}
      onReload={() => setOpened(source.open(opened.run.id))}
    />
  )
}
