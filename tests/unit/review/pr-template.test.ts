import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG } from '../../../scripts/review/config'
import { hasMobileSection } from '../../../scripts/review/paths'
import { scopeFromIntent } from '../../../scripts/review/scope'

const root = join(__dirname, '../../..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')
const shipped = read('templates/pull_request_template.md')

describe('the shipped PR template', () => {
  it("is identical to ReviewKit's own", () => {
    expect(read('.github/pull_request_template.md')).toBe(shipped)
  })

  it('has the trivial box the default config recognises, once ticked', () => {
    const re = new RegExp(DEFAULT_CONFIG.trivialCheckbox, 'i')
    expect(re.test(shipped)).toBe(false)
    expect(re.test(shipped.replace('- [ ] **Trivial change**', '- [x] **Trivial change**'))).toBe(true)
  })

  it("leaves a linked issue's expected paths in charge", () => {
    const issue = '## Expected paths\n- `src/billing/**`\n'
    expect(scopeFromIntent(shipped, [issue])).toEqual(['src/billing/**'])
  })

  it('has no Mobile section; the optional one in the docs is recognised', () => {
    expect(hasMobileSection(shipped.replace(/<!--[\s\S]*?-->/g, ''))).toBe(false)
    const snippet = /```markdown\n(## Mobile[\s\S]*?)```/.exec(read('docs/pr-template.md'))?.[1] ?? ''
    expect(hasMobileSection(snippet.replace(/<!--[\s\S]*?-->/g, ''))).toBe(true)
  })

  it('is project-agnostic', () => {
    expect(shipped).not.toMatch(/packages\/|DEC-\d|offline|migrations are generated/i)
  })
})
