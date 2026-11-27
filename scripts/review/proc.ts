/**
 * Every git and gh call ReviewKit makes (#148), so each gets the same stdin,
 * working directory, buffer and error:
 *
 *   git      git's output, trimmed unless `trim` is false; throws ProcError
 *   gitOk    whether git exited 0, for questions git answers by exit status
 *   gh       gh's output, with GH_PROMPT_DISABLED=1 and a timeout always set
 *   runner   git and gh as one `Sh`, bound to a root and an environment: run
 *            start's and the start preview's planner runner (start-plan.ts)
 *   runAsync git or gh without blocking, abortable: the TUI's target lists
 *
 * Each reads no input (spawn.ts's noInput, #91) unless `input` is given, and
 * runs from the top of the repository the process is in unless `cwd` says
 * otherwise: git reads pathspecs relative to its working directory, so a call
 * from a subdirectory sees only part of the change (#139). A failure throws a
 * ProcError: `git <args> failed: <first stderr line>`, with the exit status,
 * stdout and stderr on it for callers that read them.
 *
 * stderr is always captured, so the error can say why. With `stderr:
 * 'inherit'` (the default) it is also passed on to this process's stderr once
 * the command ends, as git or gh would have shown it; with `'pipe'` or
 * `'ignore'` it is only kept for the error.
 *
 * doctor.ts's probe runner is the one other place that starts git or gh: it
 * asks whether each is installed at all, and a missing program is an answer
 * there, not a failure (tests/unit/review/proc.test.ts lists it).
 */
import { execFile, spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'
import { noInput } from './spawn'

/** Runs `git` or `gh` and returns its output, trimmed unless `trim` is false. */
export type Sh = (cmd: string, args: string[], trim?: boolean) => string

export interface ProcOptions {
  /** Where the command runs. Default: the top of the repository the process is in, else the process's directory. */
  cwd?: string
  /** Trim the output. Default true; false for raw diffs and file contents. */
  trim?: boolean
  /** 'inherit' (default): shown once the command ends, and kept for the error. 'pipe' or 'ignore': kept for the error only. */
  stderr?: 'inherit' | 'pipe' | 'ignore'
  /** The most output the command may print. Default 256 MiB. */
  maxBuffer?: number
  env?: NodeJS.ProcessEnv
  /** Written to the command's stdin. Without it, stdin is /dev/null. */
  input?: string | Buffer
  /** Milliseconds before the command is killed. gh always has one (GH_TIMEOUT_MS by default). */
  timeout?: number
}

/** How long a gh call may take, unless the caller says otherwise. */
export const GH_TIMEOUT_MS = 60_000
/** Large enough for a whole-repository diff or file. */
const MAX_BUFFER = 256 * 1024 * 1024

/** A git or gh call that failed: the command and why in the message, why alone in `reason`, and what it printed. */
export class ProcError extends Error {
  constructor(command: string, readonly reason: string, readonly status: number | null, readonly stdout: string, readonly stderr: string, readonly code?: string) {
    super(`${command} failed: ${reason}`)
    this.name = 'ProcError'
  }
}

/** The command as the error names it: long arguments (a GraphQL query, a commit message) shortened. */
function described(cmd: string, args: readonly string[]): string {
  const text = [cmd, ...args.map((arg) => arg.length > 80 ? `${arg.slice(0, 77)}...` : arg)].join(' ').replace(/\s+/g, ' ')
  return text.length > 300 ? `${text.slice(0, 297)}...` : text
}

/** The first stderr line that says something. */
const firstLine = (text: string) => text.split('\n').map((line) => line.trim()).find(Boolean)

/** "200 ms", "60 s": how long a command was given. */
const duration = (ms: number) => ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`

/** Each directory's repository top, as found once: a call without `cwd` costs no extra `git rev-parse` after the first. */
const tops = new Map<string, string>()

/**
 * The top of the repository `dir` is in, else `dir` itself. Only a top is
 * remembered: a directory outside a repository is asked again, since it may
 * become one (`git init`).
 */
function topOf(dir: string): string {
  const known = tops.get(dir)
  if (known !== undefined) return known
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', stdio: noInput('ignore') })
  const top = result.status === 0 ? result.stdout.trim() : ''
  if (!top) return dir
  tops.set(dir, top)
  return top
}

/** Run `cmd args` once, with stderr captured; throws ProcError unless it exits 0. */
function run(cmd: string, args: readonly string[], { cwd, trim = true, stderr = 'inherit', maxBuffer = MAX_BUFFER, env, input, timeout }: ProcOptions): string {
  const result: SpawnSyncReturns<string> = spawnSync(cmd, args, {
    cwd: cwd ?? topOf(process.cwd()), env, encoding: 'utf8', maxBuffer, timeout,
    ...(input === undefined ? { stdio: noInput('pipe') } : { input, stdio: ['pipe', 'pipe', 'pipe'] }),
  })
  const out = result.stdout ?? ''
  const err = result.stderr ?? ''
  if (stderr === 'inherit' && err) process.stderr.write(err)
  if (result.error || result.status !== 0) {
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code
    const why = code === 'ETIMEDOUT' ? `timed out after ${duration(timeout ?? 0)}`
      : firstLine(err) ?? result.error?.message ?? (result.signal ? `killed by ${result.signal}` : `exit code ${result.status}`)
    throw new ProcError(described(cmd, args), why, result.status, out, err, code)
  }
  return trim ? out.trim() : out
}

/** git's output; throws ProcError when it fails. */
export function git(args: readonly string[], options: ProcOptions = {}): string {
  return run('git', args, options)
}

/** Whether git exits 0: for `merge-base --is-ancestor`, `cat-file -e`, `check-ignore` and the like. Never throws. */
export function gitOk(args: readonly string[], { cwd, env, input, timeout }: Pick<ProcOptions, 'cwd' | 'env' | 'input' | 'timeout'> = {}): boolean {
  const result = spawnSync('git', args, {
    cwd: cwd ?? topOf(process.cwd()), env, timeout,
    // Nothing read back, so a command that prints a lot can't fill a buffer (ENOBUFS) and read as a false.
    ...(input === undefined ? { stdio: ['ignore', 'ignore', 'ignore'] } : { input, stdio: ['pipe', 'ignore', 'ignore'] }),
  })
  return !result.error && result.status === 0
}

/** gh's output, never prompting and never waiting forever; throws ProcError when it fails. */
export function gh(args: readonly string[], options: ProcOptions = {}): string {
  return run('gh', args, { ...options, env: { ...(options.env ?? process.env), GH_PROMPT_DISABLED: '1' }, timeout: options.timeout ?? GH_TIMEOUT_MS })
}

/**
 * git and gh as one `Sh`, from `root` and with `env`: run start's runner (with
 * its headless environment) and the start preview's (in its child process's).
 */
export function runner(root: string, env?: NodeJS.ProcessEnv): Sh {
  return (cmd, args, trim = true) => {
    if (cmd === 'git') return git(args, { cwd: root, env, trim })
    if (cmd === 'gh') return gh(args, { cwd: root, env, trim })
    throw new Error(`the runner runs git and gh, not ${cmd}`)
  }
}

/**
 * git or gh without blocking the caller, for the TUI (targets.ts): the same
 * environment as gh() for gh, and a timeout for both. Rejects with a
 * ProcError whose `code` is the spawn error's (ENOENT: not installed).
 */
export function runAsync(cmd: 'git' | 'gh', args: readonly string[], { cwd, env = process.env, signal, timeout = GH_TIMEOUT_MS, maxBuffer = MAX_BUFFER }: Pick<ProcOptions, 'cwd' | 'env' | 'timeout' | 'maxBuffer'> & { signal?: AbortSignal } = {}): Promise<string> {
  const childEnv = cmd === 'gh' ? { ...env, GH_PROMPT_DISABLED: '1' } : env
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: cwd ?? topOf(process.cwd()), encoding: 'utf8', timeout, maxBuffer, signal, env: childEnv }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout)
      const code = typeof (error as NodeJS.ErrnoException).code === 'string' ? (error as NodeJS.ErrnoException).code : undefined
      const status = typeof (error as { code?: unknown }).code === 'number' ? (error as unknown as { code: number }).code : null
      const why = (error as { killed?: boolean }).killed && !signal?.aborted ? `timed out after ${duration(timeout)}` : firstLine(stderr) ?? error.message
      reject(new ProcError(described(cmd, args), why, status, stdout, stderr, code))
    })
  })
}

/** Whether a program is on PATH and executable, without running it: `claude` or `codex` before a launch. */
export function onPath(program: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PATH ?? '').split(delimiter).some((dir) => {
    if (!dir) return false
    try { accessSync(join(dir, program), constants.X_OK); return true } catch { return false }
  })
}
