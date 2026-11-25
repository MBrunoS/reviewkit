/** The fixed rows around a screen's body: header, tab bar, rule and footer. Each keeps flexShrink={0} so narrow terminals don't squash them. */
import type { ReactNode } from 'react'
import { Box, Text } from 'ink'
import { truncate, verdictOf, subjectText, type Review } from '../model'
import { ACCENT, GLYPH, MUTED, TONE, TONE_GLYPH } from '../theme'

export function Header({ review, runId, level, width }: { review?: Review; runId: string; level: string; width: number }) {
  const right = `run ${runId} · ${review?.level ?? level}`
  const left = review ? `ReviewKit · ${subjectText(review)} · ${review.title ?? ''}` : 'ReviewKit'
  const verdict = review && verdictOf(review)
  return (
    <Box flexDirection="column" flexShrink={0} width={width}>
      <Box height={1} width={width} justifyContent="space-between">
        <Text bold wrap="truncate-end">{truncate(left, Math.max(1, width - right.length - 2))}</Text>
        <Text color={MUTED}>{width >= 50 ? right : ''}</Text>
      </Box>
      <Box height={1} width={width}>
        {verdict
          ? <Text bold color={TONE[verdict.tone]} wrap="truncate-end">{TONE_GLYPH[verdict.tone]} {verdict.text}</Text>
          : <Text color={MUTED}> </Text>}
      </Box>
    </Box>
  )
}

export function TabBar({ tabs, active, width }: { tabs: readonly string[]; active: number; width: number }) {
  return (
    <Box height={1} width={width} flexShrink={0} gap={1}>
      {tabs.map((tab, i) => (
        <Text key={tab} bold={i === active} inverse={i === active} color={i === active ? ACCENT : undefined} wrap="truncate-end">
          {i === active ? '[' : ' '}{i + 1} {tab}{i === active ? ']' : ' '}
        </Text>
      ))}
    </Box>
  )
}

export function Rule({ width }: { width: number }) {
  return (
    <Box height={1} width={width} flexShrink={0}>
      <Text color={MUTED}>{GLYPH.rule.repeat(Math.max(0, width))}</Text>
    </Box>
  )
}

export function Footer({ width, left, right }: { width: number; left: ReactNode; right?: string }) {
  return (
    <Box height={1} width={width} flexShrink={0} justifyContent="space-between">
      <Text wrap="truncate-end">{left}</Text>
      {right ? <Text color={MUTED}> {right}</Text> : null}
    </Box>
  )
}
