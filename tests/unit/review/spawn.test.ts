import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { noInput } from '../../../scripts/review/spawn'

const SRC = join(__dirname, '../../../scripts/review')

/**
 * Each synchronous spawn's options, as written: from the call to its matching
 * close paren. Crude, but the sources are ours and formatted alike.
 */
function spawnCalls(file: string): { at: string; call: string }[] {
  const text = readFileSync(join(SRC, file), 'utf8')
  const out: { at: string; call: string }[] = []
  for (const m of text.matchAll(/\b(?:execFileSync|spawnSync|execSync)\(/g)) {
    let depth = 0
    let end = m.index! + m[0].length - 1
    for (; end < text.length; end++) {
      if (text[end] === '(') depth++
      else if (text[end] === ')' && --depth === 0) break
    }
    out.push({ at: `${file}:${text.slice(0, m.index).split('\n').length}`, call: text.slice(m.index, end + 1) })
  }
  return out
}

it('gives every synchronous child either its input or an ignored stdin, so Codex\'s sandbox lets it start (#91)', () => {
  const calls = readdirSync(SRC).filter((f) => f.endsWith('.ts')).flatMap(spawnCalls)
  // git and gh go through proc.ts (#148); the rest are test runners, installers and openers.
  expect(calls.length).toBeGreaterThan(5)
  expect(calls.filter(({ at }) => at.startsWith('proc.ts:')).length).toBeGreaterThanOrEqual(3)
  // Node's default stdin pipe is a socketpair it shuts down when there is no input, and
  // Codex's network-off sandbox refuses that shutdown with EPERM.
  const open = calls.filter(({ call }) => !/\bstdio\s*:|\binput\b/.test(call))
  expect(open.map(({ at }) => at)).toEqual([])
  const pipedStdin = calls.filter(({ call }) => /stdio\s*:\s*\[\s*'pipe'/.test(call) && !/\binput\b/.test(call))
  expect(pipedStdin.map(({ at }) => at)).toEqual([])
})

it('noInput reads stdin from /dev/null', () => {
  expect(noInput()).toEqual(['ignore', 'pipe', 'inherit'])
  expect(noInput('pipe')).toEqual(['ignore', 'pipe', 'pipe'])
  expect(execFileSync('git', ['--version'], { encoding: 'utf8', stdio: noInput() })).toMatch(/^git version/)
})

const codex = spawnSync('sh', ['-c', 'command -v codex'], { stdio: noInput('ignore') }).status === 0

it.skipIf(!codex)('runs reviewkit\'s git calls inside Codex\'s workspace-write sandbox without escalation (#91)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reviewkit-sandbox-'))
  try {
    execFileSync('git', ['init', '-q', dir], { stdio: noInput() })
    const ws = join(dir, '.review', 'pr-1', 'runs', '1')
    mkdirSync(ws, { recursive: true })
    const cli = join(__dirname, '../../../bin/reviewkit')
    // Through `| cat`: Codex gives a command real pipes, where a Node test harness would hand it sockets.
    const quote = (word: string) => `'${word.replace(/'/g, `'\\''`)}'`
    const sandboxed = (command: string[]) => spawnSync('codex', ['sandbox', '-c', 'sandbox_mode=workspace-write', '--', 'sh', '-c', `${command.map(quote).join(' ')} 2>&1 | cat`], {
      cwd: ws, encoding: 'utf8', stdio: noInput('pipe'), env: { ...process.env, REVIEWKIT_STATE_DB: join(ws, 'state.db') },
    }).stdout
    // The cause itself: a Node child with a piped stdin fails there, one with an ignored stdin starts.
    const probe = (stdin: string) => sandboxed([process.execPath, '-e', `try { require('child_process').execFileSync('git', ['--version'], { stdio: ['${stdin}', 'pipe', 'pipe'] }); console.log('ok') } catch (e) { console.log(e.code) }`]).trim()
    expect(probe('pipe')).toBe('EPERM')
    expect(probe('ignore')).toBe('ok')
    // reviewkit gets past repoRoot and the database to the run lookup.
    const output = sandboxed([cli, 'work', '1-1', '--host', 'codex'])
    expect(output).not.toContain('EPERM')
    expect(output).toContain('no run 1-1 in this repository')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
