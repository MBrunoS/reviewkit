import { markdownHeadings } from './markdown'

/**
 * Compiles one backticked regex per bullet under a project notes heading. A
 * section starts at a level-1 or level-2 heading, found as the other notes
 * parsers find them, so a `## ` line inside a code fence starts nothing.
 */
export function pathRules(notes: string, section: string): { patterns: RegExp[]; errors: string[] } {
  const patterns: RegExp[] = []
  const errors: string[] = []
  const lines = notes.split(/\r?\n/)
  const headings = new Map(markdownHeadings(lines).filter(({ level }) => level <= 2).map(({ index, title }) => [index, title]))
  let inSection = false
  lines.forEach((line, i) => {
    const heading = headings.get(i)
    if (heading !== undefined) inSection = heading === section
    const bullet = inSection ? /^\s*-\s+`([^`]+)`/.exec(line) : null
    if (!bullet) return
    try {
      patterns.push(new RegExp(bullet[1]))
    } catch (error) {
      errors.push(`line ${i + 1}: ${section} bullet \`${bullet[1]}\` is not a valid regex (${(error as Error).message})`)
    }
  })
  return { patterns, errors }
}
