/**
 * The palette and glyphs. Two palettes, picked once at startup by colorMode():
 * truecolor (24-bit hex, mid-tones that read on light and dark backgrounds)
 * where the terminal says it has it, else the terminal's own 16 ANSI colours,
 * so its light or dark theme applies. Text stays on the terminal's own
 * background: the only fills are the selected row, badges, the mode chip and
 * (truecolor only) the sidebar's pill,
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
  /** The sidebar's pill behind the screen you are on: a soft tint of the background, under the accent. None in 16 colours. */
  pillBg?: string
  /** Secondary text on the selected fill: a selected option's details. */
  selectedMuted: string
  /** Foreground on an accent fill (the mode chip). */
  onAccent: string
  tone: Record<Tone, string>
  /** Badge fills and the text on them, by tone, plus a neutral and an informational one. */
  badgeBg: Record<Tone | 'neutral' | 'info', string>
  badgeFg: Record<Tone | 'neutral' | 'info', string>
  info: string
}

/**
 * Truecolor is a dark purple theme: the TUI sets the terminal's own default
 * background and text colour for as long as it runs (`SCREEN`, written by
 * index.tsx and put back on exit), so text with no colour of its own is light
 * on purple. A terminal that ignores that keeps its own colours, light or dark,
 * so nothing here relies on the background: text colours are tones that read on
 * either, and every fill carries its own foreground.
 */
export const PALETTES: Record<ColorMode, Palette> = {
  truecolor: {
    accent: '#b18cff',
    muted: '#8b84a6',
    brand: '#b18cff',
    border: '#4a4266',
    borderFocus: '#b18cff',
    selectedBg: '#5b3fa8',
    selectedFg: '#ffffff',
    pillBg: '#3a2e66',
    selectedMuted: '#d6c9ff',
    onAccent: '#15121f',
    tone: { bad: '#ff6b8b', warn: '#f5b85f', good: '#5fd4a0' },
    badgeBg: { bad: '#ff6b8b', warn: '#f5b85f', good: '#5fd4a0', neutral: '#5a5278', info: '#82aaff' },
    badgeFg: { bad: '#15121f', warn: '#15121f', good: '#15121f', neutral: '#ffffff', info: '#15121f' },
    info: '#82aaff',
  },
  '16': {
    accent: 'magenta',
    muted: 'gray',
    brand: 'magenta',
    border: 'gray',
    borderFocus: 'magenta',
    selectedBg: 'magenta',
    selectedFg: 'whiteBright',
    selectedMuted: 'white',
    onAccent: 'whiteBright',
    tone: { bad: 'red', warn: 'yellow', good: 'green' },
    badgeBg: { bad: 'red', warn: 'yellow', good: 'green', neutral: 'gray', info: 'blue' },
    badgeFg: { bad: 'whiteBright', warn: 'black', good: 'black', neutral: 'whiteBright', info: 'whiteBright' },
    info: 'blue',
  },
}

/** The wordmark's gradient, left to right: lavender to pink. */
export const GRADIENT = ['#b18cff', '#ff7ab2'] as const

/** The terminal's own background and text colour while the TUI runs, in truecolor. */
export const SCREEN = { background: '#15121f', foreground: '#e4def5' } as const

/** Set the terminal's default colours (OSC 11 and 10), and the sequence that puts its own back (OSC 111 and 110). */
export const screenColors = {
  set: `\u001B]11;${SCREEN.background}\u0007\u001B]10;${SCREEN.foreground}\u0007`,
  reset: '\u001B]111\u0007\u001B]110\u0007',
}

/** A colour between `from` and `to` (hex), `t` from 0 to 1. */
export function mix(from: string, to: string, t: number): string {
  const parse = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
  const [a, b] = [parse(from), parse(to)]
  return `#${a.map((v, i) => Math.round(v + (b[i] - v) * t).toString(16).padStart(2, '0')).join('')}`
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
