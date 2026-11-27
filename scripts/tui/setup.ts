/**
 * What the settings screen (#124) reads and writes: `reviewkit settings`,
 * `reviewkit settings set --json` (applySettingsPatch) and `reviewkit doctor`. The settings are the object `settings`
 * prints (settingsInForce), read in process: a file or two. The doctor runs
 * gh, git and the agent CLIs, and `gh auth status` reaches GitHub, so it runs
 * as `reviewkit doctor --json` in a child process, like the token measurement
 * (source.ts): the keys keep answering while it works, and closing the screen
 * stops it, with every program it started.
 */
import type { Check } from '../review/doctor'
import { applySettingsPatch, loadSettings, settingsInForce, type SettingsInForce, type SettingsPatch, type UserSettings } from '../review/settings'
import { safeText, sanitize } from './model'
import { spawnGroup, stopGroup } from '../review/process-group'
import { cliBundle } from './source'

export type { Check, SettingsInForce, SettingsPatch, UserSettings }

export interface DoctorResult {
  ready: boolean
  checks: Check[]
}

export interface SetupSource {
  /** What `reviewkit settings` prints. Throws when the settings file can't be read. */
  settings(): SettingsInForce
  /** The settings file itself, defaults filled in: what the settings screen edits. Without it, the screen is read-only. */
  user?(): UserSettings
  /** Save `patch` as `reviewkit settings set --json` does; throws, saving nothing, when it is refused. */
  save?(patch: SettingsPatch): void
  /** What `reviewkit doctor --json` prints, from a child process; `signal` stops it. */
  doctor(signal?: AbortSignal): Promise<DoctorResult>
}

/**
 * Doctor runs up to seven programs one after another (three for the repository,
 * two for gh, then claude and codex), each with a 15-second timeout: 105 seconds
 * at worst. The TUI waits a little longer than that.
 */
export const DOCTOR_TIMEOUT_MS = 120_000

/** `reviewkit doctor --json` in its own process group; on abort, timeout or exit the group gets SIGTERM, then SIGKILL. */
export function doctorInChild(root: string, signal?: AbortSignal, { bundle = cliBundle(), timeoutMs = DOCTOR_TIMEOUT_MS }: { bundle?: string; timeoutMs?: number } = {}): Promise<DoctorResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('reviewkit doctor was stopped'))
    // In its own process group (process-group.ts): stopping it stops the gh, git or agent CLI it waits on.
    const child = spawnGroup(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, 'doctor', '--json'], {
      cwd: root, stdio: ['ignore', 'pipe', 'ignore'],
    })
    let stdout = ''
    let stopped: string | undefined
    child.stdout!.setEncoding('utf8')
    child.stdout!.on('data', (chunk: string) => { if (stdout.length < 4 * 1024 * 1024) stdout += chunk })
    const stop = (why: string) => {
      if (stopped) return
      stopped = why
      stopGroup(child)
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
    user: () => loadSettings(process.env),
    save: (patch) => { applySettingsPatch(patch, process.env) },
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
    ...(setup.user ? { user: () => { try { return sanitize(setup.user!()) } catch (error) { throw message(error) } } } : {}),
    ...(setup.save ? { save: (patch: SettingsPatch) => { try { setup.save!(patch) } catch (error) { throw message(error) } } } : {}),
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
