/**
 * The frame of the new TUI (the walkthrough): one header row, one row of
 * hints at the bottom, and a calm centred column between them. No sidebar:
 * where you are is the stepper, and every way out is a button in the header.
 */
import type { ReactNode } from 'react'
import { Box, Text } from 'ink'
import { truncate, type Tone } from '../model'
import { C, GLYPH, MUTED, PLAIN, TONE } from '../theme'
import { Hit, keysFor } from './mouse'

/** The widest the centred column grows, in columns. */
export const COLUMN = 76

/** The centred column at a terminal width: where it starts and how wide it is. */
export function columnOf(width: number): { left: number; width: number } {
  const wide = Math.max(20, Math.min(COLUMN, width - 4))
  return { left: Math.max(0, Math.floor((width - wide) / 2)), width: wide }
}

/**
 * A button: a key and what it does. Primary is the one thing to do next, filled
 * in the accent; the others sit on the soft fill. Without a fill (NO_COLOR, or
 * 16 colours without one) they read as `[key label]`.
 */
export function Button({ keyName, label, primary, onClick }: { keyName?: string; label: string; primary?: boolean; /** What a click does, in place of pressing the key. */ onClick?: () => void }) {
  return <Hit keys={onClick ? undefined : keysFor(keyName)} onClick={onClick}><ButtonFace keyName={keyName} label={label} primary={primary} /></Hit>
}

function ButtonFace({ keyName, label, primary }: { keyName?: string | undefined; label: string; primary?: boolean | undefined }) {
  const text = (keyName ? `${keyName} ${label}` : label).trimEnd()
  if (PLAIN || (!primary && !C.pillBg)) return <Text bold={primary}>[{text}]</Text>
  if (primary) return <Text backgroundColor={C.accent} color={C.onAccent} bold>{` ${text} `}</Text>
  return (
    <Text backgroundColor={C.pillBg}>
      {' '}{keyName ? <Text color={C.accent} bold>{keyName} </Text> : null}{label}{' '}
    </Text>
  )
}

/** The width a Button takes on screen. */
export const buttonWidth = (label: string, keyName?: string): number => (keyName ? keyName.length + 1 : 0) + label.length + 2

export interface Toast { text: string; tone?: Tone }

/** The hints that fit `width`, from the start, each as `key label`. */
export function fitHints(hints: readonly string[], width: number): string[] {
  const shown = [...hints]
  const line = () => shown.join('   ').length
  while (shown.length > 1 && line() > width - 2) shown.pop()
  return shown
}

export function Frame({ width, height, crumb, chips, tools, hints, toast, prompt, children }: {
  width: number
  height: number
  /** Where you are, after the brand: "PR #7 · Save tasks". */
  crumb?: string
  /** The header's buttons, right-aligned. */
  chips?: { keyName?: string; label: string }[]
  /** The gear (settings, doctor, keys) and the ? at the right end; a click runs these. */
  tools?: { onGear: () => void; onHelp: () => void }
  hints: readonly string[]
  toast?: Toast
  /** A question or a panel's keys, in the bottom row in place of the hints (and of a toast, which it would hide). */
  prompt?: ReactNode
  children: ReactNode
}) {
  const brand = `${GLYPH.brand} reviewkit`
  const buttonsWidth = (chips ?? []).reduce((sum, chip) => sum + buttonWidth(chip.label, chip.keyName) + 1, 0)
  // The gear and the ? come last, and only where the buttons before them leave the room (`,` and `?` work either way).
  const showTools = tools !== undefined && buttonsWidth + 7 + brand.length + 2 <= width
  const chipWidth = buttonsWidth + (showTools ? 7 : 0)
  const room = Math.max(0, width - brand.length - 4 - chipWidth)
  const bodyHeight = Math.max(1, height - 2)
  const fitted = fitHints(hints, width)
  return (
    <Box flexDirection="column" width={width} height={height}>
      <Box height={1} width={width} flexShrink={0} justifyContent="space-between" paddingX={1}>
        <Text wrap="truncate-end"><Text color={C.brand} bold>{brand}</Text>{crumb && room > 4 ? <Text color={MUTED}>{`  ›  `}<Text bold color={undefined}>{truncate(crumb, room - 5)}</Text></Text> : null}</Text>
        <Box flexShrink={0}>
          {(chips ?? []).map((chip, i) => <Box key={chip.label} marginLeft={i ? 1 : 0}><Button keyName={chip.keyName} label={chip.label} /></Box>)}
          {tools && showTools ? <><Box marginLeft={1}><Button label="⚙" onClick={tools.onGear} /></Box><Box marginLeft={1}><Button label="?" onClick={tools.onHelp} /></Box></> : null}
        </Box>
      </Box>
      <Box height={bodyHeight} width={width} flexShrink={0} flexDirection="column" overflow="hidden">{children}</Box>
      <Box height={1} width={width} flexShrink={0} paddingX={1}>
        {prompt ? <Text wrap="truncate-end">{prompt}</Text> : toast ? (
          <Text wrap="truncate-end" color={toast.tone ? TONE[toast.tone] : undefined} bold>{toast.tone === 'bad' ? '✗ ' : toast.tone === 'good' ? '✓ ' : ''}{toast.text}</Text>
        ) : (
          <Box>
            {fitted.map((hint, i) => {
              const space = hint.indexOf(' ')
              const key = space < 0 ? hint : hint.slice(0, space)
              const does = space < 0 ? '' : hint.slice(space)
              return (
                <Box key={hint} flexShrink={0}>
                  {i ? <Text color={C.border}>{'   '}</Text> : null}
                  <Hit keys={keysFor(key)}><Text><Text color={C.accent}>{key}</Text><Text color={MUTED}>{does}</Text></Text></Hit>
                </Box>
              )
            })}
          </Box>
        )}
      </Box>
    </Box>
  )
}
