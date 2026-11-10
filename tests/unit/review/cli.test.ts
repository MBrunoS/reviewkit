import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

// Runs the committed bundle, not the sources: in one bundle every module shares
// import.meta.url, so a command that ran on import would leak into the others.
const bundle = join(__dirname, '..', '..', '..', 'dist', 'reviewkit.mjs')
const run = (...args: string[]) => spawnSync(process.execPath, [bundle, ...args], { encoding: 'utf8' })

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
})
