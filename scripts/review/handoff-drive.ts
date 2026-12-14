/**
 * Get the app ready for a person to try a delivered review by hand (the TUI's
 * H, `reviewkit run handoff <run>`). #185 made a driven run's hand-off a
 * record the launcher writes after the report: nothing prepared anything.
 * This is the part that did, brought back as its own action, so the person
 * asks for it when they want to test:
 *
 *  - the launcher makes and installs the app worktree, as before execute
 *    (`prepareForExecute`: only where PR code is allowed, never in CI);
 *  - one agent session, as unguarded as execute's, starts the app on free
 *    ports with a throwaway database, creates test logins, seeds each check's
 *    starting state and appends "Prepared environment" to checklist.md;
 *  - unlike execute's, its app is not stopped when the session ends. It stays
 *    until the person stops it (`run handoff <run> --stop`, H again in the
 *    TUI) or `cleanup` removes the run, which stop what is still running in
 *    the worktree (`stopHandoffApp`).
 *
 * It is no stage and changes no stage: the run stays as it was, its hand-off
 * recorded as before, and report.md is not rendered again.
 */
import { join, resolve } from 'node:path'
import { usageError, type Args } from './args'
import { prepareApp } from './app-prepare'
import { AGENT_LOG, askPrCode, launchAgent, launcherSignals, prCodeRefusal, prepareForExecute, unattendedProblem } from './headless'
import { dropEnvironment, environmentOf, handoffRefusal, handoffStateOf, readHandoff, saveHandoff, stopHandoffApp } from './handoff-state'
import { openRepoDb, type Db } from './db'
import { dbPath } from './repo'
import { Refused } from './run-lifecycle'
import { repoRoot } from './run-context'
import { getRun, type Run } from './run-records'
import { parseRunId } from './runs'
import { RUN_COMMANDS } from './cli'
import type { Host } from './settings'
import { onPath } from './proc'

/** What a preparation gave back. */
export interface HandoffResult { run: string; status: 'ready'; environment: string }

/**
 * Prepare run `id`'s app for manual testing (see the file's comment). Throws
 * `Refused` with `handoffRefusal`'s reason, or when the app worktree could not
 * be made; throws an Error when the session did not leave a prepared
 * environment (and then stops what it started). `launch` and `prepare`
 * replace the agent session and the worktree's preparation in tests.
 */
export async function handoffRun(db: Db, repo: number, database: string, id: string, host: Host, signal: AbortSignal, { launch, prepare }: {
  launch?: (run: Run, stop: AbortSignal) => Promise<string | undefined>
  prepare?: typeof prepareApp
} = {}): Promise<HandoffResult> {
  const run = getRun(db, repo, id)
  if (!run) throw new Refused(`no run ${id} in this repository`)
  const refused = handoffRefusal(db, run)
  if (refused) throw new Refused(refused)
  // Before anything is stopped or replaced: where PR code may not run, an app that is up stays up.
  const barred = prCodeRefusal(run)
  if (barred) throw new Refused(`the app was not prepared: ${barred}`)
  const ws = join(run.root, run.workspace)
  // Prepared again: what the last preparation started goes first.
  stopHandoffApp(run)
  dropEnvironment(run)
  const startedAt = new Date().toISOString()
  saveHandoff(run, { state: 'preparing', pid: process.pid, startedAt })
  const fail = (reason: string): never => {
    stopHandoffApp(run)
    saveHandoff(run, { state: 'failed', pid: process.pid, startedAt, endedAt: new Date().toISOString(), reason })
    throw new Error(reason)
  }
  try {
    const skipped = await prepareForExecute(run, { signal, ...(prepare ? { prepare } : {}) })
    if (skipped) return fail(`the app was not prepared: ${skipped}`)
    const failure = await (launch ? launch(run, signal) : launchAgent(db, run, host, database, signal, undefined, join(ws, AGENT_LOG), { handoff: true }))
    if (signal.aborted) return fail('stopped before the environment was ready')
    const environment = environmentOf(run)
    if (!environment) return fail(failure ? `the session stopped before the environment was ready: ${failure}` : 'the session ended without writing a Prepared environment section to checklist.md')
    saveHandoff(run, { state: 'ready', pid: process.pid, startedAt, endedAt: new Date().toISOString(), ...(failure ? { reason: failure } : {}) })
    return { run: id, status: 'ready', environment }
  } catch (error) {
    // `fail` has recorded its own; anything else (a launch that threw) is recorded and cleaned up here.
    if (readHandoff(run)?.state === 'preparing') {
      stopHandoffApp(run)
      saveHandoff(run, { state: 'failed', pid: process.pid, startedAt, endedAt: new Date().toISOString(), reason: (error as Error).message })
    }
    throw error
  }
}

/** `reviewkit run handoff <run> [--stop]`: prepare the app for the reviewer to test by hand and leave it running, or stop it. */
export async function handoff({ positionals, values }: Args): Promise<void> {
  const [id] = positionals
  const { host: asked } = values
  if (positionals.length !== 1 || !parseRunId(id) || (asked !== undefined && asked !== 'claude' && asked !== 'codex')) {
    usageError(`usage: reviewkit ${RUN_COMMANDS.handoff.usage}`)
  }
  const root = repoRoot()
  const database = resolve(dbPath())
  const { db, repo } = openRepoDb(root)
  try {
    if (values.stop === true) {
      const run = getRun(db, repo, id)
      if (!run) throw new Error(`reviewkit run handoff refused: no run ${id} in this repository`)
      // A preparation that is going would start the app again when its session ends: wait for it, or cancel the launcher.
      if (handoffStateOf(run) === 'preparing') throw new Error(`reviewkit run handoff refused: the app for run ${id} is still being prepared; wait for it, or stop its launcher first`)
      const stopped = stopHandoffApp(run)
      console.log(stopped.length ? `run ${id}: stopped the app (${stopped.length} process${stopped.length === 1 ? '' : 'es'}); anything it started outside its worktree is yours to stop` : `run ${id}: no app was running`)
      return
    }
    const recorded = getRun(db, repo, id)?.config
    const host: Host = asked as Host | undefined ?? recorded?.driver ?? recorded?.host ?? (onPath('claude') ? 'claude' : 'codex')
    if (!onPath(host)) throw new Error(`could not find ${host} on PATH; install and authenticate the agent first`)
    const unattended = unattendedProblem(host, process.env, 'run handoff')
    if (unattended) throw new Error(unattended)
    // On a terminal, ask once per repository before PR code runs here (#185); elsewhere the preparation says why it did not.
    askPrCode(root, true)
    try {
      const result = await launcherSignals((signal) => handoffRun(db, repo, database, id, host, signal))
      console.log(values.json ? JSON.stringify(result) : [`run ${id}: the app is ready for testing. It stays up until \`reviewkit run handoff ${id} --stop\` (H in the terminal UI).`, '', result.environment].join('\n'))
    } catch (error) {
      if (error instanceof Refused) throw new Error(`reviewkit run handoff refused: ${error.message}`)
      throw new Error(`reviewkit run handoff: ${(error as Error).message}`)
    }
  } finally {
    db.close()
  }
}
