import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

// Runs the committed bundle, not the sources: in one bundle every module shares
// import.meta.url, so a command that ran on import would leak into the others.
const bundle = join(__dirname, '..', '..', '..', 'dist', 'reviewkit.mjs')
const run = (...args: string[]) => spawnSync(process.execPath, [bundle, ...args], { encoding: 'utf8' })

import { COMMANDS, helpText } from '../../../scripts/review/cli'

describe('the bundled CLI', () => {
  it('runs only the command it was given', () => {
    const result = run('usage')
    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('usage: reviewkit usage <pr> [--line | --json] [--record]\n')
  })

  it('passes the arguments after the command name', () => {
    const result = run('check-report', '999999')
    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(/^no report at .*\/\.review\/pr-999999\/report\.md\n$/)
  })

  it('refuses an unknown command', () => {
    for (const name of ['bogus', 'toString']) {
      const result = run(name)
      expect(result.status).toBe(2)
      expect(result.stderr).toBe(`reviewkit: unknown command '${name}' (reviewkit help)\n`)
    }
  })
  it('refuses an unknown flag, naming the command and its usage', () => {
    const result = run('usage', '5', '--bogus')
    expect(result.status).toBe(2)
    expect(result.stderr).toBe("reviewkit usage: Unknown option '--bogus'\nusage: reviewkit usage <pr> [--line|--json] [--record]\n")
  })

  it('lists every command in its help, and prints the clone for root', () => {
    const help = run('help')
    expect(help.status).toBe(0)
    expect(help.stdout).toBe(helpText() + '\n')
    for (const name of Object.keys(COMMANDS)) expect(help.stdout).toContain(`\n  ${name}`)
    expect(run('root').stdout).toBe(join(__dirname, '..', '..', '..') + '\n')
  })

  it('marks a stage, and refuses nearby before the audit', () => {
    expect(run('stage', '999999', 'plan').stdout).toBe('PR #999999: plan stage\n')
    const nearby = run('stage', '999999', 'nearby')
    expect(nearby.status).toBe(1)
    expect(nearby.stderr).toBe('reviewkit stage refused: complete audit.md for this run before starting nearby\n')
    expect(run('stage', '999999', 'lunch').status).toBe(2)
  })
})
