// Path classification shared by the PR review tooling (`run-start.ts`,
// `revert-check.ts`). Pure — no git, no fs — so it's unit-tested directly
// (tests/unit/review/paths.test.ts).
//
// Two questions are answered here:
//   1. What does the test planner get to see? Everything except tests and
//      generated noise, so it derives cases from intent + code without
//      anchoring on the PR's own tests.
//   2. What does the revert check roll back? Only `source`. Tests, their
//      helpers/fixtures, deps and tool config stay at the PR head so the PR's
//      tests still load and run against the pre-change code.

import { DEFAULT_CONFIG, type ReviewConfig } from './config'
import { matchesPath, pathPattern } from './scope'

export type PathKind = 'test' | 'generated' | 'docs' | 'config' | 'source'

// Common layouts across languages. A project adds its own in
// `.reviewkit/config.json` (`paths.test`, …); it can't remove these.
const TEST_PATTERNS = [
  /(^|\/)tests?\//, // tests/**, test/**, packages/*/tests/** (incl. fixtures and helpers)
  /(^|\/)__tests__\//,
  /(^|\/)spec\//,
  /(^|\/)e2e\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /_test\.(go|py|exs?)$/,
  /(^|\/)test_[^/]+\.py$/,
  /_spec\.rb$/,
  /(^|\/)conftest\.py$/,
  /(^|\/)src\/test\//, // Maven/Gradle
  /(^|\/)(vitest|jest|playwright|cypress|karma)(\..+)?\.config\.[cm]?[jt]s$/,
]

// Never hand-reviewed. Lockfiles and snapshots alone are often 30k+ lines
// and would drown every agent's context. Migrations are NOT here: in most
// repos they're hand-written and high-risk. A repo whose CI generates them
// says so in its config.
const GENERATED_PATTERNS = [
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|go\.sum|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock)$/,
  /\.snap$/,
  /\.(gen|generated)\.[cm]?[jt]sx?$/, // routeTree.gen.ts, api.generated.ts
  /(^|\/)__snapshots__\//,
]

const DOCS_PATTERNS = [/^docs\//, /\.mdx?$/, /\.txt$/, /\.rst$/]

// Kept at HEAD on revert: reverting them changes the toolchain, not the
// behaviour under test.
const CONFIG_PATTERNS = [
  /(^|\/)package\.json$/,
  /^pnpm-workspace\.yaml$/,
  /(^|\/)tsconfig(\..+)?\.json$/,
  /^\.(nvmrc|node-version|npmrc|tool-versions|gitignore|gitattributes|editorconfig)$/,
  /^\.github\/(workflows|actions)\//,
  /^\.github\/[^/]+\.ya?ml$/,
  /^\.(claude|codex|agents|reviewkit)\//,
  /(^|\/)(go\.mod|Cargo\.toml|pyproject\.toml|requirements[^/]*\.txt|Gemfile|composer\.json)$/,
]

const compiled = new WeakMap<ReviewConfig, Record<'test' | 'generated' | 'docs' | 'config', RegExp[]>>()
function extra(cfg: ReviewConfig) {
  let c = compiled.get(cfg)
  if (!c) {
    const re = (xs: string[]) => xs.map((x) => new RegExp(x))
    c = { test: re(cfg.paths.test), generated: re(cfg.paths.generated), docs: re(cfg.paths.docs), config: re(cfg.paths.config) }
    compiled.set(cfg, c)
  }
  return c
}

export function classifyPath(path: string, cfg: ReviewConfig = DEFAULT_CONFIG): PathKind {
  const x = extra(cfg)
  const hit = (base: RegExp[], more: RegExp[]) => base.some((re) => re.test(path)) || more.some((re) => re.test(path))
  if (hit(GENERATED_PATTERNS, x.generated)) return 'generated'
  if (hit(TEST_PATTERNS, x.test)) return 'test'
  if (hit(DOCS_PATTERNS, x.docs)) return 'docs'
  if (hit(CONFIG_PATTERNS, x.config)) return 'config'
  return 'source'
}

/**
 * Why `pattern` can't be an `exclude` glob, or undefined when it can: a
 * repository-relative path glob such as `vendor/**` or `fixtures/` (a folder),
 * the same patterns as a review rule's `Paths:`.
 */
export function excludeProblem(pattern: string): string | undefined {
  if (pathPattern(pattern)) return undefined
  return 'is not a valid glob: use a repository-relative path pattern such as "vendor/**" or "fixtures/", ' +
    'without a leading "/" or "!", a backslash, or "." and ".." segments'
}

/** The patterns a run excludes: the project's `exclude`, then this run's `--exclude` flags, without repeats. */
export function excludePatterns(cfg: ReviewConfig, flags: string[] = []): string[] {
  return [...new Set([...cfg.exclude, ...flags])]
}

/**
 * Is this changed file left out of the diffs? A flag beside its kind, not a
 * kind: the revert check still goes by the kind, so excluded source is
 * reverted. Generated files are never in a diff, so they're never counted as
 * excluded.
 */
export function isExcluded(path: string, patterns: string[], cfg: ReviewConfig = DEFAULT_CONFIG): boolean {
  return patterns.length > 0 && classifyPath(path, cfg) !== 'generated' && patterns.some((pattern) => matchesPath(path, pattern))
}

/** Is this a test file vitest can run (not a helper, fixture or e2e flow)? */
export function isVitestFile(path: string): boolean {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(path) && !/(^|\/)e2e\//.test(path)
}

const VITEST_CONFIG_NAMES = ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs', 'vitest.config.cts', 'vitest.config.cjs']
const VITE_CONFIG_NAMES = ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs']

/**
 * Which vitest config a runnable test belongs to, relative to the repo root:
 * the project's override when one matches, else the nearest `vitest.config.*`
 * (then `vite.config.*`) walking up from the test file. `null` when there is
 * none: vitest's own defaults apply. `exists` checks a repo-relative path.
 */
export function vitestConfigFor(path: string, exists: (p: string) => boolean, cfg: ReviewConfig = DEFAULT_CONFIG): string | null {
  const override = cfg.revert.vitestConfigs.find((v) => new RegExp(v.match).test(path))
  if (override) return override.config
  const parts = path.split('/').slice(0, -1)
  for (const names of [VITEST_CONFIG_NAMES, VITE_CONFIG_NAMES]) {
    for (let i = parts.length; i >= 0; i--) {
      const dir = parts.slice(0, i).join('/')
      for (const n of names) {
        const candidate = dir ? `${dir}/${n}` : n
        if (exists(candidate)) return candidate
      }
    }
  }
  return null
}

export type MobilePlatforms = 'none' | 'either' | 'ios' | 'android' | 'both'

/**
 * Which device(s) a mobile change has to be run on. Shared JS is proven on
 * either platform; native modules pin one; a diff touching `Platform.OS`
 * branches behaves differently per platform, so it needs both. Only for
 * projects that set `mobileRoot`.
 */
export function mobilePlatformsRequired(paths: string[], sourceDiff: string, cfg: ReviewConfig = DEFAULT_CONFIG): MobilePlatforms {
  const root = cfg.mobileRoot
  if (!root) return 'none'
  const mobile = paths.filter((p) => p.startsWith(root) && classifyPath(p, cfg) === 'source')
  if (mobile.length === 0) return 'none'
  const touchesPlatformBranch = /^[+-].*\bPlatform\.(OS|select)\b/m.test(sourceDiff)
  const android = mobile.some((p) => /\/android\//.test(p) || /\.android\.[jt]sx?$/.test(p))
  const ios = mobile.some((p) => /\/ios\//.test(p) || /\.ios\.[jt]sx?$/.test(p))
  if (touchesPlatformBranch || (android && ios)) return 'both'
  if (android) return 'android'
  if (ios) return 'ios'
  return 'either'
}

/** Platforms the author ticked in the template's "Tested on" line. */
export function platformsTicked(body: string): { ios: boolean; android: boolean } {
  return {
    ios: /- \[x\] \*\*iOS\*\*/i.test(body),
    android: /- \[x\] \*\*Android\*\*/i.test(body),
  }
}

/**
 * Does the PR body carry the template's Mobile section? PRs opened before the
 * template have no platform boxes, so "nothing ticked" means "unknown" there,
 * not "not run".
 */
export function hasMobileSection(body: string): boolean {
  return /^## Mobile\s*$/m.test(body) && /- \[[ x]\] \*\*(iOS|Android)\*\*/i.test(body)
}

/**
 * Issue numbers a PR mentions without a closing keyword: `#1234` in the title,
 * or a leading number in the branch (`feat/1234-…`, `5678-archive-notes-…`).
 * Partial-work PRs ("#1234, section 4") reference their issue this way.
 */
export function referencedIssueNumbers(title: string, branch: string, exclude: number[] = []): number[] {
  const found = [
    ...[...title.matchAll(/#(\d{2,6})\b/g)].map((m) => Number(m[1])),
    ...[...branch.matchAll(/(?:^|\/)(\d{2,6})(?=-|$)/g)].map((m) => Number(m[1])),
  ]
  return [...new Set(found)].filter((n) => !exclude.includes(n))
}

/** Paths that make a PR ticked "trivial" not trivial, from the project's `neverTrivial`. */
export function trivialClaimConflicts(paths: string[], cfg: ReviewConfig = DEFAULT_CONFIG): string[] {
  const never = cfg.neverTrivial.map((x) => new RegExp(x))
  return paths.filter((p) => never.some((re) => re.test(p)))
}
