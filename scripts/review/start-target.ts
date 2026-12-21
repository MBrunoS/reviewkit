/**
 * What `run start` reviews (#122, step 3): the target as typed or inferred,
 * resolved to a base and a head, and what the PR says about itself.
 *
 *   inferTarget      no target typed: the branch's open PR, else uncommitted
 *                    work, else the branch's commits since the default branch
 *   resolveLocal     `--commit`, `--range`, `--stack` or `--uncommitted` to base and head
 *   stackOf          the open PRs stacked under a PR, bottom first
 *   snapshotCommit   uncommitted work as a commit, without touching the checkout:
 *                    run start's (snapshot) and the start preview's
 *   fetchPr          a PR's head and merge base, fetched from origin
 *   fetchPrContext   a PR's review threads and linked or referenced issues
 *
 * The parsers (parseRange, parseCommitLog, repositoryUrlOf, authorsWords) are
 * pure. The rest run git or gh, through the `sh` they are given where they can,
 * else through proc.ts.
 */
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { usageError, type Args } from './args'
import { referencedIssueNumbers } from './paths'
import { gh, git as runGit, ProcError, type Sh } from './proc'
import { normaliseRemote } from './repo'
import { commentsQueryArgs, parseClosingIssues, parseReviewComments, type ClosingIssue, type ReviewComments } from './settled'
import type { Run } from './run-records'
import { commitKey, rangeKey, stackKey, uncommittedKey } from './target'

/** The PR head moved between the lookup and the fetch, or from the head a caller expected. */
export class HeadChanged extends Error {}
/** A commit or range that doesn't resolve to something reviewable here. */
export class TargetUnresolved extends Error {}
/** The PR head shares no history with its base branch. */
export class HeadUnreachable extends Error {}

export type { Sh }

/** A local target as typed: `--commit <rev>`, `--range <base>..<head>`, `--stack <pr>` or `--uncommitted`. */
export type LocalRequest = { commit: string } | { range: string } | { stack: number } | { uncommitted: true; staged: boolean; intent?: string }

export interface Commit { sha: string; subject: string; body: string }

/** One open PR of a stack, as `stackOf` reads it from GitHub. */
export interface StackPrView {
  number: number
  url: string
  title: string
  body: string
  baseRefName: string
  headRefName: string
  headRefOid: string
  isDraft: boolean
  author: { login: string }
}

/** A PR of a reviewed stack: what it says about itself, the head it was reviewed at, and what its change builds on. */
export interface StackPr {
  number: number
  url: string
  title: string
  body: string
  author: string
  draft: boolean
  head: string
  /** The head of the PR below it, or the stack's base for the bottom one: its own change is `parent..head`. */
  parent: string
  /** The commits that are its own, oldest first. */
  commits: Commit[]
}

export interface LocalTarget {
  key: string
  base: string
  head: string
  /** The commits under review, oldest first. None for uncommitted work. */
  commits: Commit[]
  /** A stack review only: its PRs, bottom first. */
  stack?: StackPr[]
  /** Uncommitted work only: what `--intent` said, if given, and whether only staged changes count. */
  uncommitted?: { intent?: string; staged: boolean }
  /** `https://<host>/<owner>/<repo>`, from the origin remote: report links need it. */
  repositoryUrl: string
}

export interface PrView {
  number: number
  url: string
  title: string
  body: string
  baseRefName: string
  headRefName: string
  headRefOid: string
  isDraft: boolean
  author: { login: string }
  closingIssuesReferences: { url: string }[]
}

/** The fields `gh pr view` is asked for. */
export const PR_VIEW_FIELDS = 'number,url,title,body,baseRefName,headRefName,headRefOid,isDraft,author,closingIssuesReferences'

/**
 * `run start` with no target reviews what the person is most likely working on,
 * so neither they nor their agent has to name it: the current branch's open PR,
 * else the uncommitted work, else the branch's commits since the default branch.
 * It prints what it picked and what else there is. `--staged` or `--intent`
 * alone mean uncommitted work.
 */
export function inferTarget(args: Args): Args {
  const { positionals, values } = args
  if (positionals.length || values.commit !== undefined || values.range !== undefined || values.stack !== undefined || values.uncommitted === true) return args
  const git = (...cmd: string[]) => runGit(cmd)
  const picked = (note: string, target: Args): Args => {
    console.log(`No target given: ${note}`)
    return target
  }
  if (values.staged === true || values.intent !== undefined) {
    return picked('reviewing uncommitted work.', { positionals: [], values: { ...values, uncommitted: true } })
  }
  let dirty: boolean
  try {
    dirty = git('status', '--porcelain', '--untracked-files=normal') !== ''
  } catch {
    usageError('reviewkit run start: run it inside the repository to review, or name a target')
  }

  // stderr is read, not shown: "no pull requests found" is an answer here, not an error.
  let lookup: { ok: true; stdout: string } | { ok: false; stderr: string; why: string }
  try {
    lookup = { ok: true, stdout: gh(['pr', 'view', '--json', 'number,state,headRefOid,headRefName'], { stderr: 'pipe' }) }
  } catch (error) {
    lookup = error instanceof ProcError ? { ok: false, stderr: error.stderr, why: error.reason } : { ok: false, stderr: '', why: (error as Error).message }
  }
  if (lookup.ok) {
    const found = JSON.parse(lookup.stdout) as { number: number; state: string; headRefOid: string; headRefName: string }
    if (found.state === 'OPEN') {
      const notes = [`reviewing PR #${found.number}, the open PR for branch ${found.headRefName}.`]
      let unpushed = 0
      try {
        unpushed = Number(git('rev-list', '--count', `${found.headRefOid}..HEAD`))
      } catch { /* the PR head isn't in this clone: nothing to compare */ }
      if (unpushed) notes.push(`This branch has ${unpushed} commit${unpushed === 1 ? '' : 's'} the PR doesn't: push to include ${unpushed === 1 ? 'it' : 'them'}.`)
      if (dirty) notes.push('You also have uncommitted changes: --uncommitted reviews those.')
      return picked(notes.join(' '), { positionals: [String(found.number)], values })
    }
  } else if (!/no (?:open )?pull requests? found/i.test(lookup.stderr)) {
    const why = lookup.why
    console.warn(`warning: couldn't look up this branch's PR (${why}); looking for local work instead`)
  }

  if (dirty) {
    return picked('no open PR for this branch, so reviewing uncommitted work. Without --intent "<one line>" it runs at Lite.',
      { positionals: [], values: { ...values, uncommitted: true } })
  }
  let upstream: string
  try {
    upstream = git('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD')
  } catch {
    usageError('reviewkit run start: no open PR for this branch, no uncommitted changes, and origin has no default branch set ' +
      '(`git remote set-head origin --auto`). Name a target: <pr>, --commit, --range or --uncommitted')
  }
  let ahead = 0
  try {
    ahead = Number(git('rev-list', '--count', `${upstream}..HEAD`))
  } catch { /* unrelated histories: nothing to review this way */ }
  if (!ahead) usageError(`reviewkit run start: nothing to review: no open PR for this branch, no uncommitted changes, and no commits beyond ${upstream}`)
  return picked(`no open PR for this branch and no uncommitted changes, so reviewing its ${ahead} commit${ahead === 1 ? '' : 's'} since ${upstream}.`,
    { positionals: [], values: { ...values, range: `${upstream}..HEAD` } })
}

/**
 * The two ends of `--range <base>..<head>`, or null when it isn't that shape.
 * A..B already starts from the merge base, so A...B would mean the same thing
 * here: only the one spelling is taken.
 */
export function parseRange(range: string): { from: string; to: string } | null {
  const ends = range.includes('...') ? null : /^(.+?)\.\.(.+)$/.exec(range)
  return ends ? { from: ends[1], to: ends[2] } : null
}

/** `git log --format=%H%x00%s%x00%b%x1e` output, as commits. */
export function parseCommitLog(log: string): Commit[] {
  return log.split('\x1e').map((entry) => entry.replace(/^\n/, '')).filter(Boolean).map((entry) => {
    const [sha, subject, body] = entry.split('\0')
    return { sha, subject, body: (body ?? '').trim() }
  })
}

/** `https://<host>/<owner>/<repo>` for the origin remote's URL. Throws TargetUnresolved when it names no GitHub repository. */
export function repositoryUrlOf(remote: string): string {
  const [host, owner, name] = normaliseRemote(remote).split('/')
  if (host === 'file' || !owner || !name) throw new TargetUnresolved(`origin ${remote} is not a GitHub repository; report links need one`)
  return `https://${host}/${owner}/${name}`
}

/**
 * Resolve `--commit` or `--range` against this repository. A commit is compared
 * with its first parent. A range `A..B` reviews the commits in B that A lacks,
 * as `git log A..B` lists them: the diff runs from their merge base to B.
 * Uncommitted work is snapshotted, unless `pinned` names the snapshot already taken.
 */
export function resolveLocal(request: LocalRequest, sh: Sh, pinned?: Pick<Run, 'base' | 'head'>, take: typeof snapshot = snapshot, offline = false): LocalTarget {
  const rev = (name: string) => {
    if (!name || name.startsWith('-')) throw new TargetUnresolved(`${JSON.stringify(name)} is not a commit`)
    try {
      return sh('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`])
    } catch {
      throw new TargetUnresolved(`${name} is not a commit in this repository`)
    }
  }
  let base: string
  let head: string
  let key: string
  let uncommitted: LocalTarget['uncommitted']
  let stack: StackPr[] | undefined
  if ('uncommitted' in request) {
    base = rev(pinned?.base ?? 'HEAD')
    head = pinned ? rev(pinned.head) : take(base, request.staged)
    key = uncommittedKey(head)
    uncommitted = { staged: request.staged, ...(request.intent ? { intent: request.intent } : {}) }
  } else if ('commit' in request) {
    head = rev(request.commit)
    const [, parent] = sh('git', ['rev-list', '--parents', '-n', '1', head]).split(' ')
    if (!parent) throw new TargetUnresolved(`${request.commit} is a root commit, with no parent to compare it with`)
    base = parent
    key = commitKey(head)
  } else if ('stack' in request) {
    const stacked = resolveStack(request.stack, sh, offline)
    base = stacked.base
    head = stacked.head
    key = stackKey(base, head)
    stack = stacked.stack
  } else {
    const ends = parseRange(request.range)
    if (!ends) throw new TargetUnresolved(`--range takes <base>..<head>, not ${JSON.stringify(request.range)}`)
    head = rev(ends.to)
    const from = rev(ends.from)
    try {
      base = sh('git', ['merge-base', from, head])
    } catch {
      throw new TargetUnresolved(`${ends.from} and ${ends.to} share no history`)
    }
    if (base === head) throw new TargetUnresolved(`${request.range} has no commits: ${ends.to} is already in ${ends.from}`)
    key = rangeKey(base, head)
  }
  const commits = uncommitted ? [] : parseCommitLog(sh('git', ['log', '--reverse', '--format=%H%x00%s%x00%b%x1e', `${base}..${head}`]))
  let remote: string
  try {
    remote = sh('git', ['remote', 'get-url', 'origin'])
  } catch {
    throw new TargetUnresolved('this repository has no origin remote; report links need its GitHub repository')
  }
  return { key, base, head, commits, repositoryUrl: repositoryUrlOf(remote), ...(uncommitted ? { uncommitted } : {}), ...(stack ? { stack } : {}) }
}

/** Whether a git command exits 0 through `sh` (which throws when it doesn't). */
function gitOkIn(sh: Sh, args: string[]): boolean {
  try {
    sh('git', args)
    return true
  } catch {
    return false
  }
}

/** The fields `gh pr list` is asked for to find a stack. */
export const STACK_FIELDS = 'number,url,title,body,baseRefName,headRefName,headRefOid,isDraft,author,isCrossRepository'

/**
 * The open PRs stacked under PR `top`, bottom first, and `top` last: each one
 * whose branch is the base of the PR above it. A PR from a fork never counts
 * as a branch of this repository. Just `top` when nothing is under it.
 */
export function stackOf<T extends StackPrView & { isCrossRepository?: boolean }>(top: number, open: T[]): T[] {
  const found = open.find((pr) => pr.number === top)
  if (!found) throw new TargetUnresolved(`PR #${top} is not an open PR of this repository`)
  const byBranch = new Map<string, T>()
  for (const pr of open) if (!pr.isCrossRepository && !byBranch.has(pr.headRefName)) byBranch.set(pr.headRefName, pr)
  const chain = [found]
  const seen = new Set([found.number])
  for (;;) {
    const below = byBranch.get(chain[0].baseRefName)
    if (!below || seen.has(below.number)) return chain
    chain.unshift(below)
    seen.add(below.number)
  }
}

/**
 * `--stack <pr>`: the PRs stacked under `<pr>` and itself, as one change from
 * where the bottom one branches off the default branch to the top one's head.
 * Each PR owns the commits it adds on top of the PR below. Offline (the TUI's
 * preview) reads only what this clone has; otherwise the heads and the base
 * are fetched.
 */
function resolveStack(top: number, sh: Sh, offline: boolean): { base: string; head: string; stack: StackPr[] } {
  let open: (StackPrView & { isCrossRepository?: boolean })[]
  try {
    open = JSON.parse(sh('gh', ['pr', 'list', '--state', 'open', '--limit', '200', '--json', STACK_FIELDS]))
  } catch (error) {
    throw new TargetUnresolved(`couldn't list the open PRs to find the stack: ${((error as { stderr?: string }).stderr || (error as Error).message).trim().split('\n')[0]}`)
  }
  const prs = stackOf(top, open)
  if (prs.length < 2) throw new TargetUnresolved(`PR #${top} is not stacked on another open PR: review it as a PR`)
  for (const pr of prs) {
    try {
      sh('git', ['cat-file', '-e', `${pr.headRefOid}^{commit}`])
    } catch {
      if (offline) throw new TargetUnresolved(`PR #${pr.number}'s head ${pr.headRefOid.slice(0, 12)} isn't in this clone yet. run start fetches it (git fetch origin pull/${pr.number}/head)`)
      const ref = `refs/review/incoming/${randomUUID()}`
      try {
        sh('git', ['fetch', '--quiet', '--no-tags', 'origin', `+pull/${pr.number}/head:${ref}`])
      } finally {
        try { sh('git', ['update-ref', '-d', ref]) } catch { /* nothing was fetched */ }
      }
      try {
        sh('git', ['cat-file', '-e', `${pr.headRefOid}^{commit}`])
      } catch {
        throw new HeadChanged(`PR #${pr.number}: GitHub says its head is ${pr.headRefOid}, but the fetch did not bring it. Run again after the push lands`)
      }
    }
  }
  const head = prs.at(-1)!.headRefOid
  const baseBranch = prs[0].baseRefName
  if (!offline) {
    try {
      // An explicit refspec: a branch name can't be read as an option.
      sh('git', ['fetch', '--quiet', 'origin', `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`])
    } catch {
      console.warn(`warning: couldn't fetch origin/${baseBranch}; using this clone's copy of it`)
    }
  }
  let base: string
  try {
    base = sh('git', ['merge-base', `origin/${baseBranch}`, head])
  } catch {
    throw new TargetUnresolved(`origin/${baseBranch} isn't in this clone or shares no history with PR #${top}'s head${offline ? '. run start fetches it' : ''}`)
  }
  if (base === head) throw new TargetUnresolved(`PR #${top} has no commits beyond origin/${baseBranch}`)
  const log = (from: string, to: string) => parseCommitLog(sh('git', ['log', '--reverse', '--format=%H%x00%s%x00%b%x1e', `${from}..${to}`]))
  const stack = prs.map((pr, i): StackPr => {
    const parent = i === 0 ? base : prs[i - 1].headRefOid
    if (i > 0 && !gitOkIn(sh, ['merge-base', '--is-ancestor', parent, pr.headRefOid])) {
      console.warn(`warning: PR #${pr.number} isn't built on PR #${prs[i - 1].number}'s latest head: restack it, or the commits of both may be credited to #${pr.number}`)
    }
    return {
      number: pr.number, url: pr.url, title: pr.title, body: pr.body ?? '', author: pr.author?.login ?? '', draft: pr.isDraft,
      head: pr.headRefOid, parent, commits: log(parent, pr.headRefOid),
    }
  })
  return { base, head, stack }
}

/**
 * Commit the working tree, or with `staged` the index, on top of `parent`,
 * without touching the checkout, the index or any branch. Everything `git add -A`
 * would take counts, untracked files included, through a private copy of the
 * index. The dates are fixed, so the same changes always make the same commit:
 * run start's snapshot and the start preview's (scripts/tui/start-preview.ts)
 * share this, so both give the same target key. With `privateIndex`, staged
 * work is written from the copy too (the preview's: `git write-tree` on the
 * real index would write its cache back).
 */
export function snapshotCommit(parent: string, staged: boolean, { privateIndex = false }: { privateIndex?: boolean } = {}): string {
  const fixed = 'ReviewKit', at = '@0 +0000'
  // From the top of the worktree (proc.ts's default), wherever run start was called.
  const run = (args: string[], env?: NodeJS.ProcessEnv) => runGit(args, { env })
  let tree: string
  if (staged && !privateIndex) tree = run(['write-tree'])
  else {
    const dir = mkdtempSync(join(tmpdir(), privateIndex ? 'reviewkit-preview-index-' : 'reviewkit-index-'))
    try {
      const index = run(['rev-parse', '--path-format=absolute', '--git-path', 'index'])
      const copy = join(dir, 'index')
      if (existsSync(index)) {
        const stat = statSync(index)
        copyFileSync(index, copy)
        // Git rehashes entries as recent as the index ("racy clean"). A fresh
        // copy timestamp would let same-size edits reuse stale cached blobs.
        utimesSync(copy, stat.atime, stat.mtime)
      }
      const env = { ...process.env, GIT_INDEX_FILE: copy }
      if (!staged) run(['add', '-A', '--', ':/'], env)
      tree = run(['write-tree'], env)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  if (tree === run(['rev-parse', `${parent}^{tree}`])) {
    throw new TargetUnresolved(staged ? 'nothing is staged' : 'there are no uncommitted changes')
  }
  return run(['commit-tree', tree, '-p', parent, '-m', `ReviewKit snapshot of ${staged ? 'staged' : 'uncommitted'} changes`], {
    ...process.env, GIT_AUTHOR_NAME: fixed, GIT_AUTHOR_EMAIL: 'reviewkit@localhost', GIT_AUTHOR_DATE: at,
    GIT_COMMITTER_NAME: fixed, GIT_COMMITTER_EMAIL: 'reviewkit@localhost', GIT_COMMITTER_DATE: at,
  })
}

/** run start's snapshot: in the repository, staged work from the real index. */
export const snapshot = (parent: string, staged: boolean): string => snapshotCommit(parent, staged)

/** A PR as GitHub describes it. */
export function viewPr(pr: string, sh: Sh): PrView {
  return JSON.parse(sh('gh', ['pr', 'view', pr, '--json', PR_VIEW_FIELDS])) as PrView
}

/**
 * Fetch a PR's head and its base branch, and find their merge base. A headless
 * launcher refuses a head that differs from GitHub's; an interactive run warns.
 */
export function fetchPr(view: PrView, pr: string, sh: Sh, headless: boolean | undefined): { head: string; mergeBase: string; baseBranch: string } {
  // Each launcher verifies its own fetch before it can claim the run.
  const fetchRef = `refs/review/incoming/${randomUUID()}`
  let head: string
  try {
    sh('git', ['fetch', '--quiet', ...(headless ? ['--no-write-fetch-head', '--no-tags'] : []),
      'origin', `+pull/${pr}/head:${fetchRef}`])
    head = sh('git', ['rev-parse', fetchRef])
  } finally {
    sh('git', ['update-ref', '-d', fetchRef])
  }
  if (head !== view.headRefOid) {
    if (headless) throw new HeadChanged(`PR #${pr}: fetched head ${head} differs from GitHub's ${view.headRefOid}`)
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
  let mergeBase: string
  try {
    mergeBase = sh('git', ['merge-base', `origin/${baseBranch}`, head])
  } catch {
    // No common history: the head predates a rewrite of the base, such as a
    // pinned PR head after a force-push.
    throw new HeadUnreachable(`PR #${pr}: head ${head} isn't reachable from origin/${baseBranch}. ` +
      'Fetch the PR again, or review its current head')
  }
  return { head, mergeBase, baseBranch }
}

/** An issue the PR states as its intent, labelled for intent.md. */
export interface IntentIssue { label: string; text: string }

/** What the PR's reviewers and issues already say about it. */
export interface PrContext {
  /** The review threads and comments, the reason they couldn't be fetched, or undefined for a commit or range. */
  reviewComments: ReviewComments | string | undefined
  /** Closing issues, then issues the title or branch names (#1234, section 4), labelled as partial. */
  issues: IntentIssue[]
  /** The closing issues' bodies, for the scope they state. */
  linkedBodies: string[]
  /** A linked or referenced issue couldn't be read. */
  missingIssueContext: boolean
}

/**
 * What the PR's reviewers already raised, for the report and the verifier
 * (#74), and the issues it states as its intent. Only a PR has threads. A
 * failed fetch costs the list, not the run. The same query brings the closing
 * issues, so they need no lookup each.
 */
export function fetchPrContext(view: PrView | undefined, sh: Sh, env: NodeJS.ProcessEnv): PrContext {
  let reviewComments: ReviewComments | string | undefined
  let closingIssues = new Map<string, ClosingIssue>()
  if (view) {
    try {
      // stderr is read for the note, not shown: a missing scope or an outage isn't this run's failure.
      const reply = gh(commentsQueryArgs(view.url), { env, trim: false, maxBuffer: 64 * 1024 * 1024, timeout: 60_000, stderr: 'pipe' })
      closingIssues = parseClosingIssues(reply)
      reviewComments = parseReviewComments(reply)
    } catch (error) {
      // A field GitHub refused, such as a linked issue the token can't read, fails the whole
      // command, but gh still prints the data it got: keep the threads and issues it holds.
      const { stdout, stderr } = error as { stdout?: string; stderr?: string }
      closingIssues = stdout ? parseClosingIssues(stdout) : closingIssues
      try {
        reviewComments = parseReviewComments(stdout ?? '')
      } catch {
        reviewComments = (stderr || (error as Error).message || 'gh failed').trim().split('\n')[0]
      }
    }
  }

  const fetchIssue = (ref: string): { number: number; title: string; body: string } | null => {
    const known = closingIssues.get(ref)
    if (known) return known
    try {
      return JSON.parse(sh('gh', ['issue', 'view', ref, '--json', 'number,title,body']))
    } catch {
      return null // a PR number, a deleted issue, or not an issue at all
    }
  }
  // A commit or range has no PR text: its intent is its commit messages, and nothing is linked.
  const linked = view?.closingIssuesReferences ?? []
  const linkedBodies: string[] = []
  const issues = linked.flatMap(({ url }) => {
    const issue = url && fetchIssue(url)
    if (!issue) return []
    linkedBodies.push(issue.body ?? '')
    return [{ label: `Linked issue #${issue.number}`, text: `${issue.title}\n${url}\n\n${issue.body || '_(no body)_'}` }]
  })
  let missingIssueContext = issues.length < linked.length
  // Partial-work PRs point at their issue from the title or branch ("#1234,
  // section 4") without closing it. Bring that issue in too, labelled as such:
  // the PR covers only part of it.
  if (view && linked.length === 0) {
    for (const n of referencedIssueNumbers(view.title, view.headRefName, [view.number])) {
      const issue = fetchIssue(String(n))
      if (issue) {
        issues.push({
          label: `Referenced issue #${issue.number} (may be partially addressed)`,
          text: `${issue.title}\n\n${issue.body || '_(no body)_'}`,
        })
      } else {
        missingIssueContext = true
      }
    }
  }
  return { reviewComments, issues, linkedBodies, missingIssueContext }
}

/**
 * The author's words only: drop CodeRabbit's generated summary (it explains
 * every hunk, so the planner would find nothing "unexplained") and leftover
 * template guidance comments.
 */
export function authorsWords(body: string): string {
  return body
    .replace(/<!-- This is an auto-generated comment[\s\S]*?<!-- end of auto-generated comment[^>]*-->/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim()
}
