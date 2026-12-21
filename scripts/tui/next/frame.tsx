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
export const COLUMN = 80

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
export function Button({ keyName, label, primary, roomy, onClick }: { keyName?: string; label: string; primary?: boolean; /** Two spaces of padding each side, for the buttons that stand alone in the header. */ roomy?: boolean; /** What a click does, in place of pressing the key. */ onClick?: () => void }) {
  return <Hit keys={onClick ? undefined : keysFor(keyName)} onClick={onClick}><ButtonFace keyName={keyName} label={label} primary={primary} roomy={roomy} /></Hit>
}

function ButtonFace({ keyName, label, primary, roomy }: { keyName?: string | undefined; label: string; primary?: boolean | undefined; roomy?: boolean | undefined }) {
  const text = (keyName ? `${keyName} ${label}` : label).trimEnd()
  const pad = roomy ? '  ' : ' '
  if (PLAIN || (!primary && !C.pillBg)) return <Text bold={primary}>[{text}]</Text>
  if (primary) return <Text backgroundColor={C.accent} color={C.onAccent} bold>{`${pad}${text}${pad}`}</Text>
  return (
    <Text backgroundColor={C.pillBg}>
      {pad}{keyName ? <Text color={C.accent} bold>{keyName} </Text> : null}{label}{pad}
    </Text>
  )
}

/** The width a Button takes on screen. */
export const buttonWidth = (label: string, keyName?: string, roomy?: boolean): number => (keyName ? keyName.length + 1 : 0) + label.length + (roomy ? 4 : 2)

/**
 * The most rows the content takes. The header and the hints stay at the top and
 * bottom edges of any terminal; between them the content is one block, centred
 * left to right by its column, and a little above the middle up and down. A
 * taller terminal gets the rest as space around the block, not a taller block.
 */
export const CONTENT_ROWS = 34

/** Share of the free rows that go above the block: slightly above the middle, as a dialog sits. */
const ABOVE = 38

/** The header's two tool buttons: named when there is room, bare glyphs when there is not. */
export const TOOLS = { named: { gear: '⚙ Settings', help: '? Keys' }, bare: { gear: '⚙', help: '?' } } as const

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
  chips?: { keyName?: string; label: string; primary?: boolean }[]
  /** The gear (settings, doctor, keys) and the ? at the right end; a click runs these. */
  tools?: { onGear: () => void; onHelp: () => void }
  hints: readonly string[]
  toast?: Toast
  /** A question or a panel's keys, in the bottom row in place of the hints (and of a toast, which it would hide). */
  prompt?: ReactNode
  children: ReactNode
}) {
  const brand = `${GLYPH.brand} ReviewKit`
  const buttonsWidth = (chips ?? []).reduce((sum, chip) => sum + buttonWidth(chip.label, chip.keyName) + 1, 0)
  // The gear and the ? come last, named when the buttons before them leave the room, bare when they leave less, else not at all (`,` and `?` work either way).
  const namedWidth = buttonWidth(TOOLS.named.gear, undefined, true) + buttonWidth(TOOLS.named.help, undefined, true) + 2
  const bareWidth = buttonWidth(TOOLS.bare.gear) + buttonWidth(TOOLS.bare.help) + 2
  const fits = (toolsWidth: number) => buttonsWidth + toolsWidth + brand.length + 8 <= width
  const toolsMode = tools === undefined ? undefined : fits(namedWidth) ? 'named' : buttonsWidth + bareWidth + brand.length + 2 <= width ? 'bare' : undefined
  const chipWidth = buttonsWidth + (toolsMode === 'named' ? namedWidth : toolsMode === 'bare' ? bareWidth : 0)
  const room = Math.max(0, width - brand.length - 4 - chipWidth)
  const bodyHeight = Math.max(1, height - 2)
  const fitted = fitHints(hints, width)
  return (
    <Box flexDirection="column" width={width} height={height}>
      <Box height={1} width={width} flexShrink={0} justifyContent="space-between" paddingX={1}>
        <Text wrap="truncate-end"><Text color={C.brand} bold>{brand}</Text>{crumb && room > 4 ? <Text color={MUTED}>{`  ›  `}<Text bold color={undefined}>{truncate(crumb, room - 5)}</Text></Text> : null}</Text>
        <Box flexShrink={0}>
          {(chips ?? []).map((chip, i) => <Box key={chip.label} marginLeft={i ? 1 : 0}><Button keyName={chip.keyName} label={chip.label} primary={chip.primary} /></Box>)}
          {tools && toolsMode ? <><Box marginLeft={1}><Button label={TOOLS[toolsMode].gear} roomy={toolsMode === 'named'} onClick={tools.onGear} /></Box><Box marginLeft={1}><Button label={TOOLS[toolsMode].help} roomy={toolsMode === 'named'} onClick={tools.onHelp} /></Box></> : null}
        </Box>
      </Box>
      <Box height={bodyHeight} width={width} flexShrink={0} flexDirection="column" overflow="hidden">
        <Box flexGrow={ABOVE} flexShrink={1} />
        <Box flexDirection="column" flexShrink={0} width={width}>{children}</Box>
        <Box flexGrow={100 - ABOVE} flexShrink={1} />
      </Box>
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

/** What a tab strip takes at `room` columns: every tab named, or only the open one named when that is too wide. */
export function tabLabels(labels: readonly string[], active: number, room: number, numbered = true): string[] {
  const named = labels.map((label, i) => (numbered ? ` ${i + 1} ${label} ` : ` ${label} `))
  // Too wide: only the open tab keeps its name (the others shrink to a letter and their count).
  if (!numbered) return named.reduce((sum, text) => sum + text.length + 1, 0) <= room ? named : labels.map((label, i) => (i === active ? ` ${label} ` : ` ${label.replace(/^(\S)\S*\s*/, '$1')} `))
  if (named.reduce((sum, text) => sum + text.length + 1, 0) <= room) return named
  return labels.map((label, i) => (i === active ? ` ${i + 1} ${label} ` : ` ${i + 1} `))
}

/**
 * The tabs of Settings and Usage, drawn as tabs: the open one filled in the
 * accent like the open step, the others on the soft fill, each a button for its
 * number key. Without colour the open one is `[1 Name]` and the rest are plain.
 */
export function TabBar({ labels, active, width, onPick }: { labels: readonly string[]; active: number; width: number; /** Without numbers on the tabs (their keys are taken): a click on one calls this instead of pressing its number. */ onPick?: (index: number) => void }) {
  const texts = tabLabels(labels, active, width, !onPick)
  return (
    <Box width={width} height={1} flexShrink={0}>
      {texts.map((text, i) => (
        <Box key={labels[i]} marginRight={1} flexShrink={0}>
          <Hit {...(onPick ? { onClick: () => onPick(i) } : { keys: String(i + 1) })}>
            {i === active
              ? (PLAIN || !C.accent ? <Text bold>{`[${text.trim()}]`}</Text> : <Text backgroundColor={C.accent} color={C.onAccent} bold>{text}</Text>)
              : (PLAIN || !C.pillBg ? <Text color={MUTED}>{text}</Text> : <Text backgroundColor={C.pillBg} color={MUTED}>{text}</Text>)}
          </Hit>
        </Box>
      ))}
    </Box>
  )
}
