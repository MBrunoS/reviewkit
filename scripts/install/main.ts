#!/usr/bin/env tsx
/**
 * Interactive installer. Started by install.sh once dependencies are in place.
 *
 *   ./install.sh                 ask, then install (a re-run starts from your last answers)
 *   ./install.sh --yes           no questions: your last answers, or the defaults
 *   ./install.sh --dry-run       show what would change, change nothing
 *   ./install.sh --uninstall     remove everything the installer wrote
 *
 * Without a terminal (CI, a script, an agent), it behaves as --yes.
 * Target folders follow CLAUDE_CONFIG_DIR, CODEX_HOME, PR_REVIEW_BIN_DIR,
 * PR_REVIEW_AGENTS_SKILLS_DIR and PR_REVIEW_CONFIG_DIR (else XDG_CONFIG_HOME).
 */
import * as p from '@clack/prompts'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyPlan, readManifest, uninstall, type Result } from './apply'
import { AGENTS, envFrom, plan, SKILLS, skillsInRepo, startingChoices, type Choices, type SkillName } from './plan'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const interactive = !argv.includes('--yes') && Boolean(process.stdin.isTTY && process.stdout.isTTY)
const env = envFrom(root)

const onPath = (cmd: string) => {
  try {
    execFileSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
const detected = { claude: onPath('claude') || existsSync(env.claudeDir), codex: onPath('codex') || existsSync(env.codexDir) }

const tilde = (s: string) => (s.startsWith(env.home + '/') ? '~' + s.slice(env.home.length) : s)

function report(results: Result[]) {
  const by = (o: Result['outcome']) => results.filter((r) => r.outcome === o)
  for (const r of results.filter((r) => r.outcome !== 'unchanged')) {
    const line = `${r.outcome.padEnd(8)} ${tilde(r.path)}${r.why ? `  (${r.why})` : ''}`
    if (r.outcome === 'skipped') p.log.warn(line)
    else p.log.message(line)
  }
  const n = (o: Result['outcome']) => `${by(o).length} ${o}`
  p.log.info([n('created'), n('updated'), n('removed'), n('unchanged'), n('skipped')].join(' · ') + (dryRun ? ' (dry run: nothing changed)' : ''))
}

/** The answer, or exit when the user pressed Ctrl-C / Esc. */
function bail<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value)) {
    p.cancel('Nothing installed.')
    process.exit(1)
  }
  return value as Exclude<T, symbol>
}

async function ask(start: Choices): Promise<Choices> {
  const targets = bail(await p.multiselect({
    message: 'Install for which agents?',
    options: [
      { value: 'claude', label: 'Claude Code', hint: detected.claude ? 'found' : 'not found' },
      { value: 'codex', label: 'Codex', hint: detected.codex ? 'found' : 'not found' },
    ],
    initialValues: [...(start.claude ? ['claude'] : []), ...(start.codex ? ['codex'] : [])],
    required: true,
  }))

  const skills = bail(await p.multiselect({
    message: 'Which commands should appear? /review-pr is always installed and runs every stage it needs either way.',
    options: (Object.keys(SKILLS) as SkillName[])
      .filter((s) => s !== 'review-pr')
      .map((s) => ({ value: s, label: SKILLS[s].label, hint: SKILLS[s].hint })),
    initialValues: start.skills.filter((s) => s !== 'review-pr'),
    required: false,
  }))

  const stages = bail(await p.multiselect({
    message: 'Which optional stages should /review-pr run? Plan, explain, audit and the report always run.',
    options: [
      { value: 'nearby', label: 'Nearby bugs', hint: 'proves pre-existing bugs near the change, drafts issues' },
      { value: 'revertCheck', label: 'Revert check', hint: 'reruns the PR’s tests with the change reverted (installs deps in a temp tree, 1–3 min)' },
      { value: 'execute', label: 'Execute', hint: 'probes untested cases on the PR running locally; projects whose notes say how to run the app' },
      { value: 'handoff', label: 'Hand-off', hint: 'a running app, data and a checklist for you; projects whose notes say how to run the app' },
    ],
    initialValues: Object.entries(start.settings.stages).filter(([, on]) => on).map(([k]) => k),
    required: false,
  }))

  const subagents = bail(await p.confirm({
    message: 'Run explain and nearby in background subagents? (faster, on their own models; no = in the main session)',
    initialValue: start.settings.subagents,
  }))

  const models = structuredClone(start.models)
  if (subagents) {
    const agents = AGENTS.filter((a) => a !== 'review-scout' || stages.includes('nearby'))
    if (targets.includes('claude')) {
      for (const a of agents) {
        const m = bail(await p.select({
          message: `Claude model for ${a}`,
          options: [
            { value: '', label: 'Default', hint: a === 'review-explainer' ? 'opus' : 'haiku' },
            { value: 'opus', label: 'Opus' },
            { value: 'sonnet', label: 'Sonnet' },
            { value: 'haiku', label: 'Haiku' },
            { value: 'inherit', label: 'Same as the main session' },
          ],
          initialValue: models.claude[a],
        }))
        models.claude[a] = m
      }
    }
    if (targets.includes('codex')) {
      for (const a of agents) {
        const m = bail(await p.text({
          message: `Codex model for ${a} (empty = the agent file's default)`,
          initialValue: models.codex[a],
          placeholder: a === 'review-explainer' ? 'gpt-6.1-sol' : 'gpt-6-luna',
        }))
        models.codex[a] = m.trim()
      }
    }
  }

  const binDir = bail(await p.text({ message: 'Where should the pr-review command go?', initialValue: tilde(start.binDir) }))

  return {
    claude: targets.includes('claude'),
    codex: targets.includes('codex'),
    skills: ['review-pr', ...(skills as SkillName[])],
    binDir: binDir.trim().replace(/^~(?=\/|$)/, env.home),
    settings: {
      subagents,
      stages: {
        nearby: stages.includes('nearby'),
        revertCheck: stages.includes('revertCheck'),
        execute: stages.includes('execute'),
        handoff: stages.includes('handoff'),
      },
    },
    models,
  }
}

async function main() {
  p.intro(`pr-review installer${dryRun ? ' (dry run)' : ''}`)

  if (argv.includes('--uninstall')) {
    const results = uninstall(env, { dryRun })
    if (!results.length) p.log.info('Nothing to remove: no install manifest found.')
    else report(results)
    p.outro('Review workspaces inside repositories stay; `pr-review purge` in a repo removes them.')
    return
  }

  // A skill folder the installer doesn't know about would silently never be
  // installed: fail loudly instead.
  const unknown = skillsInRepo(root).filter((s) => !(s in SKILLS))
  if (unknown.length) throw new Error(`skills/ has folders the installer doesn't know: ${unknown.join(', ')}. Add them to SKILLS in scripts/install/plan.ts.`)

  const saved = readManifest(env)?.choices
  const start = startingChoices(saved, env, detected)
  if (saved && !interactive) p.log.info('Using your previous answers.')
  const choices = interactive ? await ask(start) : start

  const actions = plan(choices, env)
  if (interactive) {
    const summary = [
      `Agents:    ${[choices.claude && 'Claude Code', choices.codex && 'Codex'].filter(Boolean).join(', ')}`,
      `Commands:  ${choices.skills.map((s) => SKILLS[s].label).join(' ')}`,
      `Stages:    plan, explain, audit, report${Object.entries(choices.settings.stages).filter(([, on]) => on).map(([k]) => `, ${k}`).join('')}`,
      `Subagents: ${choices.settings.subagents ? 'yes' : 'no, everything in the main session'}`,
      `Command:   ${tilde(join(choices.binDir, 'pr-review'))}`,
      `Settings:  ${tilde(join(env.configDir, 'settings.json'))}`,
    ].join('\n')
    p.note(summary, 'About to install')
    const go = bail(await p.confirm({ message: dryRun ? 'Show what would change?' : 'Install?' }))
    if (!go) {
      p.cancel('Nothing installed.')
      return
    }
  }

  report(applyPlan(actions, choices, env, { dryRun }))
  if (!(process.env.PATH ?? '').split(':').includes(choices.binDir))
    p.log.warn(`${tilde(choices.binDir)} is not on your PATH. Add it, or the skills can't run \`pr-review\`.`)
  if (Object.values(choices.models).some((m) => Object.values(m).some(Boolean)))
    p.log.info('Agents with a chosen model are copies: after `git pull`, re-run ./install.sh --yes to refresh them.')
  p.outro(`Done. In a repository: /review-pr <N>${choices.codex ? ' (Codex: $review-pr <N>)' : ''}. To tailor it to the repo first: /review-init.`)
}

main().catch((e) => {
  p.log.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
})
