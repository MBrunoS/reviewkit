#!/usr/bin/env tsx
/**
 * Remove what the PR review tooling leaves behind. Nobody needs to run this:
 * `/review-pr` and standalone `/review-audit` trim when they finish, and every `context.ts`
 * run removes workspaces for PRs that have since closed. It's here for manual
 * use.
 *
 *   reviewkit cleanup            # PRs that are no longer open
 *   reviewkit cleanup 3355 3368  # these PRs, open or not
 *   reviewkit cleanup --all      # every review workspace
 *   reviewkit cleanup 3355 --trim  # keep report.md, the prior snapshot and unfiled drafts
 *   reviewkit cleanup 3355 --trim --keep-review  # save this completed review
 *   reviewkit cleanup 3355 --trim --keep-audit  # standalone audit result
 *   reviewkit cleanup 3355 --trim --keep-audit --keep-execute  # standalone execute result
 *   add --dry-run to list what would be removed, without removing it
 *
 * Removing a PR deletes `.review/pr-<N>/` (in this checkout) and
 * `refs/review/pr-<N>`, and stops that PR's local app if execute or the
 * hand-off started one. Every run also prunes revert-check worktrees that a
 * crashed or killed run left in the temp dir, if they're over an hour old. To
 * remove everything at once: `reviewkit purge` (scripts/review/purge.ts).
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CURRENT_USAGE, readJson, reportHeadProblem, REVIEW_SNAPSHOT, writeJson, type ReviewSnapshot } from './history'
import { usageError, type Args } from './args'
import type { UsageSample } from './depth'

export const REVERT_WORKTREE_PREFIX = 'reviewkit-revert-'
/** Where execute and the hand-off check the PR head out to run it: `<tmp>/<prefix><N>`. */
export const APP_WORKTREE_PREFIX = 'reviewkit-app-'

/** Issue drafts (`issues/*.md` contents by name) that were never filed. */
export function unfiledDrafts(drafts: Record<string, string>): string[] {
  return Object.entries(drafts)
    .filter(([, body]) => !/^Filed: https?:\/\/\S+/m.test(body))
    .map(([name]) => name)
    .sort()
}

/** Which PR numbers to clean, given what exists locally and which PRs are still open. */
export function selectPrs(
  local: number[],
  opts: { explicit: number[]; all: boolean; open: Set<number> | null; except?: number },
): number[] {
  if (opts.explicit.length) return opts.explicit
  if (opts.all) return local
  if (!opts.open) return [] // couldn't ask GitHub: delete nothing rather than guess
  return local.filter((n) => !opts.open!.has(n) && n !== opts.except)
}

const git = (args: string[], root?: string) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()

/**
 * Revert-check worktrees left in the temp dir: unregister them, then delete
 * the directories. Only ones older than an hour: a live run takes minutes, and
 * another session may be running a review right now.
 */
export function pruneRevertWorktrees(log = console.log, minAgeMs = 60 * 60 * 1000): number {
  const ours = (name: string) => name.startsWith(REVERT_WORKTREE_PREFIX)
  let removed = 0
  const stale = (p: string) => {
    try {
      return Date.now() - statSync(p).mtimeMs > minAgeMs
    } catch {
      return true // registered but the directory is already gone
    }
  }
  const listed = git(['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length))
    .filter((p) => ours(p.slice(p.lastIndexOf('/') + 1)) && stale(p))
  for (const p of listed) {
    if (existsSync(p)) git(['worktree', 'remove', '--force', p])
    removed++
  }
  git(['worktree', 'prune'])
  for (const name of existsSync(tmpdir()) ? readdirSync(tmpdir()) : []) {
    if (!ours(name) || !stale(join(tmpdir(), name))) continue
    rmSync(join(tmpdir(), name), { recursive: true, force: true })
    if (!listed.some((p) => p.endsWith(name))) removed++
  }
  if (removed) log(`pruned ${removed} leftover review worktree(s)`)
  return removed
}

function localPrs(root: string): { refs: number[]; all: number[] } {
  const reviewDir = join(root, '.review')
  const workspaces = existsSync(reviewDir)
    ? readdirSync(reviewDir).flatMap((d) => (/^pr-\d+$/.test(d) ? [Number(d.slice(3))] : []))
    : []
  const refs = git(['for-each-ref', '--format=%(refname)', 'refs/review/'], root)
    .split('\n')
    .flatMap((r) => (/^refs\/review\/pr-\d+$/.test(r) ? [Number(r.slice('refs/review/pr-'.length))] : []))
  return { refs, all: [...new Set([...workspaces, ...refs])].sort((a, b) => a - b) }
}

function draftsIn(ws: string): Record<string, string> {
  const dir = join(ws, 'issues')
  if (!existsSync(dir)) return {}
  return Object.fromEntries(
    readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => [f, readFileSync(join(dir, f), 'utf8')]),
  )
}

// Delete the ref first. A sandbox/permission failure must leave the workspace
// available for a retry, rather than delete files and claim cleanup succeeded.
const deleteRef = (root: string, n: number) => git(['update-ref', '-d', `refs/review/pr-${n}`], root)

/** Stop each process listed in an `app.pids` file, with its children, then delete the file. */
export function stopPids(file: string, log = console.log): void {
  if (!existsSync(file)) return
  const pids = readFileSync(file, 'utf8').split('\n').map(Number).filter((p) => Number.isInteger(p) && p > 0)
  for (const pid of pids) {
    // The skills start each process as a background job with job control, so
    // it leads its own process group: signalling the group stops its children.
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, 'SIGTERM')
        log(`stopped app process ${pid}`)
        break
      } catch {
        // not running, or not a group leader: try the pid alone, then move on
      }
    }
  }
  rmSync(file, { force: true })
}

/**
 * The local app that execute or the hand-off started for a PR: stop its
 * processes (`app.pids` in the workspace) and remove its temp worktree.
 */
export function stopApp(root: string, n: number, log = console.log): void {
  stopPids(join(root, '.review', `pr-${n}`, 'app.pids'), log)
  const wt = join(tmpdir(), `${APP_WORKTREE_PREFIX}${n}`)
  if (!existsSync(wt)) return
  spawnSync('git', ['worktree', 'remove', '--force', wt], { cwd: root, stdio: 'ignore' })
  rmSync(wt, { recursive: true, force: true })
}

/** Remove a PR's workspace and ref. Names any unfiled drafts that went with it, so there's a trace. */
export function removePr(root: string, n: number, log = console.log): boolean {
  const ws = join(root, '.review', `pr-${n}`)
  const hadRef = localPrs(root).refs.includes(n)
  if (!existsSync(ws) && !hadRef) return false
  const unfiled = existsSync(ws) ? unfiledDrafts(draftsIn(ws)) : []
  stopApp(root, n, log)
  if (hadRef) deleteRef(root, n)
  rmSync(ws, { recursive: true, force: true })
  log(`removed pr-${n}${unfiled.length ? ` (with unfiled draft(s): ${unfiled.join(', ')})` : ''}`)
  return true
}

/**
 * End of `/review-pr`: keep the report, completed review snapshot and unfiled drafts, delete the
 * rest (diffs, plan, explain, nearby, audit, execute, checklist, signals,
 * revert-check output, probes) and the git ref, and stop the PR's local app. Everything deleted was input to the report; a rerun rebuilds it.
 */
export function trimPr(
  root: string,
  n: number,
  log = console.log,
  opts: { dryRun?: boolean; keepAudit?: boolean; keepExecute?: boolean; keepReview?: boolean } = {},
): void {
  const ws = join(root, '.review', `pr-${n}`)
  const results = ['report.md', ...(opts.keepAudit ? ['audit.md'] : []), ...(opts.keepExecute ? ['execute.md'] : [])]
  if (opts.dryRun) {
    log(`would trim pr-${n} to ${results.join(' / ')} + unfiled issue drafts and delete its review ref`)
    return
  }
  if (!results.some((file) => existsSync(join(ws, file)))) {
    throw new Error(`refusing to trim pr-${n}: no ${results.join(' or ')} at ${ws}`)
  }
  const stale = opts.keepReview ? reportHeadProblem(ws) : null
  if (stale) log(`not saving pr-${n} as a completed review: ${stale}. The next --since-last reviews from the merge base`)
  const snapshot = opts.keepReview && !stale ? completedReview(ws) : undefined
  stopApp(root, n, log)
  deleteRef(root, n)
  if (snapshot) writeJson(join(ws, REVIEW_SNAPSHOT), snapshot)
  if (existsSync(ws)) {
    const unfiled = new Set(unfiledDrafts(draftsIn(ws)))
    for (const entry of readdirSync(ws)) {
      if (results.includes(entry) || entry === REVIEW_SNAPSHOT) continue
      if (entry === 'issues' && unfiled.size) {
        for (const f of readdirSync(join(ws, 'issues'))) {
          if (!unfiled.has(f)) rmSync(join(ws, 'issues', f), { recursive: true, force: true })
        }
        continue
      }
      rmSync(join(ws, entry), { recursive: true, force: true })
    }
  }
  if (existsSync(join(ws, REVIEW_SNAPSHOT))) results.push(REVIEW_SNAPSHOT)
  log(`trimmed pr-${n} to ${results.filter((file) => existsSync(join(ws, file))).join(' + ')}${existsSync(join(ws, 'issues')) ? ' + unfiled issue drafts' : ''}`)
}

function completedReview(ws: string): ReviewSnapshot | undefined {
  const meta = readJson<{ mergeBase?: string; base: string; head: string }>(join(ws, 'meta.json'))
  const report = join(ws, 'report.md')
  const plan = join(ws, 'plan.md')
  if (!meta || !existsSync(report) || !existsSync(plan)) return undefined
  const explanation = join(ws, 'explain.md')
  return {
    base: meta.mergeBase ?? meta.base,
    head: meta.head,
    plan: readFileSync(plan, 'utf8'),
    explanation: existsSync(explanation) ? readFileSync(explanation, 'utf8') : '',
    report: readFileSync(report, 'utf8'),
    usage: readJson<UsageSample>(join(ws, CURRENT_USAGE)) ??
      readJson<ReviewSnapshot>(join(ws, REVIEW_SNAPSHOT))?.usage,
  }
}

function openPrs(root: string, log: (message: string) => void): Set<number> | null {
  const r = spawnSync('gh', ['pr', 'list', '--state', 'open', '--limit', '1000', '--json', 'number', '--jq', '.[].number'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30000,
  })
  if (r.status !== 0) {
    const reason = r.error?.message || r.stderr.trim() || `gh exited with status ${r.status}`
    log(`cleanup skipped: could not list open PRs; no reviews were removed. ${reason}`)
    return null
  }
  return new Set(r.stdout.split('\n').filter(Boolean).map(Number))
}

/** Start of every review: drop closed PR workspaces; explain failures without guessing which PRs closed. */
export function removeClosedPrs(root: string, except?: number, log = console.log): void {
  const local = localPrs(root).all.filter((n) => n !== except)
  if (!local.length) return
  const open = openPrs(root, log)
  if (!open) return
  for (const n of selectPrs(local, { explicit: [], all: false, open, except })) removePr(root, n, log)
}

/** The command, run by cli.ts with its arguments already parsed. */
export function main({ positionals, values }: Args): void {
  const all = values.all === true
  const trim = values.trim === true
  const keepAudit = values['keep-audit'] === true
  const keepExecute = values['keep-execute'] === true
  const keepReview = values['keep-review'] === true
  const dryRun = values['dry-run'] === true
  const notPr = positionals.find((a) => !/^\d+$/.test(a))
  if (notPr !== undefined) usageError(`reviewkit cleanup: not a PR number: ${notPr}`)
  const explicit = positionals.map(Number)
  const root = git(['rev-parse', '--show-toplevel'])

  if (trim) {
    if (!explicit.length) {
      console.error('--trim needs PR numbers')
      process.exit(2)
    }
    for (const n of explicit) trimPr(root, n, console.log, { dryRun, keepAudit, keepExecute, keepReview })
    process.exit(0)
  }

  const local = localPrs(root).all
  let open: Set<number> | null = null
  if (!explicit.length && !all && local.length) {
    open = openPrs(root, console.warn)
    if (!open) process.exit(1)
  }

  if (!dryRun) pruneRevertWorktrees()
  const targets = selectPrs(local, { explicit, all, open })
  for (const n of targets) {
    if (dryRun) console.log(`would remove pr-${n}`)
    else if (!removePr(root, n)) console.log(`pr-${n}: nothing to remove`)
  }
  if (!targets.length) console.log(local.length ? 'nothing to remove: every reviewed PR is still open' : 'nothing to remove')
}
