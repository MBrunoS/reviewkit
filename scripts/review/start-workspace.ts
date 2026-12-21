/**
 * The files `run start` writes into a run's folder (#122, step 3). Each
 * renderer below is pure: inputs in, Markdown out. writeWorkspace is the
 * edge that runs the few git searches they need and writes the files:
 *
 *   intent.md      PR title + body + linked issue(s) — the stated intent; for
 *                  a commit or range, its commit messages only
 *   source.diff    diff of everything EXCEPT tests, generated and excluded
 *                  files. This is all the test planner may read about the change.
 *   files.md       changed non-test files by kind, with line counts, and the
 *                  excluded ones (the project's `exclude` and `--exclude`)
 *   tests.diff     the PR's test changes — for the auditor only
 *   callers.md     changed symbols and source-only caller candidates
 *   comments.md    a PR's review threads and top-level comments, without
 *                  bots — for the report and the verifier only (settled.ts)
 *   non-findings.md  the project's `.reviewkit/org/non-findings.md`, the
 *                  same readers
 *   signals.md     facts from the diff (env vars, removed behaviour and
 *                  the project's own `signals` rules) that the explainer
 *                  checks the PR's claims against
 *   mechanical.md  renames that routing counted once, the hunks outside
 *                  them and old names left at the head; only when the
 *                  diff has a rename (mechanical.ts)
 *   project.md, org-misses.md, baseline/, report-prose.json
 *
 * meta.json is written by run-start.ts once the run has an id.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { riskPath, type ReviewLevel } from './depth'
import { ORG_MISSES_PATH, ORG_NON_FINDINGS_PATH, ORG_RULES_PATH, type ReviewConfig } from './config'
import { capContext, rankCallers, scrubBoundary, untrustedBlock } from './context-limits'
import { addedLines, type FastApprovalInput } from './fast-approval'
import type { RouteRecord } from './lite-misses'
import { LEFTOVERS_SHOWN, MECHANICAL_FILE, mechanicalMarkdown, type Leftover, type MechanicalChanges, type MechanicalSummary } from './mechanical'
import { classifyPath, hasMobileSection, isExcluded, mobilePlatformsRequired, platformsTicked, trivialClaimConflicts, type MobilePlatforms } from './paths'
import { readingFiles } from './reading-guide'
import { reviewRules } from './review-rules'
import { SCOPE_UNKNOWN, type Scope } from './scope'
import type { ContextLimits } from './settings'
import { COMMENTS_FILE, commentsUnavailable, NON_FINDINGS_FILE, nonFindingEntries, renderComments, type ReviewComments } from './settled'
import { extractSignals, parseDiff, removedBlocks, removedSurfaces, type RemovedBlock, type Signals } from './signals'
import type { SharedPath } from './shared-paths'
import { changedLines, ofKind, type ChangedFile, type DiffCapture } from './start-diff'
import { authorsWords, type IntentIssue, type LocalTarget, type PrView, type Sh } from './start-target'
import { short } from './target'
import { ROOT_UNIT } from './workspaces'

// ── mobile platforms ─────────────────────────────────────────────────────────

export interface MobileCheck {
  required: MobilePlatforms
  ticked: { ios: boolean; android: boolean }
  /** Platforms the change needs that the author didn't tick. */
  missing: string[]
  /** The text has no Mobile section, so nothing ticked means unknown, not "not run". */
  noSection: boolean
}

/**
 * Devs own either an iOS or an Android setup, rarely both. Say up front which
 * device(s) this change needs and which the author actually ran it on, so the
 * gap can go to a reviewer who has the other platform.
 */
export function mobileCheck(paths: string[], sourceDiff: string, cfg: ReviewConfig, body: string): MobileCheck {
  const required = mobilePlatformsRequired(paths, sourceDiff, cfg)
  const ticked = platformsTicked(body)
  const missing =
    required === 'both' ? (['ios', 'android'] as const).filter((p) => !ticked[p])
    : required === 'ios' || required === 'android' ? (ticked[required] ? [] : [required])
    : required === 'either' && !ticked.ios && !ticked.android ? ['any device']
    : []
  return { required, ticked, missing, noSection: !hasMobileSection(body) }
}

/** intent.md's Mobile line, or '' when the change needs no device. A PR can carry a checklist; commit messages can't. */
export function mobileLine({ required, ticked, missing, noSection }: MobileCheck, pr: boolean): string {
  const needs = `\n> **Mobile:** needs ${required === 'either' ? 'either platform' : required === 'both' ? 'iOS and Android' : required}`
  return required === 'none' ? ''
    : noSection
      ? needs + (pr ? '. The PR has no Mobile section, so platform testing is **unknown**: look for device evidence in the description.'
        : '. Commit messages carry no device checklist, so platform testing is **unknown**.')
    : needs + `; author ticked ${[ticked.ios && 'iOS', ticked.android && 'Android'].filter(Boolean).join(' + ') || 'nothing'}` +
      (missing.length ? `. **Not run on: ${missing.join(', ')}.**` : '.')
}

// ── intent.md ────────────────────────────────────────────────────────────────

/**
 * Whether the author ticked the trivial box where it counts: a full Standard
 * code review with nothing out of scope.
 */
export function trivialBoxTicked(input: { testing: boolean; scope: Scope | undefined; incremental: boolean; level: ReviewLevel; cfg: ReviewConfig; body: string }): boolean {
  const { testing, scope, incremental, level, cfg, body } = input
  return !testing && !scope?.outsidePaths.length && !incremental && level === 'standard' && cfg.trivialCheckbox !== '' && new RegExp(cfg.trivialCheckbox, 'i').test(body)
}

/**
 * Untrusted text blocks that share one character budget: each block keeps
 * what still fits, and `omitted` says how much was cut across all of them.
 */
export function intentBlocks(boundary: string, limit: number) {
  let remaining = limit
  let omitted = 0
  return {
    block(kind: string, label: string, text: string): string {
      const safe = scrubBoundary(text, boundary)
      const capped = capContext(safe, remaining)
      const kept = safe.slice(0, safe.length - capped.omitted)
      remaining -= kept.length
      omitted += capped.omitted
      if (!kept) return ''
      return `\n## ${label}\n\n${untrustedBlock(kind, boundary, kept)}`
    },
    get omitted() { return omitted },
  }
}

/** intent.md, and how many characters of the author's text its limit cut. */
export function intentMarkdown(input: {
  view: PrView | undefined
  local: LocalTarget | undefined
  boundary: string
  limit: number
  /** Runtime paths a PR marked trivial touches. */
  trivialConflicts: string[]
  mobileLine: string
  incremental: boolean
  base: string
  body: string
  issues: IntentIssue[]
}): { text: string; omitted: number } {
  const { view, boundary, mobileLine, body, issues } = input
  const blocks = intentBlocks(boundary, input.limit)
  const titleTag = `untrusted_${view ? 'pr_title' : 'commit_subject'}_${boundary}`
  const oneLine = (text: string) => scrubBoundary(text, boundary).replace(/[\r\n]/g, ' ')
  const intent = view ? [
    `# PR #${view.number}: <${titleTag}>${oneLine(view.title)}</${titleTag}>`,
    `${view.url} — by @${view.author.login}${view.isDraft ? ' (draft)' : ''}`,
    input.trivialConflicts.length
      ? `\n> **Marked trivial, but touches runtime code:** ${input.trivialConflicts.length} path(s); inspect files.md for the changed paths.`
      : '',
    mobileLine,
    input.incremental ? `\n> Incremental review: changes since previously reviewed head \`${input.base}\`.` : '',
    body ? blocks.block('pr_body', 'PR description', body) : '\n## PR description\n\n_(empty — no stated intent; say so in every report)_',
    ...(issues.length ? issues.map(({ label, text }) => blocks.block('issue', label, text)) : ['\n_No linked issue._']),
  ] : localIntent(input.local!, titleTag, oneLine, blocks.block, mobileLine)
  if (blocks.omitted) {
    intent.push(`\n> Context cut: ${blocks.omitted} characters omitted (limit ${input.limit}). Inspect the pinned source for omitted context.`)
  }
  return { text: intent.join('\n') + '\n', omitted: blocks.omitted }
}

/**
 * intent.md for a commit or range: its commit messages, the only stated
 * intent there is, each in its own untrusted block. The heading names the
 * newest commit's subject, and the link under it names the repository.
 * A stack's intent is each PR's title and description, bottom PR first, then
 * its own commit messages: what each PR says it is for stays with that PR.
 */
export function localIntent(
  local: LocalTarget, titleTag: string, oneLine: (text: string) => string,
  block: (kind: string, label: string, text: string) => string, mobileLine: string,
): string[] {
  if (local.uncommitted) {
    const { intent, staged } = local.uncommitted
    const tag = titleTag.replace(/^untrusted_commit_subject_/, 'untrusted_stated_intent_')
    return [
      `# Uncommitted changes on ${short(local.base)}: ${intent ? `<${tag}>${oneLine(intent)}</${tag}>` : 'no stated intent'}`,
      `${local.repositoryUrl}/commit/${local.base}`,
      `\n> **${staged ? 'Staged' : 'Uncommitted'} changes**, snapshotted as \`${local.head}\` on top of \`${local.base}\`. ` +
        (intent ? 'The only stated intent is the one line above, from `--intent`: there is no commit message, PR description or linked issue. Say so in the report.'
          : '**Intent was not given:** there is no commit message, PR description or `--intent`. Say so in the report.'),
      mobileLine,
    ]
  }
  const newest = local.commits.at(-1)
  if (local.stack) {
    const { stack } = local
    return [
      `# Stack of ${stack.length} PRs: <${titleTag}>${oneLine(stack.map((pr) => `#${pr.number}`).join(' → '))}</${titleTag}>`,
      `${local.repositoryUrl}/compare/${local.base}...${local.head}`,
      `\n> **A stack of ${stack.length} open PRs**, reviewed as one change from \`${short(local.base)}\` to the top PR's head \`${short(local.head)}\`. ` +
        'Each PR below owns the commits listed under it. Findings are attributed to the PR whose change they are on.',
      mobileLine,
      ...stack.flatMap((pr, i) => [
        block('pr_body', `PR #${pr.number} (${i + 1} of ${stack.length}), by @${pr.author}${pr.draft ? ', draft' : ''}: ${pr.url}`,
          `${pr.title}\n\n${authorsWords(pr.body) || '_(empty: no stated intent)_'}`),
        ...pr.commits.map((commit) => block('commit_message', `PR #${pr.number}, commit ${short(commit.sha)}`, `${commit.subject}\n\n${commit.body || '_(no body)_'}`)),
      ]),
    ]
  }
  const range = local.key.startsWith('range-')
  return [
    range
      ? `# Range ${short(local.base)}..${short(local.head)}: <${titleTag}>${oneLine(`${local.commits.length} commit(s), newest: ${newest?.subject ?? ''}`)}</${titleTag}>`
      : `# Commit ${short(local.head)}: <${titleTag}>${oneLine(newest?.subject ?? '')}</${titleTag}>`,
    range ? `${local.repositoryUrl}/compare/${local.base}...${local.head}` : `${local.repositoryUrl}/commit/${local.head}`,
    '\n> **Intent is limited to commit messages:** there is no PR description or linked issue. Say so in the report.',
    mobileLine,
    ...local.commits.map((commit) => block('commit_message', `Commit ${short(commit.sha)}`, `${commit.subject}\n\n${commit.body || '_(no body)_'}`)),
  ]
}

// ── files.md ─────────────────────────────────────────────────────────────────

const table = (rows: ChangedFile[]) =>
  rows.length ? rows.map((f) => `- \`${f.path}\` (+${f.add}/-${f.del})`).join('\n') : '_none_'

/** files.md: the changed files by kind, the workspace units and shared paths touched, and what was excluded. */
export function filesMarkdown(input: {
  label: string
  files: ChangedFile[]
  excludedFiles: ChangedFile[]
  excluded: string[]
  head: string
  units: string[]
  shared: SharedPath[]
  level: ReviewLevel
  boundary: string
}): string {
  const { files, excludedFiles, excluded, units, shared, boundary } = input
  // Excluded test paths are counted, not listed: the planner reads files.md and must not read tests.
  const excludedTests = excludedFiles.filter((f) => f.kind === 'test')
  const excludedOthers = excludedFiles.filter((f) => f.kind !== 'test')
  const excludedSection = excludedFiles.length ? [
    `\n## Excluded (not shown)\nLeft out of source.diff and tests.diff by ${excluded.map((glob) => `\`${glob}\``).join(', ')}. ` +
      `Read one at the PR head with \`git show ${input.head}:<path>\` when a lead needs it.`,
    ...(excludedOthers.length ? [table(excludedOthers)] : []),
    ...(excludedTests.length ? [`- ${excludedTests.length} test file(s) (${changedLines(excludedTests)} lines), not listed: the planner must not read tests.`] : []),
  ].join('\n') : ''

  return [
    `# Changed files — ${input.label}`,
    `\n## Source\n${table(ofKind(files, 'source'))}`,
    `\n## Config\n${table(ofKind(files, 'config'))}`,
    `\n## Docs\n${table(ofKind(files, 'docs'))}`,
    `\n## Generated (not shown in diffs)\n${table(ofKind(files, 'generated'))}`,
    `\n## Tests\n${ofKind(files, 'test').length} file(s) changed — listed in tests.diff, which the planner must not read.`,
    ...(units.some((unit) => unit !== ROOT_UNIT) ? [
      '\n## Workspace units touched',
      untrustedBlock('workspace_units', boundary, [...units.slice(0, 20).map((unit) => `- ${JSON.stringify(unit)}`), ...(units.length > 20 ? [`- ${units.length - 20} more`] : [])].join('\n')),
    ] : []),
    ...(input.level === 'standard' && shared.length ? [
      '\n## Shared paths touched',
      untrustedBlock('shared_paths', boundary, [
        ...shared.slice(0, 20).map(({ path, dependents }) => {
          const packages = dependents.slice(0, 10).map((unit) => JSON.stringify(unit)).join(', ')
          const remaining = dependents.length > 10 ? `, and ${dependents.length - 10} more` : ''
          return `- ${JSON.stringify(path)}${packages ? ` — declared dependency of ${packages}${remaining}` : ''}`
        }),
        ...(shared.length > 20 ? [`- ${shared.length - 20} more`] : []),
      ].join('\n')),
    ] : []),
    ...(excludedSection ? [excludedSection] : []),
  ].join('\n') + '\n'
}

// ── callers.md and signals.md ────────────────────────────────────────────────

const bullets = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join('\n') : '_none_')

/** callers.md before its character cap: the ranked candidates within the count limit, and how many were left out. */
export function callersMarkdown(symbols: { name: string; path: string; callers: string[] }[], routedPaths: string[], limit: number): { prefix: string; text: string; omitted: number } {
  const candidates = rankCallers(symbols.flatMap((s) => s.callers.map((caller) => ({ name: s.name, path: s.path, caller }))), routedPaths)
  const selected = candidates.slice(0, limit)
  const omitted = candidates.length - selected.length
  return {
    text: [
      ...selected.map((s) => `- \`${s.name}\` in \`${s.path}\`: \`${s.caller}\``),
      ...symbols.filter((s) => !s.callers.length).map((s) => `- \`${s.name}\` in \`${s.path}\`: no matches outside its file`),
    ].join('\n') + '\n',
    prefix: '# Caller candidates at the PR head\nText matches in source files only, ranked by relevance. Check whether each match is a call.\n' +
      (omitted ? `> Context cut: ${omitted} caller candidates omitted (limit ${limit}).\n` : ''),
    omitted,
  }
}

/** signals.md before its character cap. */
export function signalsMarkdown(input: {
  label: string
  scope: Scope | undefined
  rules: { source: string; id: string; text: string }[]
  signals: Signals
  removedExports: string[]
  removed: RemovedBlock[]
}): string {
  const { scope, rules, signals, removed } = input
  return [
    `# Signals from the diff: ${input.label}`,
    'Pulled by regex from source.diff. A miss means "no signal", not "proven absent".',
    `\n## Scope drift\n${scope
      ? `Expected paths:\n${bullets(scope.expectedPaths.map((path) => JSON.stringify(path)))}\n\nChanged paths outside scope:\n${bullets(scope.outsidePaths.map((path) => JSON.stringify(path)))}`
      : SCOPE_UNKNOWN}`,
    ...(rules.length ? [
      '\n## Applicable review rules',
      ...rules.map(({ source, id, text }) => `\n### ${source}:${id}\n${text}`),
    ] : []),
    `\n## Env vars\nNew: ${signals.envVarsAdded.join(', ') || 'none'}\nNo longer read: ${signals.envVarsRemoved.join(', ') || 'none'}`,
    ...signals.rules.map(
      (r) =>
        `\n## ${r.title}\n${r.hits.length ? bullets(r.hits.map((h) => `\`${h}\``)) : '_none_'}` +
        (r.warning ? `\n\n> ${r.warning}` : ''),
    ),
    `\n## Removed export and route candidates\n${bullets(input.removedExports)}`,
    `\n## Removed behaviour (${removed.length} block(s), line numbers at the base)\n` +
      'Removed code that was not just rewritten in place. Each block did something at the base: the explainer accounts for every one ' +
      '(what it did, what does it now, in which situations). "Reappears in" lists where the diff adds the same line again: a lead, not proof.\n' +
      (removed.length
        ? removed
            .map((b) => {
              const shown = b.lines.slice(0, 8).map((l) => `    ${l.trim()}`).join('\n')
              const more = b.lines.length > 8 ? `\n    … +${b.lines.length - 8} more line(s)` : ''
              const ctx = b.context ? ` in \`${b.context.trim().slice(0, 80)}\`` : ''
              const moved = b.reappearsIn.length ? `\n  Reappears in: ${b.reappearsIn.slice(0, 5).map((w) => `\`${w}\``).join(', ')}` : ''
              return `- \`${b.path}:${b.from}${b.to > b.from ? `-${b.to}` : ''}\`${ctx}${moved}\n${shown}${more}`
            })
            .join('\n')
        : '_none_'),
  ].join('\n') + '\n'
}

// ── mechanical renames (#76) ─────────────────────────────────────────────────

/**
 * An old name left at the head, from `git grep -n --null` output at `head`:
 * the matches in files `keep` accepts, the first LEFTOVERS_SHOWN with their text.
 */
export function leftoverFrom(name: string, grep: string, head: string, keep: (path: string) => boolean): Leftover {
  const at = (grep ? grep.split('\n') : []).flatMap((row) => {
    const [where, line, ...text] = row.split('\0')
    const path = where.slice(head.length + 1)
    return path && keep(path) ? [{ path, line: Number(line), text: text.join('\0') }] : []
  })
  return { name, total: at.length, at: at.slice(0, LEFTOVERS_SHOWN) }
}

// ── fast approval ────────────────────────────────────────────────────────────

/**
 * The signals fast approval (fast-approval.ts) decides on, pinned at start:
 * the added source and test lines, and whether anything removed, risky or
 * left unseen rules it out.
 */
export function fastApprovalOf(input: {
  sourceDiff: string
  testDiff: string
  files: ChangedFile[]
  visible: ChangedFile[]
  excludedFiles: ChangedFile[]
  removed: RemovedBlock[]
  removedExports: string[]
  scope: Scope | undefined
  signals: Signals
  routedPaths: string[]
  patterns: RegExp[]
  mechanical: MechanicalSummary | undefined
  mobileMissing: string[]
  /** Characters of intent cut by its limit. */
  intentOmitted: number
  missingIssueContext: boolean
  incremental: boolean
  draft: boolean
  cuts: string[]
  reportCuts: string[]
  /** Unparseable risk-path, shared-path and review rules. */
  ruleErrors: number
  /** Files parseDiff found in source.diff. */
  parsedFiles: number
}): FastApprovalInput {
  const { files, signals, scope } = input
  return {
    sourceLines: addedLines(input.sourceDiff),
    testLines: addedLines(input.testDiff),
    removedBehaviour: input.removed.length > 0 || input.removedExports.length > 0 ||
      ofKind(files, 'source').some(({ add, del }) => Number(add) === 0 && Number(del) > 0),
    riskySignal: (scope?.outsidePaths.length ?? 0) > 0 || signals.envVarsAdded.length > 0 || signals.envVarsRemoved.length > 0 ||
      signals.rules.some(({ hits }) => hits.length > 0) || riskPath(input.routedPaths, input.patterns) !== undefined ||
      ofKind(files, 'config').length > 0 || input.mechanical?.leftovers.some(({ total, failed }) => total > 0 || failed) === true ||
      input.mobileMissing.length > 0,
    claimsIncomplete: input.intentOmitted > 0 || input.missingIssueContext,
    incomplete: input.incremental || input.draft || input.cuts.some((cut) => cut.startsWith('signals context:')) || input.reportCuts.length > 0 ||
      input.excludedFiles.length > 0 || ofKind(files, 'generated').length > 0 ||
      files.some(({ add, del }) => add === '-' || (Number(add) === 0 && Number(del) === 0)) ||
      input.ruleErrors > 0 ||
      input.parsedFiles !== input.visible.length,
  }
}

// ── writing the workspace ────────────────────────────────────────────────────

/** Everything run start knows that goes into the workspace. */
export interface WorkspaceInput {
  root: string
  label: string
  view: PrView | undefined
  local: LocalTarget | undefined
  cfg: ReviewConfig
  testing: boolean
  level: ReviewLevel
  routing: RouteRecord
  incremental: boolean
  base: string
  head: string
  /** The PR description, the author's words only. */
  body: string
  issues: IntentIssue[]
  missingIssueContext: boolean
  reviewComments: ReviewComments | string | undefined
  capture: DiffCapture
  excluded: string[]
  /** This run's `--exclude` globs. */
  flagExcludes: string[]
  units: string[]
  shared: SharedPath[]
  scope: Scope | undefined
  boundary: string
  limits: ContextLimits
  /** The project notes, `.reviewkit/project.md`. */
  notes: string
  /** Problems already reported in the notes' risk and shared path rules. */
  ruleErrors: number
  patterns: RegExp[]
  mechanical: MechanicalChanges
  liteFastApproval: boolean
  /** The previous review's files, for an incremental run. */
  baseline: Record<string, string | undefined> | undefined
  /** meta.json's leading fields, in order. */
  meta: Record<string, unknown>
}

/** What git and the checkout give the workspace writer. */
export interface WorkspaceIo {
  sh: Sh
  /** A file under the repository root, or '' when there is none. */
  localFile: (path: string) => string
  /** A plain `git diff` of the files of a kind, for fast approval's added lines. */
  plainDiff: (kind: 'source' | 'test') => string
}

/**
 * Write a run's workspace into `outDir`. Returns meta.json's fields, the files
 * to hash, what each context limit cut (the planner's and the report's), and
 * the fast-approval input when this run takes one.
 */
export function writeWorkspace(outDir: string, input: WorkspaceInput, io: WorkspaceIo) {
  const { cfg, view, capture, head, boundary, limits } = input
  const { files, excludedFiles, visible, sourceDiff } = capture
  const cuts: string[] = []
  /** Cuts of what only the report reads: its own unchecked work, not the planner's. */
  const reportCuts: string[] = []
  const writeContext = (name: 'signals' | 'callers', text: string, prefix = '') => {
    const capped = capContext(text, limits[`${name}Chars`])
    if (capped.omitted) cuts.push(`${name} context: ${capped.omitted} characters omitted by budget.limits.${name}Chars`)
    writeFileSync(join(outDir, `${name}.md`), prefix + capped.text)
  }
  writeFileSync(join(outDir, 'source.diff'), sourceDiff + '\n')
  writeFileSync(join(outDir, 'tests.diff'), capture.testsDiff + '\n')

  const paths = files.map((f) => f.path)
  const trivialTicked = trivialBoxTicked(input)
  const trivialConflicts = trivialTicked ? trivialClaimConflicts(paths, cfg) : []
  const mobile = mobileCheck(paths, sourceDiff, cfg, input.body)
  const intent = intentMarkdown({
    view, local: input.local, boundary, limit: limits.intentChars, trivialConflicts,
    mobileLine: mobileLine(mobile, view !== undefined), incremental: input.incremental, base: input.base, body: input.body, issues: input.issues,
  })
  if (intent.omitted) cuts.push(`intent context: ${intent.omitted} characters omitted by budget.limits.intentChars`)
  writeFileSync(join(outDir, 'intent.md'), intent.text)

  writeFileSync(join(outDir, 'files.md'), filesMarkdown({ ...input, files, excludedFiles }))

  // ── signals ────────────────────────────────────────────────────────────────
  const parsedSource = parseDiff(sourceDiff)
  const signals = extractSignals(parsedSource, cfg.signals)
  const rules = reviewRules(input.notes, io.localFile(ORG_RULES_PATH), capture.routedPaths,
    signals.rules.filter((rule) => rule.hits.length).map((rule) => rule.title), cfg.signals.map((rule) => rule.title))
  for (const error of rules.errors) console.warn(`warning: review rule ${error}`)
  writeFileSync(join(outDir, 'project.md'), rules.notes)
  const orgMisses = io.localFile(ORG_MISSES_PATH)
  if (orgMisses.trim()) writeFileSync(join(outDir, 'org-misses.md'), orgMisses)
  const nonFindings = io.localFile(ORG_NON_FINDINGS_PATH)
  if (nonFindings.trim()) {
    for (const error of nonFindingEntries(nonFindings).errors) console.warn(`warning: ${ORG_NON_FINDINGS_PATH} ${error}. Fix it, then check with \`reviewkit check config\``)
    writeFileSync(join(outDir, NON_FINDINGS_FILE), nonFindings)
  }
  const { reviewComments } = input
  if (view && reviewComments !== undefined) {
    if (typeof reviewComments === 'string') writeFileSync(join(outDir, COMMENTS_FILE), commentsUnavailable(view.number, reviewComments))
    else {
      const rendered = renderComments(reviewComments, { pr: view.number, boundary, limit: limits.commentsChars })
      if (rendered.omitted) reportCuts.push(`review comments context: ${rendered.omitted} characters omitted by budget.limits.commentsChars`)
      writeFileSync(join(outDir, COMMENTS_FILE), rendered.text)
    }
  }
  const removed = removedBlocks(parsedSource)
  const removedExports = removedSurfaces(parsedSource)
  // Callers at the PR head, in source files only: not tests, docs or generated
  // files, and not the defining file. Names under 4 chars would match
  // everywhere, so they're skipped.
  const callersOf = (name: string, definedIn: string): string[] => {
    if (name.length < 4) return []
    try {
      return io.sh('git', ['grep', '--null', '-l', '-w', '-F', '-e', name, head])
        .split('\0')
        .map((l) => l.slice(head.length + 1))
        .filter((p) => p && p !== definedIn && classifyPath(p, cfg) === 'source')
    } catch {
      return [] // git grep exits 1 on no match
    }
  }
  const symbols = signals.changedSymbols.map((s) => ({ ...s, callers: callersOf(s.name, s.path) }))
  const callers = callersMarkdown(symbols, capture.routedPaths, limits.callerCandidates)
  if (callers.omitted) cuts.push(`callers context: ${callers.omitted} caller candidates omitted by budget.limits.callerCandidates`)
  writeContext('callers', callers.text, callers.prefix)
  writeContext('signals', signalsMarkdown({ label: input.label, scope: input.scope, rules: rules.rules, signals, removedExports, removed }))

  // ── mechanical renames (#76) ──────────────────────────────────────────────
  const leftoverOf = (name: string): Leftover => {
    let found: string
    try {
      found = io.sh('git', ['grep', '-n', '--null', '-I', '-w', '-F', '-e', name, head, '--'])
    } catch (error) {
      if ((error as { status?: number }).status !== 1) return { name, total: 0, at: [], failed: true }
      found = '' // git grep exits 1 on no match
    }
    return leftoverFrom(name, found, head, (path) => classifyPath(path, cfg) !== 'generated' && !isExcluded(path, input.excluded, cfg))
  }
  const { mechanical } = input
  const mechanicalSummary: MechanicalSummary | undefined = mechanical.groups.length ? {
    groups: mechanical.groups, residual: mechanical.residual,
    leftovers: mechanical.groups.flatMap((group) => group.substitutions.map(({ from }) => leftoverOf(from))),
  } : undefined
  if (mechanicalSummary) {
    writeFileSync(join(outDir, MECHANICAL_FILE), mechanicalMarkdown(mechanicalSummary, (kind, text) => untrustedBlock(kind, boundary, text)))
  }

  const fastApproval = input.liteFastApproval && view && input.level === 'lite' && input.routing.source === 'automatic' ? fastApprovalOf({
    sourceDiff: io.plainDiff('source'), testDiff: io.plainDiff('test'),
    files, visible, excludedFiles, removed, removedExports, scope: input.scope, signals,
    routedPaths: capture.routedPaths, patterns: input.patterns, mechanical: mechanicalSummary, mobileMissing: mobile.missing,
    intentOmitted: intent.omitted, missingIssueContext: input.missingIssueContext, incremental: input.incremental, draft: view.isDraft,
    cuts, reportCuts, ruleErrors: input.ruleErrors + rules.errors.length, parsedFiles: parsedSource.length,
  }) : undefined

  const written = ['report-prose.json', 'intent.md', 'source.diff', 'tests.diff', 'files.md',
    'callers.md', 'signals.md', 'project.md', ...(mechanicalSummary ? [MECHANICAL_FILE] : []), ...(orgMisses.trim() ? ['org-misses.md'] : []),
    ...(nonFindings.trim() ? [NON_FINDINGS_FILE] : []), ...(view && reviewComments !== undefined ? [COMMENTS_FILE] : [])]
  if (input.baseline) {
    mkdirSync(join(outDir, 'baseline'))
    for (const [file, contents] of Object.entries(input.baseline)) {
      if (contents === undefined) continue
      const path = join('baseline', file)
      writeFileSync(join(outDir, path), contents)
      written.push(path)
    }
  }
  const excludedPaths = excludedFiles.map((f) => f.path)
  const meta = { ...input.meta, trivialTicked: trivialTicked && !trivialConflicts.length && cuts.length === 0,
    exclude: { patterns: input.excluded, fromFlags: [...new Set(input.flagExcludes)], files: excludedPaths },
    mobile: { required: mobile.required, ticked: mobile.ticked, missing: mobile.noSection ? [] : mobile.missing, unknown: mobile.required !== 'none' && mobile.noSection },
    readingFiles: readingFiles(input.root, input.base, head, cfg, input.notes, excludedPaths),
    ...(mechanicalSummary ? { mechanical: mechanicalSummary } : {}) }
  writeFileSync(join(outDir, 'report-prose.json'), '{}\n')
  return { meta, files: written, cuts, reportCuts, fastApproval }
}
