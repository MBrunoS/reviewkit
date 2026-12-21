/** Text typed into a prompt or a filter, with a cursor that can move. */
import type { Key } from 'ink'
import { safeText } from '../model'

/** A line being typed: its text and where the cursor sits, as a number of characters from the start. */
export interface Line { text: string; at: number }

/** A line with the cursor at its end, where typing starts. */
export const lineOf = (text = ''): Line => ({ text, at: Array.from(text).length })

const isWord = (char: string) => /[\p{L}\p{N}_]/u.test(char)

/** Where the word before `at` starts: skip spaces and marks, then the word itself. */
function wordBefore(chars: string[], at: number): number {
  let i = at
  while (i > 0 && !isWord(chars[i - 1]!)) i--
  while (i > 0 && isWord(chars[i - 1]!)) i--
  return i
}

/** Where the word after `at` ends. */
function wordAfter(chars: string[], at: number): number {
  let i = at
  while (i < chars.length && !isWord(chars[i]!)) i++
  while (i < chars.length && isWord(chars[i]!)) i++
  return i
}

/**
 * The line after a key, or undefined when the key isn't for the line.
 * Left and right move the cursor (with ctrl or alt, a word); home and end, or ctrl-a and ctrl-e, go to either end.
 * Backspace deletes before the cursor, ctrl-w the word before it, ctrl-u everything before it and ctrl-k everything after it.
 * Anything else typed or pasted goes in at the cursor.
 */
export function editLine(line: Line, input: string, key: Key): Line | undefined {
  const chars = Array.from(line.text)
  const at = Math.max(0, Math.min(line.at, chars.length))
  const make = (list: string[], to: number): Line => ({ text: list.join(''), at: to })
  const word = key.ctrl || key.meta
  if (key.leftArrow) return make(chars, word ? wordBefore(chars, at) : Math.max(0, at - 1))
  if (key.rightArrow) return make(chars, word ? wordAfter(chars, at) : Math.min(chars.length, at + 1))
  if (key.home) return make(chars, 0)
  if (key.end) return make(chars, chars.length)
  // A terminal sends the same key for backspace and delete, so both remove what is before the cursor.
  if (key.backspace || key.delete) return at === 0 ? make(chars, 0) : make([...chars.slice(0, at - 1), ...chars.slice(at)], at - 1)
  if (key.ctrl) {
    if (input === 'a') return make(chars, 0)
    if (input === 'e') return make(chars, chars.length)
    if (input === 'b') return make(chars, Math.max(0, at - 1))
    if (input === 'f') return make(chars, Math.min(chars.length, at + 1))
    if (input === 'u') return make(chars.slice(at), 0)
    if (input === 'k') return make(chars.slice(0, at), at)
    if (input === 'w') { const to = wordBefore(chars, at); return make([...chars.slice(0, to), ...chars.slice(at)], to) }
    return undefined
  }
  if (key.meta) {
    if (input === 'b') return make(chars, wordBefore(chars, at))
    if (input === 'f') return make(chars, wordAfter(chars, at))
    return undefined
  }
  if (key.tab || key.upArrow || key.downArrow || key.escape || key.return) return undefined
  if (!input) return undefined
  const typed = Array.from(safeText(input.replace(/[\r\n]+/g, ' ')))
  return make([...chars.slice(0, at), ...typed, ...chars.slice(at)], at + typed.length)
}

/**
 * What to show of a line in `width` cells: the text before the cursor, the character under it (a space at the end) and the text after.
 * A line longer than the room scrolls so that the cursor stays in view.
 */
export function lineView(line: Line, width = Infinity): { before: string; under: string; after: string } {
  const chars = Array.from(line.text)
  const at = Math.max(0, Math.min(line.at, chars.length))
  // The window is `width` cells with the cursor's own among them (it may stand past the end).
  const room = Math.max(1, Math.floor(width))
  const from = at < room ? 0 : Math.max(0, Math.min(at - Math.floor(room / 2), chars.length + 1 - room))
  const to = from + room
  return { before: chars.slice(from, at).join(''), under: chars[at] ?? ' ', after: chars.slice(at + 1, to).join('') }
}

/** Text typed into a prompt with no cursor to move: the new value, or undefined when the key isn't text. */
export function edited(value: string, input: string, key: Key): string | undefined {
  return editLine(lineOf(value), input, key)?.text
}
