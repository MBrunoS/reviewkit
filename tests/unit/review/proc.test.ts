import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { gh, git, gitOk, ProcError, runAsync, runner } from '../../../scripts/review/proc'
import { repoRoot, tryRepoRoot } from '../../../scripts/review/run-context'

let dir: string
let cwd: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'reviewkit-proc-')))
  execFileSync('git', ['init', '--quiet', dir])
  execFileSync('git', ['-C', dir, 'config', 'user.email', 't@example.com'])
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'T'])
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  execFileSync('git', ['-C', dir, 'add', '.'])
  execFileSync('git', ['-C', dir, 'commit', '--quiet', '-m', 'first'])
  cwd = process.cwd()
})
afterEach(() => {
  process.chdir(cwd)
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

/** A fake `gh` on PATH that runs `script` (sh). */
function fakeGh(script: string): NodeJS.ProcessEnv {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\n${script}\n`)
  chmodSync(join(bin, 'gh'), 0o755)
  return { ...process.env, PATH: `${bin}:${process.env.PATH}` }
}

describe('git', () => {
  it('trims its output unless asked not to', () => {
    expect(git(['show', 'HEAD:a.txt'], { cwd: dir })).toBe('one')
    expect(git(['show', 'HEAD:a.txt'], { cwd: dir, trim: false })).toBe('one\n')
  })

  it('runs from the top of the repository by default, wherever the process is', () => {
    mkdirSync(join(dir, 'sub'))
    process.chdir(join(dir, 'sub'))
    expect(git(['rev-parse', '--show-prefix'])).toBe('')
    expect(git(['rev-parse', '--show-prefix'], { cwd: join(dir, 'sub') })).toBe('sub/')
  })

  it('finds that top once per directory, so a call without cwd costs one git, not two', () => {
    // A git on PATH that logs each call, then runs the real one.
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    const bin = join(dir, 'logged-bin')
    const log = join(dir, 'git-calls.log')
    mkdirSync(bin)
    writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${real}' "$@"\n`)
    chmodSync(join(bin, 'git'), 0o755)
    const path = process.env.PATH
    mkdirSync(join(dir, 'memo'))
    process.chdir(join(dir, 'memo'))
    process.env.PATH = `${bin}:${path}`
    try {
      expect(git(['rev-parse', '--show-prefix'])).toBe('')
      expect(git(['rev-parse', '--show-prefix'])).toBe('')
      expect(gitOk(['cat-file', '-e', 'HEAD:a.txt'])).toBe(true)
    } finally {
      process.env.PATH = path
    }
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
      'rev-parse --show-toplevel', 'rev-parse --show-prefix', 'rev-parse --show-prefix', 'cat-file -e HEAD:a.txt',
    ])
  })

  it('fails with one shape: the command and the first line git printed on stderr', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    let error: unknown
    try {
      git(['rev-parse', '--verify', 'no-such-ref'], { cwd: dir })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(ProcError)
    expect((error as ProcError).message).toBe('git rev-parse --verify no-such-ref failed: fatal: Needed a single revision')
    expect((error as ProcError).status).toBe(128)
    expect((error as ProcError).stderr).toMatch(/Needed a single revision/)
    // stderr 'inherit' (the default) still shows what git said.
    expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/Needed a single revision/))
  })

  it('keeps stderr to the error with stderr pipe', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(() => git(['rev-parse', '--verify', 'no-such-ref'], { cwd: dir, stderr: 'pipe' })).toThrow(/failed: fatal: Needed a single revision/)
    expect(stderr).not.toHaveBeenCalled()
  })

  it('names a program that is not there', () => {
    expect(() => git(['status'], { cwd: dir, env: { ...process.env, PATH: join(dir, 'nothing') } })).toThrow(/^git status failed: .*ENOENT/)
  })

  it('writes input to stdin, when given', () => {
    const sha = git(['hash-object', '--stdin'], { cwd: dir, input: 'one\n' })
    expect(sha).toBe(git(['rev-parse', 'HEAD:a.txt'], { cwd: dir }))
  })
})

describe('gitOk', () => {
  it('answers with the exit status, and never throws', () => {
    expect(gitOk(['cat-file', '-e', 'HEAD:a.txt'], { cwd: dir })).toBe(true)
    expect(gitOk(['cat-file', '-e', 'HEAD:b.txt'], { cwd: dir })).toBe(false)
    expect(gitOk(['status'], { cwd: dir, env: { ...process.env, PATH: join(dir, 'nothing') } })).toBe(false)
  })

  it('reads nothing back, so a command that prints a lot is still a true', () => {
    // Over spawnSync's default 1 MiB buffer, which a piped stdout would overflow (ENOBUFS).
    writeFileSync(join(dir, 'big.txt'), 'x'.repeat(3 * 1024 * 1024))
    execFileSync('git', ['-C', dir, 'add', 'big.txt'])
    execFileSync('git', ['-C', dir, 'commit', '--quiet', '-m', 'big'])
    expect(gitOk(['show', 'HEAD:big.txt'], { cwd: dir })).toBe(true)
  })
})

describe('gh', () => {
  it('always sets GH_PROMPT_DISABLED', () => {
    const env = fakeGh('echo "prompt=$GH_PROMPT_DISABLED args=$*"')
    expect(gh(['pr', 'view'], { cwd: dir, env: { ...env, GH_PROMPT_DISABLED: '' } })).toBe('prompt=1 args=pr view')
  })

  it('stops a gh that takes too long', () => {
    const env = fakeGh('sleep 5')
    const started = Date.now()
    expect(() => gh(['api', 'user'], { cwd: dir, env, timeout: 200 })).toThrow('gh api user failed: timed out after 200 ms')
    expect(Date.now() - started).toBeLessThan(4000)
  })

  it('fails with the first stderr line, and keeps stdout for callers that read a partial answer', () => {
    const env = fakeGh('echo partial; echo "GraphQL: field refused" >&2; echo more >&2; exit 1')
    try {
      gh(['api', 'graphql'], { cwd: dir, env, stderr: 'pipe' })
      expect.unreachable()
    } catch (error) {
      expect((error as ProcError).message).toBe('gh api graphql failed: GraphQL: field refused')
      expect((error as ProcError).stdout).toBe('partial\n')
    }
  })
})

describe('runner', () => {
  it('runs git and gh from the root it is bound to, with its environment', () => {
    const env = fakeGh('pwd')
    const sh = runner(dir, env)
    expect(sh('git', ['rev-parse', '--show-toplevel'])).toBe(dir)
    expect(sh('gh', ['x'])).toBe(dir)
    expect(sh('git', ['show', 'HEAD:a.txt'], false)).toBe('one\n')
    expect(() => sh('rm', ['-rf', dir])).toThrow(/runs git and gh, not rm/)
  })
})

describe('runAsync', () => {
  it('runs git and gh off the caller, with gh never prompting, and fails with the same shape', async () => {
    expect(await runAsync('git', ['show', 'HEAD:a.txt'], { cwd: dir })).toBe('one\n')
    const env = fakeGh('echo "prompt=$GH_PROMPT_DISABLED"')
    expect(await runAsync('gh', ['pr', 'list'], { cwd: dir, env })).toBe('prompt=1\n')
    await expect(runAsync('git', ['rev-parse', '--verify', 'no-such-ref'], { cwd: dir })).rejects.toThrow('git rev-parse --verify no-such-ref failed: fatal: Needed a single revision')
    await expect(runAsync('gh', ['x'], { cwd: dir, env: { ...process.env, PATH: join(dir, 'nothing') } })).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('repoRoot and tryRepoRoot', () => {
  it('find the top of the repository, or say there is none', () => {
    mkdirSync(join(dir, 'sub'))
    process.chdir(join(dir, 'sub'))
    expect(repoRoot()).toBe(dir)
    expect(tryRepoRoot()).toBe(dir)
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'reviewkit-proc-outside-')))
    try {
      process.chdir(outside)
      expect(tryRepoRoot()).toBeUndefined()
      expect(() => repoRoot()).toThrow(/is not inside a git repository/)
    } finally {
      process.chdir(cwd)
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('in scripts/review/ and scripts/tui/, every git and gh call goes through proc.ts (#148)', () => {
  const ROOT = join(__dirname, '../../..')
  /** Each source file under `dir`, relative to the repository, with `/` separators. */
  const sources = (dir: string): string[] => readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sources(`${dir}/${entry.name}`) : /\.tsx?$/.test(entry.name) ? [`${dir}/${entry.name}`] : [])
  // scripts/install and scripts/dev are left out: the installer runs before any of this exists, and dev scripts aren't shipped.
  const files = [...sources('scripts/review'), ...sources('scripts/tui')]

  /** node:child_process's ways to start a program. A call with a receiver (`db.exec(`, `re.exec(`) is something else. */
  const CHILD = ['execFileSync', 'spawnSync', 'execSync', 'execFile', 'exec', 'spawn']
  /** process-group.ts's, which start a program too. */
  const GROUP = ['spawnGroup', 'runGroup']
  const CALL = new RegExp(`(?<![\\w.])(${[...CHILD, ...GROUP].join('|')})\\(`, 'g')

  interface Call { file: string; line: number; fn: string; callee: string; literal?: string; arg?: string }

  /** The function a call is in: the nearest line above it, indented less, that opens one. */
  function enclosing(lines: string[], at: number): string {
    const indent = (line: string) => line.length - line.trimStart().length
    for (let i = at - 1; i >= 0; i--) {
      if (indent(lines[i]) >= indent(lines[at]) || !lines[i].trim()) continue
      const m = /function\s+(\w+)/.exec(lines[i])
        // An arrow function whose body goes on below, or a script in a template string (mutation-check.ts's timedRunner).
        ?? (/=>.*(?:[{(]|=>)\s*$|`\s*$/.test(lines[i]) ? /(?:const|let)\s+(\w+)\s*(?::[^=]+)?=|^\s*(\w+)\s*:\s*(?:async\s*)?\(/.exec(lines[i]) : null)
        ?? /^\s*(?!(?:if|for|while|switch|catch)\b)(\w+)\s*\([^)]*\)\s*(?::[^{]+)?\{/.exec(lines[i])
      if (m) return m[1] ?? m[2]
    }
    return '(top level)'
  }

  /** Every call of CHILD or GROUP, with its first argument: a string literal's text, or the expression as written. */
  function calls(file: string): Call[] {
    const text = readFileSync(join(ROOT, file), 'utf8')
    const lines = text.split('\n')
    return [...text.matchAll(CALL)].flatMap((m): Call[] => {
      const start = m.index! + m[0].length
      const rest = text.slice(start)
      const line = text.slice(0, m.index).split('\n').length - 1
      const base = { file, line: line + 1, fn: enclosing(lines, line), callee: m[1] }
      const quoted = /^\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/.exec(rest)
      if (quoted) return [{ ...base, literal: quoted[2] }]
      let depth = 0
      let end = 0
      for (; end < rest.length; end++) {
        const c = rest[end]
        if ('([{'.includes(c)) depth++
        else if (')]}'.includes(c)) { if (depth-- === 0) break }
        else if (c === ',' && depth === 0) break
      }
      const arg = rest.slice(0, end).trim()
      // A declaration (`function spawnGroup(command: string`) is not a call.
      if (/^\w+\s*:/.test(arg) || /function\s+$/.test(text.slice(Math.max(0, m.index! - 9), m.index))) return []
      return [{ ...base, arg }]
    })
  }
  const all = files.flatMap(calls)
  const where = (call: Call) => `${call.file} ${call.fn}: ${call.callee}(${call.literal !== undefined ? JSON.stringify(call.literal) : call.arg}`

  /**
   * The calls that start a program not named in the source, by file, the
   * function they are in and their first argument, each with why it isn't
   * proc.ts's business. Node itself (`process.execPath`) is always fine.
   */
  const ALLOWED: Record<string, string> = {
    'scripts/review/proc.ts run: spawnSync(cmd': 'proc.ts itself: git or gh',
    'scripts/review/proc.ts runAsync: execFile(cmd': 'proc.ts itself: git or gh, off the caller',
    'scripts/review/doctor.ts run: execFileSync(file': "doctor's probe runner: whether git, gh and the agent CLIs are installed at all, where a missing program is an answer",
    'scripts/review/doctor.ts runAll: spawnSync(file': "doctor's probe runner for the agents' own auth status commands, which answer on stderr and exit non-zero when signed out (#161)",
    'scripts/review/auth-path.ts readAuthPath: execFile(host': "the start wizard's bill: the agent's own auth status command, off the TUI's keys (#161)",
    'scripts/review/revert-check.ts step: spawnSync(cmd': 'the install the revert check runs (revertInstall)',
    'scripts/review/revert-check.ts runGroup: spawnSync(inv.cmd': 'a test runner (runners.ts)',
    'scripts/review/mutation-check.ts timedRunner: spawn(cmd': "a test runner, inside timedRunner's `node -e` script",
    'scripts/review/prepare.ts main: spawnSync(result.plan.manager': 'the package manager installing the prepared worktree',
    'scripts/review/headless.ts launchAgent: spawn(host': 'the agent CLI running a headless stage',
    'scripts/review/init.ts launch: spawnSync(cmd': 'the agent CLI, interactive, running review-init',
    'scripts/review/agent-guide.ts launchAgent: spawnSync(cmd': 'the agent CLI, interactive, that the TUI\'s A hands a review to (#158)',
    'scripts/review/process-group.ts spawnGroup: spawn(command': "process-group.ts itself: its callers' programs",
    'scripts/tui/clipboard.ts run: spawnSync(command': 'the platform clipboard tool',
    'scripts/tui/editor.ts openInEditor: spawnSync(command': "the person's editor",
  }

  it('finds no child process, or process group, that starts git or gh outside proc.ts', () => {
    expect(files.length).toBeGreaterThan(50)
    const direct = all.filter((call) => call.file !== 'scripts/review/proc.ts' && call.literal !== undefined && /^(?:git|gh)\b/.test(call.literal))
    expect(direct.map(where)).toEqual([])
  })

  it('finds no child process started with a program the source does not name, except the ones listed', () => {
    const unnamed = all.filter((call) => CHILD.includes(call.callee) && call.arg !== undefined && call.arg !== 'process.execPath')
    expect(unnamed.map(where).filter((key) => !(key in ALLOWED))).toEqual([])
  })

  it('keeps the list current: every entry is still a call in its file and function', () => {
    const found = new Set(all.map(where))
    expect(Object.keys(ALLOWED).filter((key) => !found.has(key))).toEqual([])
  })

  it('catches the shapes it is for', () => {
    const sample = (text: string) => [...text.matchAll(CALL)].map((m) => m[1])
    expect(sample("execSync('git status'); exec(`gh pr view`); runGroup('gh', []); spawnGroup(\"git\", []); db.exec('x'); re.exec(s)"))
      .toEqual(['execSync', 'exec', 'runGroup', 'spawnGroup'])
    expect(/^(?:git|gh)\b/.test('git status') && /^(?:git|gh)\b/.test('gh') && !/^(?:git|gh)\b/.test('github-cli')).toBe(true)
  })
})
