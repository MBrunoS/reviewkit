/**
 * The palette and glyphs. Colours are the terminal's own 16 ANSI colours, so
 * light and dark themes apply their palette. Every state also has a glyph, so
 * the screen still reads with NO_COLOR, where colour, bold and inverse are all off.
 */
import type { Tone } from './model'

export const TONE = { bad: 'red', warn: 'yellow', good: 'green' } as const satisfies Record<Tone, string>
export const TONE_GLYPH = { bad: '✗', warn: '!', good: '✓' } as const satisfies Record<Tone, string>
export const ACCENT = 'cyan'
export const MUTED = 'gray'

export const riskColor = (risk: string): string => (risk === 'H' ? 'red' : risk === 'M' ? 'yellow' : MUTED)

export const GLYPH = {
  /** The selected row: the cue that survives NO_COLOR. */
  cursor: '›',
  open: '▾',
  closed: '▸',
  finding: '●',
  filed: '◆',
  dismissed: '◌',
  rule: '─',
} as const

export const OUTCOME_GLYPH = { failed: '✗', worked: '✓', unclear: '?', person: '…', untested: '·' } as const
export const CHECK_GLYPH = { fail: '✗', pass: '✓', pending: ' ', skip: '-' } as const

/** A stage's state on the progress screen: a glyph each, so the graph reads without colour. */
export const STAGE_GLYPH = { pending: '·', running: '▶', done: '✓', skipped: '-', failed: '✗' } as const
