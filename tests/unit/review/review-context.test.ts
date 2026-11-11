import { reviewRules } from '../../../scripts/review/review-rules'
import { assessScope, scopeFromIntent } from '../../../scripts/review/scope'

describe('review rules', () => {
  it('uses the most specific matching rule and leaves unmatched rules out of agent inputs', () => {
    const organization = '## rollback\nRequire a rollback plan.\n\n## ownership\nCheck the owning team.'
    const project = [
      '# Project', 'Project overview.', '## Review rules', '- Check release ownership.', '### rollback', 'Check app rollback.',
      '## Rules by change type', '### rollback', 'Paths: `db/migrations/**`', 'Check down migration.',
      '### routes', 'Signals: `New route`', 'Check route registration.',
      '### billing', 'Paths: `billing/**`', 'Check payment retries.',
      '## Running the app', 'Run pnpm start.',
    ].join('\n')
    const result = reviewRules(project, organization, ['db/migrations/v2.sql'], ['New route'])
    expect(result.errors).toEqual([])
    expect(result.notes).toContain('## Review rules\n- Check release ownership.')
    expect(result.notes).toContain('Run pnpm start.')
    expect(result.notes).not.toMatch(/rollback|billing|route registration/)
    expect(result.rules).toEqual([
      { id: 'ownership', source: 'org', text: 'Check the owning team.' },
      { id: 'rollback', source: 'change', text: 'Check down migration.' },
      { id: 'routes', source: 'change', text: 'Check route registration.' },
    ])
    expect(reviewRules(project, organization, [], []).rules).toContainEqual({
      id: 'rollback', source: 'project', text: 'Check app rollback.',
    })
  })

  it('gives matching change-type rules precedence even when their section comes first', () => {
    const project = [
      '## Rules by change type', '### rollback', 'Paths: `db/migration.sql`', 'Check the down migration.',
      '## Review rules', '### rollback', 'Check the application rollback.',
    ].join('\n')
    const result = reviewRules(project, '', ['db/migration.sql'], [])
    expect(result.rules).toEqual([
      { id: 'rollback', source: 'change', text: 'Check the down migration.' },
    ])
    expect(reviewRules(project, '', ['db/query.sql'], []).rules).toEqual([
      { id: 'rollback', source: 'project', text: 'Check the application rollback.' },
    ])
  })

  it('reports a selector with an unknown signal', () => {
    const project = '## Rules by change type\n### routes\nSignals: `Typo`\nCheck route registration.'
    const result = reviewRules(project, '', [], [], ['New route'])
    expect(result.errors).toEqual([expect.stringContaining('Typo')])
    expect(result.rules).toEqual([])
  })
})

describe('scope drift', () => {
  it('matches exact paths, directories and globs and includes removed paths', () => {
    expect(assessScope(['src/a.ts', 'src/ab.ts', 'tests/a.test.ts', 'docs/intro.md', 'old.ts'],
      ['src/a.ts', 'tests/**/*.test.ts', 'docs/'])).toEqual({
      expectedPaths: ['src/a.ts', 'tests/**/*.test.ts', 'docs/'],
      outsidePaths: ['old.ts', 'src/ab.ts'],
    })
  })

  it('takes a PR path list before the linked issue and ignores examples in fenced code', () => {
    const issue = '## Expected paths\n- `server/**`'
    const example = '```md\n## Expected paths\n- wrong/**\n```'
    expect(scopeFromIntent(example + '\n## Expected paths\n- `src/**`\n## Details\n- Elsewhere.', [issue])).toEqual(['src/**'])
    expect(scopeFromIntent(example, [issue])).toEqual(['server/**'])
    expect(scopeFromIntent('', [issue, '## Expected paths\n- docs/'])).toEqual([])
    expect(scopeFromIntent('## Expected paths\nAnywhere that needs a fix.', [issue])).toEqual([])
    expect(assessScope(['src/a.ts'], [])).toBeUndefined()
  })
})
