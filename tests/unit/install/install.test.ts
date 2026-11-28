import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyPlan, uninstall } from '../../../scripts/install/apply'
import { defaultChoices, plan, startingChoices, type Choices, type Env, type SavedChoices } from '../../../scripts/install/plan'
import { readManifest } from '../../../scripts/install/apply'

const root = resolve(__dirname, '../../..')
const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))

// Every target lives under one temp folder: nothing here may touch the real home.
function sandbox(): { env: Env; base: string; choices: Choices } {
  const base = mkdtempSync(join(tmpdir(), 'reviewkit-install-'))
  dirs.push(base)
  const env: Env = {
    root,
    home: base,
    claudeDir: join(base, 'claude'),
    codexDir: join(base, 'codex'),
    agentsSkillsDir: join(base, 'agents-skills'),
    configDir: join(base, 'config'),
  }
  const choices = { ...defaultChoices(env, { claude: true, codex: true }, {}), binDir: join(base, 'bin') }
  return { env, base, choices }
}

const allFiles = (d: string): string[] =>
  existsSync(d) ? readdirSync(d, { withFileTypes: true, recursive: true }).filter((e) => !e.isDirectory()).map((e) => join(e.parentPath, e.name)) : []

describe('plan', () => {
  it('always installs review-pr, the command and the settings', () => {
    const { env, choices } = sandbox()
    const paths = plan(choices, env).map((a) => a.path)
    expect(paths).toContain(join(choices.binDir, 'reviewkit'))
    expect(paths).toContain(join(env.claudeDir, 'skills', 'review-pr'))
    expect(paths).toContain(join(env.agentsSkillsDir, 'review-pr'))
    expect(paths).toContain(join(env.configDir, 'settings.json'))
  })

  it('offers the reviewkit skill (#158): installed for both hosts by default, left out when declined, and removed by a re-run that declines it', () => {
    const { env, choices } = sandbox()
    const links = (c: Choices) => plan(c, env).map((a) => a.path).filter((path) => path.endsWith('/reviewkit') && !path.startsWith(choices.binDir))
    expect(choices.agentSkill).toBe(true)
    expect(links(choices)).toEqual([join(env.claudeDir, 'skills', 'reviewkit'), join(env.agentsSkillsDir, 'reviewkit')])
    expect(links({ ...choices, agentSkill: false })).toEqual([])
    applyPlan(plan(choices, env), choices, env)
    expect(lstatSync(join(env.claudeDir, 'skills', 'reviewkit')).isSymbolicLink()).toBe(true)
    const declined = { ...choices, agentSkill: false }
    const result = applyPlan(plan(declined, env), declined, env)
    expect(result.find((r) => r.path === join(env.claudeDir, 'skills', 'reviewkit'))?.outcome).toBe('removed')
    expect(existsSync(join(env.agentsSkillsDir, 'reviewkit'))).toBe(false)
    expect(existsSync(join(env.agentsSkillsDir, 'review'))).toBe(true)
    // The answer is kept for the next run; a manifest from before it was asked reads as yes.
    expect(startingChoices(readManifest(env)?.choices, env, { claude: true, codex: true }).agentSkill).toBe(false)
    const { agentSkill: _, ...older } = choices
    expect(startingChoices(older, env, { claude: true, codex: true }).agentSkill).toBe(true)
  })

  it('never installs named agents; model choices stay in settings', () => {
    const { env, choices } = sandbox()
    const actions = plan(choices, env)
    expect(actions.filter((a) => a.path.includes('/agents/'))).toEqual([])
    expect(actions).toContainEqual({ kind: 'link', path: join(env.claudeDir, 'skills/review'), target: join(root, 'skills/review') })
    expect(actions).toContainEqual({ kind: 'link', path: join(env.agentsSkillsDir, 'review'), target: join(root, 'skills/review') })
  })

  it('migrates recorded agent model choices and removes only untouched old copies', () => {
    const { env, choices } = sandbox()
    const copy = join(env.claudeDir, 'agents/review-explainer.md')
    const edited = join(env.codexDir, 'agents/review-scout.toml')
    const legacy: SavedChoices = { ...choices, models: { claude: { 'review-explainer': 'custom', 'review-scout': '' }, codex: { 'review-explainer': '', 'review-scout': 'other' } } }
    const { models, ...oldSettings } = choices.settings
    applyPlan([{ kind: 'write', path: copy, content: 'old' }, { kind: 'write', path: edited, content: 'old' }, { kind: 'write', path: join(env.configDir, 'settings.json'), content: JSON.stringify(oldSettings) }], legacy, env)
    writeFileSync(edited, 'user edit')
    const migrated = startingChoices(readManifest(env)?.choices, env, { claude: true, codex: true })
    expect(migrated.settings.models.claude.explain).toBe('custom')
    expect(migrated.settings.models.codex.nearby).toBe('other')
    expect(migrated).not.toHaveProperty('models')
    const result = applyPlan(plan(migrated, env), migrated, env)
    expect(result.find((x) => x.path === copy)?.outcome).toBe('removed')
    expect(result.find((x) => x.path === edited)?.outcome).toBe('skipped')
    expect(readFileSync(edited, 'utf8')).toBe('user edit')
    // Later explicit hand edits beat the legacy manifest.
    writeFileSync(join(env.configDir, 'settings.json'), JSON.stringify({ models: { claude: { explain: 'new' } } }))
    expect(startingChoices(legacy, env, { claude: true, codex: true }).settings.models.claude.explain).toBe('new')
  })

})

describe('apply and uninstall', () => {
  it('installs, re-runs without changes, follows a changed choice, and keeps shared settings on uninstall', () => {
    const { env, base, choices } = sandbox()

    const first = applyPlan(plan(choices, env), choices, env)
    expect(first.every((r) => r.outcome === 'created')).toBe(true)
    const link = join(env.claudeDir, 'skills', 'review-plan')
    expect(readlinkSync(link)).toBe(join(root, 'skills', 'review-plan'))
    expect(JSON.parse(readFileSync(join(env.configDir, 'settings.json'), 'utf8'))).toEqual(choices.settings)
    expect(choices.settings.stages.mutation).toBe(false)

    const again = applyPlan(plan(choices, env), choices, env)
    expect(again.every((r) => r.outcome === 'unchanged')).toBe(true)

    const fewer: Choices = { ...choices, codex: false, settings: { ...choices.settings, subagents: false } }
    const changed = applyPlan(plan(fewer, env), fewer, env)
    expect(changed.filter((r) => r.outcome === 'removed').length).toBeGreaterThan(0)
    expect(existsSync(link)).toBe(true)
    expect(allFiles(env.agentsSkillsDir)).toEqual([])
    expect(lstatSync(join(env.claudeDir, 'skills', 'review-pr')).isSymbolicLink()).toBe(true)

    uninstall(env)
    expect(allFiles(base)).toEqual([join(env.configDir, 'settings.json')])
    expect(JSON.parse(readFileSync(join(env.configDir, 'settings.json'), 'utf8')).subagents).toBe(false)
  })

  it('never replaces or removes a file that is not ours', () => {
    const { env, choices } = sandbox()
    const theirs = join(env.claudeDir, 'skills', 'review-plan')
    mkdirSync(theirs, { recursive: true })
    writeFileSync(join(theirs, 'SKILL.md'), 'mine')
    const results = applyPlan(plan(choices, env), choices, env)
    expect(results.find((r) => r.path === theirs)).toMatchObject({ outcome: 'skipped' })
    uninstall(env)
    expect(readFileSync(join(theirs, 'SKILL.md'), 'utf8')).toBe('mine')
  })

  it('keeps settings on uninstall even when an older installer tracked them', () => {
    const { env, choices } = sandbox()
    const file = join(env.configDir, 'settings.json')
    const content = '{"models":{"claude":{"nearby":"custom"}}}\n'
    applyPlan([{ kind: 'write', path: file, content }], choices, env)
    uninstall(env)
    expect(readFileSync(file, 'utf8')).toBe(content)
    expect(readManifest(env)).toBeNull()
  })

  it('keeps a hand edit to settings.json across a --yes re-run', () => {
    const { env, choices } = sandbox()
    applyPlan(plan(choices, env), choices, env)
    const file = join(env.configDir, 'settings.json')
    const edited = JSON.stringify({ stages: { nearby: false }, models: { codex: { explain: 'custom' } }, extra: true })
    writeFileSync(file, edited)
    const again = startingChoices(readManifest(env)?.choices, env, { claude: true, codex: true })
    applyPlan(plan(again, env), again, env)
    expect(readFileSync(file, 'utf8')).toBe(edited)
  })

  it('changes nothing in a dry run', () => {
    const { env, base, choices } = sandbox()
    const results = applyPlan(plan(choices, env), choices, env, { dryRun: true })
    expect(results.length).toBeGreaterThan(0)
    expect(readdirSync(base)).toEqual([])
  })
})

