// The installer's pure core: choices in, a list of files to create out.
// Prompts (prompts.ts) produce the choices; apply.ts carries the plan out and
// records it in a manifest, so a re-run removes what's no longer chosen and
// --uninstall removes exactly what was installed. Unit-tested
// (tests/unit/install/plan.test.ts).
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { configDir, DEFAULT_SETTINGS, loadSettings, settingsPath, type UserSettings } from '../review/settings'

/** Skills the user can expose as commands. `review-pr` is always installed. */
export const SKILLS = {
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
  /** Per target, per agent. Empty string = the agent file's own default. */
  models: { claude: Record<AgentName, string>; codex: Record<AgentName, string> }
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
    skills: ['review-pr', 'review-init', 'review-plan', 'review-explain', 'review-nearby', 'review-audit'],
    binDir: e.REVIEWKIT_BIN_DIR || join(env.home, '.local', 'bin'),
    settings: DEFAULT_SETTINGS,
    models: { claude: { 'review-explainer': '', 'review-scout': '' }, codex: { 'review-explainer': '', 'review-scout': '' } },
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
  return existsSync(settingsPath(inForce)) ? { ...base, settings: loadSettings(inForce) } : base
}

export type Action =
  | { kind: 'link'; path: string; target: string }
  | { kind: 'write'; path: string; content: string }

/** Read an agent definition and set its model (Claude front matter or Codex TOML). */
export function renderAgent(source: string, format: 'claude' | 'codex', model: string): string {
  if (!model) return source
  if (format === 'claude') return source.replace(/^model:.*$/m, `model: ${model}`)
  return source.replace(/^model = ".*"$/m, `model = ${JSON.stringify(model)}`)
}

/** Everything the installer writes, for these choices. Files only: the caller creates parent folders. */
export function plan(choices: Choices, env: Env, read: (p: string) => string = (p) => readFileSync(p, 'utf8')): Action[] {
  const actions: Action[] = []
  const skills = [...new Set<SkillName>(['review-pr', ...choices.skills])]
  actions.push({ kind: 'link', path: join(choices.binDir, 'reviewkit'), target: join(env.root, 'bin', 'reviewkit') })

  const targets: { on: boolean; format: 'claude' | 'codex'; skillsDir: string; agentsDir: string; ext: string }[] = [
    { on: choices.claude, format: 'claude', skillsDir: join(env.claudeDir, 'skills'), agentsDir: join(env.claudeDir, 'agents'), ext: 'md' },
    { on: choices.codex, format: 'codex', skillsDir: env.agentsSkillsDir, agentsDir: join(env.codexDir, 'agents'), ext: 'toml' },
  ]
  for (const t of targets.filter((t) => t.on)) {
    for (const s of skills) actions.push({ kind: 'link', path: join(t.skillsDir, s), target: join(env.root, 'skills', s) })
    if (!choices.settings.subagents) continue
    for (const a of AGENTS) {
      if (a === 'review-scout' && !choices.settings.stages.nearby) continue
      const source = join(env.root, 'agents', t.format, `${a}.${t.ext}`)
      const model = choices.models[t.format][a]
      if (a === 'review-explainer') {
        const definition = read(source)
        const deepDefinition = t.format === 'claude'
          ? renderAgent(definition, 'claude', 'opus')
              .replace(/^name: review-explainer$/m, 'name: review-explainer-deep')
          : renderAgent(definition, 'codex', 'gpt-6.1-sol')
              .replace(/^name = "review_explainer"$/m, 'name = "review_explainer_deep"')
              .replace(/^model_reasoning_effort = ".*"$/m, 'model_reasoning_effort = "medium"')
        actions.push({
          kind: 'write',
          path: join(t.agentsDir, `review-explainer-deep.${t.ext}`),
          content: deepDefinition,
        })
      }
      // A link keeps following `git pull`; a chosen model needs a real copy.
      actions.push(
        model
          ? { kind: 'write', path: join(t.agentsDir, `${a}.${t.ext}`), content: renderAgent(read(source), t.format, model) }
          : { kind: 'link', path: join(t.agentsDir, `${a}.${t.ext}`), target: source },
      )
    }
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
