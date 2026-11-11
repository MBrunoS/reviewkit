import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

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
  expect(readFileSync(join(root, 'skills/review/SKILL.md'), 'utf8')).toContain('"<cli>" stage spec')
})

it('checks prerequisites quietly on success and emits one actionable line for a failure', () => {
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
    const invoke = () => spawnSync('/bin/sh', [join(root, 'hooks/session-start.sh')], { encoding: 'utf8', env: { PATH: bin, GH_CALLED: called } })
    expect(invoke()).toMatchObject({ status: 0, stdout: '', stderr: '' })
    mock('node', 'exit 1')
    expect(invoke()).toMatchObject({ stdout: '', stderr: 'ReviewKit needs Node 22.13 or newer.\n' })
    mock('node', 'exit 0')
    expect(existsSync(called)).toBe(false)
    rmSync(join(bin, 'node'))
    expect(invoke()).toMatchObject({ stdout: '', stderr: 'ReviewKit needs node on PATH.\n' })
    symlinkSync('/bin/sh', join(bin, 'sh'))
    symlinkSync(root, join(bin, 'plugin with spaces'))
    const command = json('hooks/hooks.json').hooks.SessionStart[0].hooks[0].command
    const hooked = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', env: { PATH: bin, CLAUDE_PLUGIN_ROOT: join(bin, 'plugin with spaces') } })
    expect(hooked.status, hooked.stderr).toBe(0)
  } finally { rmSync(bin, { recursive: true, force: true }) }
})
