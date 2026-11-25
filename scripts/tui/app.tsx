import { useState } from 'react'
import { Box, Text, useWindowSize } from 'ink'
import type { OpenedRun, ReviewSource } from './source'
import { ReportBrowser } from './screens/ReportBrowser'
import { RunPicker } from './screens/RunPicker'
import { TONE } from './theme'

export interface Size { columns: number; rows: number }

/**
 * The TUI: the report browser on `initial`, or the run picker when there is
 * none. `size` fixes the screen size (tests); otherwise it follows the terminal.
 */
export function App({ source, initial, size }: { source: ReviewSource; initial?: OpenedRun; size?: Size }) {
  const terminal = useWindowSize()
  const width = Math.max(20, size?.columns ?? terminal.columns ?? 80)
  const height = Math.max(8, size?.rows ?? terminal.rows ?? 24)
  const [opened, setOpened] = useState(initial)
  const [picking, setPicking] = useState(!initial)
  const [recent, setRecent] = useState(() => (initial ? [] : source.recent()))
  const [error, setError] = useState<string>()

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
