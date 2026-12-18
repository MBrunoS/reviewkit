import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
  expect(json('.claude-plugin/marketplace.json').plugins[0].version).toBe(json('package.json').version)
  expect(json('.codex-plugin/plugin.json').skills).toBe('./skills/')
  expect(json('.agents/plugins/marketplace.json').plugins[0].source).toEqual({ source: 'local', path: './' })
  expect(json('.claude-plugin/marketplace.json').plugins[0].source).toBe('./')
  expect(readFileSync(join(root, 'skills/review-pr/headless.md'), 'utf8')).toContain('reviewkit work R --host <host>')
  // Reviews start in the TUI: the plugin ships no command that starts one.
  expect(existsSync(join(root, 'skills/review'))).toBe(false)
})

it("gives every skill a name and description that parse as YAML plain scalars, as hosts read them", () => {
  // No YAML parser is a dependency, so this checks what breaks a plain scalar: a ": " or " #" inside it,
  // or a leading indicator character. A description that needs them must be quoted.
  const wrong: string[] = []
  for (const dir of readdirSync(join(root, 'skills'))) {
    const path = join(root, 'skills', dir, 'SKILL.md')
    if (!existsSync(path)) continue
    const front = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(path, 'utf8'))?.[1]
    if (!front) { wrong.push(`${dir}: no frontmatter`); continue }
    for (const key of ['name', 'description']) {
      const value = new RegExp(`^${key}: (.*)$`, 'm').exec(front)?.[1]
      if (!value) { wrong.push(`${dir}: no ${key}`); continue }
      if (/^"(?:[^"\\]|\\.)*"$/.test(value) || /^'(?:[^']|'')*'$/.test(value)) continue
      if (/: |\s#|:$/.test(value) || /^[-?:,[\]{}#&*!|>'"%@`]/.test(value)) wrong.push(`${dir}: ${key} isn't a valid plain scalar`)
    }
  }
  expect(wrong).toEqual([])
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

it('keeps plugin and manual commands independent through a plugin upgrade and removal', () => {
  const home = mkdtempSync(join(tmpdir(), 'reviewkit plugin '))
  try {
    const installBundle = (name: string, version: string) => {
      const installed = join(home, name, version)
      mkdirSync(installed, { recursive: true })
      for (const dir of ['bin', 'dist', 'hooks']) cpSync(join(root, dir), join(installed, dir), { recursive: true })
      // Give each bundle an observable version when the real launcher runs it.
      const bundle = join(installed, 'dist/reviewkit.mjs')
      const marker = JSON.stringify(`${name} ${version}`)
      writeFileSync(bundle, `if (process.argv[2] === 'settings' && process.argv[3] !== 'init') console.error(${marker})\n` + readFileSync(bundle, 'utf8'))
      return installed
    }
    const claude = installBundle("Claude's plugin", '1.0.0')
    const codex = installBundle('Codex plugin', '2.0.0')
    const manualInstall = installBundle('Manual install', '3.0.0')
    const xdg = join(home, 'xdg config')
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg, REVIEWKIT_CONFIG_DIR: '' }
    const claudeEnv = join(home, 'claude env')
    const manual = join(home, 'manual bin')
    mkdirSync(manual)
    symlinkSync(join(manualInstall, 'bin/reviewkit'), join(manual, 'reviewkit'))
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
    const startClaude = (plugin: string) => {
      rmSync(claudeEnv, { force: true })
      expect(run(['-c', command], { CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_ENV_FILE: claudeEnv }))
        .toMatchObject({ status: 0, stdout: '', stderr: '' })
    }
    startClaude(claude)
    const settings = join(xdg, 'reviewkit/settings.json')
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual(DEFAULT_SETTINGS)

    const customized = '{"models":{"codex":{"explain":"my model"}},"stages":{"nearby":false}}\n'
    writeFileSync(settings, customized)
    const firstUse = (extra = {}) => run([join(codex, 'hooks/session-start.sh'), '--first-use'], extra)
    expect(firstUse()).toMatchObject({ status: 0, stdout: '', stderr: '' })
    expect(readFileSync(settings, 'utf8')).toBe(customized)
    const custom = join(home, 'custom config')
    expect(firstUse({ REVIEWKIT_CONFIG_DIR: custom })).toMatchObject({ status: 0, stdout: '', stderr: '' })
    expect(JSON.parse(readFileSync(join(custom, 'settings.json'), 'utf8'))).toEqual(DEFAULT_SETTINGS)
    const expectSharedPreferences = (result: ReturnType<typeof run>, version: string) => {
      expect(result).toMatchObject({ status: 0, stderr: version + '\n' })
      expect(JSON.parse(result.stdout)).toMatchObject({
        settingsFile: settings, models: { codex: { explain: 'my model' } }, nearby: { run: false },
      })
    }
    const claudeSettings = () => run(['-c', '. "$1"; reviewkit settings', 'bash', claudeEnv])
    const expectOtherInstallations = () => {
      expectSharedPreferences(run(['-c', 'PATH="$1/bin:$PATH" reviewkit settings', 'bash', codex]), 'Codex plugin 2.0.0')
      expectSharedPreferences(run(['-c', 'reviewkit settings']), 'Manual install 3.0.0')
    }

    expectSharedPreferences(claudeSettings(), "Claude's plugin 1.0.0")
    expectOtherInstallations()

    const upgradedClaude = installBundle("Claude's plugin", '1.1.0')
    startClaude(upgradedClaude)
    rmSync(claude, { recursive: true })
    expectSharedPreferences(claudeSettings(), "Claude's plugin 1.1.0")
    expectOtherInstallations()

    rmSync(upgradedClaude, { recursive: true })
    rmSync(claudeEnv)
    expectOtherInstallations()
    expect(readFileSync(settings, 'utf8')).toBe(customized)
  } finally { rmSync(home, { recursive: true, force: true }) }
})
