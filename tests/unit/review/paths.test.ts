import { describe, expect, it } from 'vitest'
import {
  classifyPath,
  excludePatterns,
  excludeProblem,
  hasMobileSection,
  isExcluded,
  referencedIssueNumbers,
  isVitestFile,
  mobilePlatformsRequired,
  platformsTicked,
  trivialClaimConflicts,
  vitestConfigFor,
} from '../../../scripts/review/paths'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_CONFIG, mergeConfig } from '../../../scripts/review/config'

// A sample monorepo's config: a mobile app, a server with permission rules, generated schema.
const PP = mergeConfig(JSON.parse(readFileSync(join(__dirname, '../../fixtures/review-config.json'), 'utf8')))

describe('classifyPath', () => {
  it.each([
    ['packages/server/tests/storage/foo.test.ts', 'test'],
    ['tests/integration/utils/api-client.ts', 'test'],
    ['tests/integration/test-fixtures/order.ts', 'test'],
    ['e2e/utils/seed-user.ts', 'test'],
    ['packages/mobile/maestro/tests/suite.yaml', 'test'],
    ['packages/mobile/modules/sync-worker/android/src/test/java/X.kt', 'test'],
    ['.github/scripts/__tests__/stack.test.mjs', 'test'],
    ['vitest.config.ts', 'test'],
    ['migrations/meta/20261007215531_snapshot.json', 'generated'],
    ['migrations/0255_add_column.sql', 'generated'],
    ['pnpm-lock.yaml', 'generated'],
    ['docs/sales-tax.md', 'docs'],
    ['packages/admin/README.md', 'docs'],
    ['packages/client/package.json', 'config'],
    ['.github/workflows/ci.yml', 'config'],
    ['packages/server/src/routes/orders.ts', 'source'],
    ['packages/shared/src/schema/schema-generated.ts', 'source'],
    ['.github/scripts/merge-pr.mjs', 'source'],
    ['scripts/seed-roles.sql', 'source'],
  ])('%s -> %s', (path, kind) => {
    expect(classifyPath(path, PP)).toBe(kind)
  })
})

describe('isVitestFile / vitestConfigFor', () => {
  it('runs package and unit tests in-process', () => {
    expect(isVitestFile('packages/shared/tests/utils/plain-date.test.ts')).toBe(true)
  })

  it('treats fixtures and helpers as non-runnable', () => {
    expect(isVitestFile('tests/integration/test-fixtures/order.ts')).toBe(false)
  })

  it('never runs e2e specs', () => {
    expect(isVitestFile('e2e/specs/orders/create.spec.ts')).toBe(false)
  })

  it('routes merge-queue script tests to their own config', () => {
    // packages/client has its own vite.config.ts; the project runs every test with the root config.
    const exists = (p: string) => p === 'vitest.config.ts' || p === 'packages/client/vite.config.ts'
    expect(vitestConfigFor('.github/scripts/__tests__/stack.test.mjs', exists, PP)).toBe('vitest.scripts.config.ts')
    expect(vitestConfigFor('packages/client/tests/lib/x.test.ts', exists, PP)).toBe('vitest.config.ts')
  })
})

describe('mobilePlatformsRequired', () => {
  const screen = 'packages/mobile/src/screens/order-details.tsx'

  it('needs no device when mobile source is untouched', () => {
    expect(mobilePlatformsRequired(['packages/mobile/tests/x.test.ts', 'docs/a.md'], '', PP)).toBe('none')
  })

  it('accepts either platform for shared JS', () => {
    expect(mobilePlatformsRequired([screen], '+const a = 1', PP)).toBe('either')
  })

  it('pins the platform of a native module', () => {
    expect(
      mobilePlatformsRequired(['packages/mobile/modules/sync-worker/android/src/main/Engine.kt'], '', PP),
    ).toBe('android')
    expect(mobilePlatformsRequired(['packages/mobile/modules/background-time/ios/Module.swift'], '', PP)).toBe('ios')
  })

  it('needs both when the diff changes a Platform.OS branch', () => {
    expect(mobilePlatformsRequired([screen], "+  if (Platform.OS === 'ios') {", PP)).toBe('both')
  })

  it('does not count an untouched Platform.OS context line', () => {
    expect(mobilePlatformsRequired([screen], " if (Platform.OS === 'ios') {\n+const a = 1", PP)).toBe('either')
  })
})

describe('platformsTicked', () => {
  it('reads the template checkboxes', () => {
    expect(platformsTicked('- [x] **iOS** — sim\n- [ ] **Android**')).toEqual({ ios: true, android: false })
  })
})

describe('hasMobileSection', () => {
  it('recognises the template section', () => {
    expect(hasMobileSection('## Mobile\n- [ ] **iOS**: \n- [x] **Android**: emulator')).toBe(true)
  })

  it('treats a pre-template body as having none', () => {
    expect(hasMobileSection('## What changed\n- tested on my iPhone')).toBe(false)
  })
})

describe('referencedIssueNumbers', () => {
  it('reads #N from the title', () => {
    expect(referencedIssueNumbers('feat(orders): order details on mobile (#3319, section 4)', 'x')).toEqual([3319])
  })

  it('reads a leading number from the branch, with or without a prefix', () => {
    expect(referencedIssueNumbers('t', 'feat/3319-orders-mobile')).toEqual([3319])
    expect(referencedIssueNumbers('t', '3352-orders-when-applying')).toEqual([3352])
  })

  it('ignores numbers inside branch words and drops excluded ones', () => {
    expect(referencedIssueNumbers('t', 'fix/oauth2-login')).toEqual([])
    expect(referencedIssueNumbers('fix (#3108)', 'fix/3108-odometer', [3108])).toEqual([])
  })

  it('dedupes title and branch', () => {
    expect(referencedIssueNumbers('chore (#3376)', 'chore/3376-track')).toEqual([3376])
  })
})

describe('trivialClaimConflicts', () => {
  it('rejects a trivial claim that touches server runtime code', () => {
    expect(
      trivialClaimConflicts(['docs/a.md', 'packages/server/src/routes/orders.ts'], PP),
    ).toEqual(['packages/server/src/routes/orders.ts'])
  })

  it('accepts copy and docs changes', () => {
    expect(trivialClaimConflicts(['docs/a.md', 'packages/client/src/pages/x.tsx'], PP)).toEqual([])
  })
})

// A repo with no .reviewkit/config.json at all.
describe('with no project config', () => {
  it.each([
    ['src/x.test.ts', 'test'],
    ['src/components/__tests__/button.tsx', 'test'],
    ['pkg/server/handler_test.go', 'test'],
    ['app/tests/test_models.py', 'test'],
    ['app/test_views.py', 'test'],
    ['spec/models/user_spec.rb', 'test'],
    ['src/test/java/com/x/FooTest.java', 'test'],
    ['jest.config.js', 'test'],
    ['migrations/001_init.sql', 'source'],
    ['db/migrate/20260101_add_users.rb', 'source'],
    ['package-lock.json', 'generated'],
    ['yarn.lock', 'generated'],
    ['go.sum', 'generated'],
    ['src/__snapshots__/x.test.ts.snap', 'generated'],
    ['apps/web/src/routeTree.gen.ts', 'generated'],
    ['go.mod', 'config'],
    ['pyproject.toml', 'config'],
    ['.github/workflows/ci.yml', 'config'],
    ['.github/scripts/release.mjs', 'source'],
    ['README.md', 'docs'],
    ['src/server.ts', 'source'],
  ])('%s -> %s', (path, kind) => {
    expect(classifyPath(path, DEFAULT_CONFIG)).toBe(kind)
  })

  it('finds the nearest vitest config, then vite config, else none', () => {
    const files = new Set(['packages/api/vitest.config.mts', 'vite.config.ts'])
    const exists = (p: string) => files.has(p)
    expect(vitestConfigFor('packages/api/src/a.test.ts', exists)).toBe('packages/api/vitest.config.mts')
    expect(vitestConfigFor('packages/web/src/a.test.ts', exists)).toBe('vite.config.ts')
    expect(vitestConfigFor('src/a.test.ts', () => false)).toBeNull()
  })

  it('has no mobile or trivial-conflict rules', () => {
    expect(mobilePlatformsRequired(['packages/mobile/src/screens/a.tsx'], '+x')).toBe('none')
    expect(trivialClaimConflicts(['packages/server/src/a.ts'])).toEqual([])
  })
})

describe('exclude globs', () => {
  it.each([
    ['vendor/**', 'vendor/lib.js', true],
    ['vendor/**', 'vendor/a/b/c.js', true],
    ['vendor/**', 'src/vendor/lib.js', false],
    ['**/vendor/**', 'packages/app/vendor/lib.js', true],
    ['vendor/*', 'vendor/lib.js', true],
    ['vendor/*', 'vendor/a/lib.js', false],
    ['fixtures/', 'fixtures/orders/big.json', true],
    ['fixtures/', 'src/fixtures/big.json', false],
    ['**/*.min.js', 'public/app.min.js', true],
    ['**/*.min.js', 'public/app.js', false],
    ['src/app.ts', 'src/app.ts', true],
    ['src/app.ts', 'src/app.tsx', false],
    ['src/{a,b}.ts', 'src/b.ts', true],
  ])('%s matches %s: %s', (glob, path, matches) => {
    expect(isExcluded(path, [glob])).toBe(matches)
  })

  it('never excludes a generated file, and nothing without patterns', () => {
    expect(isExcluded('vendor/pnpm-lock.yaml', ['vendor/**'])).toBe(false)
    expect(isExcluded('src/app.ts', [])).toBe(false)
  })

  it('keeps the path kind: an excluded test is still a test, an excluded source file still source', () => {
    for (const [path, kind] of [['tests/fixtures/big.json', 'test'], ['vendor/lib.js', 'source']] as const) {
      expect(isExcluded(path, ['tests/fixtures/', 'vendor/**'])).toBe(true)
      expect(classifyPath(path)).toBe(kind)
    }
  })

  it('adds the run\'s flags to the config list, config first and without repeats', () => {
    const cfg = mergeConfig({ exclude: ['vendor/**', 'fixtures/'] })
    expect(excludePatterns(cfg)).toEqual(['vendor/**', 'fixtures/'])
    expect(excludePatterns(cfg, ['docs/api/', 'vendor/**', 'docs/api/'])).toEqual(['vendor/**', 'fixtures/', 'docs/api/'])
    expect(excludePatterns(DEFAULT_CONFIG, ['docs/api/'])).toEqual(['docs/api/'])
    expect(excludePatterns(DEFAULT_CONFIG)).toEqual([])
  })

  it('accepts repository-relative globs and refuses the rest', () => {
    for (const glob of ['vendor/**', 'fixtures/', '**/*.min.js', 'src/app.ts', 'a/[bc]/*.ts']) expect(excludeProblem(glob), glob).toBeUndefined()
    for (const glob of ['', '/vendor/**', '!vendor/**', '../vendor', 'vendor/../src', './vendor', 'vendor\\lib.js', 'vendor//lib.js'])
      expect(excludeProblem(glob), JSON.stringify(glob)).toMatch(/^is not a valid glob/)
  })
})
