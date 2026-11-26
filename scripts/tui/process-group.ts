/**
 * Child processes that take everything they start with them when stopped:
 * the doctor (setup.ts) and the start preview (start-preview.ts). Each waits
 * in execFileSync on gh or git, and killing only the child would leave that
 * program running, reparented to init. So the child runs in its own process
 * group, and a stop signals the whole group: SIGTERM, then SIGKILL after a
 * grace period. The TUI's exit kills every group still running.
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

/** `command args` as the leader of its own process group, killed with the TUI. */
export function spawnGroup(command: string, args: readonly string[], options: Omit<SpawnOptions, 'detached'>): ChildProcess {
  const child = spawn(command, args, { ...options, detached: process.platform !== 'win32' })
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
