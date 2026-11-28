// The installer's pure core: choices in, a list of files to create out.
// Prompts (prompts.ts) produce the choices; apply.ts carries the plan out and
// records it in a manifest, so a re-run removes what's no longer chosen and
// --uninstall removes exactly what was installed. Unit-tested
// (tests/unit/install/plan.test.ts).
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { configDir, DEFAULT_SETTINGS, loadSettings, mergeSettings, settingsPath, type UserSettings } from '../review/settings'

type LegacyAgentName = 'review-explainer' | 'review-scout'

export interface Choices {
  claude: boolean
  codex: boolean
  binDir: string
  settings: UserSettings
  /**
   * Whether to install the reviewkit skill (#158), which lets the agent you
   * hand a review to discuss and act on it. Optional: `reviewkit guide agent`
   * prints the same instructions without it.
   */
  agentSkill: boolean
}

/** The skill folder that hands a finished review to your own agent (#158): skills/reviewkit. */
export const AGENT_SKILL = 'reviewkit'

/** Older manifests stored per-agent model choices, and no answer for the agent skill (read as yes). */
export type SavedChoices = Omit<Choices, 'agentSkill'> & {
  agentSkill?: boolean
  models?: { claude: Record<LegacyAgentName, string>; codex: Record<LegacyAgentName, string> }
}

export interface Env {
  root: string
  home: string
  claudeDir: string
  codexDir: string
  /** Codex discovers user skills here. */
  agentsSkillsDir: string
  configDir: string
}

export function envFrom(root: string, e: NodeJS.ProcessEnv = process.env): Env {
  const home = e.HOME || homedir()
  return {
    root,
    home,
    claudeDir: e.CLAUDE_CONFIG_DIR || join(home, '.claude'),
    codexDir: e.CODEX_HOME || join(home, '.codex'),
    agentsSkillsDir: e.REVIEWKIT_AGENTS_SKILLS_DIR || join(home, '.agents', 'skills'),
    configDir: configDir(e),
  }
}

export function defaultChoices(env: Env, detected: { claude: boolean; codex: boolean }, e: NodeJS.ProcessEnv = process.env): Choices {
  return {
    claude: detected.claude || !detected.codex,
    codex: detected.codex,
    binDir: e.REVIEWKIT_BIN_DIR || join(env.home, '.local', 'bin'),
    settings: DEFAULT_SETTINGS,
    agentSkill: true,
  }
}

/**
 * Where the installer starts: the last install's answers, else the defaults.
 * The stage settings come from settings.json when it exists, because the user
 * may have edited it by hand since, and a re-run must not undo that.
 */
export function startingChoices(saved: SavedChoices | undefined, env: Env, detected: { claude: boolean; codex: boolean }, e: NodeJS.ProcessEnv = process.env): Choices {
  const base: SavedChoices = saved ?? defaultChoices(env, detected, e)
  const inForce = { REVIEWKIT_CONFIG_DIR: env.configDir }
  const settings = existsSync(settingsPath(inForce)) ? loadSettings(inForce) : mergeSettings(base.settings, false)
  // Migrate old installer model choices once. Explicit settings always win.
  const raw = existsSync(settingsPath(inForce)) ? JSON.parse(readFileSync(settingsPath(inForce), 'utf8')) : base.settings
  for (const host of ['claude', 'codex'] as const) {
    for (const [agent, role] of [['review-explainer', 'explain'], ['review-scout', 'nearby']] as const) {
      const model = base.models?.[host]?.[agent]
      if (model && !raw.models?.[host]?.[role]) settings.models[host][role] = model
    }
  }
  return { claude: base.claude, codex: base.codex, binDir: base.binDir, settings, agentSkill: base.agentSkill ?? true }
}

export type Action =
  | { kind: 'link'; path: string; target: string }
  | { kind: 'write'; path: string; content: string }
  | { kind: 'settings'; path: string }

/** Everything the installer writes, for these choices. Files only: the caller creates parent folders. */
export function plan(choices: Choices, env: Env): Action[] {
  const actions: Action[] = []
  const skills = skillsInRepo(env.root).filter((skill) => choices.agentSkill || skill !== AGENT_SKILL)
  actions.push({ kind: 'link', path: join(choices.binDir, 'reviewkit'), target: join(env.root, 'bin', 'reviewkit') })

  const targets = [
    { on: choices.claude, skillsDir: join(env.claudeDir, 'skills') },
    { on: choices.codex, skillsDir: env.agentsSkillsDir },
  ]
  for (const target of targets.filter((target) => target.on)) {
    for (const skill of skills) actions.push({ kind: 'link', path: join(target.skillsDir, skill), target: join(env.root, 'skills', skill) })
  }
  actions.push({ kind: 'settings', path: join(env.configDir, 'settings.json') })
  return actions
}

/** The skill folders present in this clone, so a new one never goes unnoticed. */
function skillsInRepo(root: string): string[] {
  return readdirSync(join(root, 'skills'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(root, 'skills', d.name, 'SKILL.md')))
    .map((d) => d.name)
    .sort()
}

