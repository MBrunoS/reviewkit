import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyPlan, uninstall } from '../../../scripts/install/apply'
import { defaultChoices, plan, renderAgent, startingChoices, type Choices, type Env } from '../../../scripts/install/plan'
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
    const paths = plan({ ...choices, skills: [] }, env).map((a) => a.path)
    expect(paths).toContain(join(choices.binDir, 'reviewkit'))
    expect(paths).toContain(join(env.claudeDir, 'skills', 'review-pr'))
    expect(paths).toContain(join(env.agentsSkillsDir, 'review-pr'))
    expect(paths).toContain(join(env.configDir, 'settings.json'))
  })

  it('installs no agents without subagents, and no scout without nearby', () => {
    const { env, choices } = sandbox()
    const agents = (c: Choices) => plan(c, env).filter((a) => a.path.includes('/agents/')).map((a) => a.path.split('/').pop())
    expect(agents({ ...choices, settings: { ...choices.settings, subagents: false } })).toEqual([])
    expect(agents({ ...choices, settings: { ...choices.settings, stages: { ...choices.settings.stages, nearby: false } } })).toEqual([
      'review-explainer-deep.md',
      'review-explainer.md',
      'review-explainer-deep.toml',
      'review-explainer.toml',
    ])
  })

  it('links agents on the default model and copies them with a chosen one', () => {
    const { env, choices } = sandbox()
    const c = { ...choices, models: { ...choices.models, claude: { 'review-explainer': 'sonnet', 'review-scout': '' } } }
    const actions = plan(c, env)
    const explainer = actions.find((a) => a.path.endsWith('review-explainer.md'))!
    const deep = actions.find((a) => a.path.endsWith('review-explainer-deep.md'))!
    expect(deep.kind === 'write' && deep.content).toMatch(/^model: opus$/m)
    expect(explainer.kind).toBe('write')
    expect(explainer.kind === 'write' && explainer.content).toMatch(/^model: sonnet$/m)
    expect(actions.find((a) => a.path.endsWith('review-scout.md'))!.kind).toBe('link')
  })

  it('installs Luna for Standard and Sol for Deep in Codex', () => {
    const { env, choices } = sandbox()
    const actions = plan(choices, env)
    const standard = actions.find((a) => a.path.endsWith('review-explainer.toml'))!
    const deep = actions.find((a) => a.path.endsWith('review-explainer-deep.toml'))!
    expect(standard.kind === 'link' && readFileSync(standard.target, 'utf8')).toMatch(/^model = "gpt-6-luna"$/m)
    expect(deep.kind === 'write' && deep.content).toMatch(/^name = "review_explainer_deep"$/m)
    expect(deep.kind === 'write' && deep.content).toMatch(/^model = "gpt-6.1-sol"$/m)
  })

  it('renders a Codex model', () => {
    expect(renderAgent('name = "x"\nmodel = "old"\n', 'codex', 'gpt-x')).toBe('name = "x"\nmodel = "gpt-x"\n')
  })
})

describe('apply and uninstall', () => {
  it('installs, re-runs without changes, follows a changed choice, and uninstalls to nothing', () => {
    const { env, base, choices } = sandbox()

    const first = applyPlan(plan(choices, env), choices, env)
    expect(first.every((r) => r.outcome === 'created')).toBe(true)
    const link = join(env.claudeDir, 'skills', 'review-plan')
    expect(readlinkSync(link)).toBe(join(root, 'skills', 'review-plan'))
    expect(JSON.parse(readFileSync(join(env.configDir, 'settings.json'), 'utf8'))).toEqual(choices.settings)

    const again = applyPlan(plan(choices, env), choices, env)
    expect(again.every((r) => r.outcome === 'unchanged')).toBe(true)

    const fewer: Choices = { ...choices, codex: false, skills: ['review-pr'], settings: { ...choices.settings, subagents: false } }
    const changed = applyPlan(plan(fewer, env), fewer, env)
    expect(changed.filter((r) => r.outcome === 'removed').length).toBeGreaterThan(0)
    expect(existsSync(link)).toBe(false)
    expect(allFiles(env.agentsSkillsDir)).toEqual([])
    expect(lstatSync(join(env.claudeDir, 'skills', 'review-pr')).isSymbolicLink()).toBe(true)

    uninstall(env)
    expect(allFiles(base)).toEqual([])
    expect(readdirSync(base)).toEqual([])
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

  it('leaves an installed agent copy alone once the user edits it', () => {
    const { env, choices } = sandbox()
    const c = { ...choices, models: { ...choices.models, claude: { 'review-explainer': 'sonnet', 'review-scout': '' } } }
    applyPlan(plan(c, env), c, env)
    const copy = join(env.claudeDir, 'agents', 'review-explainer.md')
    writeFileSync(copy, 'edited')
    expect(uninstall(env).find((r) => r.path === copy)).toMatchObject({ outcome: 'skipped' })
    expect(readFileSync(copy, 'utf8')).toBe('edited')
  })

  it('keeps a hand edit to settings.json across a --yes re-run', () => {
    const { env, choices } = sandbox()
    applyPlan(plan(choices, env), choices, env)
    const file = join(env.configDir, 'settings.json')
    writeFileSync(file, JSON.stringify({ ...choices.settings, stages: { ...choices.settings.stages, nearby: false } }))
    const again = startingChoices(readManifest(env)?.choices, env, { claude: true, codex: true })
    applyPlan(plan(again, env), again, env)
    expect(JSON.parse(readFileSync(file, 'utf8')).stages.nearby).toBe(false)
  })

  it('changes nothing in a dry run', () => {
    const { env, base, choices } = sandbox()
    const results = applyPlan(plan(choices, env), choices, env, { dryRun: true })
    expect(results.length).toBeGreaterThan(0)
    expect(readdirSync(base)).toEqual([])
  })
})
