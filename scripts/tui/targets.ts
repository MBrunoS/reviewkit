/**
 * What the New review popup lists to review (#124): the open pull requests, the
 * commits on this branch, and whether there is uncommitted work. Read with
 * `gh pr list` and `git`, as argument lists (no shell), in the background,
 * so the keys never wait; leaving New review stops them. It writes nothing.
 * A missing `gh`, or no GitHub origin, leaves the PR list empty with why: a
 * PR can still be named by number.
 */
import { runAsync } from '../review/proc'

export interface PullRequestSummary {
  number: number
  title: string
  author: string
  /** How long ago it was last updated: "2h", "3d". */
  age: string
  additions: number
  deletions: number
  draft: boolean
  /** It is the branch checked out here. */
  here: boolean
  /** Its branch, and the branch it is meant to merge into: how PRs stacked on each other are found. */
  branch?: string
  base?: string
  /** From a fork: its branch isn't one of this repository's. */
  fork?: boolean
}

/** PRs that build on each other: the open PRs from the one on the default branch up to the top one, which no other PR builds on. */
export interface Stack {
  /** The top PR: what `--stack` takes. */
  top: number
  /** Every PR of the stack, bottom first. */
  prs: PullRequestSummary[]
}

export interface CommitSummary {
  sha: string
  subject: string
  age: string
  /** On this branch and not on its base: what a review of "the branch" would hold. */
  ahead: boolean
}

export interface Targets {
  branch: string
  /** The branch it is compared with: origin's default branch, as this clone knows it. */
  base: string
  prs: PullRequestSummary[]
  /** The stacks among them: two PRs or more, each building on the one below. */
  stacks?: Stack[]
  /** Why there is no PR list, when there is none: gh missing, not logged in, no GitHub origin. */
  prProblem?: string
  commits: CommitSummary[]
  /** Changed files, staged or not, and new files. */
  uncommitted: number
  staged: number
}

type Run = (command: string, args: string[], signal?: AbortSignal) => Promise<string>

/** git or gh through proc.ts, off the UI thread: never prompting, and stopped after 20 s. */
const run: Run = (command, args, signal) => {
  if (command !== 'git' && command !== 'gh') return Promise.reject(new Error(`the target lists run git and gh, not ${command}`))
  return runAsync(command, args, { cwd: process.cwd(), signal, timeout: 20_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
}

/** "now", "5m", "3h", "2d", "4w", from an ISO time or seconds since the epoch. */
export function age(when: string | number, now = Date.now()): string {
  const at = typeof when === 'number' ? when * 1000 : Date.parse(when)
  if (!Number.isFinite(at)) return ''
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86_400) return `${Math.floor(s / 3600)}h`
  if (s < 14 * 86_400) return `${Math.floor(s / 86_400)}d`
  return `${Math.floor(s / (7 * 86_400))}w`
}

const SEP = '\u001F'

/** Parse `git log --format=%h<US>%s<US>%ct`. */
export function parseLog(out: string, ahead: boolean, now = Date.now()): CommitSummary[] {
  return out.split('\n').filter(Boolean).map((line) => {
    const [sha, subject = '', time = ''] = line.split(SEP)
    return { sha, subject, age: age(Number(time), now), ahead }
  })
}

/** Parse `gh pr list --json number,title,author,updatedAt,additions,deletions,isDraft,headRefName,baseRefName,isCrossRepository`. */
export function parsePrs(out: string, branch: string, now = Date.now()): PullRequestSummary[] {
  const list = JSON.parse(out) as { number: number; title: string; author?: { login?: string }; updatedAt: string; additions?: number; deletions?: number; isDraft?: boolean; headRefName?: string; baseRefName?: string; isCrossRepository?: boolean }[]
  return list.map((pr) => ({
    number: pr.number, title: pr.title, author: pr.author?.login ?? '', age: age(pr.updatedAt, now),
    additions: pr.additions ?? 0, deletions: pr.deletions ?? 0, draft: Boolean(pr.isDraft), here: pr.headRefName === branch,
    ...(pr.headRefName ? { branch: pr.headRefName } : {}), ...(pr.baseRefName ? { base: pr.baseRefName } : {}), ...(pr.isCrossRepository ? { fork: true } : {}),
  })).sort((a, b) => Number(b.here) - Number(a.here))
}

/**
 * The stacks among these PRs: a PR whose base branch is another PR's branch
 * builds on it. Each stack is named by its top PR, the one nothing builds on;
 * a PR with two PRs on it starts a stack for each. Biggest first.
 */
export function stacksOf(prs: PullRequestSummary[]): Stack[] {
  const byBranch = new Map<string, PullRequestSummary>()
  for (const pr of prs) if (pr.branch && !pr.fork && !byBranch.has(pr.branch)) byBranch.set(pr.branch, pr)
  const built = new Set(prs.flatMap((pr) => (pr.base && byBranch.has(pr.base) ? [byBranch.get(pr.base)!.number] : [])))
  const stacks: Stack[] = []
  for (const top of prs) {
    if (built.has(top.number)) continue
    const chain = [top]
    for (let below = top.base ? byBranch.get(top.base) : undefined; below && !chain.includes(below); below = below.base ? byBranch.get(below.base) : undefined) chain.unshift(below)
    if (chain.length > 1) stacks.push({ top: top.number, prs: chain })
  }
  return stacks.sort((a, b) => b.prs.length - a.prs.length)
}

/** Count `git status --porcelain` lines: every changed or new file, and those with staged changes. */
export function parseStatus(out: string): { uncommitted: number; staged: number } {
  const lines = out.split('\n').filter(Boolean)
  return { uncommitted: lines.length, staged: lines.filter((line) => line[0] !== ' ' && line[0] !== '?').length }
}

export async function readTargets(root: string, signal?: AbortSignal, sh: Run = run): Promise<Targets> {
  const git = (...args: string[]) => sh('git', ['-C', root, ...args], signal)
  const branch = (await git('rev-parse', '--abbrev-ref', 'HEAD').catch(() => 'HEAD')).trim()
  const base = (await git('rev-parse', '--abbrev-ref', 'origin/HEAD').catch(() => '')).trim()
    || ((await git('rev-parse', '--verify', '--quiet', 'origin/main').then(() => 'origin/main', () => '')) || 'main')
  const format = `--format=%h${SEP}%s${SEP}%ct`
  const [ahead, older, status, prs] = await Promise.all([
    git('log', format, '-n', '50', `${base}..HEAD`, '--').catch(() => ''),
    git('log', format, '-n', '8', base, '--').catch(() => ''),
    git('status', '--porcelain', '--untracked-files=all').catch(() => ''),
    sh('gh', ['pr', 'list', '--state', 'open', '--limit', '30', '--json', 'number,title,author,updatedAt,additions,deletions,isDraft,headRefName,baseRefName,isCrossRepository'], signal)
      .then((out): { list: PullRequestSummary[]; problem?: string } => ({ list: parsePrs(out, branch) }), (error: Error & { code?: string }) => ({ list: [] as PullRequestSummary[], problem: error.code === 'ENOENT' ? 'gh is not installed: name a PR by its number' : 'gh could not list the PRs here: name one by its number' })),
  ])
  const aheadCommits = parseLog(ahead, true)
  const seen = new Set(aheadCommits.map((c) => c.sha))
  return {
    branch, base,
    prs: prs.list, stacks: stacksOf(prs.list), ...(prs.problem ? { prProblem: prs.problem } : {}),
    commits: [...aheadCommits, ...parseLog(older, false).filter((c) => !seen.has(c.sha))],
    ...parseStatus(status),
  }
}
