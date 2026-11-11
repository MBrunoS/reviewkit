import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'

const root = resolve(__dirname, '../../..')
const json = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8'))

it('ships matching plugin versions, a skill entry point and marketplaces rooted in the package', () => {
  for (const dir of ['.claude-plugin', '.codex-plugin']) {
    const plugin = json(`${dir}/plugin.json`)
    expect(plugin.name).toBe('reviewkit')
    expect(plugin.version).toBe(json('package.json').version)
  }
  expect(json('.codex-plugin/plugin.json').skills).toBe('./skills/')
  expect(json('.agents/plugins/marketplace.json').plugins[0].source).toEqual({ source: 'local', path: './' })
  expect(json('.claude-plugin/marketplace.json').plugins[0].source).toBe('./')
  expect(readFileSync(join(root, 'skills/review/SKILL.md'), 'utf8')).toContain('reviewkit stage spec')
})

it('reports missing prerequisites on first use and never calls gh from setup', () => {
  const bin = mkdtempSync(join(tmpdir(), 'reviewkit hook '))
  try {
    const mock = (name: string, script: string) => {
      const path = join(bin, name)
      writeFileSync(path, '#!/bin/sh\n' + script + '\n')
      chmodSync(path, 0o755)
    }
    for (const tool of ['node', 'gh', 'git']) mock(tool, 'exit 0')
    const called = join(bin, 'gh-called')
    mock('gh', ': > "$GH_CALLED"')
    symlinkSync('/usr/bin/dirname', join(bin, 'dirname'))
    const invoke = () => spawnSync('/bin/bash', [join(root, 'hooks/session-start.sh'), '--first-use'], {
      encoding: 'utf8', env: { PATH: bin, GH_CALLED: called },
    })
    expect(invoke()).toMatchObject({ status: 0, stdout: '', stderr: '' })
    expect(existsSync(called)).toBe(false)
    rmSync(join(bin, 'gh'))
    expect(invoke()).toMatchObject({ status: 1, stdout: '', stderr: 'ReviewKit needs gh on PATH.\n' })
    rmSync(join(bin, 'node'))
    expect(invoke()).toMatchObject({ status: 1, stdout: '', stderr: 'ReviewKit needs node on PATH.\n' })
  } finally { rmSync(bin, { recursive: true, force: true }) }
})

it('provisions the command for both hosts without a cache symlink or changes to existing settings', () => {
  const home = mkdtempSync(join(tmpdir(), 'reviewkit plugin '))
  try {
    const claude = join(home, "Claude's plugin")
    const codex = join(home, 'Codex plugin')
    for (const plugin of [claude, codex]) {
      mkdirSync(plugin)
      for (const dir of ['bin', 'dist', 'hooks']) cpSync(join(root, dir), join(plugin, dir), { recursive: true })
    }
    const xdg = join(home, 'xdg config')
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg, REVIEWKIT_CONFIG_DIR: '' }
    const claudeEnv = join(home, 'claude env')
    const manual = join(home, 'manual bin')
    mkdirSync(manual)
    symlinkSync(join(root, 'bin/reviewkit'), join(manual, 'reviewkit'))
    env.PATH = `${manual}:${process.env.PATH}`
    const run = (args: string[], extra = {}) => {
      const stdout = join(home, 'stdout')
      const stderr = join(home, 'stderr')
      const out = openSync(stdout, 'w')
      const err = openSync(stderr, 'w')
      try {
        const result = spawnSync('/bin/bash', args, { stdio: ['ignore', out, err], env: { ...env, ...extra } })
        return { status: result.status, stdout: readFileSync(stdout, 'utf8'), stderr: readFileSync(stderr, 'utf8') }
      } finally {
        closeSync(out)
        closeSync(err)
      }
    }
    const command = json('hooks/hooks.json').hooks.SessionStart[0].hooks[0].command
    expect(run(['-c', command], { CLAUDE_PLUGIN_ROOT: claude, CLAUDE_ENV_FILE: claudeEnv })).toMatchObject({ status: 0, stdout: '', stderr: '' })
    const settings = join(xdg, 'reviewkit/settings.json')
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual(DEFAULT_SETTINGS)
    expect(run(['-c', '. "$1"; command -v reviewkit; reviewkit settings', 'bash', claudeEnv]).stdout).toContain(join(claude, 'bin/reviewkit'))

    const customized = '{"models":{"codex":{"explain":"my model"}},"stages":{"nearby":false}}\n'
    writeFileSync(settings, customized)
    const firstUse = (extra = {}) => run([join(codex, 'hooks/session-start.sh'), '--first-use'], extra)
    expect(firstUse()).toMatchObject({ status: 0, stdout: '', stderr: '' })
    expect(readFileSync(settings, 'utf8')).toBe(customized)
    const custom = join(home, 'custom config')
    expect(firstUse({ REVIEWKIT_CONFIG_DIR: custom })).toMatchObject({ status: 0, stdout: '', stderr: '' })
    expect(JSON.parse(readFileSync(join(custom, 'settings.json'), 'utf8'))).toEqual(DEFAULT_SETTINGS)
    const codexCli = run(['-c', 'PATH="$1/bin:$PATH" reviewkit settings', 'bash', codex])
    expect(codexCli.status, codexCli.stderr).toBe(0)
    expect(JSON.parse(codexCli.stdout).models.codex.explain).toBe('my model')

    rmSync(claude, { recursive: true })
    rmSync(codex, { recursive: true })
    expect(run(['-c', 'reviewkit root']).stdout.trim()).toBe(root)
    expect(readFileSync(settings, 'utf8')).toBe(customized)
  } finally { rmSync(home, { recursive: true, force: true }) }
})
