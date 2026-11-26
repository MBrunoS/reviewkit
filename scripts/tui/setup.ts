/**
 * What the settings screen (#124) reads: `reviewkit settings` and
 * `reviewkit doctor`, read-only. The settings are the object `settings`
 * prints (settingsInForce), read in process: a file or two. The doctor runs
 * gh, git and the agent CLIs, and `gh auth status` reaches GitHub, so it runs
 * as `reviewkit doctor --json` in a child process, like the token measurement
 * (source.ts): the keys keep answering while it works, and closing the screen stops it.
 */
import { execFile } from 'node:child_process'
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

/** Doctor's own checks time out after 15 seconds each; a minute in all is generous. */
const DOCTOR_TIMEOUT_MS = 60_000

function doctorInChild(root: string, signal?: AbortSignal): Promise<DoctorResult> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath, ['--disable-warning=ExperimentalWarning', cliBundle(), 'doctor', '--json'],
      { cwd: root, signal, maxBuffer: 4 * 1024 * 1024, timeout: DOCTOR_TIMEOUT_MS },
      (error, stdout) => {
        // doctor exits 1 when a check fails, and still prints every check.
        try {
          const out = JSON.parse(stdout) as DoctorResult
          if (!Array.isArray(out.checks)) throw new Error('no checks')
          resolve({ ready: Boolean(out.ready), checks: out.checks })
        } catch {
          reject(new Error(`reviewkit doctor didn't finish: ${error?.message.split('\n')[0] ?? 'no output'}`))
        }
      },
    )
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
