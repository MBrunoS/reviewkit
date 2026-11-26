import { describe, expect, it } from 'vitest'
import { escapeInline, sectionBody, sectionPattern } from '../../../scripts/review/markdown'

describe('sectionBody', () => {
  const text = '# Title\n\n## Focus\nfirst\n\n## How it\'s built (by file)\n| a |\n---\nafter rule\n## Last\nend'

  it('reads up to the next ## heading, or the end of the text', () => {
    expect(sectionBody(text, String.raw`Focus\s*\n`)).toBe('first\n\n')
    expect(sectionBody(text, String.raw`Last\s*$`)).toBe('\nend')
    expect(sectionBody(text, String.raw`Missing\s*$`)).toBeUndefined()
  })

  it('stops at stopAt only when asked', () => {
    expect(sectionBody(text, String.raw`How it's built[^\n]*\n`)).toBe('| a |\n---\nafter rule\n')
    expect(sectionBody(text, String.raw`How it's built[^\n]*\n`, { stopAt: '^---' })).toBe('| a |\n')
  })

  it('captures the heading line as group 1, for rewriting a section in place', () => {
    expect(text.replace(sectionPattern(String.raw`Focus\s*\n`), (_all, heading: string, body: string) => heading + body.toUpperCase()))
      .toContain('## Focus\nFIRST\n\n## How')
    expect('## A\n1\n## B\n2\n'.replace(sectionPattern(String.raw`[^\n]*\n`, { flags: 'gm' }), '')).toBe('')
  })
})

describe('escapeInline', () => {
  const text = '  a & <b>  `c` *d* _e_ [f] \\ |g|\n'

  it('escapes entities and inline markers, and nothing else by default', () => {
    expect(escapeInline(text)).toBe('  a &amp; &lt;b&gt;  \\`c\\` \\*d\\* \\_e\\_ \\[f\\] \\\\ |g|\n')
  })

  it('collapses whitespace, trims and escapes pipes only when asked', () => {
    expect(escapeInline(text, { collapse: true })).toBe(' a &amp; &lt;b&gt; \\`c\\` \\*d\\* \\_e\\_ \\[f\\] \\\\ |g| ')
    expect(escapeInline(text, { collapse: true, trim: true, pipes: true })).toBe('a &amp; &lt;b&gt; \\`c\\` \\*d\\* \\_e\\_ \\[f\\] \\\\ \\|g\\|')
  })
})
