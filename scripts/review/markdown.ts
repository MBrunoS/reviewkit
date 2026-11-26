export interface MarkdownHeading { level: number; title: string; index: number }

/**
 * One pass over Markdown lines, by CommonMark's rules for ATX headings and
 * fenced code: the headings outside fences, which lines are fenced (the fence
 * lines included), and the line of a fence that never closes. A backtick
 * fence's info string can't hold a backtick, so "```pnpm dev``` starts it"
 * is inline code, not a fence.
 */
export function markdownLines(lines: string[]): { headings: MarkdownHeading[]; fenced: Set<number>; unclosedFence?: number } {
  let fence: { marker: string; index: number } | undefined
  const headings: MarkdownHeading[] = []
  const fenced = new Set<number>()
  lines.forEach((line, index) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      fenced.add(index)
      if (marker && marker[1][0] === fence.marker[0] && marker[1].length >= fence.marker.length && !marker[2].trim()) fence = undefined
      return
    }
    if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) {
      fence = { marker: marker[1], index }
      fenced.add(index)
      return
    }
    // A closing run of #s needs a space before it: `## C#` keeps its #.
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?\s*$/.exec(line)
    if (heading) headings.push({ level: heading[1].length, title: heading[2].trim(), index })
  })
  return { headings, fenced, ...(fence ? { unclosedFence: fence.index } : {}) }
}

export function markdownHeadings(lines: string[]): MarkdownHeading[] {
  return markdownLines(lines).headings
}

/**
 * A pattern for `## ` sections. `heading` is regex source for the rest of the
 * heading line after `## `, including how the line ends (`\s*$`, `\s*\n`,
 * `[^\n]*\n`): callers differ there, so each says its own. Group 1 is the
 * heading as matched, group 2 the body, which runs to the next `## ` heading,
 * the end of the text, or `stopAt` (regex source, such as a `---` rule).
 * `flags` must include `m`.
 */
export function sectionPattern(heading: string, { flags = 'm', stopAt }: { flags?: string; stopAt?: string } = {}): RegExp {
  return new RegExp(`^(## ${heading})([\\s\\S]*?)(?=^## |${stopAt ? `${stopAt}|` : ''}$(?![\\s\\S]))`, flags)
}

/** The body of the first `## ` section `sectionPattern` matches, or undefined when there's none. */
export function sectionBody(text: string, heading: string, options: { stopAt?: string } = {}): string | undefined {
  return sectionPattern(heading, options).exec(text)?.[2]
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' }

/**
 * Text made safe inline in Markdown: `&`, `<` and `>` become entities, and
 * backslash, backtick, `*`, `_` and brackets are backslash-escaped. `collapse`
 * turns each run of whitespace into one space, `trim` then trims, and `pipes`
 * also escapes `|` for a table cell. Each caller keeps the options it has
 * always rendered with: a saved run's report.md is compared with a fresh
 * render, so a changed option would break old runs.
 */
export function escapeInline(text: string, { collapse = false, trim = false, pipes = false }: { collapse?: boolean; trim?: boolean; pipes?: boolean } = {}): string {
  let value = collapse ? text.replace(/\s+/g, ' ') : text
  if (trim) value = value.trim()
  return value.replace(/[&<>]/g, (c) => ENTITIES[c]).replace(pipes ? /[\\`*_\[\]|]/g : /[\\`*_\[\]]/g, '\\$&')
}

/** Text as a Markdown code span, fenced with more backticks than it holds. */
export function codeSpan(text: string): string {
  const fence = '`'.repeat(Math.max(0, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length)) + 1)
  return text.includes('`') ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`
}
