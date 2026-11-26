/** Text typed into a prompt, a filter or the palette. */
import type { Key } from 'ink'
import { safeText } from '../model'

/** Text typed into a prompt: the new value, or undefined when the key isn't text. */
export function edited(value: string, input: string, key: Key): string | undefined {
  if (key.backspace || key.delete) return value.slice(0, -1)
  if (key.ctrl || key.meta || key.tab || key.upArrow || key.downArrow || key.leftArrow || key.rightArrow || key.escape || key.return) return undefined
  return input ? value + safeText(input.replace(/[\r\n]+/g, ' ')) : undefined
}
