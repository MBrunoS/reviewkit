/**
 * Every git and gh call ReviewKit makes (#148), so each gets the same stdin,
 * working directory, buffer and error:
 *
 *   git      git's output, trimmed unless `trim` is false; throws ProcError
 *   gitOk    whether git exited 0, for questions git answers by exit status
 *   gh       gh's output, with GH_PROMPT_DISABLED=1 and a timeout always set
 *   runner   git and gh as one `Sh`, bound to a root and an environment: run
 *            start's and the start preview's planner runner (start-plan.ts)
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
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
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
  input?: string
  /** Milliseconds before the command is killed. gh always has one (GH_TIMEOUT_MS by default). */
  timeout?: number
}

/** How long a gh call may take, unless the caller says otherwise. */
export const GH_TIMEOUT_MS = 60_000
/** Large enough for a whole-repository diff or file. */
const MAX_BUFFER = 256 * 1024 * 1024

/** A git or gh call that failed: why in the message, and what it printed. */
export class ProcError extends Error {
  constructor(message: string, readonly status: number | null, readonly stdout: string, readonly stderr: string, readonly code?: string) {
    super(message)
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

/** The top of the repository `dir` is in, else `dir` itself. */
function topOf(dir: string): string {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', stdio: noInput('ignore') })
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : dir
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
    const why = code === 'ETIMEDOUT' ? `timed out after ${Math.round((timeout ?? 0) / 1000)} s`
      : firstLine(err) ?? result.error?.message ?? (result.signal ? `killed by ${result.signal}` : `exit code ${result.status}`)
    throw new ProcError(`${described(cmd, args)} failed: ${why}`, result.status, out, err, code)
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
    ...(input === undefined ? { stdio: noInput('ignore') } : { input, stdio: ['pipe', 'ignore', 'ignore'] }),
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
