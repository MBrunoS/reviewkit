#!/usr/bin/env tsx
/**
 * Build the review workspace for a PR: `.review/pr-<N>/`.
 *
 *   pr-review context <pr-number>
 *
 * Fetches the PR head into `refs/review/pr-<N>` (your checkout is never
 * touched) and writes:
 *
 *   meta.json      base/head SHAs, consumed by revert-check.ts
 *   intent.md      PR title + body + linked issue(s) — the stated intent
 *   source.diff    diff of everything EXCEPT tests and generated files.
 *                  This is all the test planner may read about the change.
 *   files.md       changed non-test files by kind, with line counts
 *   tests.diff     the PR's test changes — for the auditor only
 *   signals.md     facts from the diff (env vars, changed symbols + their
 *                  callers, removed behaviour, the project's own `signals`
 *                  rules) that the explainer checks the PR's claims against
 *
 * Splitting tests out mechanically (instead of just telling the planner not
 * to look) is what keeps the plan from anchoring on the author's tests.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { loadConfig } from './config'
import {
  classifyPath,
  hasMobileSection,
  mobilePlatformsRequired,
  platformsTicked,
  referencedIssueNumbers,
  trivialClaimConflicts,
  type PathKind,
} from './paths'
import { pruneRevertWorktrees, removeClosedPrs } from './cleanup'
import { extractSignals, parseDiff, removedBlocks } from './signals'

const sh = (cmd: string, args: string[], opts: { maxBuffer?: number } = {}) =>
  execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: opts.maxBuffer ?? 256 * 1024 * 1024 }).trim()

const pr = process.argv[2]
if (!pr || !/^\d+$/.test(pr)) {
  console.error('usage: pr-review context <pr-number>')
  process.exit(2)
}

const root = sh('git', ['rev-parse', '--show-toplevel'])
const outDir = join(root, '.review', `pr-${pr}`)
const cfg = loadConfig(root)
// Keep the workspaces out of `git status` without touching tracked files: the
// repo's own exclude list (shared by every worktree), not its .gitignore.
const commonDir = sh('git', ['rev-parse', '--git-common-dir'])
const excludeFile = join(isAbsolute(commonDir) ? commonDir : join(root, commonDir), 'info', 'exclude')
if (!existsSync(excludeFile) || !/^\/?\.review\/?$/m.test(readFileSync(excludeFile, 'utf8'))) {
  mkdirSync(join(excludeFile, '..'), { recursive: true })
  appendFileSync(excludeFile, '\n# PR review workspaces (pr-review)\n.review/\n')
}
// Housekeeping, so nobody has to: leftover revert worktrees, and workspaces
// for PRs that have closed since they were reviewed.
pruneRevertWorktrees()
removeClosedPrs(root, Number(pr))
mkdirSync(outDir, { recursive: true })

interface PrView {
  number: number
  url: string
  title: string
  body: string
  baseRefName: string
  headRefName: string
  headRefOid: string
  isDraft: boolean
  author: { login: string }
  closingIssuesReferences: { number: number }[]
}
const view: PrView = JSON.parse(
  sh('gh', [
    'pr', 'view', pr, '--json',
    'number,url,title,body,baseRefName,headRefName,headRefOid,isDraft,author,closingIssuesReferences',
  ]),
)

const headRef = `refs/review/pr-${pr}`
sh('git', ['fetch', '--quiet', 'origin', `+pull/${pr}/head:${headRef}`])
const head = sh('git', ['rev-parse', headRef])
if (head !== view.headRefOid) {
  console.warn(`warning: fetched head ${head} differs from GitHub's ${view.headRefOid}; re-run after the push lands`)
}
// A stacked PR's base branch is deleted once its parent merges; diff against
// the default branch then, which by that point contains the parent.
let baseBranch = view.baseRefName
try {
  sh('git', ['fetch', '--quiet', 'origin', baseBranch])
} catch {
  baseBranch = sh('gh', ['repo', 'view', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'])
  console.warn(`warning: base branch ${view.baseRefName} is gone; diffing against ${baseBranch}`)
  sh('git', ['fetch', '--quiet', 'origin', baseBranch])
}
const base = sh('git', ['merge-base', `origin/${baseBranch}`, head])

// --no-renames: a rename becomes delete + add, which is what the revert needs.
const numstat = sh('git', ['diff', '--no-renames', '--numstat', base, head])
  .split('\n')
  .filter(Boolean)
  .map((line) => {
    const [add, del, path] = line.split('\t')
    return { path, add, del, kind: classifyPath(path, cfg) }
  })

const byKind = (k: PathKind) => numstat.filter((f) => f.kind === k)
const diffOf = (paths: string[]) =>
  paths.length ? sh('git', ['diff', '--no-renames', base, head, '--', ...paths]) : ''

const visible = numstat.filter((f) => f.kind === 'source' || f.kind === 'config' || f.kind === 'docs')
const sourceDiff = diffOf(visible.map((f) => f.path))
writeFileSync(join(outDir, 'source.diff'), sourceDiff + '\n')
writeFileSync(join(outDir, 'tests.diff'), diffOf(byKind('test').map((f) => f.path)) + '\n')

const fetchIssue = (n: number): { number: number; title: string; body: string } | null => {
  try {
    return JSON.parse(sh('gh', ['issue', 'view', String(n), '--json', 'number,title,body']))
  } catch {
    return null // a PR number, a deleted issue, or not an issue at all
  }
}
const linked = view.closingIssuesReferences.map(({ number }) => number)
const issues = linked.flatMap((n) => {
  const issue = fetchIssue(n)
  return issue ? [`## Linked issue #${issue.number}: ${issue.title}\n\n${issue.body || '_(no body)_'}`] : []
})
// Partial-work PRs point at their issue from the title or branch ("#1234,
// section 4") without closing it. Bring that issue in too, labelled as such:
// the PR covers only part of it.
if (linked.length === 0) {
  for (const n of referencedIssueNumbers(view.title, view.headRefName, [view.number])) {
    const issue = fetchIssue(n)
    if (issue) {
      issues.push(
        `## Referenced issue #${issue.number}: ${issue.title}\n\n` +
          `_Not closed by this PR — it may cover only part of this issue._\n\n${issue.body || '_(no body)_'}`,
      )
    }
  }
}

// The author's words only: drop CodeRabbit's generated summary (it explains
// every hunk, so the planner would find nothing "unexplained") and leftover
// template guidance comments.
const body = (view.body ?? '')
  .replace(/<!-- This is an auto-generated comment[\s\S]*?<!-- end of auto-generated comment[^>]*-->/g, '')
  .replace(/<!--[\s\S]*?-->/g, '')
  .trim()

const trivialTicked = cfg.trivialCheckbox !== '' && new RegExp(cfg.trivialCheckbox, 'i').test(body)
const trivialConflicts = trivialTicked ? trivialClaimConflicts(numstat.map((f) => f.path), cfg) : []

// Devs own either an iOS or an Android setup, rarely both. Say up front which
// device(s) this change needs and which the author actually ran it on, so the
// gap can go to a reviewer who has the other platform.
const mobile = mobilePlatformsRequired(numstat.map((f) => f.path), sourceDiff, cfg)
const ticked = platformsTicked(body)
const missing =
  mobile === 'both' ? (['ios', 'android'] as const).filter((p) => !ticked[p])
  : mobile === 'ios' || mobile === 'android' ? (ticked[mobile] ? [] : [mobile])
  : mobile === 'either' && !ticked.ios && !ticked.android ? ['any device']
  : []
const preTemplate = !hasMobileSection(body)
const mobileLine =
  mobile === 'none' ? ''
  : preTemplate
    ? `\n> **Mobile:** needs ${mobile === 'either' ? 'either platform' : mobile === 'both' ? 'iOS and Android' : mobile}` +
      '. The PR has no template Mobile section, so platform testing is **unknown**: look for device evidence in the description.'
  : `\n> **Mobile:** needs ${mobile === 'either' ? 'either platform' : mobile === 'both' ? 'iOS and Android' : mobile}` +
    `; author ticked ${[ticked.ios && 'iOS', ticked.android && 'Android'].filter(Boolean).join(' + ') || 'nothing'}` +
    (missing.length ? `. **Not run on: ${missing.join(', ')}.**` : '.')

writeFileSync(
  join(outDir, 'intent.md'),
  [
    `# PR #${view.number}: ${view.title}`,
    `${view.url} — by @${view.author.login}${view.isDraft ? ' (draft)' : ''}`,
    trivialConflicts.length
      ? `\n> **Marked trivial, but touches runtime code:** ${trivialConflicts.join(', ')}`
      : '',
    mobileLine,
    '\n## PR description\n',
    body || '_(empty — no stated intent; say so in every report)_',
    ...(issues.length ? ['', ...issues] : ['\n_No linked issue._']),
  ].join('\n') + '\n',
)

const table = (rows: typeof numstat) =>
  rows.length ? rows.map((f) => `- \`${f.path}\` (+${f.add}/-${f.del})`).join('\n') : '_none_'
writeFileSync(
  join(outDir, 'files.md'),
  [
    `# Changed files — PR #${pr}`,
    `\n## Source\n${table(byKind('source'))}`,
    `\n## Config\n${table(byKind('config'))}`,
    `\n## Docs\n${table(byKind('docs'))}`,
    `\n## Generated (not shown in diffs)\n${table(byKind('generated'))}`,
    `\n## Tests\n${byKind('test').length} file(s) changed — listed in tests.diff, which the planner must not read.`,
  ].join('\n') + '\n',
)

// ── signals ────────────────────────────────────────────────────────────────
const parsedSource = parseDiff(sourceDiff)
const signals = extractSignals(parsedSource, cfg.signals)
const removed = removedBlocks(parsedSource)
// Callers at the PR head, in source files only: not tests, docs or generated
// files, and not the defining file. Names under 4 chars would match
// everywhere, so they're skipped.
const callersOf = (name: string, definedIn: string): string[] => {
  if (name.length < 4) return []
  try {
    return sh('git', ['grep', '-l', '-w', name, head])
      .split('\n')
      .map((l) => l.slice(head.length + 1))
      .filter((p) => p && p !== definedIn && classifyPath(p, cfg) === 'source')
  } catch {
    return [] // git grep exits 1 on no match
  }
}
const symbols = signals.changedSymbols.map((s) => ({ ...s, callers: callersOf(s.name, s.path) }))

const bullets = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join('\n') : '_none_')
writeFileSync(
  join(outDir, 'signals.md'),
  [
    `# Signals from the diff: PR #${pr}`,
    'Pulled by regex from source.diff. A miss means "no signal", not "proven absent".',
    `\n## Env vars\nNew: ${signals.envVarsAdded.join(', ') || 'none'}\nNo longer read: ${signals.envVarsRemoved.join(', ') || 'none'}`,
    ...signals.rules.map(
      (r) =>
        `\n## ${r.title}\n${r.hits.length ? bullets(r.hits.slice(0, 20).map((h) => `\`${h}\``)) + (r.hits.length > 20 ? `\n- +${r.hits.length - 20} more` : '') : '_none_'}` +
        (r.warning ? `\n\n> ${r.warning}` : ''),
    ),
    `\n## Changed symbols and their callers (at PR head, tests excluded)\n` +
      (symbols.length
        ? symbols
            .map((s) => `- \`${s.name}\` in \`${s.path}\`: ${s.callers.length ? s.callers.slice(0, 10).map((c) => `\`${c}\``).join(', ') + (s.callers.length > 10 ? `, +${s.callers.length - 10} more` : '') : 'no callers outside its file'}`)
            .join('\n')
        : '_none_'),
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
  ].join('\n') + '\n',
)

writeFileSync(
  join(outDir, 'meta.json'),
  JSON.stringify({ pr: Number(pr), base, head, headRef, baseRefName: baseBranch, trivialTicked, mobile: { required: mobile, ticked, missing: preTemplate ? [] : missing, unknown: mobile !== 'none' && preTemplate } }, null, 2) + '\n',
)

const lines = (k: PathKind) => byKind(k).reduce((n, f) => n + (Number(f.add) || 0) + (Number(f.del) || 0), 0)
console.log(
  `PR #${pr} → ${outDir}\n` +
    `  source/config/docs: ${visible.length} files, ${lines('source') + lines('config') + lines('docs')} lines changed\n` +
    `  tests: ${byKind('test').length} files, ${lines('test')} lines\n` +
    `  generated (hidden): ${byKind('generated').length} files, ${lines('generated')} lines`,
)
