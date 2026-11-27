import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
