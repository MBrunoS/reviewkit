/**
 * The inbox: where the new TUI opens. Each review is a card that says what is
 * left of it and has one button, its next step, and (when there are findings)
 * a second to browse them without starting the path. Reviews that need you
 * come first, then the ones running; done ones are one line each.
 */
import { Box, Text, useApp, useInput } from 'ink'
import { truncate } from '../model'
import { C, GLYPH, MUTED, PLAIN, riskTone, TONE, TONE_GLYPH } from '../theme'
import { Badge } from '../components/Pane'
import { Button, columnOf } from './frame'
import { Hit } from './mouse'
import { inboxTitle, type Card, type StepName } from './model'
import { Logo, LOGO_ROWS, LOGO_WIDTH } from './logo'

/** A card's height in rows: its border, three lines, and the blank row after it. */
export const CARD_ROWS = 6

/** The set-up block's height in rows: its border, three lines, and the blank row after it. */
export const OFFER_ROWS = 6

/**
 * The offer to set the repository up (`reviewkit init`): shown above the
 * reviews while `.reviewkit/` is missing and you haven't said don't ask again.
 * Blue, so it doesn't read as a review. Its buttons answer `i` and `x`.
 */
function OfferBlock({ width }: { width: number }) {
  const inner = width - 4
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={C.info} width={width} paddingX={1} flexShrink={0}>
      <Text color={C.info} bold wrap="truncate-end">{GLYPH.brand} This repository isn't set up yet</Text>
      <Text wrap="truncate-end">Reviews work without it, but they won't know your conventions or app.</Text>
      <Box justifyContent="flex-end" width={inner}>
        <Button keyName="x" label="Don't ask again" />
        <Text> </Text>
        <Button keyName="i" label="Set up →" primary />
      </Box>
    </Box>
  )
}

/** The items from `start` that fit in `room` rows, each with its height, always including the cursor. */
export function windowOf(heights: number[], cursor: number, room: number): { start: number; end: number } {
  let start = Math.min(cursor, Math.max(0, heights.length - 1))
  let end = start + 1
  let used = heights[start] ?? 0
  // Grow downward first, then upward, until the room is used.
  for (;;) {
    if (end < heights.length && used + heights[end] <= room) { used += heights[end]; end++; continue }
    if (start > 0 && used + heights[start - 1] <= room) { start--; used += heights[start]; continue }
    break
  }
  return { start, end }
}

function CardView({ card, selected, width, onSelect, onOpen }: { card: Card; selected: boolean; width: number; onSelect: () => void; onOpen: (step?: StepName) => void }) {
  const inner = width - 4
  const verdict = card.verdict
  const verdictText = verdict ? `${TONE_GLYPH[verdict.tone]} ${verdict.text}` : ''
  const right = verdict ? verdictText.length + (card.risk ? 4 : 0) : 0
  return (
    <Hit fill onClick={onSelect}>
    <Box flexDirection="column" borderStyle={PLAIN && selected ? 'bold' : 'round'} borderColor={selected ? C.borderFocus : C.border} width={width} paddingX={1} flexShrink={0}>
      <Box justifyContent="space-between" width={inner}>
        <Text wrap="truncate-end">{PLAIN && selected ? '› ' : ''}{card.group === 'running' ? <Text color={C.info}>▶ </Text> : null}<Text bold>{card.subject}</Text>{card.title ? <Text>{`  ${truncate(card.title, Math.max(0, inner - right - card.subject.length - 6))}`}</Text> : null}{card.qa ? <Text color={C.info}>{'  QA'}</Text> : null}</Text>
        {verdict ? (
          <Text>
            <Text color={TONE[verdict.tone]} bold>{verdictText}</Text>
            {card.risk ? <Text>{' '}<Badge tone={riskTone(card.risk)}>{card.risk}</Badge></Text> : null}
          </Text>
        ) : null}
      </Box>
      <Text color={MUTED} wrap="truncate-end">{card.headline}</Text>
      <Box justifyContent="space-between" width={inner}>
        {card.browse ? <Button keyName="/" label={card.browse} onClick={() => onOpen('Findings')} /> : <Text> </Text>}
        <Button keyName="⏎" label={`${card.next.label} →`} primary={selected} onClick={() => onOpen()} />
      </Box>
    </Box>
    </Hit>
  )
}

function DoneRow({ card, selected, width, onSelect, onOpen }: { card: Card; selected: boolean; width: number; onSelect: () => void; onOpen: () => void }) {
  const room = width - 4
  const text = `${card.subject}${card.title ? `  ${card.title}` : ''}`
  const note = card.headline
  return (
    <Box width={width} flexShrink={0}>
      {/* A click selects the row; a click on the one selected opens it. */}
      <Hit fill onClick={selected ? onOpen : onSelect}>
      <Text wrap="truncate-end" backgroundColor={selected ? C.selectedBg : undefined} color={selected ? C.selectedFg : undefined}>
        <Text color={selected ? C.selectedFg : TONE.good}>{PLAIN && selected ? '› ' : ''}{'✓ '}</Text>{truncate(text, Math.max(8, room - note.length - 2)).padEnd(Math.max(0, Math.min(text.length, room - note.length - 2)))}{'  '}<Text color={selected ? C.selectedMuted : MUTED}>{truncate(note, Math.max(0, room - 4))}</Text>
      </Text>
      </Hit>
    </Box>
  )
}

export function Inbox({ cards, selected, onSelect, width, height, onOpen, onNew, onAgent, onOpenAgent, onDelete, onSettings, onUsage, onHelp, onSetup, onHide, offer, active, notice }: {
  cards: Card[]
  /** The selected review's PR; kept by the caller so it survives leaving the inbox and re-sorting. */
  selected: number | undefined
  onSelect: (pr: number) => void
  width: number
  height: number
  /** Open a review on a step: the card's primary button, or `Browse` (Findings). */
  onOpen: (card: Card, step: StepName) => void
  onNew: () => void
  onSettings: () => void
  onUsage: () => void
  /** Copy the prompt that hands the selected review to your agent. */
  onAgent: (card: Card) => void
  onOpenAgent: (card: Card) => void
  /** `d` or Delete: ask to delete the selected review for good. */
  onDelete: (card: Card) => void
  onHelp: () => void
  /** `i`: the set-up screen. */
  onSetup: () => void
  /** `x`: don't offer to set up again in this repository. */
  onHide: () => void
  /** Show the block that offers it. */
  offer: boolean
  active: boolean
  /** A line under the cards: a newer release is out. */
  notice?: string
}) {
  const { exit } = useApp()
  // The block needs its rows, the title and one card: on a terminal too short for them the reviews keep the room (`i` still sets up).
  const showOffer = offer && height >= (cards.length ? OFFER_ROWS + 2 + CARD_ROWS : OFFER_ROWS + 4)
  const at = Math.max(0, cards.findIndex((card) => card.pr === selected))
  const go = (index: number) => { const card = cards[Math.max(0, Math.min(index, cards.length - 1))]; if (card) onSelect(card.pr) }
  const column = columnOf(width)
  const open = (card: Card | undefined, step?: StepName) => { if (card) onOpen(card, step ?? card.next.step) }

  useInput((input, key) => {
    if (input === 'j' || key.downArrow) return go(at + 1)
    if (input === 'k' || key.upArrow) return go(at - 1)
    if (input === 'g' || key.home) return go(0)
    if (input === 'G' || key.end) return go(cards.length - 1)
    if (key.return || input === ' ') return open(cards[at])
    if (input === '/' && cards[at]?.browse) return open(cards[at], 'Findings')
    if (input === 'n') return onNew()
    if (input === 'i') return onSetup()
    if (input === 'x' && showOffer) return onHide()
    if (input === 's') return onSettings()
    if (input === 'u') return onUsage()
    if (input === 'a' && cards[at]) return onAgent(cards[at]!)
    if (input === 'A' && cards[at]) return onOpenAgent(cards[at]!)
    if ((input === 'd' || key.delete || key.backspace) && cards[at]) return onDelete(cards[at]!)
    if (input === '?') return onHelp()
    if (input === 'q') return exit()
  }, { isActive: active })

  if (!cards.length) {
    return (
      <Box flexDirection="column" paddingLeft={column.left} width={width}>
        {height >= LOGO_ROWS + 1 + 5 + (showOffer ? OFFER_ROWS : 0) && column.width >= LOGO_WIDTH ? <><Logo /><Text> </Text></> : null}
        {showOffer ? <><OfferBlock width={column.width} /><Text> </Text></> : null}
        <Text bold>{inboxTitle(cards)}</Text>
        <Box marginTop={1}><Text color={MUTED}>Press </Text><Text color={C.accent}>n</Text><Text color={MUTED}> to start one.</Text></Box>
        {notice ? <Box marginTop={1}><Text color={C.info} wrap="truncate-end">{notice}</Text></Box> : null}
      </Box>
    )
  }

  const doneStart = cards.findIndex((card) => card.group === 'done')
  // A card takes its rows and a blank one; the first done row has its heading over it.
  const heights = cards.map((card, i) => (card.group !== 'done' ? CARD_ROWS : i === doneStart ? 2 : 1))
  // Two rows go to the title and the blank under it.
  const above = showOffer ? OFFER_ROWS : 0
  const { start, end } = windowOf(heights, at, Math.max(CARD_ROWS - 1, height - 2 - above))
  // The logo shows only when every card fits under it (and the set-up block, which comes first): a long list keeps the room.
  const showLogo = column.width >= LOGO_WIDTH && heights.reduce((sum, h) => sum + h, 0) + 2 + above + LOGO_ROWS + 1 <= height
  return (
    <Box flexDirection="column" paddingLeft={column.left} width={width}>
      {showLogo ? <><Logo /><Text> </Text></> : null}
      {showOffer ? <><OfferBlock width={column.width} /><Text> </Text></> : null}
      <Text bold wrap="truncate-end">{inboxTitle(cards)}</Text>
      <Text> </Text>
      {cards.slice(start, end).map((card, i) => {
        const index = start + i
        return (
          <Box key={card.pr} flexDirection="column" width={column.width}>
            {index === doneStart ? <Text color={MUTED}>{`Done ${cards.length - doneStart}`}</Text> : null}
            {card.group === 'done'
              ? <DoneRow card={card} selected={index === at} width={column.width} onSelect={() => onSelect(card.pr)} onOpen={() => open(card)} />
              : <><CardView card={card} selected={index === at} width={column.width} onSelect={() => onSelect(card.pr)} onOpen={(step) => open(card, step)} /><Text> </Text></>}
          </Box>
        )
      })}
      {notice ? <Text color={C.info} wrap="truncate-end">{notice}</Text> : null}
    </Box>
  )
}
