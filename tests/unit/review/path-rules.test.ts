import { describe, expect, it } from 'vitest'
import { pathRules, pathRuleWarnings } from '../../../scripts/review/path-rules'

const rules = (lines: string[], section = 'Risk paths') => pathRules(lines.join('\n'), section).patterns.map(String)

// "main" in each comment is what the parser before #42's fence fix returned.
describe('pathRules and code fences (#42)', () => {
  it('reads a heading after inline code that only looks like a fence', () => {
    // main: [/^a\//]. A backtick fence's info string can't hold a backtick.
    const notes = ['## Where things live', '```pnpm dev``` starts it', '## Risk paths', '- `^a/`']
    expect(rules(notes)).toEqual(['/^a\\//'])
    expect(pathRuleWarnings(notes.join('\n'))).toEqual([])
  })

  it('ignores fences when one never closes, and check config says so', () => {
    // main: [/^a\//] for both. A ~~~~ separator or an unclosed ```bash can't hide later rules.
    for (const opener of ['~~~~~~~~', '```bash']) {
      const notes = ['# Project', opener, 'npm test', '## Risk paths', '- `^a/`']
      expect(rules(notes)).toEqual(['/^a\\//'])
      expect(pathRuleWarnings(notes.join('\n'))).toEqual([expect.stringMatching(/^line 2: a code fence opens here and never closes/)])
    }
  })

  it('skips fenced headings and fenced bullets', () => {
    // main: [/^a\//]: the fenced `## Other` ended the section, so /^b\// was lost.
    const notes = ['## Risk paths', '- `^a/`', '```md', '## Other', '- `^example/`', '```', '- `^b/`']
    expect(rules(notes)).toEqual(['/^a\\//', '/^b\\//'])
    const example = ['## Example', '```md', '## Risk paths', '- `^example/`', '```', '## Risk paths', '- `^a/`']
    expect(rules(example)).toEqual(['/^a\\//']) // main: [/^example\//, /^a\//]
    expect(pathRuleWarnings(example.join('\n'))).toEqual([
      'line 3: "## Risk paths" is inside a code fence, so it starts no section',
      'line 4: a Risk paths bullet is inside a code fence, so it is not a rule',
    ])
  })

  it('finds headings exactly as before outside fences', () => {
    // Same as main: an indented heading doesn't end a section, a bare `## ` does.
    expect(rules(['## Risk paths', '- `^a/`', '  ## note', '- `^b/`', '## ', '- `^c/`'])).toEqual(['/^a\\//', '/^b\\//'])
    // Same as main: only `# ` or `## ` then the exact title starts a section.
    for (const heading of ['##\tRisk paths', '## Risk paths ##', '  ## Risk paths', '##  Risk paths', '### Risk paths'])
      expect(rules([heading, '- `^a/`']), heading).toEqual([])
    expect(rules(['# Risk paths', '- `^a/`'])).toEqual(['/^a\\//'])
    expect(rules(['## Risk paths  ', '- `^a/`'])).toEqual(['/^a\\//'])
  })
})
