#!/usr/bin/env node
// Cut a release: `pnpm release 0.6.0`.
//
// The installer, `reviewkit doctor`, the TUI's update notice and every saved
// report read the version from package.json, but people install a *tag*. A tag
// pushed without bumping package.json first ships a build that names the old
// version (v0.4.0 and v0.5.0 did). This does the three things in one step so
// they can't be done apart: bump the version in package.json and the plugin
// manifests, rebuild dist/, then commit and tag. It pushes nothing.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const MANIFESTS = ['package.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.claude-plugin/marketplace.json']
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit' })
const out = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8' }).trim()
const die = (message) => { console.error(`release: ${message}`); process.exit(1) }

const version = (process.argv[2] ?? '').replace(/^v/, '')
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) die('usage: pnpm release <major.minor.patch>, for example `pnpm release 0.6.0`')
if (out('git', ['status', '--porcelain', '--untracked-files=no'])) die('tracked files have changes; commit or stash them first')
if (out('git', ['tag', '--list', `v${version}`])) die(`the tag v${version} already exists`)

for (const file of MANIFESTS) {
  const path = join(root, file)
  const text = readFileSync(path, 'utf8')
  const next = text.replace(/("version":\s*")[^"]*(")/, `$1${version}$2`)
  if (next === text && !text.includes(`"version": "${version}"`)) die(`no "version" field in ${file}`)
  writeFileSync(path, next)
}

try {
  run('pnpm', ['build'])
} catch {
  run('git', ['checkout', '--', ...MANIFESTS, 'dist'])
  die('the build failed; the version files are back as they were')
}
run('git', ['add', ...MANIFESTS, 'dist'])
run('git', ['commit', '-m', `Release v${version}`])
run('git', ['tag', '-a', `v${version}`, '-m', `v${version}`])
console.log(`\nTagged v${version}. To publish it: git push origin HEAD v${version}`)
