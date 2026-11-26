/**
 * Child processes that take everything they start with them when stopped:
 * the doctor (setup.ts), the start preview and the wizard's run start
 * (start-preview.ts), and run progress's token measurement (source.ts). Each
 * waits in execFileSync on gh or git, and killing only the child would leave
 * that program running, reparented to init. So the child runs in its own
 * process group, and a stop signals the whole group: SIGTERM, then SIGKILL
 * after a grace period. The TUI's exit kills every group still running,
 * except one spawned with `killOnExit: false` (run start, which writes the
 * run: it is stopped only on an explicit abort or its timeout).
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'

/** After SIGTERM, how long a group gets before SIGKILL. */
export const KILL_GRACE_MS = 2_000

/** The groups still running, so the TUI's exit takes them with it. */
const running = new Set<ChildProcess>()
let exitHook = false

/** Signal `child`'s process group (on Windows, `child` alone). */
export function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return
  try {
    if (process.platform === 'win32') child.kill(signal)
    else process.kill(-child.pid, signal)
  } catch {
    // Already gone.
  }
}

/** `command args` as the leader of its own process group, killed with the TUI unless `killOnExit` is false. */
export function spawnGroup(command: string, args: readonly string[], options: Omit<SpawnOptions, 'detached'>, { killOnExit = true }: { killOnExit?: boolean } = {}): ChildProcess {
  const child = spawn(command, args, { ...options, detached: process.platform !== 'win32' })
  if (!killOnExit) return child
  running.add(child)
  child.on('close', () => running.delete(child))
  child.on('error', () => running.delete(child))
  if (!exitHook) {
    exitHook = true
    process.on('exit', () => { for (const live of running) signalGroup(live, 'SIGKILL') })
  }
  return child
}

/** Stop `child`'s group: SIGTERM now, SIGKILL after the grace period. */
export function stopGroup(child: ChildProcess): void {
  signalGroup(child, 'SIGTERM')
  setTimeout(() => signalGroup(child, 'SIGKILL'), KILL_GRACE_MS).unref()
}

/** What a group run by runGroup did. `stopped` says why it was stopped, when it was. */
export interface GroupOutcome { code: number | null; stdout: string; stderr: string; error?: Error; stopped?: string }

/**
 * `command args` in its own process group (spawnGroup), with its stdout and
 * stderr collected. An abort of `signal`, the timeout, or more output than
 * `maxBuffer` stops the whole group (stopGroup). It never rejects: the outcome
 * says what happened.
 */
export function runGroup(command: string, args: readonly string[], { cwd, env, signal, timeoutMs, maxBuffer = 64 * 1024 * 1024, killOnExit }: {
  cwd: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  timeoutMs: number
  maxBuffer?: number
  killOnExit?: boolean
}): Promise<GroupOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ code: null, stdout: '', stderr: '', stopped: 'was stopped' })
    const child = spawnGroup(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }, { killOnExit })
    let stdout = ''
    let stderr = ''
    let stopped: string | undefined
    const stop = (why: string) => {
      if (stopped) return
      stopped = why
      stopGroup(child)
    }
    child.stdout!.setEncoding('utf8')
    child.stderr!.setEncoding('utf8')
    child.stdout!.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > maxBuffer) stop('printed too much')
    })
    child.stderr!.on('data', (chunk: string) => { if (stderr.length < maxBuffer) stderr += chunk })
    const timer = setTimeout(() => stop(`timed out after ${Math.round(timeoutMs / 1000)} s`), timeoutMs)
    const onAbort = () => stop('was stopped')
    signal?.addEventListener('abort', onAbort, { once: true })
    let settled = false
    const done = (code: number | null, error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout, stderr, ...(error ? { error } : {}), ...(stopped ? { stopped } : {}) })
    }
    child.on('error', (error) => done(null, error))
    child.on('close', (code) => done(code))
  })
}
