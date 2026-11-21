import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { discoverWorkspaces, workspaceFiles, workspacePackage, workspaceUnit } from '../../../scripts/review/workspaces'

describe('workspace units', () => {
  let root: string
  let files: string[]

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'reviewkit-workspaces-'))
    files = []
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  function write(path: string, content: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
    files.push(path)
  }

  it.each([
    "packages:\n  - 'apps/**'\n  - \"!apps/ignored\" # fixtures\n",
    "packages: [ 'apps/**', \"!apps/ignored\" ] # fixtures\n",
  ])('discovers pnpm packages and identifies paths by longest root', (manifest) => {
    write('pnpm-workspace.yaml', manifest)
    write('apps/web/package.json', '{"name":"web","devDependencies":{"lib":"workspace:*"}}')
    write('apps/web/nested/package.json', '{"name":"nested"}')
    write('apps/webinar/package.json', '{"name":"webinar"}')
    write('apps/ignored/package.json', '{"name":"ignored"}')
    const map = discoverWorkspaces(root, files)

    expect(workspaceUnit('apps/web/nested/src/page.ts', map)).toBe('apps/web/nested')
    expect(workspaceUnit('apps/web/src/page.ts', map)).toBe('apps/web')
    expect(workspaceUnit('apps/webinar/src/page.ts', map)).toBe('apps/webinar')
    expect(workspacePackage('apps/web/src/page.ts', map)).toMatchObject({ name: 'web', dependencies: ['lib'] })
    expect(workspaceUnit('apps/ignored/src/page.ts', map)).toBe('.')
    expect(workspaceUnit('tools/src/run.ts', map)).toBe('.')
  })

  it('does not discover nested packages when pnpm only declares workspace settings', () => {
    write('pnpm-workspace.yaml', 'linkWorkspacePackages: true\n')
    write('packages/standalone/package.json', '{}')
    expect(discoverWorkspaces(root, files).units).toEqual([])
  })

  it.each([['packages/*'], { packages: ['packages/*'] }])('supports the npm and Yarn workspace fields', (workspaces) => {
    write('package.json', JSON.stringify({ name: 'root', workspaces, dependencies: { lib: 'workspace:*' } }))
    write('packages/lib/package.json', '{"name":"lib"}')
    write('packages/lib/nested/package.json', '{"name":"nested"}')
    const map = discoverWorkspaces(root, files)

    expect(map.rootPackage).toMatchObject({ name: 'root', dependencies: ['lib'] })
    expect(map.units.map(({ root }) => root)).toEqual(['packages/lib'])
  })

  it('lets configured regexes join detected packages or add units for other layouts', () => {
    write('package.json', '{"workspaces":["packages/*"]}')
    write('packages/web/package.json', '{}')
    write('packages/api/package.json', '{}')
    write('services/worker/src/start.ts', '')
    const map = discoverWorkspaces(root, files, ['^packages/', '^services/', '^missing/'])

    expect(workspaceUnit('packages/web/src/app.ts', map)).toBe(workspaceUnit('packages/api/src/route.ts', map))
    expect(workspacePackage('packages/web/src/app.ts', map)?.root).toBe('packages/web')
    expect(workspaceUnit('services/worker/src/start.ts', map)).not.toBe('.')
    expect(map.unmatchedPatterns).toEqual(['^missing/'])
  })

  it('uses the pinned inventory and manifests even when the checkout differs', () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
    git('init', '-q')
    write('package.json', '{"workspaces":["packages/*"]}')
    write('packages/lib/package.json', '{"name":"lib"}')
    write('packages/lib/src/with space.ts', '')
    git('add', '.')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'fixture')
    const base = git('rev-parse', 'HEAD')
    write('package.json', '{}')
    const pinned = workspaceFiles(root, base)

    expect(pinned).toContain('packages/lib/src/with space.ts')
    expect(discoverWorkspaces(root, pinned, [], base).units.map(({ root }) => root)).toEqual(['packages/lib'])
    expect(discoverWorkspaces(root, workspaceFiles(root)).units).toEqual([])
  })
})
