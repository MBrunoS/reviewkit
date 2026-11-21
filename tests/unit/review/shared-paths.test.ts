import { describe, expect, it } from 'vitest'
import { sharedPathRules, sharedPaths, sharedWorkspacePackages } from '../../../scripts/review/shared-paths'
import type { WorkspaceMap } from '../../../scripts/review/workspaces'

const workspaces: WorkspaceMap = {
  units: [
    { root: 'apps/web', name: 'web', dependencies: ['@project/shared', 'external'] },
    { root: 'apps/api', name: 'api', dependencies: ['@project/shared', '@project/shared'] },
    { root: 'packages/shared', name: '@project/shared', dependencies: ['@project/shared'] },
    { root: 'packages/standalone', name: '@project/standalone', dependencies: [] },
  ],
  rootPackage: { root: '.', name: 'root', dependencies: ['@project/shared'] },
  overrides: [],
  unmatchedPatterns: [],
}

describe('shared path detection', () => {
  it('reports unique workspace dependents and leaves independent packages private', () => {
    const path = 'packages/shared/src/date.ts'
    expect([...sharedWorkspacePackages(workspaces)]).toEqual([['packages/shared', ['.', 'apps/api', 'apps/web']]])
    expect(sharedPaths([path, 'packages/standalone/src/date.ts', path], workspaces, sharedPathRules('')))
      .toEqual([{ path, dependents: ['.', 'apps/api', 'apps/web'] }])
  })

  it('matches built-in directory names only at the repository or workspace root', () => {
    const paths = ['shared/date.ts', 'apps/web/utils/date.ts', 'apps/api/lib/date.ts',
      'apps/api/src/lib/date.ts', 'apps/api/utils-extra/date.ts', 'util.ts']
    expect(sharedPaths(paths, workspaces, sharedPathRules('')).map(({ path }) => path)).toEqual(paths.slice(0, 3))
  })

  it('adds explicit rules and suppresses built-ins without removing explicit matches or workspace dependents', () => {
    const rules = sharedPathRules([
      '## Shared paths',
      '- `^src/platform/`',
      '- `^lib/public/`',
      '## Not shared',
      '- `^lib/`',
      '- `^packages/shared/`',
    ].join('\n'))
    expect(sharedPaths(['src/platform/date.ts', 'lib/public/date.ts', 'lib/private/date.ts', 'packages/shared/src/date.ts'], workspaces, rules)
      .map(({ path }) => path)).toEqual(['src/platform/date.ts', 'lib/public/date.ts', 'packages/shared/src/date.ts'])
  })

  it('reports bad regex bullets by section and line and keeps valid patterns', () => {
    const rules = sharedPathRules([
      '## Shared paths',
      '- `[`',
      '- `^src/shared/`',
      '## Not shared',
      '- `(`',
      '## Other notes',
      '- `^other/`',
    ].join('\r\n'))
    expect(rules.errors).toEqual([
      expect.stringMatching(/^line 2: Shared paths bullet/),
      expect.stringMatching(/^line 5: Not shared bullet/),
    ])
    expect(rules.include).toEqual([/^src\/shared\//])
    expect(rules.exclude).toEqual([])
  })
})
