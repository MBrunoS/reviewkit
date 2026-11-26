/**
 * The palette and glyphs. Two palettes, picked once at startup by colorMode():
 * truecolor (24-bit hex, mid-tones that read on light and dark backgrounds)
 * where the terminal says it has it, else the terminal's own 16 ANSI colours,
 * so its light or dark theme applies. Text stays on the terminal's own
 * background: the only fills are the selected row, badges and the mode chip,
 * and each carries its own foreground. Every state also has a glyph, so the
 * screen still reads with NO_COLOR, where colour, bold and inverse are all off.
 */
import type { Tone } from './model'

export type ColorMode = 'truecolor' | '16'

/**
 * Truecolor when `REVIEWKIT_TUI_COLOR` says so, else when `COLORTERM` is
 * `truecolor` or `24bit`; the 16 ANSI colours otherwise.
 */
export function colorMode(env: Record<string, string | undefined> = process.env): ColorMode {
  const forced = env.REVIEWKIT_TUI_COLOR?.toLowerCase()
  if (forced === '16' || forced === 'ansi') return '16'
  if (forced === 'truecolor' || forced === '24bit') return 'truecolor'
  return /^(truecolor|24bit)$/i.test(env.COLORTERM ?? '') ? 'truecolor' : '16'
}

export interface Palette {
  accent: string
  muted: string
  brand: string
  border: string
  borderFocus: string
  /** The selected row's fill, and the colour of everything on it: a pair that reads on a light or a dark terminal. */
  selectedBg: string
  selectedFg: string
  /** Foreground on an accent fill (the mode chip). */
  onAccent: string
  tone: Record<Tone, string>
  /** Badge fills and the text on them, by tone, plus a neutral and an informational one. */
  badgeBg: Record<Tone | 'neutral' | 'info', string>
  badgeFg: Record<Tone | 'neutral' | 'info', string>
  info: string
}

/**
 * The terminal's background is unknown (light or dark), so nothing here relies on it:
 * text colours are mid-tones that read on both, and every fill carries its own foreground.
 */
export const PALETTES: Record<ColorMode, Palette> = {
  truecolor: {
    accent: '#4f7ff0',
    muted: '#858ca8',
    brand: '#9a6bf0',
    border: '#7d84a0',
    borderFocus: '#4f7ff0',
    selectedBg: '#3d5fc4',
    selectedFg: '#ffffff',
    onAccent: '#ffffff',
    tone: { bad: '#e5484d', warn: '#d08b1c', good: '#3f9f4f' },
    badgeBg: { bad: '#d93b45', warn: '#e3a33b', good: '#3f9f4f', neutral: '#6b7394', info: '#2b8fc0' },
    badgeFg: { bad: '#ffffff', warn: '#1a1b26', good: '#ffffff', neutral: '#ffffff', info: '#ffffff' },
    info: '#2b95c4',
  },
  '16': {
    accent: 'cyan',
    muted: 'gray',
    brand: 'magenta',
    border: 'gray',
    borderFocus: 'cyan',
    selectedBg: 'blue',
    selectedFg: 'whiteBright',
    onAccent: 'black',
    tone: { bad: 'red', warn: 'yellow', good: 'green' },
    badgeBg: { bad: 'red', warn: 'yellow', good: 'green', neutral: 'gray', info: 'cyan' },
    badgeFg: { bad: 'whiteBright', warn: 'black', good: 'black', neutral: 'whiteBright', info: 'black' },
    info: 'cyan',
  },
}

/** No colour at all (NO_COLOR, which cli.ts turns into FORCE_COLOR=0): fills vanish, so badges and chips draw brackets instead. */
export const PLAIN = Boolean(process.env.NO_COLOR) || process.env.FORCE_COLOR === '0'

export const MODE: ColorMode = colorMode()
export const C: Palette = PALETTES[MODE]

/** Foreground on a badge fill. */
export const badgeFg = (tone: Tone | 'neutral' | 'info'): string => C.badgeFg[tone]

export const TONE = C.tone
export const TONE_GLYPH = { bad: '✗', warn: '!', good: '✓' } as const satisfies Record<Tone, string>
export const ACCENT = C.accent
export const MUTED = C.muted

export const riskTone = (risk: string): Tone | 'neutral' => (risk === 'H' ? 'bad' : risk === 'M' ? 'warn' : 'neutral')
export const riskColor = (risk: string): string => (risk === 'H' ? TONE.bad : risk === 'M' ? TONE.warn : MUTED)

export const GLYPH = {
  /** The selected row: the cue that survives NO_COLOR. */
  cursor: '›',
  open: '▾',
  closed: '▸',
  finding: '●',
  filed: '◆',
  dismissed: '◌',
  rule: '─',
  brand: '◆',
} as const

export const OUTCOME_GLYPH = { failed: '✗', worked: '✓', unclear: '?', person: '…', untested: '·' } as const
export const CHECK_GLYPH = { fail: '✗', pass: '✓', pending: ' ', skip: '-' } as const

/** A stage's state on the progress screen: a glyph each, so the graph reads without colour. */
export const STAGE_GLYPH = { pending: '·', running: '▶', done: '✓', skipped: '-', failed: '✗' } as const

/** The sidebar's destinations, each with an icon that also stands alone when the sidebar folds. */
export const NAV_ICON = { home: '⌂', start: '▶', report: '▤', progress: '◉', history: '↺', settings: '⚙' } as const
