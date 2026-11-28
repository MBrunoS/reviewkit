#!/usr/bin/env tsx
/**
 * Interactive installer. Started by install.sh once dependencies are in place.
 *
 *   ./install.sh                 ask, then install (a re-run starts from your last answers)
 *   ./install.sh --yes           no questions: your last answers, or the defaults
 *   ./install.sh --dry-run       show what would change, change nothing
 *   ./install.sh --uninstall     remove manual links and keep shared settings
 *
 * Without a terminal (CI, a script, an agent), it behaves as --yes.
 * Target folders follow CLAUDE_CONFIG_DIR, CODEX_HOME, REVIEWKIT_BIN_DIR,
 * REVIEWKIT_AGENTS_SKILLS_DIR and REVIEWKIT_CONFIG_DIR (else XDG_CONFIG_HOME).
 */
import * as p from '@clack/prompts'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyPlan, readManifest, uninstall, type Result } from './apply'
import { envFrom, plan, startingChoices, type Choices } from './plan'
import { knownModel } from '../review/verification'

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

/**
 * What changed, one line per folder: twelve skill links read as
 * "created  12 skills in ~/.claude/skills", not twelve lines. Anything
 * skipped is listed on its own, with why, because it needs a look.
 */
function report(results: Result[]) {
  const changed = results.filter((r) => r.outcome !== 'unchanged' && r.outcome !== 'skipped')
  const groups = new Map<string, Result[]>()
  for (const r of changed) {
    const key = `${r.outcome}\0${dirname(r.path)}`
    groups.set(key, [...(groups.get(key) ?? []), r])
  }
  for (const group of groups.values()) {
    const [{ outcome, path }] = group
    const folder = dirname(path)
    const what = group.length === 1 ? tilde(path) : `${group.length} ${basename(folder) === 'skills' ? 'skills' : 'files'} in ${tilde(folder)}`
    p.log.message(`${outcome.padEnd(8)} ${what}`)
  }
  for (const r of results.filter((r) => r.outcome === 'skipped')) p.log.warn(`skipped  ${tilde(r.path)}${r.why ? `  (${r.why})` : ''}`)
  const count = (o: Result['outcome']) => results.filter((r) => r.outcome === o).length
  const parts = (['created', 'updated', 'removed', 'skipped'] as const).filter((o) => count(o)).map((o) => `${count(o)} ${o}`)
  const suffix = dryRun ? ' (dry run: nothing changed)' : ''
  p.log.info((parts.length ? [parts.join(' · '), count('unchanged') ? `${count('unchanged')} already in place` : ''].filter(Boolean).join(', ') : 'Already up to date: nothing to change') + suffix)
}

/** A warning when gh can't reach GitHub as someone: reviews read every PR through it. */
function checkGh() {
  try {
    execFileSync('gh', ['auth', 'status'], { stdio: 'ignore', timeout: 15_000 })
  } catch {
    p.log.warn('The gh CLI is not logged in, or GitHub could not be reached. Reviews read PRs through gh: run `gh auth login` before your first review.')
    return false
  }
  return true
}

const version = (() => {
  try {
    return (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string }).version
  } catch {
    return undefined
  }
})()

/** The answer, or exit when the user pressed Ctrl-C / Esc. */
function bail<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value)) {
    p.cancel('Nothing installed.')
    process.exit(1)
  }
  return value as Exclude<T, symbol>
}

const STAGE_LABELS: Record<keyof Choices['settings']['stages'], string> = {
  nearby: 'Nearby bugs',
  verifyFindings: 'Verify findings',
  revertCheck: 'Revert check',
  mutation: 'Mutation check',
  secondExplain: 'Second explainer',
  higherLimits: 'Higher investigation limits',
  fullCallChains: 'Full call chains',
  mediumRiskVariants: 'Medium-risk variants',
  strongVerifier: 'Stronger verifier',
  securityLens: 'Security lens',
  dataLens: 'Data lens',
  migrationsLens: 'Migrations lens',
  execute: 'Execute',
  handoff: 'Hand-off',
}
const ROLE_LABELS = { explain: 'explain', explainDeep: 'deep explain', nearby: 'nearby', verify: 'verify', verifyUltra: 'Ultra verify' } as const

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

  const stages = bail(await p.multiselect({
    message: 'Which optional stages should reviews run? (plan, explain, audit and the report always run)',
    options: [
      { value: 'nearby', label: STAGE_LABELS.nearby, hint: 'finds pre-existing bugs near the change and drafts issues' },
      { value: 'verifyFindings', label: STAGE_LABELS.verifyFindings, hint: 'a second model checks unproven claims' },
      { value: 'revertCheck', label: STAGE_LABELS.revertCheck, hint: 'do the PR’s tests fail without its change? 1–3 min' },
      { value: 'mutation', label: STAGE_LABELS.mutation, hint: 'tests small changes to added code in Ultra, after the revert check' },
      { value: 'secondExplain', label: STAGE_LABELS.secondExplain, hint: 'compares two independent model explanations in Ultra' },
      { value: 'higherLimits', label: STAGE_LABELS.higherLimits, hint: 'optional at Ultra' },
      { value: 'fullCallChains', label: STAGE_LABELS.fullCallChains, hint: 'optional at Ultra' },
      { value: 'mediumRiskVariants', label: STAGE_LABELS.mediumRiskVariants, hint: 'optional at Ultra' },
      { value: 'strongVerifier', label: STAGE_LABELS.strongVerifier, hint: 'optional at Ultra' },
      { value: 'securityLens', label: STAGE_LABELS.securityLens, hint: 'optional at Ultra' },
      { value: 'dataLens', label: STAGE_LABELS.dataLens, hint: 'optional at Ultra' },
      { value: 'migrationsLens', label: STAGE_LABELS.migrationsLens, hint: 'optional at Ultra' },
      { value: 'execute', label: STAGE_LABELS.execute, hint: 'probes untested cases on the PR running locally*' },
      { value: 'handoff', label: STAGE_LABELS.handoff, hint: 'leaves the app running with a checklist for you*' },
    ],
    initialValues: Object.entries(start.settings.stages).filter(([, on]) => on).map(([k]) => k),
    required: false,
  }))
  if (stages.includes('execute') || stages.includes('handoff')) {
    p.log.message('* Execute and Hand-off run only in repositories whose .reviewkit/project.md says how to run the app.')
  }

  const subagents = bail(await p.confirm({
    message: 'Run explain, nearby and finding verification in subagents, each on its own model?',
    initialValue: start.settings.subagents,
  }))

  const models = structuredClone(start.settings.models)
  const hosts = targets as ('claude' | 'codex')[]
  if (subagents) {
    p.note(hosts.map((host) => `${host === 'claude' ? 'Claude Code' : 'Codex'}: ${(['explain', 'explainDeep', 'nearby', 'verify', 'verifyUltra'] as const).map((role) => `${ROLE_LABELS[role]} ${models[host][role]}`).join(', ')}`).join('\n'), 'Models')
  }
  const changeModels = subagents && bail(await p.confirm({
    message: 'Change these models? You can also change them later with /review settings.',
    initialValue: false,
  }))
  if (changeModels) {
    for (const host of targets as ('claude' | 'codex')[]) {
      for (const role of ['explain', 'explainDeep', 'nearby', 'verify', 'verifyUltra'] as const) {
        const verifier = role === 'verify' || role === 'verifyUltra'
        const model = bail(await p.text({
          message: `${host === 'claude' ? 'Claude Code' : 'Codex'} model for ${ROLE_LABELS[role]}`, initialValue: models[host][role],
          validate: (v) => v?.trim() && (!verifier || knownModel(v))
            ? undefined : verifier ? 'Enter an independent model name.' : 'Enter a model name, or inherit.',
        }))
        models[host][role] = model.trim()
      }
    }
  }

  const agentSkill = bail(await p.confirm({
    message: 'Install the reviewkit skill, so the agent you hand a finished review to (Claude Code or Codex) can discuss it and act on it? Without it, `reviewkit guide agent` tells the agent the same.',
    initialValue: start.agentSkill,
  }))

  const binDir = bail(await p.text({ message: 'Where should the reviewkit command go?', initialValue: tilde(start.binDir) }))

  return {
    claude: targets.includes('claude'),
    codex: targets.includes('codex'),
    binDir: binDir.trim().replace(/^~(?=\/|$)/, env.home),
    agentSkill,
    settings: {
      retention: start.settings.retention,
      budget: start.settings.budget,
      models,
      subagents,
      liteFastApproval: start.settings.liteFastApproval,
      stages: {
        nearby: stages.includes('nearby'),
        verifyFindings: stages.includes('verifyFindings'),
        revertCheck: stages.includes('revertCheck'),
        mutation: stages.includes('mutation'),
        secondExplain: stages.includes('secondExplain'),
        higherLimits: stages.includes('higherLimits'),
        fullCallChains: stages.includes('fullCallChains'),
        mediumRiskVariants: stages.includes('mediumRiskVariants'),
        strongVerifier: stages.includes('strongVerifier'),
        securityLens: stages.includes('securityLens'),
        dataLens: stages.includes('dataLens'),
        migrationsLens: stages.includes('migrationsLens'),
        execute: stages.includes('execute'),
        handoff: stages.includes('handoff'),
      },
    },
  }
}

async function main() {
  p.intro(`ReviewKit${version ? ` ${version}` : ''} installer${dryRun ? ' (dry run)' : ''}`)

  if (argv.includes('--uninstall')) {
    const results = uninstall(env, { dryRun })
    if (!results.length) p.log.info('Nothing to remove: no install manifest found.')
    else report(results)
    p.outro('Shared personal settings and review workspaces were kept.')
    return
  }

  const saved = readManifest(env)?.choices
  const start = startingChoices(saved, env, detected)
  if (saved && !interactive) p.log.info('Using your previous answers.')
  const choices = interactive ? await ask(start) : start

  const actions = plan(choices, env)
  if (interactive) {
    const summary = [
      `Agents:    ${[choices.claude && 'Claude Code', choices.codex && 'Codex'].filter(Boolean).join(', ')}`,
      `Commands:  ${[choices.claude && '/review (Claude Code)', choices.codex && '$review (Codex)'].filter(Boolean).join(', ')}, to start a PR review; reviewkit review <N> --headless runs one`,
      `Stages:    plan, explain, audit, report${(Object.entries(choices.settings.stages) as [keyof typeof STAGE_LABELS, boolean][]).filter(([, on]) => on).map(([k]) => `, ${STAGE_LABELS[k].toLowerCase()}`).join('')}`,
      `Subagents: ${choices.settings.subagents ? 'yes' : 'no, everything in the main session'}`,
      `Skill:     ${choices.agentSkill ? 'reviewkit, for discussing a review in your agent' : 'no reviewkit skill (reviewkit guide agent instead)'}`,
      `Command:   ${tilde(join(choices.binDir, 'reviewkit'))}`,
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
  const ghReady = checkGh()
  if (!(process.env.PATH ?? '').split(':').includes(choices.binDir)) {
    const dir = choices.binDir.startsWith(env.home + '/') ? '$HOME' + choices.binDir.slice(env.home.length) : choices.binDir
    p.log.warn(`${tilde(choices.binDir)} is not on your PATH, so \`reviewkit\` won't run from your terminal yet. /review works either way. Add this to your shell profile:\n  export PATH="${dir}:$PATH"`)
  }
  if (dryRun) {
    p.outro('Run it again without --dry-run to install.')
    return
  }
  const entry = [choices.claude && '/review', choices.codex && '$review'].filter(Boolean) as string[]
  const pad = (command: string) => command.padEnd(Math.max('reviewkit init'.length, ...entry.map((e) => `${e} <N>`.length)) + 4)
  p.note([
    ...(ghReady ? [] : ['gh auth login', '']),
    'In a JavaScript or TypeScript repository on GitHub:',
    `  ${pad('reviewkit init')}set ReviewKit up for the repository (optional, once)`,
    `  ${pad(`${entry[0]} <N>`)}review pull request N, in your agent`,
    ...(entry.length > 1 ? [`  (in Codex, ${entry[1]} in place of ${entry[0]})`] : []),
    '',
    `Also: ${entry[0]} settings | cost <N> | clean, and reviewkit help in a terminal.`,
  ].join('\n'), 'Next')
  p.outro('ReviewKit is installed. Start a new agent session so it picks up the skills.')
}

main().catch((e) => {
  p.log.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
})

