/**
 * The logo: a small page of code with one line lit (where the tokens and your
 * attention go), and the name and tagline beside it. Five rows, 39 columns.
 * The README carries the same text, so keep `LOGO_LINES` and its code block in
 * step (a docs test checks they match). Without colour the lit line is still
 * told apart: it is drawn heavy (━), the others light (─).
 */
import { Box, Text } from 'ink'
import { C, MODE, MUTED, mix } from '../theme'

export const LOGO_LINES = [
  '╭──────────╮',
  '│ ─── ──   │   ReviewKit',
  '│ ━━━━━━ ◆ │   Smart code review:',
  '│ ──  ───  │   scripts check, AI judges',
  '╰──────────╯',
] as const

/** Rows the logo takes, without the blank row that should follow it. */
export const LOGO_ROWS = LOGO_LINES.length
/** Columns the logo takes. */
export const LOGO_WIDTH = Math.max(...LOGO_LINES.map((line) => line.length))

const PINK = MODE === 'truecolor' ? '#ff7ab2' : 'magentaBright'
const MARK = 12

/** The name, lavender to pink in truecolor, the brand colour in 16 colours. */
function Name({ text }: { text: string }) {
  if (MODE !== 'truecolor') return <Text color={C.brand} bold>{text}</Text>
  return <Text bold>{[...text].map((ch, i) => <Text key={i} color={mix(C.accent, PINK, i / Math.max(1, text.length - 1))}>{ch}</Text>)}</Text>
}

export function Logo() {
  return (
    <Box flexDirection="column" flexShrink={0}>
      {LOGO_LINES.map((line, row) => {
        const mark = line.slice(0, MARK)
        const side = line.slice(MARK).trimStart()
        return (
          <Text key={row} wrap="truncate-end">
            {row === 0 || row === LOGO_ROWS - 1 ? <Text color={C.border}>{mark}</Text> : row === 2 ? (
              <><Text color={C.border}>{'│ '}</Text><Text color={PINK}>{'━━━━━━ ◆'}</Text><Text color={C.border}>{' │'}</Text></>
            ) : (
              <><Text color={C.border}>{'│'}</Text><Text color={MUTED}>{mark.slice(1, -1)}</Text><Text color={C.border}>{'│'}</Text></>
            )}
            {side ? <Text>{'   '}{row === 1 ? <Name text={side} /> : <Text color={MUTED}>{side}</Text>}</Text> : null}
          </Text>
        )
      })}
    </Box>
  )
}
