// The installer's pure core: choices in, a list of files to create out.
// Prompts (prompts.ts) produce the choices; apply.ts carries the plan out and
// records it in a manifest, so a re-run removes what's no longer chosen and
// --uninstall removes exactly what was installed. Unit-tested
// (tests/unit/install/plan.test.ts).
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { configDir, DEFAULT_SETTINGS, loadSettings, mergeSettings, settingsPath, type UserSettings } from '../review/settings'

/** Shipped skills. review and its alias are entry points; stage skills are hidden. */
export const SKILLS = {
  review: { label: '/review', hint: 'the ReviewKit entry point (always installed)' },
  'review-report': { label: 'report', hint: 'internal report stage' },
  'review-finish': { label: 'finish', hint: 'internal finish stage' },
  'review-pr': { label: '/review-pr', hint: 'the full review (always installed)' },
  'review-init': { label: '/review-init', hint: 'drafts .reviewkit/ for a repository' },
  'review-plan': { label: '/review-plan', hint: 'stage on its own: the blind test plan' },
  'review-explain': { label: '/review-explain', hint: 'stage on its own: explain the diff' },
  'review-nearby': { label: '/review-nearby', hint: 'stage on its own: bugs near the change' },
  'review-audit': { label: '/review-audit', hint: 'stage on its own: tests vs the plan, revert check' },
  'review-execute': { label: '/review-execute', hint: 'stage on its own: probe the PR running locally' },
  'review-handoff': { label: '/review-handoff', hint: 'stage on its own: a running app and a checklist for you' },
} as const
export type SkillName = keyof typeof SKILLS

export const AGENTS = ['review-explainer', 'review-scout'] as const
export type AgentName = (typeof AGENTS)[number]

export interface Choices {
  claude: boolean
  codex: boolean
  /** Linked as commands; review-pr is added regardless. */
  skills: SkillName[]
  binDir: string
  settings: UserSettings
  /** Legacy install.json choices, read only for migration. New installs keep models in settings. */
  models?: { claude: Record<AgentName, string>; codex: Record<AgentName, string> }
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
    skills: ['review', 'review-pr', 'review-init', 'review-plan', 'review-explain', 'review-nearby', 'review-audit', 'review-execute', 'review-handoff', 'review-report', 'review-finish'],
    binDir: e.REVIEWKIT_BIN_DIR || join(env.home, '.local', 'bin'),
    settings: DEFAULT_SETTINGS,
  }
}

/**
 * Where the installer starts: the last install's answers, else the defaults.
 * The stage settings come from settings.json when it exists, because the user
 * may have edited it by hand since, and a re-run must not undo that.
 */
export function startingChoices(saved: Choices | undefined, env: Env, detected: { claude: boolean; codex: boolean }, e: NodeJS.ProcessEnv = process.env): Choices {
  const base = saved ?? defaultChoices(env, detected, e)
  const inForce = { REVIEWKIT_CONFIG_DIR: env.configDir }
  const settings = existsSync(settingsPath(inForce)) ? loadSettings(inForce) : mergeSettings(base.settings)
  // Migrate old installer model choices once. Explicit settings always win.
  const raw = existsSync(settingsPath(inForce)) ? JSON.parse(readFileSync(settingsPath(inForce), 'utf8')) : base.settings
  for (const host of ['claude', 'codex'] as const) {
    for (const [agent, role] of [['review-explainer', 'explain'], ['review-scout', 'nearby']] as const) {
      const model = base.models?.[host]?.[agent]
      if (model && !raw.models?.[host]?.[role]) settings.models[host][role] = model
    }
  }
  const { models: legacy, ...current } = base
  return { ...current, settings }
}

export type Action =
  | { kind: 'link'; path: string; target: string }
  | { kind: 'write'; path: string; content: string }

/** Everything the installer writes, for these choices. Files only: the caller creates parent folders. */
export function plan(choices: Choices, env: Env): Action[] {
  const actions: Action[] = []
  const skills = [...new Set<SkillName>(['review', 'review-pr', 'review-report', 'review-finish', ...choices.skills])]
  actions.push({ kind: 'link', path: join(choices.binDir, 'reviewkit'), target: join(env.root, 'bin', 'reviewkit') })

  const targets = [
    { on: choices.claude, skillsDir: join(env.claudeDir, 'skills') },
    { on: choices.codex, skillsDir: env.agentsSkillsDir },
  ]
  for (const target of targets.filter((target) => target.on)) {
    for (const skill of skills) actions.push({ kind: 'link', path: join(target.skillsDir, skill), target: join(env.root, 'skills', skill) })
  }
  actions.push({ kind: 'write', path: join(env.configDir, 'settings.json'), content: JSON.stringify(choices.settings, null, 2) + '\n' })
  return actions
}

/** The skill folders present in this clone, so a new one never goes unnoticed. */
export function skillsInRepo(root: string): string[] {
  return readdirSync(join(root, 'skills'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
}

