/**
 * `reviewkit init`: set up ReviewKit for the repository you're in, from the
 * terminal. The setup itself is the review-init skill: an agent reads the
 * repository, drafts `.reviewkit/project.md`, `.reviewkit/config.json` and
 * maybe a PR template, and writes them only after you approve. That needs an
 * agent, so this command says why, then asks how to run it: start Claude Code
 * or Codex here, told to follow the skill, or copy the in-session command
 * (`/review init`, `$review init`) to run yourself. `--host` skips the question.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { usageError, type Args } from './args'
import { onPath } from './proc'
import { tryRepoRoot } from './run-context'
import { setupSettings, settingsPath, type Host } from './settings'
import { toolRoot } from './tool-root'

const AGENT_NAME: Record<Host, string> = { claude: 'Claude Code', codex: 'Codex' }

/** One agent `init` could use: whether ReviewKit's skills are installed for it, and whether it can be started here. */
export interface Agent {
  host: Host
  /** How ReviewKit is installed for it: its skills linked by install.sh, or as a plugin. Undefined: not found. */
  install?: 'manual' | 'plugin'
  /** Whether the agent's CLI is on PATH, so init can start it. */
  runnable: boolean
}

export interface FindDeps {
  env: NodeJS.ProcessEnv
  onPath: (program: string) => boolean
  exists: (path: string) => boolean
  read: (path: string) => string | undefined
  list: (dir: string) => string[]
}

const realDeps = (): FindDeps => ({
  env: process.env,
  onPath: (program) => onPath(program),
  exists: existsSync,
  read: (path) => { try { return readFileSync(path, 'utf8') } catch { return undefined } },
  list: (dir) => { try { return readdirSync(dir) } catch { return [] } },
})

/** Whether a folder at most `depth` levels under `dir` is named reviewkit: a plugin cache's layout. */
function hasReviewkitFolder(dir: string, depth: number, list: FindDeps['list']): boolean {
  if (depth < 0) return false
  return list(dir).some((name) => name.toLowerCase() === 'reviewkit' || hasReviewkitFolder(join(dir, name), depth - 1, list))
}

/**
 * Claude Code and Codex, each with how ReviewKit is installed for it, where
 * install.sh or the plugin put it: the same folders install.sh writes
 * (CLAUDE_CONFIG_DIR, CODEX_HOME, REVIEWKIT_AGENTS_SKILLS_DIR).
 */
export function findAgents(deps: FindDeps = realDeps()): Agent[] {
  const home = deps.env.HOME || homedir()
  const claudeDir = deps.env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const codexDir = deps.env.CODEX_HOME || join(home, '.codex')
  const agentsSkills = deps.env.REVIEWKIT_AGENTS_SKILLS_DIR || join(home, '.agents', 'skills')
  const claudePlugins = deps.read(join(claudeDir, 'plugins', 'installed_plugins.json')) ?? ''
  const claude: Agent['install'] = deps.exists(join(claudeDir, 'skills', 'review', 'SKILL.md')) ? 'manual'
    : /"reviewkit@/.test(claudePlugins) ? 'plugin' : undefined
  const codex: Agent['install'] = deps.exists(join(agentsSkills, 'review', 'SKILL.md')) ? 'manual'
    : hasReviewkitFolder(join(codexDir, 'plugins'), 3, deps.list) ? 'plugin' : undefined
  return [
    { host: 'claude', install: claude, runnable: deps.onPath('claude') },
    { host: 'codex', install: codex, runnable: deps.onPath('codex') },
  ]
}

/** What to type in the agent's session to run the setup: `/review init`, `/reviewkit:review init` or `$review init`. */
export function sessionCommand(agent: Pick<Agent, 'host' | 'install'>, update = false): string {
  const entry = agent.host === 'codex' ? '$review' : agent.install === 'plugin' ? '/reviewkit:review' : '/review'
  return `${entry} init${update ? ' --update' : ''}`
}

/**
 * The agent's command line and working directory: everything the launch needs
 * but the process, so a test can check it without starting an agent.
 *
 * With ReviewKit installed for the agent, the session opens with what you'd
 * type in it, `/review init` or `$review init`, and the skill finds its own
 * files, wherever the installation put them. Without, the prompt names the
 * review-init skill by its path in this installation, and passes it what
 * review/references/utilities.md passes it: the absolute `<cli>` and `<root>`.
 */
export function initLaunch({ agent, update, repo, root = toolRoot() }: { agent: Pick<Agent, 'host' | 'install'>; update: boolean; repo: string; root?: string }): { cmd: Host; args: string[]; cwd: string } {
  return { cmd: agent.host, args: [agent.install ? sessionCommand(agent, update) : skillPrompt(agent, update, repo, root)], cwd: repo }
}

/** The prompt for an agent without ReviewKit installed: the skill by its path, and the paths it would be given. */
function skillPrompt(agent: Pick<Agent, 'host' | 'install'>, update: boolean, repo: string, root: string): string {
  const skill = join(root, 'skills', 'review-init', 'SKILL.md')
  const cli = join(root, 'bin', 'reviewkit')
  const entry = sessionCommand(agent).replace(/ init$/, '')
  return [
    `Set up ReviewKit for the repository at ${JSON.stringify(repo)}: read and follow the review-init skill at ${JSON.stringify(skill)}${update ? ' with --update' : ''}.`,
    `Use ${JSON.stringify(cli)} as <cli> and ${JSON.stringify(root)} as <root>; <entry> is ${entry}.`,
  ].join('\n')
}

/** One answer to "how do you want to run it?". */
export type Choice =
  | { kind: 'start'; agent: Agent; label: string; hint?: string }
  | { kind: 'copy'; agent: Agent; text: string; label: string; hint?: string }
  | { kind: 'cancel'; label: string }

/**
 * The answers, best first: start each agent that's on PATH, the ones with
 * ReviewKit installed first; copy the in-session command for each agent with
 * ReviewKit installed (with none, the full prompt for the first agent, since
 * a bare `/review init` would find no skill); cancel.
 */
export function initChoices(agents: Agent[], { update, repo, root }: { update: boolean; repo: string; root?: string }): Choice[] {
  const ordered = [...agents].sort((a, b) => Number(Boolean(b.install)) - Number(Boolean(a.install)))
  const installed = ordered.filter((agent) => agent.install)
  const start: Choice[] = ordered.filter((agent) => agent.runnable).map((agent) => ({
    kind: 'start', agent, label: `Start ${AGENT_NAME[agent.host]} here`,
    hint: agent.install ? `opens with ${sessionCommand(agent, update)}` : "ReviewKit's skills aren't installed for it; it's pointed at the skill's file",
  }))
  const copy: Choice[] = installed.length
    ? installed.map((agent) => {
      const text = sessionCommand(agent, update)
      return { kind: 'copy', agent, text, label: `I'll run it myself: copy ${text}`, hint: `in ${AGENT_NAME[agent.host]}, in this repository` }
    })
    : ordered.slice(0, 1).map((agent) => ({
      kind: 'copy', agent, text: skillPrompt(agent, update, repo, root ?? toolRoot()),
      label: "I'll run it myself: copy the prompt", hint: 'paste it into an agent session in this repository',
    }))
  return [...start, ...copy, { kind: 'cancel', label: 'Cancel' }]
}

const WHY = [
  'Setting up a repository needs an agent: it reads the code and drafts',
  '.reviewkit/project.md and config.json (and a PR template if you have none),',
  'then writes them only after you approve. Nothing is committed.',
].join('\n')

function launch(agent: Agent, update: boolean, repo: string): void {
  const { cmd, args, cwd } = initLaunch({ agent, update, repo })
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit' })
  if (result.error) throw new Error(`reviewkit init: could not start ${cmd}: ${result.error.message}`)
  process.exitCode = result.status ?? 1
}

export async function main({ positionals, values }: Args): Promise<void> {
  if (positionals.length) usageError('usage: reviewkit init [--update] [--host claude|codex]')
  const update = values.update === true
  const agents = findAgents()
  // An agent's shell tool has no terminal: starting a second agent there would wait on keys no one presses.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    const commands = agents.filter((agent) => agent.install).map((agent) => `${sessionCommand(agent, update)} (${AGENT_NAME[agent.host]})`)
    console.error(`reviewkit init needs an interactive terminal. In an agent session, run ${commands.length ? commands.join(' or ') : '/review init (Claude Code) or $review init (Codex)'} instead.`)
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
    const agent = agents.find((each) => each.host === values.host)!
    if (!agent.runnable) throw new Error(`reviewkit init: could not find ${values.host} on PATH; install it, or run reviewkit init without --host`)
    console.log(`${WHY}\n\nStarting ${AGENT_NAME[agent.host]} in ${repo}.`)
    return launch(agent, update, repo)
  }

  const p = await import('@clack/prompts')
  const choices = initChoices(agents, { update, repo })
  p.intro('Set up ReviewKit for this repository')
  p.note(WHY, 'Why an agent')
  const picked = await p.select({
    message: 'How do you want to run it?',
    options: choices.map((choice, i) => ({ value: i, label: choice.label, ...(choice.kind !== 'cancel' && choice.hint ? { hint: choice.hint } : {}) })),
  })
  const choice = p.isCancel(picked) ? undefined : choices[picked]
  if (!choice || choice.kind === 'cancel') {
    p.cancel('Nothing changed. Run reviewkit init again when you want to set it up.')
    return
  }
  if (choice.kind === 'copy') {
    const { copyText } = await import('../tui/clipboard')
    const copied = copyText(choice.text, 'reviewkit-init.txt')
    const where = copied.program ? 'Copied to your clipboard' : `Copied via your terminal, and saved to ${copied.file}`
    p.outro(`${where}. Run it in ${AGENT_NAME[choice.agent.host]}, in ${repo}:\n\n  ${choice.text.split('\n').join('\n  ')}`)
    return
  }
  p.outro(`Starting ${AGENT_NAME[choice.agent.host]} in ${repo}.`)
  launch(choice.agent, update, repo)
}
