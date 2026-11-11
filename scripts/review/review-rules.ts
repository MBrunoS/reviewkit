import { markdownHeadings } from './markdown'
import { matchesPath, pathPattern } from './scope'

interface Rule {
  id: string
  source: 'org' | 'project' | 'change'
  text: string
}

// Load broader rules first so a matching change-type rule can override them.
const PROJECT_RULE_SECTIONS = [
  ['Review rules', 'project'],
  ['Rules by change type', 'change'],
] as const

export function reviewRules(project: string, organization: string, paths: string[], signals: string[], knownSignals = signals) {
  const errors: string[] = []
  const rules = new Map<string, Rule>()
  const seen = new Set<string>()

  function load(lines: string[], level: number, source: Rule['source'], hide?: (start: number, end: number) => void) {
    const sections = markdownHeadings(lines).filter((heading) => heading.level <= level)
    for (const [i, { index, level: headingLevel, title: id }] of sections.entries()) {
      if (headingLevel !== level) continue
      const end = sections[i + 1]?.index ?? lines.length
      const body = lines.slice(index + 1, end)
      const key = `${source}:${id}`
      const fail = (reason: string) => errors.push(`${key}: ${reason}`)
      if (!/^[a-z][a-z0-9-]*$/.test(id)) {
        fail('use a lowercase rule ID with letters, numbers and hyphens')
        continue
      }
      // Structured entries belong in signals.md, even when their selectors do not match.
      hide?.(index, end)
      if (seen.has(key)) {
        fail('duplicate rule ID')
        continue
      }
      seen.add(key)
      const selectors = { Paths: [] as string[], Signals: [] as string[] }
      const before = errors.length
      let textStart = 0
      for (; source === 'change' && textStart < body.length; textStart++) {
        const line = body[textStart]
        if (!line.trim()) continue
        const selector = /^(Paths|Signals):\s*(.*)$/.exec(line)
        if (!selector) break
        const [, type, values] = selector
        if (!/^`[^`]+`(?:\s*,\s*`[^`]+`)*\s*$/.test(values)) {
          fail(`${type} needs comma-separated values in backticks`)
        } else {
          selectors[type as keyof typeof selectors].push(...[...values.matchAll(/`([^`]+)`/g)].map((match) => match[1]))
        }
      }
      const text = body.slice(textStart).join('\n').trim()
      if (!text) {
        fail('add rule text')
        continue
      }
      if (source === 'change') {
        if (!selectors.Paths.length && !selectors.Signals.length) fail('add at least one Paths or Signals selector')
        const badPath = selectors.Paths.find((pattern) => !pathPattern(pattern))
        if (badPath) fail(`invalid repository-relative path pattern ${JSON.stringify(badPath)}`)
        const unknown = selectors.Signals.find((title) => !knownSignals.includes(title))
        if (unknown) fail(`unknown signal ${JSON.stringify(unknown)}`)
        if (errors.length !== before || (!paths.some((path) => selectors.Paths.some((pattern) => matchesPath(path, pattern))) &&
            !selectors.Signals.some((title) => signals.includes(title)))) continue
      }
      rules.delete(id)
      rules.set(id, { id, source, text })
    }
  }

  load(organization.split(/\r?\n/), 2, 'org')
  const lines = project.split(/\r?\n/)
  const headings = markdownHeadings(lines).filter(({ level }) => level <= 2)
  const hidden = new Set<number>()
  for (const [title, source] of PROJECT_RULE_SECTIONS) {
    for (const [i, heading] of headings.entries()) {
      if (heading.level !== 2 || heading.title !== title) continue
      const start = heading.index + 1
      const end = headings[i + 1]?.index ?? lines.length
      const section = lines.slice(start, end)
      load(section, 3, source, (from, to) => {
        for (let index = from; index < to; index++) hidden.add(start + index)
      })
      if (!section.some((line, index) => line.trim() && !hidden.has(start + index))) {
        for (let index = heading.index; index < end; index++) hidden.add(index)
      }
    }
  }
  return { notes: lines.filter((_, index) => !hidden.has(index)).join('\n'), rules: [...rules.values()], errors }
}
