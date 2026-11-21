/** Compiles one backticked regex per bullet under a project notes heading. */
export function pathRules(notes: string, section: string): { patterns: RegExp[]; errors: string[] } {
  const patterns: RegExp[] = []
  const errors: string[] = []
  let inSection = false
  notes.split(/\r?\n/).forEach((line, i) => {
    const heading = /^#{1,2} (.*)$/.exec(line)
    if (heading) inSection = heading[1].trimEnd() === section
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
