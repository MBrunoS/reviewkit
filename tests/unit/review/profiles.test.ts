import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { STORED_LEVELS } from '../../../scripts/review/depth'
import { PURPOSES, profileOf, resolveProfile } from '../../../scripts/review/profiles'
import { STAGES } from '../../../scripts/review/runs'
import { mergeSettings } from '../../../scripts/review/settings'
import { executeOnDemand, stageSpec } from '../../../scripts/review/stage-spec'
import type { Run } from '../../../scripts/review/state'

const root = resolve(__dirname, '../../..')
const settings = mergeSettings({})
const config = { schema: 1 as const, version: '0', host: null, diffBytes: 1000, subagents: true, stages: settings.stages, models: settings.models }
const run: Run = { key: 1, repo: 1, id: '42-1', pr: 42, target: 'pr-42', seq: 1, root: '/repo', workspace: '.review/pr-42/runs/1', base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, mode: 'interactive', previous: null, state: 'active', createdAt: '', finishedAt: null, config }
/** An automatically routed Lite PR review records fast-approval input; at other levels the same config gets none. */
const fastApproval = {
  routing: { source: 'automatic' as const, automatic: 'lite' as const, reason: '1 separate diff locations' },
  fastApproval: { sourceLines: [], testLines: [], removedBehaviour: false, riskySignal: false, incomplete: false },
}
const CONFIGS = {
  review: config,
  testing: { ...config, purpose: 'testing' as const },
  'review, routed with fast approval,': { ...config, ...fastApproval },
  'testing, routed with fast approval,': { ...config, ...fastApproval, purpose: 'testing' as const },
}

/**
 * What a purpose and level decide in every stage spec: skill, inputs, budget, verifier, fast approval and
 * instructions, and whether execute runs on demand. Each distinct instruction is written once, and specs
 * list them by index.
 *
 * Only host claude and interactive mode: profiles don't vary by host or mode today. A step that makes them
 * vary must add those to this view; until then the fixture says nothing about codex or headless specs.
 */
function profileView(): { instructions: string[]; specs: Record<string, unknown>; executeOnDemand: Record<string, string | null> } {
  const instructions: string[] = []
  const specs: Record<string, unknown> = {}
  for (const [purpose, runConfig] of Object.entries(CONFIGS)) {
    for (const level of STORED_LEVELS) {
      for (const stage of STAGES) {
        const spec = stageSpec({ ...run, level, config: runConfig }, stage, 'claude', settings, root, 1000)
        specs[`${purpose} ${level} ${stage}`] = {
          purpose: 'purpose' in spec ? spec.purpose : null,
          skill: basename(dirname(spec.skillPath)),
          inputs: spec.inputs.map((input) => basename(input)),
          budget: { ...spec.budget, enforcement: undefined },
          verification: 'verification' in spec,
          explainScope: 'explainScope' in spec ? spec.explainScope : null,
          liteFastApproval: 'liteFastApproval' in spec,
          instructions: spec.instructions.map((line) => {
            const text = line.replaceAll(root, '<root>')
            if (!instructions.includes(text)) instructions.push(text)
            return instructions.indexOf(text)
          }),
        }
      }
    }
  }
  // Execute on demand, after an audit that left no untested high-risk case.
  const dir = mkdtempSync(join(tmpdir(), 'reviewkit-profiles-'))
  const onDemand: Record<string, string | null> = {}
  try {
    mkdirSync(join(dir, 'ws'))
    writeFileSync(join(dir, 'ws', 'audit.md'), '# Audit\n\n## Untested high-risk cases\nnone\n')
    for (const [purpose, runConfig] of Object.entries(CONFIGS).slice(0, 2)) {
      for (const level of STORED_LEVELS) onDemand[`${purpose} ${level}`] = executeOnDemand({ ...run, level, config: runConfig, root: dir, workspace: 'ws' }, 'execute')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
  return { instructions, specs, executeOnDemand: onDemand }
}

// The fixture was written from main's stage specs before run profiles (#122). A change to it is a change to what a stage is told.
// After an intended change, regenerate it with `pnpm vitest run tests/unit/review/profiles.test.ts -u` and read the diff.
it('gives every purpose and level the same stage specs as before profiles', async () => {
  const view = profileView()
  // One line per instruction and per spec, so a change shows as a readable diff.
  const lines = (entries: string[]) => entries.map((entry) => `  ${entry}`).join(',\n')
  const keyed = (record: Record<string, unknown>) => lines(Object.entries(record).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`))
  const text = `{\n "instructions": [\n${lines(view.instructions.map((line) => JSON.stringify(line)))}\n ],\n "specs": {\n${keyed(view.specs)}\n },\n "executeOnDemand": {\n${keyed(view.executeOnDemand)}\n }\n}\n`
  expect(JSON.parse(text)).toEqual(view)
  await expect(text).toMatchFileSnapshot('../../fixtures/profiles/stage-specs.json')
})

describe('profiles', () => {
  it('has one profile per purpose and level, each naming a skill and inputs for every stage', () => {
    for (const purpose of PURPOSES) {
      for (const level of STORED_LEVELS) {
        const profile = resolveProfile(purpose, level)
        expect(profile).toMatchObject({ purpose, level })
        expect(resolveProfile(purpose, level)).toBe(profile)
        for (const stage of STAGES) {
          expect(profile.skills[stage], `${purpose} ${level} ${stage}`).toMatch(/^review-/)
          expect(profile.inputs[stage].length, `${purpose} ${level} ${stage}`).toBeGreaterThan(0)
        }
      }
    }
  })

  it('refuses a level no run can have', () => {
    expect(() => resolveProfile('review', 'huge')).toThrow('invalid review level: huge')
  })

  it('reads the purpose a run recorded, and treats a run that recorded none as a code review', () => {
    expect(profileOf({ level: 'deep', config: { purpose: 'testing' } })).toMatchObject({ purpose: 'testing', recordedPurpose: 'testing' })
    expect(profileOf({ level: 'deep', config: {} }).purpose).toBe('review')
    expect(profileOf({ level: 'deep', config: null }).purpose).toBe('review')
    expect(profileOf({ level: 'deep' })).not.toHaveProperty('recordedPurpose')
  })

  it('builds the levels of a purpose from the same parts', () => {
    const deep = resolveProfile('review', 'deep')
    expect(resolveProfile('review', 'ultra').inputs).toEqual(deep.inputs)
    expect(resolveProfile('review', 'lite').inputs).toEqual({ ...deep.inputs, report: resolveProfile('review', 'lite').inputs.report })
    expect(resolveProfile('testing', 'standard').inputs).toEqual(resolveProfile('testing', 'deep').inputs)
    expect(resolveProfile('review', 'lite')).toMatchObject({ singlePass: 'report', verifiesFindings: false, readsSettled: true })
    expect(resolveProfile('testing', 'standard')).toMatchObject({ explainScope: 'targeted', executeOnDemand: false, verifiesFindings: false, readsSettled: false })
    expect(resolveProfile('review', 'standard')).toMatchObject({ explainScope: 'targeted', executeOnDemand: true, verifiesFindings: true })
  })

  it('leaves stage-spec.ts no purpose or Lite/Standard check of its own', () => {
    const source = readFileSync(join(root, 'scripts/review/stage-spec.ts'), 'utf8')
    expect(source).not.toMatch(/isTestingRun|TESTING_PURPOSE|from '\.\/testing'/)
    expect(source).not.toMatch(/'(?:lite|standard)'/)
  })
})
