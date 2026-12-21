// The line editor behind every text prompt in the TUI: a cursor that moves, and edits at the cursor.
import type { Key } from 'ink'
import { editLine, lineOf, lineView, type Line } from '../../../scripts/tui/components/input'

const NONE: Key = { upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, pageDown: false, pageUp: false, home: false, end: false, return: false, escape: false, ctrl: false, shift: false, tab: false, backspace: false, delete: false, meta: false, super: false, hyper: false, capsLock: false, numLock: false } as Key
const key = (over: Partial<Key>): Key => ({ ...NONE, ...over })
const at = (text: string, cursor: number): Line => ({ text, at: cursor })

describe('editing a line', () => {
  it('types at the cursor, not only at the end', () => {
    expect(editLine(at('abcd', 2), 'X', NONE)).toEqual(at('abXcd', 3))
    expect(editLine(lineOf('ab'), 'cd', NONE)).toEqual(at('abcd', 4))
    // A paste with a line break stays on one line.
    expect(editLine(lineOf(''), 'a\nb', NONE)?.text).toBe('a b')
  })

  it('deletes before the cursor with backspace or delete, and does nothing at the start', () => {
    expect(editLine(at('abcd', 2), '', key({ backspace: true }))).toEqual(at('acd', 1))
    expect(editLine(at('abcd', 2), '', key({ delete: true }))).toEqual(at('acd', 1))
    expect(editLine(at('abcd', 0), '', key({ backspace: true }))).toEqual(at('abcd', 0))
  })

  it('moves with the arrows, home and end, and stops at both ends', () => {
    expect(editLine(at('abc', 3), '', key({ leftArrow: true }))).toEqual(at('abc', 2))
    expect(editLine(at('abc', 0), '', key({ leftArrow: true }))).toEqual(at('abc', 0))
    expect(editLine(at('abc', 3), '', key({ rightArrow: true }))).toEqual(at('abc', 3))
    expect(editLine(at('abc', 1), '', key({ home: true }))).toEqual(at('abc', 0))
    expect(editLine(at('abc', 1), '', key({ end: true }))).toEqual(at('abc', 3))
    expect(editLine(at('abc', 1), 'e', key({ ctrl: true }))).toEqual(at('abc', 3))
    expect(editLine(at('abc', 2), 'a', key({ ctrl: true }))).toEqual(at('abc', 0))
  })

  it('moves and deletes by word', () => {
    expect(editLine(at('one two  three', 14), '', key({ leftArrow: true, ctrl: true }))).toEqual(at('one two  three', 9))
    expect(editLine(at('one two  three', 0), '', key({ rightArrow: true, meta: true }))).toEqual(at('one two  three', 3))
    expect(editLine(at('one two  three', 8), 'w', key({ ctrl: true }))).toEqual(at('one  three', 4))
    expect(editLine(at('one two', 4), 'u', key({ ctrl: true }))).toEqual(at('two', 0))
    expect(editLine(at('one two', 3), 'k', key({ ctrl: true }))).toEqual(at('one', 3))
  })

  it('counts a character outside the basic plane as one', () => {
    expect(editLine(at('a😀b', 2), '', key({ backspace: true }))).toEqual(at('ab', 1))
    expect(editLine(lineOf('😀'), '', key({ leftArrow: true }))).toEqual(at('😀', 0))
  })

  it('leaves keys that are not for the line, so the screen can use them', () => {
    for (const other of [key({ upArrow: true }), key({ downArrow: true }), key({ tab: true }), key({ escape: true }), key({ return: true })]) expect(editLine(lineOf('x'), '', other)).toBeUndefined()
    expect(editLine(lineOf('x'), 'n', key({ ctrl: true }))).toBeUndefined()
  })
})

describe('showing a line', () => {
  it('splits it around the cursor, with a space to stand on at the end', () => {
    expect(lineView(at('abc', 1))).toEqual({ before: 'a', under: 'b', after: 'c' })
    expect(lineView(at('abc', 3))).toEqual({ before: 'abc', under: ' ', after: '' })
  })

  it('scrolls a long line so the cursor stays in view', () => {
    const shown = lineView(at('0123456789', 10), 5)
    expect(shown).toEqual({ before: '6789', under: ' ', after: '' })
    expect(lineView(at('0123456789', 0), 5)).toEqual({ before: '', under: '0', after: '1234' })
  })
})

describe('showing a long line around its cursor', () => {
  it('keeps the cursor inside the window when it is in the middle', () => {
    const shown = lineView(at('0123456789abcdef', 8), 6)
    expect(shown.under).toBe('8')
    expect(shown.before.length + 1 + shown.after.length).toBeLessThanOrEqual(6)
    expect(shown.before + shown.under + shown.after).toBe('56789a')
  })
})
