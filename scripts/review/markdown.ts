export function markdownHeadings(lines: string[]): { level: number; title: string; index: number }[] {
  let fence: string | undefined
  return lines.flatMap((line, index) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined
      return []
    }
    if (marker) {
      fence = marker[1]
      return []
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*#*\s*$/.exec(line)
    return heading ? [{ level: heading[1].length, title: heading[2].trim(), index }] : []
  })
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
