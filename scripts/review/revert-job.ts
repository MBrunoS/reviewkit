/**
 * When a run's revert check starts, and how one check is shared.
 *
 * The coordinator used to decide this from prose: the settings, Ultra's
 * mutation check, a trivial claim the plan hadn't settled, a saved result for
 * the pinned revisions, a job already running. Now `work` and `submit` decide
 * (`revertLaunch`) and return the command to run in the background, and the
 * audit spec carries the same command.
 *
 * The command is safe to run again. `revert-check <run>` takes a lock in the
 * run's workspace. A second invocation waits for the live one and reuses its
 * result, and one that finds a saved result for the pinned base and head reuses
 * it. So the audit joins the coordinator's background check by running the same
 * command in the foreground, with no handle passed between them.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mutationStage } from './settings'
import { kindOf, UNCOMMITTED_REVERT } from './target'
import type { Run } from './state'
import type { StageRow, StageState } from './runs'

export const REVERT_LOCK = 'revert-check.lock'
export const REVERT_LOG = 'revert-check.log'

/** Why a check doesn't run at all for this run, or undefined when it may. */
export function revertOff(run: Pick<Run, 'level' | 'mode' | 'target' | 'config'>, settingOn: boolean): string | undefined {
  if (run.level === 'lite') return 'Lite runs no revert check'
  if (run.mode === 'headless') return 'headless review does not run PR code'
  if (kindOf(run.target) === 'uncommitted') return UNCOMMITTED_REVERT
  if (!(run.config?.stages.revertCheck ?? settingOn)) return 'turned off in your reviewkit settings'
  return undefined
}

export interface Pinned { base: string; head: string }

/** Whether the workspace holds a finished check for these revisions: the revert result, and with mutation a mutation result that didn't fail. */
export function savedResult(ws: string, { base, head }: Pinned, mutation: boolean): boolean {
  const read = (name: string): Record<string, unknown> | undefined => {
    try {
      return JSON.parse(readFileSync(join(ws, name), 'utf8'))
    } catch {
      return undefined
    }
  }
  const matches = (result: Record<string, unknown> | undefined) => result?.base === base && result?.head === head
  if (!matches(read('revert-check.json'))) return false
  if (!mutation) return true
  const result = read('mutation-check.json')
  return matches(result) && result!.failed !== true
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

/** The live check holding the workspace's lock, or undefined. A lock left by a process that died doesn't count. */
export function liveJob(ws: string): { pid: number } | undefined {
  try {
    const { pid } = JSON.parse(readFileSync(join(ws, REVERT_LOCK), 'utf8')) as { pid: number }
    return pidAlive(pid) ? { pid } : undefined
  } catch {
    return undefined
  }
}

/**
 * Take the workspace's lock for this process, or name the live process that
 * holds it. A stale lock, from a process that died, is replaced. The lock is
 * released when this process exits.
 */
export function acquireLock(ws: string, pinned: Pinned): { acquired: true } | { pid: number } {
  const path = join(ws, REVERT_LOCK)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(path, JSON.stringify({ pid: process.pid, ...pinned, startedAt: new Date().toISOString() }) + '\n', { flag: 'wx' })
      process.on('exit', () => {
        if (liveJob(ws)?.pid === process.pid) rmSync(path, { force: true })
      })
      return { acquired: true }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const holder = liveJob(ws)
      if (holder) return holder
      rmSync(path, { force: true })
    }
  }
  throw new Error(`could not take ${path}: another check keeps replacing it`)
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
    saved: pinned !== undefined && existsSync(ws) && savedResult(ws, pinned, mutationStage(run).run),
    running: liveJob(ws) !== undefined,
    command: revertCommand(cli, run.id, ws),
  })
}
