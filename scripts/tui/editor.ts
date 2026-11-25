/** Opening a finding's `path:line` in the reader's editor ($VISUAL, else $EDITOR, else vi). */
import { spawnSync } from 'node:child_process'
import { basename } from 'node:path'

/**
 * The command that opens `file` at `line`. Most terminal editors take
 * `+<line> <file>`; VS Code and its forks take `--goto <file>:<line>`, and
 * Sublime, Zed and Helix take `<file>:<line>`. The editor variable may carry
 * arguments of its own (`code --wait`).
 */
export function editorCommand(env: NodeJS.ProcessEnv, file: string, line: number): { command: string; args: string[] } {
  const [command, ...own] = (env.VISUAL || env.EDITOR || 'vi').trim().split(/\s+/)
  const name = basename(command).replace(/\.exe$/i, '')
  if (/^(code|code-insiders|codium|cursor|windsurf)$/.test(name)) return { command, args: [...own, '--goto', `${file}:${line}`] }
  if (/^(subl|zed|hx|helix)$/.test(name)) return { command, args: [...own, `${file}:${line}`] }
  return { command, args: [...own, `+${line}`, file] }
}

/** Run the editor in the foreground; the terminal must be handed over first (Ink's suspendTerminal). */
export function openInEditor(file: string, line: number, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const { command, args } = editorCommand(env, file, line)
  const result = spawnSync(command, args, { stdio: 'inherit', env })
  if (result.error) return `could not run ${command}: ${result.error.message}`
  if (result.status) return `${command} exited with ${result.status}`
  return undefined
}
