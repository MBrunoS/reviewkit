import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findAgents, initChoices, initLaunch, sessionCommand, type Agent, type FindDeps } from '../../../scripts/review/init'
import { onPath } from '../../../scripts/review/proc'

const bundle = join(__dirname, '..', '..', '..', 'dist', 'reviewkit.mjs')

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'reviewkit-init-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const at = { repo: '/work/app', root: '/opt/reviewkit' }
const agent = (host: Agent['host'], install: Agent['install'], runnable = true): Agent => ({ host, install, runnable })

/** A home with only `files` in it, and only `programs` on PATH. */
const deps = (files: Record<string, string>, programs: string[] = []): FindDeps => ({
  env: { HOME: '/home/u' },
  onPath: (program) => programs.includes(program),
  exists: (path) => path in files,
  read: (path) => files[path],
  list: (dir) => [...new Set(Object.keys(files).filter((f) => f.startsWith(`${dir}/`)).map((f) => f.slice(dir.length + 1).split('/')[0]))],
})

describe('reviewkit init', () => {
  it('opens the session with the in-session command when ReviewKit is installed for the agent', () => {
    expect(initLaunch({ agent: agent('claude', 'manual'), update: false, ...at })).toEqual({ cmd: 'claude', args: ['/review init'], cwd: '/work/app' })
    expect(initLaunch({ agent: agent('claude', 'plugin'), update: true, ...at }).args).toEqual(['/reviewkit:review init --update'])
    expect(initLaunch({ agent: agent('codex', 'manual'), update: false, ...at })).toEqual({ cmd: 'codex', args: ['$review init'], cwd: '/work/app' })
  })

  it("names the skill by its path, with the resolved cli and root, when ReviewKit isn't installed for the agent", () => {
    const launch = initLaunch({ agent: agent('claude', undefined), update: false, ...at })
    expect(launch.cmd).toBe('claude')
    expect(launch.cwd).toBe('/work/app')
    const [prompt] = launch.args
    expect(prompt).toContain('"/opt/reviewkit/skills/review-init/SKILL.md"')
    expect(prompt).toContain('"/opt/reviewkit/bin/reviewkit" as <cli>')
    expect(prompt).toContain('"/opt/reviewkit" as <root>; <entry> is /review.')
    expect(prompt).not.toContain('--update')
    expect(initLaunch({ agent: agent('codex', undefined), update: true, ...at }).args[0]).toMatch(/with --update[\s\S]*<entry> is \$review\./)
  })

  it('names the in-session command for how ReviewKit is installed', () => {
    expect(sessionCommand(agent('claude', 'manual'))).toBe('/review init')
    expect(sessionCommand(agent('claude', 'plugin'), true)).toBe('/reviewkit:review init --update')
    expect(sessionCommand(agent('codex', 'plugin'))).toBe('$review init')
  })

  it('finds ReviewKit where install.sh links it, or where a plugin put it', () => {
    expect(findAgents(deps({ '/home/u/.claude/skills/review/SKILL.md': '' }, ['claude']))).toEqual([
      agent('claude', 'manual', true), agent('codex', undefined, false),
    ])
    const plugins = deps({
      '/home/u/.claude/plugins/installed_plugins.json': '{"plugins":{"reviewkit@reviewkit":[]}}',
      '/home/u/.codex/plugins/cache/mbrunos/reviewkit/1.0.0/x': '',
    }, ['codex'])
    expect(findAgents(plugins)).toEqual([agent('claude', 'plugin', false), agent('codex', 'plugin', true)])
    expect(findAgents(deps({}, ['claude', 'codex']))).toEqual([agent('claude', undefined, true), agent('codex', undefined, true)])
  })

  it('offers the agents with ReviewKit first, a copy of each one\'s command, and cancel', () => {
    const choices = initChoices([agent('claude', undefined, true), agent('codex', 'manual', true)], { update: false, ...at })
    expect(choices.map((c) => c.label)).toEqual([
      'Start Codex here', 'Start Claude Code here', "I'll run it myself: copy $review init", 'Cancel',
    ])
    expect(choices[0]).toMatchObject({ hint: 'opens with $review init' })
    expect(choices[1]).toMatchObject({ hint: expect.stringContaining("aren't installed") })
  })

  it('offers no start for an agent not on PATH, and copies the full prompt when ReviewKit is installed for none', () => {
    const choices = initChoices([agent('claude', undefined, false), agent('codex', undefined, false)], { update: true, ...at })
    expect(choices.map((c) => c.kind)).toEqual(['copy', 'cancel'])
    expect(choices[0]).toMatchObject({ label: "I'll run it myself: copy the prompt", text: expect.stringContaining('review-init/SKILL.md" with --update') })
  })

  it('refuses without a terminal, naming the command to run in a session', () => {
    execFileSync('git', ['init', '--quiet', dir])
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, 'init'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: join(dir, 'claude'), CODEX_HOME: join(dir, 'codex'), REVIEWKIT_CONFIG_DIR: join(dir, 'config') },
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('/review init (Claude Code) or $review init (Codex)')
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
