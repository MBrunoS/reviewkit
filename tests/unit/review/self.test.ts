// How the CLI runs itself in a child process (self.ts), and the hidden `internal` command those children run.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { helpText } from '../../../scripts/review/cli'
import { cliBundle, compiled, selfArgs } from '../../../scripts/review/self'

const dist = join(__dirname, '..', '..', '..', 'dist', 'reviewkit.mjs')
const reviewkit = (...args: string[]) => spawnSync(process.execPath, selfArgs(args), { encoding: 'utf8' })

describe('selfArgs', () => {
  it('under Node, gives Node its flag and the CLI bundle, then the command', () => {
    expect(compiled).toBe(false)
    expect(cliBundle()).toBe(dist)
    expect(selfArgs(['doctor', '--json'])).toEqual(['--disable-warning=ExperimentalWarning', dist, 'doctor', '--json'])
    expect(selfArgs(['status'], '/elsewhere/reviewkit.mjs')).toEqual(['--disable-warning=ExperimentalWarning', '/elsewhere/reviewkit.mjs', 'status'])
  })

  it('runs the CLI', () => {
    expect(reviewkit('--help')).toMatchObject({ status: 0, stdout: helpText() + '\n' })
  })
})

describe('reviewkit internal', () => {
  it('is in no help', () => {
    expect(helpText({ audience: 'user', all: true })).not.toMatch(/\binternal\b/)
    expect(helpText({ audience: 'agent', all: true })).not.toMatch(/\binternal\b/)
  })

  it('refuses an unknown verb, a missing or extra argument', () => {
    for (const args of [[], ['nope', '{}'], ['preview-start'], ['preview-start', '{}', 'extra']]) {
      const ran = reviewkit('internal', ...args)
      expect(ran.status, args.join(' ')).toBe(2)
      expect(ran.stderr).toContain('usage: reviewkit internal preview-start <json>')
    }
  })
})
