import { readFileSync } from 'node:fs'

/** Parse a JSON file, or `undefined` when it's missing, empty or not JSON. */
export function readJson<T>(path: string): T | undefined {
  try {
    const text = readFileSync(path, 'utf8')
    if (!text.trim()) return undefined
    return JSON.parse(text) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return undefined
    throw error
  }
}

/**
 * What `evidence add` and `finding add` read on stdin: one object, or a JSON
 * array of them, so a stage records all its items in one call (#86). Each item
 * goes through `parse`; a bad one names its position and rejects the batch.
 */
export function parseBatch<T>(input: unknown, parse: (item: unknown) => T): { items: T[]; batch: boolean } {
  if (!Array.isArray(input)) return { items: [parse(input)], batch: false }
  if (!input.length) throw new Error('expected one object or a non-empty array of them')
  return {
    items: input.map((item, i) => {
      try {
        return parse(item)
      } catch (error) {
        throw new Error(`item ${i + 1} of ${input.length}: ${(error as Error).message}`)
      }
    }),
    batch: true,
  }
}
