/**
 * `reviewkit init`: set up ReviewKit for the repository you're in. It's the
 * only way in: no agent command starts the setup.
 *
 * The setup itself is the review-init skill: an agent reads the repository,
 * drafts `.reviewkit/project.md`, `.reviewkit/config.json` and maybe a PR
 * template, and writes them only after you approve. That needs an agent, so
 * this command says why, then asks how to run it: start Claude Code or Codex
 * here, told to follow the skill, or copy that prompt to paste into an agent
 * yourself. `--host` skips the question. It ends by pointing to `reviewkit`,
 * the terminal UI, where reviews start.
 */
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { usageError, type Args } from './args'
import { onPath } from './proc'
import { tryRepoRoot } from './run-context'
import { setupSettings, settingsPath, type Host } from './settings'
import { toolRoot } from './tool-root'

const AGENT_NAME: Record<Host, string> = { claude: 'Claude Code', codex: 'Codex' }
const HOSTS: Host[] = ['claude', 'codex']

/**
 * The prompt that starts the setup: the review-init skill by its path in this
 * installation, with what the skill needs, the absolute `<cli>` and `<root>`.
 * The paths come from where this `reviewkit` runs, so they follow the
 * installation wherever it is.
 */
export function initPrompt({ update, repo, root = toolRoot() }: { update: boolean; repo: string; root?: string }): string {
  const skill = join(root, 'skills', 'review-init', 'SKILL.md')
  const cli = join(root, 'bin', 'reviewkit')
  return [
    `Set up ReviewKit for the repository at ${JSON.stringify(repo)}: read and follow the review-init skill at ${JSON.stringify(skill)}${update ? ' with --update' : ''}.`,
    `Use ${JSON.stringify(cli)} as <cli> and ${JSON.stringify(root)} as <root>.`,
  ].join('\n')
}

/** The agent's command line and working directory: everything the launch needs but the process, so a test can check it without starting an agent. */
export function initLaunch({ host, update, repo, root }: { host: Host; update: boolean; repo: string; root?: string }): { cmd: Host; args: string[]; cwd: string } {
  return { cmd: host, args: [initPrompt({ update, repo, root })], cwd: repo }
}

/** One answer to "how do you want to run it?". */
export type Choice =
  | { kind: 'start'; host: Host; label: string }
  | { kind: 'copy'; label: string; hint: string }
  | { kind: 'cancel'; label: string }

/** The answers: start each agent that's on PATH, copy the prompt, cancel. */
export function initChoices(runnable: Host[]): Choice[] {
  return [
    ...HOSTS.filter((host) => runnable.includes(host)).map((host): Choice => ({ kind: 'start', host, label: `Start ${AGENT_NAME[host]} here` })),
    { kind: 'copy', label: "I'll run it myself: copy the prompt", hint: 'paste it into an agent session in this repository' },
    { kind: 'cancel', label: 'Cancel' },
  ]
}

const WHY = [
  'Setting up a repository needs an agent: it reads the code and drafts',
  '.reviewkit/project.md and config.json (and a PR template if you have none),',
  'then writes them only after you approve. Nothing is committed.',
].join('\n')

/** Where reviews start once the repository is set up. */
export const NEXT = 'Next: run reviewkit in this repository to start a review.'

/** Start the agent in the foreground, then point to reviewkit once it exits cleanly. */
function launch(host: Host, update: boolean, repo: string): void {
  const { cmd, args, cwd } = initLaunch({ host, update, repo })
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit' })
  if (result.error) throw new Error(`reviewkit init: could not start ${cmd}: ${result.error.message}`)
  process.exitCode = result.status ?? 1
  if (result.status === 0) console.log(`\n${NEXT}`)
}

export async function main({ positionals, values }: Args): Promise<void> {
  if (positionals.length) usageError('usage: reviewkit init [--update] [--host claude|codex]')
  const update = values.update === true
  // An agent's shell tool has no terminal: starting a second agent there would wait on keys no one presses.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('reviewkit init needs an interactive terminal: it asks how to run the setup, then starts an agent for it. Run it in a terminal, in the repository to set up.')
    process.exit(2)
  }
  const repo = tryRepoRoot()
  if (!repo) {
    console.error(`reviewkit init: ${process.cwd()} is not inside a git repository. Run it from the repository to set up.`)
    process.exit(2)
  }
  // Reviews need personal settings too; the skill's session doesn't create them.
  if (setupSettings() === 'created') console.log(`Created your settings at ${settingsPath()}.`)

  if (values.host !== undefined) {
    if (values.host !== 'claude' && values.host !== 'codex') usageError('--host must be claude or codex')
    const host: Host = values.host
    if (!onPath(host)) throw new Error(`reviewkit init: could not find ${host} on PATH; install it, or run reviewkit init without --host`)
    console.log(`${WHY}\n\nStarting ${AGENT_NAME[host]} in ${repo}.`)
    return launch(host, update, repo)
  }

  const p = await import('@clack/prompts')
  const choices = initChoices(HOSTS.filter((host) => onPath(host)))
  p.intro('Set up ReviewKit for this repository')
  p.note(WHY, 'Why an agent')
  const picked = await p.select({
    message: 'How do you want to run it?',
    options: choices.map((choice, i) => ({ value: i, label: choice.label, ...(choice.kind === 'copy' ? { hint: choice.hint } : {}) })),
  })
  const choice = p.isCancel(picked) ? undefined : choices[picked]
  if (!choice || choice.kind === 'cancel') {
    p.cancel('Nothing changed. Run reviewkit init again when you want to set it up.')
    return
  }
  if (choice.kind === 'copy') {
    const text = initPrompt({ update, repo })
    const { copyText } = await import('../tui/clipboard')
    const copied = copyText(text, 'reviewkit-init.txt')
    const where = copied.program ? 'Copied to your clipboard' : `Copied via your terminal, and saved to ${copied.file}`
    p.outro(`${where}. Paste it into an agent session in ${repo}:\n\n  ${text.split('\n').join('\n  ')}\n\nWhen it's done, ${NEXT.replace(/^Next: r/, 'r')}`)
    return
  }
  p.outro(`Starting ${AGENT_NAME[choice.host]} in ${repo}.`)
  launch(choice.host, update, repo)
}
