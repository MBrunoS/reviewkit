import { markdownLines } from './markdown'

/** The project notes sections whose bullets are path rules. */
export const PATH_RULE_SECTIONS = ['Risk paths', 'Shared paths', 'Not shared'] as const

// A section starts at a `# ` or `## ` line, exactly as it always has: an
// indented `  ## note` inside a section doesn't end it, and a bare `## ` does.
const HEADING = /^#{1,2} (.*)$/
const BULLET = /^\s*-\s+`([^`]+)`/

/**
 * Compiles one backticked regex per bullet under a project notes heading.
 * Lines inside a closed code fence are skipped, headings and bullets alike, so
 * a fenced example of the notes format neither starts nor ends a section. A
 * fence that never closes is ignored, so a stray ``` can't hide the rules
 * after it; `check config` warns about it (`pathRuleWarnings`).
 */
export function pathRules(notes: string, section: string): { patterns: RegExp[]; errors: string[] } {
  const patterns: RegExp[] = []
  const errors: string[] = []
  const lines = notes.split(/\r?\n/)
  const fenced = closedFences(lines)
  let inSection = false
  lines.forEach((line, i) => {
    if (fenced.has(i)) return
    const heading = HEADING.exec(line)
    if (heading) inSection = heading[1].trimEnd() === section
    const bullet = inSection ? BULLET.exec(line) : null
    if (!bullet) return
    try {
      patterns.push(new RegExp(bullet[1]))
    } catch (error) {
      errors.push(`line ${i + 1}: ${section} bullet \`${bullet[1]}\` is not a valid regex (${(error as Error).message})`)
    }
  })
  return { patterns, errors }
}

/** The fenced lines, or none when a fence never closes. */
function closedFences(lines: string[]): Set<number> {
  const { fenced, unclosedFence } = markdownLines(lines)
  return unclosedFence === undefined ? fenced : new Set()
}

/**
 * What `check config` says about the notes' code fences, so a path rule is
 * never lost without a word: a fence that never closes, and a path-rule
 * heading or bullet that a fence hides.
 */
export function pathRuleWarnings(notes: string): string[] {
  const lines = notes.split(/\r?\n/)
  const { fenced, unclosedFence } = markdownLines(lines)
  if (unclosedFence !== undefined) {
    return [`line ${unclosedFence + 1}: a code fence opens here and never closes, so its fences are ignored when reading ${PATH_RULE_SECTIONS.join(', ')}. Close it with a matching fence line.`]
  }
  // Which section each line would be in if fences didn't count.
  let section: string | undefined
  return lines.flatMap((line, i) => {
    const heading = HEADING.exec(line)?.[1].trimEnd()
    if (heading !== undefined) section = (PATH_RULE_SECTIONS as readonly string[]).includes(heading) ? heading : undefined
    if (!fenced.has(i) || !section) return []
    if (heading !== undefined) return [`line ${i + 1}: "${line.trim()}" is inside a code fence, so it starts no section`]
    return BULLET.test(line) ? [`line ${i + 1}: a ${section} bullet is inside a code fence, so it is not a rule`] : []
  })
}
