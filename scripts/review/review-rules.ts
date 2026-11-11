import { markdownHeadings } from './markdown'
import { matchesPath, pathPattern } from './scope'

interface Rule {
  id: string
  source: 'org' | 'project' | 'change'
  text: string
}

const RULE_HEADINGS = { 'Review rules': 'project', 'Rules by change type': 'change' } as const
type RuleHeading = keyof typeof RULE_HEADINGS

export function reviewRules(project: string, organization: string, paths: string[], signals: string[], knownSignals = signals) {
  const errors: string[] = []
  const rules = new Map<string, Rule>()
  const seen = new Set<string>()

  function load(markdown: string, level: number, source: Rule['source']) {
    const lines = markdown.split(/\r?\n/)
    const sections = markdownHeadings(lines).filter((heading) => heading.level <= level)
    for (const [i, { index, level: headingLevel, title: id }] of sections.entries()) {
      if (headingLevel !== level) continue
      const body = lines.slice(index + 1, sections[i + 1]?.index)
      const key = `${source}:${id}`
      const fail = (reason: string) => errors.push(`${key}: ${reason}`)
      if (!/^[a-z][a-z0-9-]*$/.test(id)) {
        fail('use a lowercase rule ID with letters, numbers and hyphens')
        continue
      }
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

  load(organization, 2, 'org')
  const lines = project.split(/\r?\n/)
  const headings = markdownHeadings(lines).filter(({ level }) => level <= 2)
  const hidden = new Set<number>()
  for (const name of Object.keys(RULE_HEADINGS) as RuleHeading[]) {
    for (const [i, heading] of headings.entries()) {
      if (heading.level !== 2 || heading.title !== name) continue
      const end = headings[i + 1]?.index ?? lines.length
      for (let index = heading.index; index < end; index++) hidden.add(index)
      load(lines.slice(heading.index + 1, end).join('\n'), 3, RULE_HEADINGS[name])
    }
  }
  return { notes: lines.filter((_, index) => !hidden.has(index)).join('\n'), rules: [...rules.values()], errors }
}
