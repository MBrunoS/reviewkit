#!/usr/bin/env tsx
/**
 * Clean up review workspaces. Interactive and headless starts remove closed
 * PRs' folders, refs, local apps and unfinished runs in this checkout, and
 * prune stale revert-check worktrees. Finished runs stay in the database
 * unless retention expires them or you explicitly remove their history.
 *
 * A plain cleanup, and every start, first settles the runs that would stay
 * active for good (settle.ts, #153): a delivered review that needs nobody is
 * finished, one that does is marked waiting for you, and one left waiting or
 * idle past `retention.unfinishedDays` (or whose PR closed or moved on) is
 * finished with what it left undone, or abandoned as stale.
 *
 *   reviewkit cleanup                 # settle stuck runs; closed PRs, and uncommitted snapshots no active run uses
 *   reviewkit cleanup 3355 3368        # these PRs, open or closed
 *   reviewkit cleanup 3355 --history   # include this PR's finished runs
 *   reviewkit cleanup commit-0123456789ab   # a commit, range or uncommitted review
 *   reviewkit cleanup --all            # every review workspace here
 *   reviewkit cleanup --retention      # apply the personal history limits
 *   reviewkit cleanup --trim 3355-2    # keep report copies and unfiled drafts
 *   add --dry-run to preview any of these operations
 *
 * --trim also accepts --keep-review (plan and explanation), --keep-audit and
 * --keep-execute. Use reviewkit cleanup --purge to clean up across all linked worktrees.
 *
 * A PR folder whose `.state-db` marker names another state database is kept
 * unless its number is given: this database can't see that one's runs.
 *
 * Targets are numbered as the state database keys their runs: a PR by its
 * number, a commit, range or uncommitted review by a negative number
 * (db.ts `targetNumber`). Those never close, so only `--all`, retention or
 * naming their key removes them.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import { usageError, type Args } from './args'
import { gh, gitOk, git as runGit, ProcError } from './proc'
import { workspaceOwner } from './repo'
import { repoRoot } from './run-context'
import { parseRunId } from './runs'
import { loadSettings, unfinishedDays, type Retention } from './settings'
import { describeSettled, sweepRuns, type Settled } from './settle'
import { openRepoDb, targetKeyOf, targetNumber, transaction, type Db } from './db'
import { getRun, runsOf } from './run-records'
import { claimPrCleanup, releasePrCleanup } from './run-lifecycle'
import { deleteFinishedRun, deletePrs, recordedPrs, retentionCandidates } from './history'
import { isTargetKey, prKey, prOf } from './target'
import { ancestorsOf, processGroupOf } from './process-group'
import { sweepApp } from './app-sweep'

export const REVERT_WORKTREE_PREFIX = 'reviewkit-revert-'
/** Where execute and the hand-off check the head out to run it: `<tmp>/<prefix><N>`, N the PR number or target key. */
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
  // Only PRs close. A commit, range or uncommitted review (negative) stays until removed by name.
  return local.filter((n) => n > 0 && !opts.open!.has(n) && n !== opts.except)
}

const git = (args: string[], root?: string) => runGit(args, { cwd: root })

/** Whether `p` was last modified over `ms` ago; true if it can't be read (already gone). */
export function olderThan(p: string, ms: number): boolean {
  try {
    return Date.now() - statSync(p).mtimeMs > ms
  } catch {
    return true
  }
}

/**
 * The git common dir (real path) of the repo a linked worktree directory
 * belongs to, read from its `.git` file (`gitdir: <common>/worktrees/<name>`).
 * Undefined when that can't be told, or the repo no longer exists.
 */
export function worktreeOwner(p: string): string | undefined {
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(p, '.git'), 'utf8'))
    if (!m) return undefined
    const gitdir = resolve(p, m[1].trim())
    if (basename(dirname(gitdir)) !== 'worktrees') return undefined
    return realpathSync(dirname(dirname(gitdir)))
  } catch {
    return undefined
  }
}

/**
 * Revert-check worktrees left in the temp dir: unregister them, then delete
 * the directories. Only ones older than an hour: a live run takes minutes, and
 * another session may be running a review right now.
 */
export function pruneRevertWorktrees(log = console.log, minAgeMs = 60 * 60 * 1000): number {
  const ours = (name: string) => name.startsWith(REVERT_WORKTREE_PREFIX)
  let removed = 0
  const stale = (p: string) => olderThan(p, minAgeMs) // true also when registered but already gone
  const listed = git(['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length))
    .filter((p) => ours(p.slice(p.lastIndexOf('/') + 1)) && stale(p))
  for (const p of listed) {
    // Git refuses to remove a worktree whose .git file is gone (its checkout
    // was deleted and something wrote a file back): delete the folder, and
    // the prune below drops the registration.
    if (existsSync(join(p, '.git'))) git(['worktree', 'remove', '--force', p])
    else rmSync(p, { recursive: true, force: true })
    removed++
  }
  git(['worktree', 'prune'])
  let commonDir: string | undefined
  for (const name of existsSync(tmpdir()) ? readdirSync(tmpdir()) : []) {
    if (!ours(name) || !stale(join(tmpdir(), name))) continue
    const path = join(tmpdir(), name)
    const owner = worktreeOwner(path)
    if (owner !== undefined && owner !== (commonDir ??= realpathSync(git(['rev-parse', '--path-format=absolute', '--git-common-dir'])))) continue
    rmSync(path, { recursive: true, force: true })
    if (!listed.some((p) => p.endsWith(name))) removed++
  }
  if (removed) log(`pruned ${removed} leftover review worktree(s)`)
  return removed
}

function localPrs(root: string, history = false): { refs: number[]; all: number[] } {
  const reviewDir = join(root, '.review')
  const { db, repo } = openRepoDb(root)
  try {
    const numbered = (keys: string[]) => keys.filter(isTargetKey).map((key) => targetNumber(db, repo, key, true)!)
    const workspaces = numbered(existsSync(reviewDir) ? readdirSync(reviewDir) : [])
    const refs = numbered(git(['for-each-ref', '--format=%(refname)', 'refs/review/'], root)
      .split('\n').map((r) => r.slice('refs/review/'.length)))
    const recorded = recordedPrs(db, repo, root, history)
    return { refs, all: [...new Set([...workspaces, ...refs, ...recorded])].sort((a, b) => a - b) }
  } finally {
    db.close()
  }
}

/** The folder and ref name of a target by its number: `pr-<N>`, or a commit, range or uncommitted key. */
function nameOf(root: string, n: number, opened?: { db: Db; repo: number }): string {
  if (n > 0) return prKey(n)
  const { db, repo } = opened ?? openRepoDb(root)
  try {
    const key = targetKeyOf(db, repo, n)
    if (!key) throw new Error(`no review target numbered ${n} in this repository`)
    return key
  } finally {
    if (!opened) db.close()
  }
}

/** A target's run folders in this checkout, plus its folder itself for files from before runs had folders. */
function runFolders(root: string, name: string): string[] {
  const pr = join(root, '.review', name)
  const runs = join(pr, 'runs')
  return [pr, ...(existsSync(runs) ? readdirSync(runs).map((d) => join(runs, d)) : [])]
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
const deleteRef = (root: string, name: string) => git(['update-ref', '-d', `refs/review/${name}`], root)

/**
 * Stop each process listed in an `app.pids` file, with its children, then delete the file.
 * The file sits in a workspace that PR code can write (#185), so a pid that would reach
 * every process the user owns (0, 1, -1), ReviewKit itself (its own pid or process group)
 * or what started it (the shell, the TUI or an agent: its ancestors) is never signalled.
 * Another process of the user's that a forged file names still is.
 */
export function stopPids(file: string, log = console.log): void {
  if (!existsSync(file)) return
  const own = new Set([process.pid, processGroupOf(process.pid), ...ancestorsOf(process.pid)])
  const listed = readFileSync(file, 'utf8').split('\n').map((text) => text.trim()).filter((text) => /^-?\d+$/.test(text)).map(Number)
  const pids = listed.filter((pid) => {
    if (pid > 1 && !own.has(pid)) return true
    log(`ignored app process ${pid}: ${pid > 1 ? 'it is ReviewKit itself or started it' : 'not a single process'}`)
    return false
  })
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
 * Remove the app worktree a run folder's `app-preparation.json` names, after stopping what runs in it
 * (a driven review's execute session may have left daemons there, #185).
 */
function removePreparedApp(root: string, folder: string): void {
  const marker = join(folder, 'app-preparation.json')
  if (!existsSync(marker)) return
  try {
    const prepared = JSON.parse(readFileSync(marker, 'utf8'))
    const expected = join(tmpdir(), `${APP_WORKTREE_PREFIX}${prepared.run}`)
    // The record must name the run whose folder holds it: a copied or forged record never reaches another run's worktree.
    if (typeof prepared.run !== 'string' || String(parseRunId(prepared.run)?.seq) !== basename(folder) || prepared.path !== expected ||
        worktreeOwner(expected) !== git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root)) return
    sweepApp(expected)
    gitOk(['worktree', 'remove', '--force', expected], { cwd: root })
    // Keep an unregistered directory if git refused: it may contain work we don't own.
  } catch { /* A malformed preparation record never authorizes deleting a directory. */ }
}

/**
 * The local app that execute or the hand-off started for a target (`pr-<N>` or
 * another key): stop its processes (`app.pids` in the workspace) and remove its temp worktrees.
 * `activeRuns` names other runs still in progress: their folders, prepared worktrees and the
 * target's shared app worktree stay, since one of them may be using it.
 */
export function stopApp(root: string, name: string, log = console.log, activeRuns: string[] = []): void {
  const protectedSeqs = new Set(activeRuns.flatMap((id) => { const seq = parseRunId(id)?.seq; return seq === undefined ? [] : [String(seq)] }))
  for (const folder of runFolders(root, name).filter((folder) => !protectedSeqs.has(basename(folder)))) {
    stopPids(join(folder, 'app.pids'), log)
    removePreparedApp(root, folder)
  }
  const wt = join(tmpdir(), `${APP_WORKTREE_PREFIX}${prOf(name) ?? name}`)
  if (activeRuns.length || !existsSync(wt)) return
  const owner = worktreeOwner(wt)
  if (owner !== undefined && owner !== git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root)) return
  gitOk(['worktree', 'remove', '--force', wt], { cwd: root })
  rmSync(wt, { recursive: true, force: true })
}

/**
 * Remove a PR's workspace, ref and unfinished runs. Names any unfiled drafts that went with it, so there's a trace.
 * A workspace that another state database owns is kept, with its ref, unless `foreign` is set:
 * this database can't see that one's runs, so it can't tell whether they're still in use.
 */
export function removePr(root: string, n: number, log = console.log, { history = false, protectActive = false, foreign = false } = {}): boolean {
  const name = nameOf(root, n)
  const ws = join(root, '.review', name)
  const owner = workspaceOwner(ws)
  if (owner.owner === 'foreign' && !foreign) {
    log(`${name}: kept, its runs are recorded in another state database (${owner.path}); \`reviewkit cleanup ${prOf(name) ?? name}\` removes it anyway`)
    return false
  }
  const { db, repo } = openRepoDb(root)
  let unfiled: string[]
  try {
    if (!claimPrCleanup(db, repo, n, protectActive)) {
      if (!protectActive) log(`${name}: cleanup deferred while workspace setup or another cleanup is in progress`)
      return false
    }
    try {
      const local = localPrs(root, history)
      if (!local.all.includes(n)) {
        if (!protectActive) log(`${name}: nothing to remove`)
        return false
      }
      unfiled = runFolders(root, name).flatMap((folder) => unfiledDrafts(draftsIn(folder)))
      if (local.refs.includes(n)) deleteRef(root, name)
      stopApp(root, name, log)
      rmSync(ws, { recursive: true, force: true })
      deletePrs(db, repo, root, [n], history)
    } finally {
      releasePrCleanup(db, repo, n)
    }
  } finally {
    db.close()
  }
  log(`removed ${name}${unfiled.length ? ` (with unfiled draft(s): ${unfiled.join(', ')})` : ''}`)
  return true
}

/**
 * End of a run: keep the report and unfiled drafts, delete the rest (diffs,
 * plan, explain, nearby, audit, execute, signals, revert-check
 * output, probes), and stop the PR's local app. Everything deleted was input
 * to the report; a rerun rebuilds it. `keepReview` also keeps plan.md and
 * explain.md: a `--since-last` run reads them, with the report, as its baseline.
 * The PR's ref goes too, unless another active run of the PR still needs it.
 */
export function trimRun(
  root: string,
  id: string,
  log = console.log,
  opts: { dryRun?: boolean; keepAudit?: boolean; keepExecute?: boolean; keepReview?: boolean } = {},
): void {
  const { db, repo } = openRepoDb(root)
  const run = getRun(db, repo, id)
  if (!run) throw new Error(`no run ${id} in this repository`)
  const ws = join(run.root, run.workspace)
  const results = ['report.md', ...(opts.keepAudit ? ['audit.md'] : []), ...(opts.keepExecute ? ['execute.md'] : [])]
  const kept = [...results, 'review.json', 'checklist.md', ...(opts.keepReview ? ['plan.md', 'explain.md'] : [])]
  if (opts.dryRun) {
    log(`would trim run ${id} to ${kept.join(' / ')} + unfiled issue drafts`)
    return
  }
  if (!results.some((file) => existsSync(join(ws, file)))) {
    throw new Error(`refusing to trim run ${id}: no ${results.join(' or ')} at ${ws}`)
  }
  const activeOthers = runsOf(db, repo, run.pr).filter((r) => r.id !== id && r.state === 'active').map((r) => r.id)
  const othersActive = activeOthers.length > 0
  stopApp(run.root, run.target, log, activeOthers)
  if (!othersActive && localPrs(run.root).refs.includes(run.pr)) deleteRef(run.root, run.target)
  const unfiled = new Set(unfiledDrafts(draftsIn(ws)))
  for (const entry of existsSync(ws) ? readdirSync(ws) : []) {
    if (kept.includes(entry)) continue
    if (entry === 'issues' && unfiled.size) {
      for (const f of readdirSync(join(ws, 'issues'))) {
        if (!unfiled.has(f)) rmSync(join(ws, 'issues', f), { recursive: true, force: true })
      }
      continue
    }
    rmSync(join(ws, entry), { recursive: true, force: true })
  }
  log(`trimmed run ${id} to ${kept.filter((file) => existsSync(join(ws, file))).join(' + ')}${existsSync(join(ws, 'issues')) ? ' + unfiled issue drafts' : ''}`)
}

/** The open PRs and their heads ('' where gh gave none), or null when they couldn't be listed. */
function openPrs(root: string, log: (message: string) => void, env = process.env): Map<number, string> | null {
  let listed: string
  try {
    listed = gh(['pr', 'list', '--state', 'open', '--limit', '1000', '--json', 'number,headRefOid', '--jq', '.[] | "\\(.number) \\(.headRefOid)"'], {
      cwd: root, stderr: 'pipe', timeout: 30000, env,
    })
  } catch (error) {
    const reason = error instanceof ProcError ? error.reason : String(error)
    log(`cleanup skipped: could not list open PRs; no reviews were removed. ${reason}`)
    return null
  }
  // A PR gh gives no head for prints "null": its head is unknown, the list still whole.
  const rows = listed.split('\n').map((line) => line.trim().split(/\s+/)).filter((row) => row[0])
    .map(([n, head, ...rest]): [string, string | undefined, string[]] => [n, head === 'null' ? undefined : head, rest])
  if (rows.length >= 1000 || rows.some(([n, head, rest]) => !/^[1-9]\d*$/.test(n) || rest.length || (head !== undefined && !/^[0-9a-f]{40,64}$/.test(head)))) {
    log('cleanup skipped: could not get a complete list of open PRs')
    return null
  }
  return new Map(rows.map(([n, head]) => [Number(n), head ?? '']))
}

/**
 * Settle this repository's runs that would otherwise stay active for good
 * (settle.ts `sweepRuns`), printing one line for each. `open` comes from
 * openPrs; without it, only age counts.
 */
export function settleRuns(root: string, { open, dryRun = false, log = console.log, days }: { open?: ReadonlyMap<number, string>; dryRun?: boolean; log?: (message: string) => void; days?: number } = {}): Settled[] {
  const { db, repo } = openRepoDb(root)
  try {
    const settled = sweepRuns(db, repo, {
      open, dryRun, days: days ?? unfinishedDays(loadSettings()),
      onError: (run, error) => log(`could not settle run ${run.id}: ${error.message.split('\n')[0]}`),
    })
    for (const item of settled) log(describeSettled(item, dryRun))
    return settled
  } catch (error) {
    // Settling is housekeeping: a failure is reported, and never stops the start or the cleanup.
    log(`could not settle unfinished runs: ${(error as Error).message}`)
    return []
  } finally { db.close() }
}

function applyRetention(root: string, open: ReadonlySet<number> | ReadonlyMap<number, string>, policy: Retention, dryRun: boolean, log: (message: string) => void, except?: number): number {
  const { db, repo } = openRepoDb(root)
  try {
    const select = () => retentionCandidates(db, repo, new Set(open.keys()), policy, except)
    // Select and delete together so a concurrent start cannot adopt a run
    // between those steps. The run folder is disposable once its row is gone.
    const candidates = dryRun ? select() : transaction(db, () => {
      const runs = select()
      for (const run of runs) deleteFinishedRun(db, run)
      return runs
    })
    for (const run of candidates) {
      if (!dryRun) {
        const workspace = join(run.root, run.workspace)
        stopPids(join(workspace, 'app.pids'), log)
        removePreparedApp(root, workspace)
        rmSync(workspace, { recursive: true, force: true })
      }
      log(`${dryRun ? 'would prune' : 'pruned'} run ${run.id}`)
    }
    return candidates.length
  } finally { db.close() }
}

const hasRetention = ({ days, perPr }: Retention) => days !== undefined || perPr !== undefined

/**
 * Start of a review: settle the runs that would stay active for good, clean
 * closed PR workspaces and apply the configured history limits. Returns
 * whether it got that far: false when the open PRs couldn't be listed.
 */
export function removeClosedPrs(root: string, except?: number, log = console.log, policy: Retention = {}, env = process.env, sinceLast = false, days?: number): boolean {
  // Only PRs close: a commit, range or uncommitted review needs no GitHub lookup.
  const local = localPrs(root).all.filter((n) => n > 0 && n !== except)
  if (!local.length && !hasRetention(policy) && !hasActiveRuns(root, true)) {
    // Nothing GitHub needs to answer for: only age settles the runs of commits, ranges and uncommitted work.
    if (hasActiveRuns(root)) settleRuns(root, { log, days })
    return true
  }
  const open = openPrs(root, log, env)
  if (!open) return false
  // First, so a delivered review of a closed PR is finished, and kept as history, before its workspace goes.
  if (hasActiveRuns(root)) settleRuns(root, { open, log, days })
  for (const n of selectPrs(local, { explicit: [], all: false, open: new Set(open.keys()), except })) removePr(root, n, log, { protectActive: true })
  if (hasRetention(policy)) applyRetention(root, open, policy, false, log, sinceLast ? except : undefined)
  return true
}

/** Whether PR or target `n` has an active run in this repository. */
function hasActiveRun(root: string, n: number): boolean {
  const { db, repo } = openRepoDb(root)
  try {
    return db.prepare("SELECT 1 FROM runs WHERE repo = ? AND pr = ? AND state = 'active' LIMIT 1").get(repo, n) !== undefined
  } finally { db.close() }
}

/** Whether this repository has an active run, in any checkout, or with `prs` an active run of a PR: what settling looks at. */
function hasActiveRuns(root: string, prs = false): boolean {
  const { db, repo } = openRepoDb(root)
  try {
    return db.prepare(`SELECT 1 FROM runs WHERE repo = ? AND state = 'active'${prs ? ' AND pr > 0' : ''} LIMIT 1`).get(repo) !== undefined
  } finally { db.close() }
}

/** How often a review's start looks for closed PRs: listing them costs a GitHub call, and nothing is lost by waiting. */
export const HOUSEKEEPING_INTERVAL_MS = 6 * 60 * 60 * 1000
const housekeepingStamp = (root: string) => join(root, '.review', '.housekeeping')

/** Whether `run start` should look for closed PRs: never since the last listing that worked, or longer ago than the interval. */
export function housekeepingDue(root: string, now = Date.now(), interval = HOUSEKEEPING_INTERVAL_MS): boolean {
  try {
    // mtimeMs carries a fraction of a millisecond that Date.now() drops, so a stamp written this
    // millisecond would read as up to 1ms in the future; compare in whole milliseconds.
    return now - Math.floor(statSync(housekeepingStamp(root)).mtimeMs) >= interval
  } catch {
    return true
  }
}

/** Record a completed look for closed PRs, so the next starts within the interval skip it. */
export function markHousekeeping(root: string): void {
  mkdirSync(join(root, '.review'), { recursive: true })
  writeFileSync(housekeepingStamp(root), new Date().toISOString() + '\n')
}

/** The command, run by cli.ts with its arguments already parsed. */
export async function main({ positionals, values }: Args): Promise<void> {
  if (values.purge === true) {
    const other = ['all', 'retention', 'trim', 'keep-audit', 'keep-execute', 'keep-review'].find((name) => values[name] === true)
    if (positionals.length || other) usageError(`reviewkit cleanup --purge takes only --history and --dry-run${other ? `, not --${other}` : ''}`)
    return (await import('./purge')).main({ positionals, values })
  }
  const all = values.all === true
  const history = values.history === true
  const trim = values.trim === true
  const retention = values.retention === true
  const keepAudit = values['keep-audit'] === true
  const keepExecute = values['keep-execute'] === true
  const keepReview = values['keep-review'] === true
  const dryRun = values['dry-run'] === true
  const root = repoRoot()

  if (retention) {
    if (trim || all || history || positionals.length || keepAudit || keepExecute || keepReview) {
      usageError('usage: reviewkit cleanup --retention [--dry-run]')
    }
    const policy = loadSettings().retention
    if (!hasRetention(policy)) {
      console.log('nothing to prune: no retention limits configured')
      return
    }
    const open = openPrs(root, console.warn)
    if (!open) {
      process.exitCode = 1
      return
    }
    if (!applyRetention(root, open, policy, dryRun, console.log)) console.log('nothing to prune')
    return
  }
  if (history && (trim || all || !positionals.length)) usageError('reviewkit cleanup: --history needs explicit PR numbers or target keys')
  if (trim) {
    const notRun = positionals.find((a) => !parseRunId(a))
    if (!positionals.length || notRun !== undefined) usageError(`reviewkit cleanup --trim needs run ids, like 42-1${notRun ? `; not a run id: ${notRun}` : ''}`)
    for (const id of positionals) trimRun(root, id, console.log, { dryRun, keepAudit, keepExecute, keepReview })
    process.exit(0)
  }
  if (keepAudit || keepExecute || keepReview) usageError('reviewkit cleanup: --keep-* only go with --trim')
  const notPr = positionals.find((a) => !/^\d+$/.test(a) && !isTargetKey(a))
  if (notPr !== undefined) usageError(`reviewkit cleanup: not a PR number or target key: ${notPr}`)
  const explicit = numberTargets(root, positionals)

  const local = localPrs(root, history).all
  let open: Map<number, string> | null = null
  const plain = !explicit.length && !all
  if (plain && (local.some((n) => n > 0) || hasActiveRuns(root, true))) {
    open = openPrs(root, console.warn)
    if (!open) process.exit(1)
  }

  // A plain cleanup settles stuck runs first (#153): a delivered review of a closed PR is then kept as history.
  if (plain) settleRuns(root, { open: open ?? undefined, dryRun })
  if (!dryRun) pruneRevertWorktrees()
  // Snapshots of uncommitted work are throwaway: a plain cleanup removes those no active run uses.
  const snapshots = explicit.length || all ? [] : local.filter((n) => n < 0 && nameOf(root, n).startsWith('uncommitted-'))
  const targets = [...selectPrs(local, { explicit, all, open: open && new Set(open.keys()) }), ...snapshots]
  for (const n of targets) {
    const name = nameOf(root, n)
    const kept = !explicit.includes(n) && workspaceOwner(join(root, '.review', name)).owner === 'foreign'
    if (dryRun) console.log(!local.includes(n) ? `${name}: nothing to remove` : kept ? `would keep ${name}: its runs are recorded in another state database` : `would remove ${name}${history ? ' including finished reviews' : ''}${snapshots.includes(n) ? ' unless a run of it is active' : ''}`)
    else {
      // A closed PR's run the sweep left in its grace period may still be in use: keep it, and a later cleanup settles it.
      const closedPr = plain && n > 0
      if (closedPr && hasActiveRun(root, n)) console.log(`${name}: kept, a run of it is still active (it is settled once nothing has happened to it for an hour)`)
      else removePr(root, n, console.log, { history, foreign: explicit.includes(n), protectActive: snapshots.includes(n) || closedPr })
    }
  }
  if (!targets.length) console.log(local.length ? 'nothing to remove: every reviewed PR is still open' : 'nothing to remove')
}


/** PR numbers and target keys as the numbers their runs are keyed by. */
function numberTargets(root: string, names: string[]): number[] {
  if (names.every((name) => /^\d+$/.test(name))) return names.map(Number)
  const { db, repo } = openRepoDb(root)
  try {
    return names.map((name) => (/^\d+$/.test(name) ? Number(name) : targetNumber(db, repo, name, true)!))
  } finally {
    db.close()
  }
}
