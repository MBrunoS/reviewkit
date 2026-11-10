#!/usr/bin/env tsx
/**
 * Remove everything the PR review tooling ever created, in every checkout of
 * this repo. Nothing review-related survives it, so a running review in
 * another session breaks: run it when no review is in progress.
 *
 *   reviewkit purge              # remove it all
 *   reviewkit purge --dry-run    # only list what would go
 *
 * What goes:
 * - every revert-check and local-app worktree in the temp dir, whatever its
 *   age, after stopping the app processes listed in each workspace's `app.pids`;
 * - `.review/` in every worktree of the repo: reports, and issue drafts that
 *   were never filed (named in the output);
 * - every `refs/review/*` ref.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Args } from './args'
import { APP_WORKTREE_PREFIX, REVERT_WORKTREE_PREFIX, stopPids, unfiledDrafts } from './cleanup'

/** The command, run by cli.ts with its arguments already parsed. */
export function main({ values }: Args): void {
  const dryRun = values['dry-run'] === true
  const git = (args: string[], cwd?: string) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const root = git(['rev-parse', '--show-toplevel'])

  const isOurs = (name: string) => name.startsWith(REVERT_WORKTREE_PREFIX) || name.startsWith(APP_WORKTREE_PREFIX)
  const worktrees = git(['worktree', 'list', '--porcelain'], root)
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length))

  // ── what exists ─────────────────────────────────────────────────────────────
  const tempWorktrees = worktrees.filter((p) => isOurs(p.slice(p.lastIndexOf('/') + 1)))
  const tempEntries = existsSync(tmpdir()) ? readdirSync(tmpdir()).filter(isOurs).map((n) => join(tmpdir(), n)) : []
  const workspaces = worktrees.map((wt) => join(wt, '.review')).filter(existsSync)
  const appPids = workspaces.flatMap((ws) => readdirSync(ws).map((d) => join(ws, d, 'app.pids')).filter(existsSync))
  const refs = git(['for-each-ref', '--format=%(refname)', 'refs/review/'], root).split('\n').filter(Boolean)

  const unfiled = workspaces.flatMap((ws) =>
    readdirSync(ws)
      .filter((d) => existsSync(join(ws, d, 'issues')))
      .flatMap((d) => {
        const dir = join(ws, d, 'issues')
        const drafts = Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => [f, readFileSync(join(dir, f), 'utf8')]))
        return unfiledDrafts(drafts).map((f) => `${d}/issues/${f}`)
      }),
  )

  const plan: [string, string[]][] = [
    ['local app processes', appPids],
    ['temp worktrees', [...new Set([...tempWorktrees, ...tempEntries])]],
    ['review workspaces', workspaces.map((ws) => `${ws} (${readdirSync(ws).join(', ') || 'empty'})`)],
    ['review refs', refs],
  ]

  const total = plan.reduce((n, [, items]) => n + items.length, 0)
  if (!total) {
    console.log('nothing to purge')
    process.exit(0)
  }
  for (const [what, items] of plan) {
    if (items.length) console.log(`${dryRun ? 'would remove' : 'removing'} ${what}:\n${items.map((i) => `  - ${i}`).join('\n')}`)
  }
  if (unfiled.length) console.log(`unfiled issue drafts that go with them:\n${unfiled.map((f) => `  - ${f}`).join('\n')}`)
  if (dryRun) process.exit(0)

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
  for (const wt of tempWorktrees) attempt(`worktree ${wt}`, () => spawnSync('git', ['worktree', 'remove', '--force', wt], { cwd: root, stdio: 'ignore' }))
  attempt('git worktree prune', () => git(['worktree', 'prune'], root))
  for (const p of tempEntries) attempt(p, () => rmSync(p, { recursive: true, force: true }))
  for (const r of refs) attempt(`ref ${r}`, () => git(['update-ref', '-d', r], root))
  for (const ws of workspaces) attempt(ws, () => rmSync(ws, { recursive: true, force: true }))

  if (failures.length) {
    console.error(`\npurge incomplete; these failed (rerun to retry):\n${failures.map((f) => `  - ${f}`).join('\n')}`)
    process.exit(1)
  }
  console.log('\npurged')
}
