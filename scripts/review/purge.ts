#!/usr/bin/env tsx
/**
 * Remove what the PR review tooling created for this repo, in every checkout
 * of it. A running review in another session breaks: run it when no review
 * is in progress. Other repos' records and files stay.
 *
 *   reviewkit cleanup --purge              # remove it all, but keep finished reviews' history
 *   reviewkit cleanup --purge --history    # also remove this repo's finished runs
 *   reviewkit cleanup --purge --dry-run    # only list what would go
 *
 * What goes:
 * - every revert-check and local-app worktree of this repo in the temp dir,
 *   whatever its age, after stopping the app processes listed in each
 *   workspace's `app.pids`; other repos' worktrees stay, and orphans that no
 *   repo can claim go only once they're over an hour old;
 * - `.review/` in every worktree of the repo: reports, and issue drafts that
 *   were never filed (named in the output);
 * - every `refs/review/*` ref;
 * - this repo's unfinished runs in the state database (history.ts), with their
 *   stages, findings and files. Finished runs keep their stages, usage and
 *   findings, as history, unless `--history` is given: then they go too.
 *   The database itself is shared by every repo, so it stays;
 * - the host log cache (log-cache.ts), every repo's: it holds commands, paths
 *   and ReviewKit's replies copied from the host logs, and deleting it only means the next
 *   measurement parses the logs again. Only the files it wrote go, by their
 *   names, then its folder if that is left empty.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Args } from './args'
import { gitOk, git as runGit } from './proc'
import { repoRoot } from './run-context'
import { openRepoDb } from './db'
import { purgeable, purgeRepo } from './history'
import { logCacheDir, logCacheFiles, removeLogCache } from './log-cache'
import { APP_WORKTREE_PREFIX, olderThan, REVERT_WORKTREE_PREFIX, stopPids, unfiledDrafts, worktreeOwner } from './cleanup'

/** The command, run by cli.ts with its arguments already parsed. */
export function main({ values }: Args): void {
  const dryRun = values['dry-run'] === true
  const history = values.history === true
  const git = (args: string[], cwd?: string) => runGit(args, { cwd })
  const root = repoRoot()

  const isOurs = (name: string) => name.startsWith(REVERT_WORKTREE_PREFIX) || name.startsWith(APP_WORKTREE_PREFIX)
  const worktrees = git(['worktree', 'list', '--porcelain'], root)
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length))

  // ── what exists ─────────────────────────────────────────────────────────────
  const tempWorktrees = worktrees.filter((p) => isOurs(p.slice(p.lastIndexOf('/') + 1)))
  // The temp dir is shared by every repo and every session on the machine, so
  // only take this repo's worktrees, plus orphans no repo can claim that are
  // over an hour old (as pruneRevertWorktrees does). A test run that purges a
  // throwaway repo must not delete the revert-check worktree it is running in.
  const commonDir = realpathSync(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root))
  const tempEntries = (existsSync(tmpdir()) ? readdirSync(tmpdir()).filter(isOurs).map((n) => join(tmpdir(), n)) : []).filter((p) => {
    const owner = worktreeOwner(p)
    return owner === undefined ? olderThan(p, 60 * 60 * 1000) : owner === commonDir
  })
  const workspaces = worktrees.map((wt) => join(wt, '.review')).filter(existsSync)
  // Each review folder (`pr-N/`, `local-…/`), and each run's folder inside a PR's.
  const folders = workspaces.flatMap((ws) =>
    readdirSync(ws).flatMap((d) => {
      const runs = join(ws, d, 'runs')
      return [d, ...(existsSync(runs) ? readdirSync(runs).map((r) => join(d, 'runs', r)) : [])].map((f) => ({ ws, f }))
    }),
  )
  const appPids = folders.map(({ ws, f }) => join(ws, f, 'app.pids')).filter(existsSync)
  const { db, repo } = openRepoDb(root)
  const runs = purgeable(db, repo, history)
  const records = [
    ...(runs.unfinished ? [`${runs.unfinished} unfinished run${runs.unfinished === 1 ? '' : 's'}`] : []),
    ...(runs.finished ? [`${runs.finished} finished run${runs.finished === 1 ? '' : 's'}, with usage and findings`] : []),
  ]
  const refs = git(['for-each-ref', '--format=%(refname)', 'refs/review/'], root).split('\n').filter(Boolean)

  const unfiled = folders
    .filter(({ ws, f }) => existsSync(join(ws, f, 'issues')))
    .flatMap(({ ws, f }) => {
      const dir = join(ws, f, 'issues')
      const drafts = Object.fromEntries(readdirSync(dir).filter((n) => n.endsWith('.md')).map((n) => [n, readFileSync(join(dir, n), 'utf8')]))
      return unfiledDrafts(drafts).map((n) => `${f}/issues/${n}`)
    })

  const plan: [string, string[]][] = [
    ['local app processes', appPids],
    ['temp worktrees', [...new Set([...tempWorktrees, ...tempEntries])]],
    ['review workspaces', workspaces.map((ws) => `${ws} (${readdirSync(ws).join(', ') || 'empty'})`)],
    ['review refs', refs],
    // Only the files the cache wrote: whatever else shares its folder stays.
    ['the host log cache (every repository\'s; the next measurement parses the logs again)', logCacheFiles(logCacheDir())],
    [history ? "this repo's recorded runs" : "this repo's unfinished runs (finished runs stay; --history removes them)", records],
  ]

  const total = plan.reduce((n, [, items]) => n + items.length, 0)
  if (!total) {
    db.close()
    console.log('nothing to purge')
    process.exit(0)
  }
  for (const [what, items] of plan) {
    if (items.length) console.log(`${dryRun ? 'would remove' : 'removing'} ${what}:\n${items.map((i) => `  - ${i}`).join('\n')}`)
  }
  if (unfiled.length) console.log(`unfiled issue drafts that go with them:\n${unfiled.map((f) => `  - ${f}`).join('\n')}`)
  if (dryRun) {
    db.close()
    process.exit(0)
  }

  // ── remove, keeping going on errors so one failure doesn't leave the rest ───
  const failures: string[] = []
  const attempt = (what: string, fn: () => unknown) => {
    try {
      fn()
    } catch (e) {
      failures.push(`${what}: ${e instanceof Error ? e.message.split('\n')[0] : e}`)
    }
  }

  for (const p of appPids) attempt(p, () => stopPids(p, () => {}))
  for (const wt of tempWorktrees) attempt(`worktree ${wt}`, () => gitOk(['worktree', 'remove', '--force', wt], { cwd: root }))
  attempt('git worktree prune', () => git(['worktree', 'prune'], root))
  for (const p of tempEntries) attempt(p, () => rmSync(p, { recursive: true, force: true }))
  for (const r of refs) attempt(`ref ${r}`, () => git(['update-ref', '-d', r], root))
  for (const ws of workspaces) attempt(ws, () => rmSync(ws, { recursive: true, force: true }))
  attempt('host log cache', () => {
    const left = removeLogCache(logCacheDir())
    if (left.length) throw new Error(`could not delete ${left.join(', ')}`)
  })
  attempt('recorded runs', () => purgeRepo(db, repo, history))
  db.close()

  if (failures.length) {
    console.error(`\npurge incomplete; these failed (rerun to retry):\n${failures.map((f) => `  - ${f}`).join('\n')}`)
    process.exit(1)
  }
  console.log('\npurged')
}
