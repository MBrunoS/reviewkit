/**
 * The change `run start` reviews, as diffs (#122, step 3).
 *
 *   chooseBaseline  which finished review an incremental run builds on, if any
 *   parseNumstat    each changed file with its kind, line counts and exclusion
 *   captureDiff     the diffs a run writes and routes on, from one git runner
 *
 * Splitting tests out mechanically (instead of just telling the planner not
 * to look) is what keeps the plan from anchoring on the author's tests.
 * parseNumstat, ofKind, changedLines, visibleFiles, routedFiles and
 * chooseBaseline are pure. gitDiff builds the git runner; captureDiff,
 * shownDiff and plainDiffOf run git through the runner they are given.
 */
import { classifyPath, isExcluded, type PathKind } from './paths'
import type { ReviewConfig } from './config'
import type { Sh } from './start-target'

/** A changed file, as `git diff --numstat` counts it. `-` counts are binary. */
export interface ChangedFile {
  path: string
  add: string
  del: string
  kind: PathKind
  /** Left out of every diff by the project's `exclude` or this run's `--exclude`. */
  excluded: boolean
}

/** Runs `git diff` with these arguments. */
export type GitDiff = (args: string[]) => string

/**
 * A `git diff` runner. Paths are literal; headless runs never use the
 * project's external diff or text conversion. Output is trimmed unless it is
 * NUL-separated.
 */
export function gitDiff(sh: Sh, headless: boolean | undefined): GitDiff {
  return (args) => sh('git', [
    '--literal-pathspecs', 'diff', ...(headless ? ['--no-ext-diff', '--no-textconv'] : []), ...args,
  ], !args.includes('-z'))
}

/** `git diff --no-renames --numstat -z` output as changed files. Both sides of a rename stay, for classification. */
export function parseNumstat(raw: string, cfg: ReviewConfig, excluded: string[]): ChangedFile[] {
  return raw
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const [add, del, path] = /^(\S+)\t(\S+)\t([\s\S]+)$/.exec(line)!.slice(1)
      return { path, add, del, kind: classifyPath(path, cfg), excluded: isExcluded(path, excluded, cfg) }
    })
}

/** The files of a kind that the diffs show. Excluded files keep their kind, but no diff shows them. */
export const ofKind = (files: ChangedFile[], kind: PathKind) => files.filter((f) => f.kind === kind && !f.excluded)

/** Added plus removed lines; a binary file counts none. */
export const changedLines = (rows: ChangedFile[]) => rows.reduce((n, f) => n + (Number(f.add) || 0) + (Number(f.del) || 0), 0)

/** The files source.diff shows: source, config and docs, not excluded. */
export const visibleFiles = (files: ChangedFile[]) =>
  files.filter((f) => !f.excluded && (f.kind === 'source' || f.kind === 'config' || f.kind === 'docs'))

/** The files routing counts: everything but generated and excluded files. */
export const routedFiles = (files: ChangedFile[]) => files.filter((f) => f.kind !== 'generated' && !f.excluded).map((f) => f.path)

export interface DiffCapture {
  /** Every changed file, excluded ones included. */
  files: ChangedFile[]
  excludedFiles: ChangedFile[]
  /** What source.diff shows. */
  visible: ChangedFile[]
  /** Source, config and docs; renames found only when exact. */
  sourceDiff: string
  /** The tests, for the auditor only. */
  testsDiff: string
  /** What routing counts. */
  routedPaths: string[]
  /** Every routed file without context or whitespace changes, with renames found, so pure renames are cheap. */
  routingDiff: string
}

/** The diffs from `base` to `head` that a run writes and routes on. */
export function captureDiff(diff: GitDiff, base: string, head: string, cfg: ReviewConfig, excluded: string[]): DiffCapture {
  const files = parseNumstat(diff(['--no-renames', '--numstat', '-z', base, head]), cfg, excluded)
  const diffOf = (paths: string[], renameMode: string) =>
    paths.length ? diff([renameMode, base, head, '--', ...paths]) : ''
  const visible = visibleFiles(files)
  const sourceDiff = diffOf(visible.map((f) => f.path), '--find-renames=100%')
  const testsDiff = diffOf(ofKind(files, 'test').map((f) => f.path), '--no-renames')
  // Count locations independently of the full patch so pure renames are cheap.
  const routedPaths = routedFiles(files)
  const routingDiff = routedPaths.length
    ? diff(['--find-renames', '--ignore-all-space', '--unified=0', base, head, '--', ...routedPaths])
    : ''
  return { files, excludedFiles: files.filter((f) => f.excluded), visible, sourceDiff, testsDiff, routedPaths, routingDiff }
}

/** The lines Lite shows, with no context: what a deeper run that follows counts findings on (#97). */
export function shownDiff(diff: GitDiff, base: string, head: string, capture: DiffCapture): string {
  const shown = [...capture.visible, ...ofKind(capture.files, 'test')].map((f) => f.path)
  return shown.length ? diff(['--find-renames=100%', '--unified=0', base, head, '--', ...shown]) : ''
}

/** A file's diff in the plain form fast approval reads its added lines from. */
export function plainDiffOf(diff: GitDiff, base: string, head: string, files: ChangedFile[], kind: 'source' | 'test'): string {
  const paths = ofKind(files, kind).map(({ path }) => path)
  return paths.length ? diff([
    '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative',
    '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', base, head, '--', ...paths,
  ]) : ''
}

/** A finished run an incremental review might build on. */
export interface BaselineCandidate { id: string; mergeBase: string; head: string }

/**
 * Which finished review this run builds on. `--since-last` builds on the PR's
 * newest finished run, if its report is still there, the PR has the same merge
 * base and that run's head is in this one's history. A level asked for at a
 * head that was already reviewed is a new look at it, so it reviews it all
 * (`relevel`).
 */
export function chooseBaseline<T extends BaselineCandidate>(input: {
  last: T | undefined
  /** The last run's report survives, stored or as report.md. */
  hasReport: boolean
  mergeBase: string
  head: string
  isAncestor: (ancestor: string, head: string) => boolean
  /** The level the reviewer asked for, if any. */
  level: string | undefined
  headless: boolean | undefined
}): { filesGone: boolean; compatible: T | undefined; relevel: boolean; previous: T | undefined } {
  const { last, mergeBase, head } = input
  const filesGone = last !== undefined && !input.hasReport
  const compatible = last && !filesGone && last.mergeBase === mergeBase && input.isAncestor(last.head, head) ? last : undefined
  const relevel = compatible !== undefined && compatible.head === head && input.level !== undefined && !input.headless
  return { filesGone, compatible, relevel, previous: relevel ? undefined : compatible }
}
