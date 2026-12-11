/**
 * Child processes that take everything they start with them when stopped:
 * the TUI's doctor (scripts/tui/setup.ts), the start preview and the wizard's
 * run start (start-preview.ts), and run progress's token measurement
 * (source.ts). It lives in scripts/review/, not scripts/tui/, so CLI code can
 * import it without pulling Ink into dist/reviewkit.mjs (#148). Each child
 * waits on gh or git (proc.ts), and killing only the child would leave
 * that program running, reparented to init. So the child runs in its own
 * process group, and a stop signals the whole group: SIGTERM, then SIGKILL
 * after a grace period. The TUI's exit kills every group still running,
 * except one spawned with `killOnExit: false` (run start, which writes the
 * run, and run cancel or finish): a normal exit waits for it to finish, and
 * says which command it waits for. A group in its own process
 * group no longer gets the terminal's ctrl-c, so while one is kept the TUI
 * handles SIGINT, SIGTERM and SIGHUP itself: it stops every group, waits for
 * the kept ones to close, then dies of the same signal.
 */
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { constants } from 'node:os'

/** After SIGTERM, how long a group gets before SIGKILL. */
export const KILL_GRACE_MS = 2_000

/** The groups still running, so the TUI's exit takes them with it. */
const running = new Set<ChildProcess>()
/** The groups spawned with `killOnExit: false`, still running, each with the command it runs: a normal exit waits for them, a signal stops them. */
const kept = new Map<ChildProcess, string>()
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

/**
 * The process group `pid` belongs to, or undefined when it can't be read: from
 * /proc on Linux (the field after the state and parent, past the parenthesised
 * command name), else from ps. Node has no getpgid.
 */
export function processGroupOf(pid: number): number | undefined {
  if (process.platform === 'win32') return undefined
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const group = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2])
    if (Number.isInteger(group) && group > 0) return group
  } catch {
    // No /proc (macOS): ask ps.
  }
  const ps = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  const group = Number(ps.stdout?.trim())
  return ps.status === 0 && Number.isInteger(group) && group > 0 ? group : undefined
}

/** The parent of `pid`, or undefined when it can't be read: from /proc on Linux, else from ps. */
export function parentOf(pid: number): number | undefined {
  if (process.platform === 'win32') return undefined
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
    if (Number.isInteger(parent) && parent >= 0) return parent
  } catch {
    // No /proc (macOS): ask ps.
  }
  const ps = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  const parent = Number(ps.stdout?.trim())
  return ps.status === 0 && Number.isInteger(parent) && parent >= 0 ? parent : undefined
}

/** `pid`'s parent, its parent, and so on up to init: the shell, the TUI or the agent that started ReviewKit. */
export function ancestorsOf(pid: number): number[] {
  const found: number[] = []
  for (let at = parentOf(pid); at !== undefined && at > 1 && !found.includes(at) && found.length < 64; at = parentOf(at)) found.push(at)
  return found
}

/** How many groups spawned with `killOnExit: false` are still running. */
export const keptGroups = (): number => kept.size

/** The commands of the groups spawned with `killOnExit: false` still running (`run start`, `run cancel`), each once. */
export const keptCommands = (): string[] => [...new Set(kept.values())]

/** What the TUI says on exit while it waits for `commands` (keptCommands): `run start is still running; …`. */
export function waitingMessage(commands: string[]): string {
  const names = commands.length ? commands : ['a command']
  const several = names.length > 1
  const list = several ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]
  return `reviewkit ui: ${list} ${several ? 'are' : 'is'} still running; waiting for ${several ? 'them' : 'it'} to finish (ctrl-c stops ${several ? 'them' : 'it'})`
}

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
/** The signal that stopped the kept groups, re-raised once they have closed. */
let dying: NodeJS.Signals | undefined
/** The kept groups that signal stopped: their leaders may close before the rest of the group. */
const stopping: ChildProcess[] = []

function onSignal(signal: NodeJS.Signals): void {
  if (dying) return
  dying = signal
  stopping.push(...kept.keys())
  for (const child of [...kept.keys(), ...running]) stopGroup(child)
  if (!kept.size) die()
}

/**
 * Stop handling the signals, and die of the one that came. Every group the
 * signal stopped gets SIGKILL first: a leader can close while a member that
 * ignores SIGTERM lives on, and the group id stays valid while it does.
 * Another listener for the signal (Ink's signal-exit) would make a re-raised
 * signal do nothing, so then the TUI exits with the shell's 128 + its number.
 */
function die(): void {
  for (const name of SIGNALS) process.removeListener(name, onSignal)
  for (const live of [...stopping, ...running]) signalGroup(live, 'SIGKILL')
  if (!dying) return
  if (process.listenerCount(dying) > 0) process.exit(128 + constants.signals[dying])
  process.kill(process.pid, dying)
}

function keep(child: ChildProcess, label: string): void {
  if (!kept.size && !dying) for (const name of SIGNALS) process.on(name, onSignal)
  kept.set(child, label)
  const gone = () => {
    if (!kept.delete(child) || kept.size) return
    if (dying) die()
    else for (const name of SIGNALS) process.removeListener(name, onSignal)
  }
  child.on('close', gone)
  child.on('error', gone)
}

/**
 * `command args` as the leader of its own process group, killed with the TUI
 * unless `killOnExit` is false. `label` names a kept one on exit (`run start`):
 * the command as a person would know it, else `command`'s own name.
 */
export function spawnGroup(command: string, args: readonly string[], options: Omit<SpawnOptions, 'detached'>, { killOnExit = true, label }: { killOnExit?: boolean; label?: string } = {}): ChildProcess {
  const child = spawn(command, args, { ...options, detached: process.platform !== 'win32' })
  if (!killOnExit) {
    keep(child, label ?? command)
    return child
  }
  running.add(child)
  child.on('close', () => running.delete(child))
  child.on('error', () => running.delete(child))
  if (!exitHook) {
    exitHook = true
    process.on('exit', () => { for (const live of running) signalGroup(live, 'SIGKILL') })
  }
  return child
}

/** How long after a command exits runGroup waits for its output pipes to close. */
const PIPE_GRACE_MS = 2_000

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
export function runGroup(command: string, args: readonly string[], { cwd, env, signal, timeoutMs, maxBuffer = 64 * 1024 * 1024, killOnExit, label }: {
  cwd: string
  /** What a kept group is called on exit (spawnGroup). */
  label?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  timeoutMs: number
  maxBuffer?: number
  killOnExit?: boolean
}): Promise<GroupOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ code: null, stdout: '', stderr: '', stopped: 'was stopped' })
    const child = spawnGroup(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }, { killOnExit, label })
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
    // A daemon the command started can keep the pipes open after the command is gone, and 'close' waits for them:
    // give up on the output a moment after the command exits, or after the group was told to stop.
    const letGo = (code: number | null) => setTimeout(() => {
      child.stdout!.destroy()
      child.stderr!.destroy()
      done(code)
    }, PIPE_GRACE_MS).unref()
    child.on('exit', (code) => letGo(code))
  })
}

/**
 * Environment variables that tie a CLI command to a session or a headless
 * launcher. The wizard's run start, and the review screen's run cancel and finish, must not inherit them: with
 * REVIEWKIT_SESSION set, the run would
 * belong to that session, and the agent asked to resume it would be refused.
 */
export const SESSION_ENV = ['REVIEWKIT_SESSION', 'REVIEWKIT_HEADLESS_RUN', 'REVIEWKIT_HEADLESS_STAGE'] as const

/** `env` without SESSION_ENV. */
export function withoutSession(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env }
  for (const name of SESSION_ENV) delete clean[name]
  return clean
}
