/**
 * When a run's revert check starts, and how one check is shared.
 *
 * The coordinator used to decide this from prose: the settings, a trivial claim the plan hadn't settled, a saved result for
 * the pinned revisions, a job already running. Now `work` and `submit` decide
 * (`revertLaunch`) and return the command to run in the background, and the
 * audit spec carries the same command. In a run ReviewKit drives, no agent
 * starts or joins it: the launcher runs it itself (headless.ts, #185), and
 * records here why there is no result when it didn't (`recordRevertSkip`).
 *
 * The command is safe to run again. `revert-check <run>` takes a lock in the
 * run's workspace. A second invocation waits for the live one and reuses its
 * result, and one that finds a saved result for the pinned base and head reuses
 * it. So the audit joins the coordinator's background check by running the same
 * command in the foreground, with no handle passed between them.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { kindOf, UNCOMMITTED_REVERT } from './target'
import { stagesOf, type Run } from './run-records'
import type { Db } from './db'
import { levelTraits, profileOf } from './profiles'
import { loadSettings } from './settings'
import type { StageRow, StageState } from './runs'
import { HEADLESS_NO_PR_CODE } from './skip-reasons'

export const REVERT_LOCK = 'revert-check.lock'
export const REVERT_LOG = 'revert-check.log'

/** Why a check doesn't run at all for this run, or undefined when it may. */
export function revertOff(run: Pick<Run, 'level' | 'mode' | 'target' | 'config'>, settingOn: boolean): string | undefined {
  const off = profileOf(run).noRevertCheck
  if (off) return off
  if (run.mode === 'headless') return HEADLESS_NO_PR_CODE
  if (kindOf(run.target) === 'uncommitted') return UNCOMMITTED_REVERT
  if (!(run.config?.stages.revertCheck ?? settingOn)) return 'turned off in your reviewkit settings'
  return undefined
}

/**
 * Whether a run would run PR code when driven, so `run start` and `run drive` should ask (#185): the revert
 * check, or execute, which a run has while its execute stage is still to run and its level runs one.
 */
export const runsPrCode = (db: Db, run: Run): boolean =>
  revertOff(run, loadSettings().stages.revertCheck) === undefined ||
  (levelTraits(run.level).perStageSessions && stagesOf(db, run.key).some((row) => row.stage === 'execute' && row.state === 'pending'))

/**
 * The one question the TUI, `run start` and `run drive` ask once per repository
 * before a review ReviewKit runs may run its PR code (#185). Only a yes is recorded.
 */
export const prCodeQuestion = (repo: string): string =>
  `Reviews in ${repo} will install the PR's dependencies, run its tests and, where the project says how, start its app on your machine, outside any sandbox. Allow for this repository?`

/** prCodeQuestion for one line, where the keys come first (the TUI's status bar): the repository is the one on screen. */
export const PR_CODE_SHORT = "Run PR code unsandboxed on this machine? The PR's install, tests and app; asked once per repository."

/** What a no means, said where the question was asked. */
export const PR_CODE_DECLINED = 'Not allowed: the review runs without the revert check and execute, and asks again next time.'

export interface Pinned { base: string; head: string }

/**
 * Whether the workspace holds a finished check for these revisions. A launcher's
 * record of why it ran none (`skipped`) is not one: the next drive tries again.
 */
export function savedResult(ws: string, { base, head }: Pinned): boolean {
  try {
    const result = JSON.parse(readFileSync(join(ws, 'revert-check.json'), 'utf8'))
    return result?.base === base && result?.head === head && result?.skipped !== true
  } catch {
    return false
  }
}

/**
 * The launcher's record of why a driven run has no revert check result (#185):
 * not allowed here, in CI, timed out or failed. It is the workspace's result,
 * so the audit reads why in `revert-check.md`, and the TUI in `revert-check.json`.
 */
export function recordRevertSkip(ws: string, { base, head }: Pinned, reason: string): void {
  writeFileSync(join(ws, 'revert-check.json'), JSON.stringify({ base, head, applicable: false, skipped: true, reason }, null, 2) + '\n')
  writeFileSync(join(ws, 'revert-check.md'), `# Revert check\n\nNot run: ${reason}.\n`)
}

/**
 * Whether a process with this pid is alive on this machine. EPERM means it is,
 * under another user. On Linux a zombie, which exited but wasn't reaped by its
 * parent yet, counts as dead: it will never release its lock.
 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
  try {
    // The state follows the parenthesised command name, which may itself hold spaces or parentheses.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z'
  } catch {
    return true
  }
}

/**
 * The lock is a directory of generations, `revert-check.lock/1`, `2`, and so on,
 * and the newest generation names the owner. Nothing in it is ever deleted or
 * moved while checks may contend: a generation is published with link(2), which
 * fails when it exists, so each generation has exactly one creator, and a process
 * creates generation n+1 only after it found generation n's owner gone. While an
 * owner lives no one can supersede it, so there is never more than one live owner.
 * An owner that exits marks its generation released (`n.released`), so a pid
 * reused later can't make a finished check look like it still runs. The
 * directory goes away with the run's workspace.
 */
interface Owner { generation: number; pid: number; released: boolean; startedAt?: string }

/** The newest generation in the lock directory and its owner, or undefined when none was published. */
function newestOwner(dir: string): Owner | undefined {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return undefined
  }
  const generation = Math.max(0, ...names.filter((name) => /^[1-9]\d*$/.test(name)).map(Number))
  if (generation === 0) return undefined
  let pid = 0
  let startedAt: string | undefined
  try {
    ({ pid, startedAt } = JSON.parse(readFileSync(join(dir, String(generation)), 'utf8')) as { pid: number; startedAt?: string })
  } catch {
    // A generation is published whole, so one that can't be read names no live owner.
  }
  return { generation, pid, released: names.includes(`${generation}.released`), ...(typeof startedAt === 'string' ? { startedAt } : {}) }
}

const live = (owner: Owner | undefined): boolean => owner !== undefined && !owner.released && pidAlive(owner.pid)

/** The live check holding the workspace's lock, or undefined. A lock left by a process that died or released it doesn't count. */
export function liveJob(ws: string): { pid: number; startedAt?: string } | undefined {
  const owner = newestOwner(join(ws, REVERT_LOCK))
  return owner && live(owner) ? { pid: owner.pid, ...(owner.startedAt ? { startedAt: owner.startedAt } : {}) } : undefined
}

/**
 * Take the workspace's lock for this process, or name the live process that
 * holds it. The generation is written in full to a private file first, so no one
 * reads a half-written owner. The lock is released when this process exits.
 */
export function acquireLock(ws: string, pinned: Pinned): { acquired: true } | { pid: number } {
  const dir = join(ws, REVERT_LOCK)
  mkdirSync(dir, { recursive: true })
  const draft = join(dir, `.draft-${randomUUID()}`)
  writeFileSync(draft, JSON.stringify({ pid: process.pid, ...pinned, startedAt: new Date().toISOString() }) + '\n')
  try {
    for (;;) {
      const owner = newestOwner(dir)
      if (owner && live(owner)) return { pid: owner.pid }
      const generation = (owner?.generation ?? 0) + 1
      try {
        linkSync(draft, join(dir, String(generation)))
      } catch (error) {
        // Another process published this generation first: look again at who owns it.
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
        throw error
      }
      process.on('exit', () => writeFileSync(join(dir, `${generation}.released`), ''))
      return { acquired: true }
    }
  } finally {
    rmSync(draft, { force: true })
  }
}

/** Block until `pid` exits. The check is synchronous, so it sleeps without an event loop. */
export function waitForExit(pid: number, pollMs = 1000): void {
  const pause = new Int32Array(new SharedArrayBuffer(4))
  while (pidAlive(pid)) Atomics.wait(pause, 0, 0, pollMs)
}

export type RevertLaunch = { start: true; command: string } | { start: false; reason: string }

export interface LaunchInput {
  run: Pick<Run, 'level' | 'mode' | 'target' | 'config' | 'state'>
  stages: StageRow[]
  /** The user's current revert check setting, for runs started before it was pinned. */
  settingOn: boolean
  trivialCandidate: boolean
  /** A finished check for the pinned revisions is in the workspace. */
  saved: boolean
  /** A live check holds the workspace's lock. */
  running: boolean
  command: string
}

/**
 * Whether the coordinator should start the revert check in the background now,
 * and the command, or why not. Pure.
 *
 * It starts once the run is active and its audit is still to come, so the
 * install and test passes overlap plan and explain. It waits while a trivial
 * claim is unsettled: a plan that confirms it skips the audit.
 */
export function revertLaunch({ run, stages, settingOn, trivialCandidate, saved, running, command }: LaunchInput): RevertLaunch {
  const off = revertOff(run, settingOn)
  if (off) return { start: false, reason: off }
  if (run.state !== 'active') return { start: false, reason: `the run is ${run.state}` }
  const state = (stage: string): StageState | undefined => stages.find((s) => s.stage === stage)?.state
  const audit = state('audit')
  if (audit !== 'pending' && audit !== 'failed') return { start: false, reason: audit === undefined ? 'the run has no audit' : `the audit is ${audit}` }
  if (trivialCandidate && state('plan') !== 'done') return { start: false, reason: 'the plan decides the trivial claim first' }
  if (saved) return { start: false, reason: 'a saved result matches the pinned base and head' }
  if (running) return { start: false, reason: 'a revert check is already running' }
  return { start: true, command }
}

/** The command that runs, or joins, the run's revert check, with its output in the workspace's log. */
export function revertCommand(cli: string, runId: string, ws: string): string {
  return `${JSON.stringify(cli)} revert-check ${runId} > ${JSON.stringify(join(ws, REVERT_LOG))} 2>&1`
}

/** `revertLaunch` for a run, reading its workspace. */
export function revertLaunchFor(
  run: Run,
  stages: StageRow[],
  ctx: { settingOn: boolean; trivialCandidate: boolean; meta: Partial<Pinned> },
  cli: string,
): RevertLaunch {
  const ws = join(run.root, run.workspace)
  const pinned = ctx.meta.base && ctx.meta.head ? { base: ctx.meta.base, head: ctx.meta.head } : undefined
  return revertLaunch({
    run, stages, settingOn: ctx.settingOn, trivialCandidate: ctx.trivialCandidate,
    saved: pinned !== undefined && existsSync(ws) && savedResult(ws, pinned),
    running: liveJob(ws) !== undefined,
    command: revertCommand(cli, run.id, ws),
  })
}
