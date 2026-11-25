// Per-project settings for the review tooling, read from the target repo's
// `.reviewkit/config.json`. Every field is optional: with no file at all, the
// defaults below review a typical repo. Project-specific knowledge in prose
// (risk areas, conventions, what counts as a Blocker there) goes in
// `.reviewkit/project.md`, which the skills read. The scripts read a few of its
// sections too: Risk paths (depth.ts), Shared paths and Not shared
// (shared-paths.ts), Running the app (`projectRunsApp` below) and Review rules
// (review-rules.ts).
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { noInput } from './spawn'

/**
 * A fact to pull from the diff for the explainer: "this file changed", or
 * "these added lines match". `unlessFiles` / `unlessLines` say what would
 * make it fine (a policy file changed too, a gate is mentioned); when neither
 * shows up in the diff, `note` is printed under the hits.
 */
export interface SignalRule {
  title: string
  /** Regex on the changed file's path. Without `added`, a changed match is the signal. */
  files: string
  /** Regex on added lines in matching files. */
  added?: string
  unlessFiles?: string
  unlessLines?: string
  note?: string
}

export interface ReviewConfig {
  paths: {
    /** Regexes (strings) added to the defaults, per path kind. */
    test: string[]
    generated: string[]
    docs: string[]
    config: string[]
    /** One regex per custom workspace unit. The first matching unit wins. */
    units?: string[]
  }
  /**
   * Globs (not regexes) for changed files to leave out of `source.diff` and
   * `tests.diff`, to save tokens. Separate from the path kind: an excluded
   * source file is still reverted by the revert check. `run start --exclude`
   * adds to this list for one run.
   */
  exclude: string[]
  /** Changed paths that make a PR ticked "trivial" not trivial, however small. */
  neverTrivial: string[]
  /** The PR template checkbox that marks a PR trivial; regex on the body. Empty = no fast path. */
  trivialCheckbox: string
  signals: SignalRule[]
  /** Mobile app root (e.g. `apps/mobile/`). Unset = no device-platform logic. */
  mobileRoot?: string
  revert: {
    /**
     * Which runner runs a changed test file, instead of detecting it. The first
     * entry whose `match` matches the path wins.
     */
    runners: RunnerEntry[]
  }
  /** Optional runner overrides for mutation; absent entries use the revert runner. */
  mutation?: { runners?: RunnerEntry[] }
}

/** The test runners the revert check has a built-in adapter for. `node` is node:test. */
export const RUNNER_NAMES = ['vitest', 'jest', 'node', 'mocha', 'bun'] as const
export type RunnerName = (typeof RUNNER_NAMES)[number]

/**
 * A `revert.runners` or `mutation.runners` entry. Either a built-in `runner`, with an optional
 * `config` file for vitest, jest or mocha, or a `command` that writes JUnit XML:
 * `{files}` becomes the test files, `{report}` the report path.
 */
export interface RunnerEntry {
  /** Regex on the test file's repo-relative path. */
  match: string
  runner?: RunnerName
  config?: string
  command?: string
  format?: 'junit'
}

export const DEFAULT_CONFIG: ReviewConfig = {
  paths: { test: [], generated: [], docs: [], config: [] },
  exclude: [],
  neverTrivial: [],
  trivialCheckbox: '- \\[x\\] \\*\\*Trivial change\\*\\*',
  signals: [],
  revert: { runners: [] },
}

export const CONFIG_PATH = join('.reviewkit', 'config.json')
export const PROJECT_NOTES_PATH = join('.reviewkit', 'project.md')
export const ORG_RULES_PATH = join('.reviewkit', 'org', 'rules.md')
export const ORG_MISSES_PATH = join('.reviewkit', 'org', 'misses.md')
export const ORG_NON_FINDINGS_PATH = join('.reviewkit', 'org', 'non-findings.md')

/**
 * Do the project's notes say how to run the app? Execute and the hand-off
 * start the PR head locally, and only a `## Running the app` section in
 * `.reviewkit/project.md` tells them how.
 */
export function projectRunsApp(root: string): boolean {
  const file = join(root, PROJECT_NOTES_PATH)
  return existsSync(file) && /^##\s+Running the app\s*$/m.test(readFileSync(file, 'utf8'))
}

export function mergeConfig(partial: Partial<Omit<ReviewConfig, 'paths' | 'revert'>> & { paths?: Partial<ReviewConfig['paths']>; revert?: Partial<ReviewConfig['revert']> }): ReviewConfig {
  return {
    ...DEFAULT_CONFIG,
    ...partial,
    paths: { ...DEFAULT_CONFIG.paths, ...partial.paths },
    revert: { ...DEFAULT_CONFIG.revert, ...partial.revert },
  }
}

export function loadConfig(root: string): ReviewConfig {
  const file = join(root, CONFIG_PATH)
  if (!existsSync(file)) return DEFAULT_CONFIG
  try {
    return mergeConfig(JSON.parse(readFileSync(file, 'utf8')))
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${(e as Error).message}`)
  }
}

/**
 * Keep `.review/` out of `git status` without touching tracked files: the
 * repo's own exclude list (shared by every worktree), not its .gitignore.
 */
export function ensureReviewDirExcluded(root: string): void {
  const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: root, encoding: 'utf8', stdio: noInput() }).trim()
  const excludeFile = join(isAbsolute(commonDir) ? commonDir : join(root, commonDir), 'info', 'exclude')
  if (existsSync(excludeFile) && /^\/?\.review\/?$/m.test(readFileSync(excludeFile, 'utf8'))) return
  mkdirSync(join(excludeFile, '..'), { recursive: true })
  appendFileSync(excludeFile, '\n# PR review workspaces (reviewkit)\n.review/\n')
}
