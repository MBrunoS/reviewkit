import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { initChoices, initLaunch } from '../../../scripts/review/init'
import { onPath } from '../../../scripts/review/proc'

const bundle = join(__dirname, '..', '..', '..', 'dist', 'reviewkit.mjs')

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'reviewkit-init-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const at = { repo: '/work/app', root: '/opt/reviewkit' }

describe('reviewkit init', () => {
  it('starts the agent in the repository, told to follow review-init with the resolved cli and root', () => {
    const launch = initLaunch({ host: 'claude', update: false, ...at })
    expect(launch.cmd).toBe('claude')
    expect(launch.cwd).toBe('/work/app')
    expect(launch.args).toHaveLength(1)
    const [prompt] = launch.args
    expect(prompt).toContain('"/opt/reviewkit/skills/review-init/SKILL.md".')
    expect(prompt).toContain('"/opt/reviewkit/bin/reviewkit" as <cli> and "/opt/reviewkit" as <root>.')
    expect(prompt).not.toMatch(/\/review(?:kit:review)? init|\$review|<entry>/)
    expect(initLaunch({ host: 'codex', update: true, ...at })).toMatchObject({ cmd: 'codex', args: [expect.stringContaining('SKILL.md" with --update.')] })
  })

  it('offers to start each agent on PATH, Claude Code first, then to copy the prompt, then cancel', () => {
    expect(initChoices(['codex', 'claude']).map((c) => c.label)).toEqual([
      'Start Claude Code here', 'Start Codex here', "I'll run it myself: copy the prompt", 'Cancel',
    ])
    expect(initChoices([]).map((c) => c.kind)).toEqual(['copy', 'cancel'])
  })

  it('refuses without a terminal, and points to no agent command', () => {
    execFileSync('git', ['init', '--quiet', dir])
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, 'init'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, REVIEWKIT_CONFIG_DIR: join(dir, 'config') },
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('needs an interactive terminal')
    expect(result.stderr).not.toMatch(/\/review(?:kit:review)? init|\$review/)
  })

  it('finds a program on PATH only when it is executable', () => {
    const program = join(dir, 'agent-cli')
    writeFileSync(program, '#!/bin/sh\n')
    expect(onPath('agent-cli', { PATH: dir })).toBe(false)
    chmodSync(program, 0o755)
    expect(onPath('agent-cli', { PATH: dir })).toBe(true)
    expect(onPath('agent-cli', { PATH: '' })).toBe(false)
  })
})
