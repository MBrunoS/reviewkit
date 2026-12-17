/**
 * The mouse (REVIEWKIT_TUI=next). Ink has no mouse API, so this does the three
 * parts itself:
 *
 *  - InputFilter sits between the terminal and Ink: it turns on the terminal's
 *    SGR mouse reporting, takes the mouse reports out of the input (Ink would
 *    read them as typed text), and hands them to a MouseHub. Everything else
 *    goes to Ink untouched.
 *  - Hit marks a part of the screen as clickable. At a click the hub measures
 *    every marked box (Ink's measureElement gives its screen position) and acts
 *    on the smallest one under the pointer.
 *  - A click on a button does what pressing its key does: the hub writes that
 *    key into Ink's input, so every handler, question and guard is the same one
 *    the keyboard goes through. The wheel writes ↑ and ↓ the same way.
 *
 * Only the left button and the wheel are read. With reporting on, the terminal
 * hands clicks to the app instead of selecting text: hold Shift (Option in
 * some terminals) to select, or start with REVIEWKIT_MOUSE=0 to leave the mouse
 * to the terminal. In tmux, `set -g mouse on` passes the reports on.
 */
import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react'
import { PassThrough } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { Box, measureElement, type DOMElement } from 'ink'

/** Turn on button reporting (1000) in its SGR form (1006), which has no column limit; and off again. */
export const MOUSE_ON = '\u001B[?1000h\u001B[?1006h'
export const MOUSE_OFF = '\u001B[?1006l\u001B[?1000l'

export type MouseEvent = { kind: 'click'; x: number; y: number } | { kind: 'wheel'; dir: 'up' | 'down' }

/** The input a key label stands for, for the labels on buttons and hints; undefined for one that is not a single key. */
export function keysFor(label: string | undefined): string | undefined {
  if (!label) return undefined
  switch (label) {
    case '⏎': case 'enter': return '\r'
    case 'esc': return '\u001B'
    case 'tab': return '\t'
    case 'space': return ' '
    case '→': return '\u001B[C'
    case '←': return '\u001B[D'
  }
  return label.length === 1 && /[\x21-\x7E]/.test(label) ? label : undefined
}

const SEQUENCE = /\u001B\[<(\d+);(\d+);(\d+)([Mm])/g
/** The start of a report that may be finished by the next chunk: never a lone escape, which is the Esc key. */
const PARTIAL = /\u001B\[<[\d;]*$/

/** `text` with the mouse reports taken out, and what they said; `rest` is a report cut short, to be joined to the next chunk. */
export function readMouse(text: string): { text: string; events: MouseEvent[]; rest: string } {
  const events: MouseEvent[] = []
  let rest = ''
  let plain = text.replace(SEQUENCE, (_all, b: string, x: string, y: string, end: string) => {
    const button = Number(b)
    // Bits 4, 8 and 16 are Shift, Alt and Ctrl; 32 is motion. Only a plain left press and the wheel count.
    if (button === 0 && end === 'M') events.push({ kind: 'click', x: Number(x) - 1, y: Number(y) - 1 })
    else if (button === 64 && end === 'M') events.push({ kind: 'wheel', dir: 'up' })
    else if (button === 65 && end === 'M') events.push({ kind: 'wheel', dir: 'down' })
    return ''
  })
  const partial = PARTIAL.exec(plain)
  if (partial) { rest = partial[0]; plain = plain.slice(0, partial.index) }
  return { text: plain, events, rest }
}

interface Region {
  node: DOMElement
  /** Read at the click, so a region keeps its latest handler without registering again. */
  current: () => { keys?: string | undefined; onClick?: (() => void) | undefined }
}

export class MouseHub {
  private regions = new Set<Region>()
  /**
   * Set while the screen takes typed text or asks a question: a click then writes no key (it would be typed, or
   * answer the question), except Enter and Esc, which type nothing and are how a note is saved or a question dropped.
   */
  locked = false
  constructor(private press: (input: string) => void, private terminal: (sequence: string) => void = () => {}) {}

  /** The reports off while something else has the terminal (the editor), and on again. */
  pause(): void { this.terminal(MOUSE_OFF) }
  resume(): void { this.terminal(MOUSE_ON) }

  register(region: Region): () => void {
    this.regions.add(region)
    return () => { this.regions.delete(region) }
  }

  /** The smallest marked box under (x, y), and so the innermost. */
  private at(x: number, y: number): Region | undefined {
    let best: Region | undefined
    let area = Infinity
    for (const region of this.regions) {
      let box
      try { box = measureElement(region.node) } catch { continue }
      if (!box.width || !box.height) continue
      if (x < box.x || x >= box.x + box.width || y < box.y || y >= box.y + box.height) continue
      if (box.width * box.height <= area) { best = region; area = box.width * box.height }
    }
    return best
  }

  handle(event: MouseEvent): void {
    // A handler that throws must not take the process down from inside the input stream.
    try {
      if (event.kind === 'wheel') { if (!this.locked) this.press(event.dir === 'up' ? '\u001B[A' : '\u001B[B'); return }
      const region = this.at(event.x, event.y)
      if (!region) return
      const { keys, onClick } = region.current()
      if (onClick) return onClick()
      if (keys && (!this.locked || keys === '\r' || keys === '\u001B')) this.press(keys)
    } catch { /* the click does nothing */ }
  }
}

export const MouseContext = createContext<MouseHub | undefined>(undefined)

/** A part of the screen a click acts on: it runs `onClick`, else writes `keys` as typed input. Without a mouse it is just its children. */
export function Hit({ keys, onClick, fill, children }: { keys?: string | undefined; onClick?: (() => void) | undefined; /** Take the width left in its row (a list row), rather than the width of its content (a button). */ fill?: boolean; children: ReactNode }) {
  const hub = useContext(MouseContext)
  const ref = useRef<DOMElement>(null)
  const latest = useRef({ keys, onClick })
  latest.current = { keys, onClick }
  useEffect(() => {
    if (!hub || !ref.current) return
    return hub.register({ node: ref.current, current: () => latest.current })
  }, [hub])
  if (!hub || (!keys && !onClick)) return <>{children}</>
  return fill ? <Box ref={ref} flexGrow={1} flexShrink={1} flexDirection="column">{children}</Box> : <Box ref={ref} flexShrink={0}>{children}</Box>
}

/**
 * What Ink reads in place of stdin: the terminal's input with the mouse reports
 * taken out and given to `onEvent`. It looks like the terminal to Ink (a TTY
 * with raw mode), and the real stdin does the raw mode.
 */
export class InputFilter extends PassThrough {
  isTTY = true
  private decoder = new StringDecoder('utf8')
  private held = ''

  constructor(private source: NodeJS.ReadStream, private onEvent: (event: MouseEvent) => void) {
    super()
    this.source.on('data', this.read_)
  }

  private read_ = (chunk: Buffer | string) => {
    const { text, events, rest } = readMouse(this.held + (typeof chunk === 'string' ? chunk : this.decoder.write(chunk)))
    this.held = rest
    if (text) this.write(text)
    for (const event of events) this.onEvent(event)
  }

  setRawMode(mode: boolean): this {
    this.source.setRawMode?.(mode)
    return this
  }
  ref(): this { this.source.ref?.(); return this }
  unref(): this { this.source.unref?.(); return this }

  close(): void {
    this.source.off('data', this.read_)
  }
}
