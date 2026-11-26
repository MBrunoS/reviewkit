/**
 * What the settings screen (#124) reads: `reviewkit settings` and
 * `reviewkit doctor`, read-only. The settings are the object `settings`
 * prints (settingsInForce), read in process: a file or two. The doctor runs
 * gh, git and the agent CLIs, and `gh auth status` reaches GitHub, so it runs
 * as `reviewkit doctor --json` in a child process, like the token measurement
 * (source.ts): the keys keep answering while it works, and closing the screen
 * stops it, with every program it started.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import type { Check } from '../review/doctor'
import { settingsInForce, type SettingsInForce } from '../review/settings'
import { safeText, sanitize } from './model'
import { cliBundle } from './source'

export type { Check, SettingsInForce }

export interface DoctorResult {
  ready: boolean
  checks: Check[]
}

export interface SetupSource {
  /** What `reviewkit settings` prints. Throws when the settings file can't be read. */
  settings(): SettingsInForce
  /** What `reviewkit doctor --json` prints, from a child process; `signal` stops it. */
  doctor(signal?: AbortSignal): Promise<DoctorResult>
}

/**
 * Doctor runs up to seven programs one after another (three for the repository,
 * two for gh, then claude and codex), each with a 15-second timeout: 105 seconds
 * at worst. The TUI waits a little longer than that.
 */
export const DOCTOR_TIMEOUT_MS = 120_000
/** After SIGTERM, how long the doctor and what it runs get before SIGKILL. */
const KILL_GRACE_MS = 2_000

/** The doctor children still running, so the TUI's exit takes them with it. */
const running = new Set<ChildProcess>()
let exitHook = false

/**
 * Signal the doctor and everything it started. Doctor waits in execFileSync on
 * gh, git or an agent CLI, and killing only the doctor would leave that program
 * running, reparented to init. So the doctor runs in its own process group, and
 * the signal goes to the whole group.
 */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return
  try {
    if (process.platform === 'win32') child.kill(signal)
    else process.kill(-child.pid, signal)
  } catch {
    // Already gone.
  }
}

/** `reviewkit doctor --json` in its own process group; on abort, timeout or exit the group gets SIGTERM, then SIGKILL. */
export function doctorInChild(root: string, signal?: AbortSignal, { bundle = cliBundle(), timeoutMs = DOCTOR_TIMEOUT_MS }: { bundle?: string; timeoutMs?: number } = {}): Promise<DoctorResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('reviewkit doctor was stopped'))
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, 'doctor', '--json'], {
      cwd: root, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'ignore'],
    })
    running.add(child)
    if (!exitHook) {
      exitHook = true
      process.on('exit', () => { for (const live of running) signalGroup(live, 'SIGKILL') })
    }
    let stdout = ''
    let stopped: string | undefined
    child.stdout!.setEncoding('utf8')
    child.stdout!.on('data', (chunk: string) => { if (stdout.length < 4 * 1024 * 1024) stdout += chunk })
    const stop = (why: string) => {
      if (stopped) return
      stopped = why
      signalGroup(child, 'SIGTERM')
      setTimeout(() => signalGroup(child, 'SIGKILL'), KILL_GRACE_MS).unref()
    }
    const timer = setTimeout(() => stop(`timed out after ${Math.round(timeoutMs / 1000)} s`), timeoutMs)
    const onAbort = () => stop('was stopped')
    signal?.addEventListener('abort', onAbort, { once: true })
    let settled = false
    const done = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      running.delete(child)
      if (stopped) return reject(new Error(`reviewkit doctor ${stopped}`))
      // doctor exits 1 when a check fails, and still prints every check.
      try {
        const out = JSON.parse(stdout) as DoctorResult
        if (!Array.isArray(out.checks)) throw new Error('no checks')
        resolve({ ready: Boolean(out.ready), checks: out.checks })
      } catch {
        reject(new Error(`reviewkit doctor didn't finish: ${error?.message ?? 'no output'}`))
      }
    }
    child.on('error', (error) => done(error))
    child.on('close', () => done())
  })
}

export function openSetup(root: string): SetupSource {
  return {
    settings: () => settingsInForce(process.env, root),
    doctor: (signal) => doctorInChild(root, signal),
  }
}

/** `setup` with what it returns, and the errors it throws, passed through sanitize, as safeSource does for runs. */
export function safeSetup(setup: SetupSource): SetupSource {
  const message = (error: unknown) => new Error(safeText(error instanceof Error ? error.message : String(error)))
  return {
    settings: () => {
      try {
        return sanitize(setup.settings())
      } catch (error) {
        throw message(error)
      }
    },
    doctor: (signal) => {
      let running: Promise<DoctorResult>
      try {
        running = setup.doctor(signal)
      } catch (error) {
        return Promise.reject(message(error))
      }
      return running.then((result) => sanitize(result), (error: unknown) => { throw message(error) })
    },
  }
}
