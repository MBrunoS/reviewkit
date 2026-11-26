/** Opening a finding's `path:line` in the reader's editor ($VISUAL, else $EDITOR, else vi). */
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve } from 'node:path'

/**
 * The command that opens `file` at `line`. Most terminal editors take
 * `+<line> <file>`; VS Code and its forks take `--goto <file>:<line>`, and
 * Sublime, Zed and Helix take `<file>:<line>`. The editor variable may carry
 * arguments of its own (`code --wait`).
 */
export function editorCommand(env: NodeJS.ProcessEnv, file: string, at: unknown): { command: string; args: string[] } {
  // Only a positive whole number: vi runs `+<anything>` as an Ex command, and `!` in one runs a shell.
  const line = typeof at === 'number' && Number.isInteger(at) && at > 0 ? at : 1
  const [command, ...own] = (env.VISUAL || env.EDITOR || 'vi').trim().split(/\s+/)
  const name = basename(command).replace(/\.exe$/i, '')
  if (/^(code|code-insiders|codium|cursor|windsurf)$/.test(name)) return { command, args: [...own, '--goto', `${file}:${line}`] }
  if (/^(subl|zed|hx|helix)$/.test(name)) return { command, args: [...own, `${file}:${line}`] }
  return { command, args: [...own, `+${line}`, file] }
}

/**
 * The file a review's `path` names in the checkout at `root`, or why it can't
 * be opened: missing, or outside the repository (`../`, an absolute path, or a
 * symlink out of it). A review's paths come from agents reading the change.
 */
export function checkoutFile(root: string, path: string): { file: string } | { problem: string } {
  const inside = (base: string, file: string) => {
    const rel = relative(base, file)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  }
  const file = resolve(root, path)
  if (!inside(root, file)) return { problem: `${path} is outside this repository; not opening it.` }
  if (!existsSync(file)) return { problem: `${path} isn't in this checkout (${root}).` }
  if (!inside(realpathSync(root), realpathSync(file))) return { problem: `${path} leads outside this repository; not opening it.` }
  return { file }
}

/** Run the editor in the foreground; the terminal must be handed over first (Ink's suspendTerminal). */
export function openInEditor(file: string, line: unknown, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const { command, args } = editorCommand(env, file, line)
  const result = spawnSync(command, args, { stdio: 'inherit', env })
  if (result.error) return `could not run ${command}: ${result.error.message}`
  if (result.status) return `${command} exited with ${result.status}`
  return undefined
}
