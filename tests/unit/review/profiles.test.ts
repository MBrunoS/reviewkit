import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { STORED_LEVELS } from '../../../scripts/review/depth'
import { countsAsReview, levelTraits, LITE_NOTE, PURPOSES, profileOf, resolveProfile, reviewHistorySql, reviewReportProfile, runReportProfile, STANDARD_NEARBY, STANDARD_NOTE } from '../../../scripts/review/profiles'
import { CODE_REVIEW_REPORT } from '../../../scripts/review/report'
import { overriddenSettings, plannedSkips, STAGES } from '../../../scripts/review/runs'
import { mergeSettings } from '../../../scripts/review/settings'
import { executeOnDemand, stageSpec } from '../../../scripts/review/stage-spec'
import { TESTING_REPORT } from '../../../scripts/review/testing-report'
import type { Run } from '../../../scripts/review/run-records'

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
      for (const stage of STAGES.filter((name) => name !== 'finish')) {
        const spec = stageSpec({ ...run, level, config: runConfig }, stage, 'claude', settings, root)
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
          // Finish has no skill (#158): no session closes a run out.
          expect(profile.skills[stage], `${purpose} ${level} ${stage}`).toMatch(stage === 'finish' ? /^$/ : /^review-/)
          expect(profile.inputs[stage].length, `${purpose} ${level} ${stage}`).toBeGreaterThan(0)
        }
      }
    }
  })

  it('refuses a level no run can have, but reads a stored run at one as unlevelled', () => {
    expect(() => resolveProfile('review', 'huge')).toThrow('invalid review level: huge')
    expect(profileOf({ level: 'huge' })).toMatchObject({ purpose: 'review', level: undefined, additions: false, alwaysConfirms: false, perStageSessions: false, recordsCoverage: false })
    expect(profileOf({ level: 'huge', config: { purpose: 'testing' } })).toMatchObject({ purpose: 'testing', stages: resolveProfile('testing', 'deep').stages })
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

describe('report profiles', () => {
  it('gives a QA run the testing report and a code review the code review report, at every level', () => {
    for (const level of STORED_LEVELS) {
      expect(resolveProfile('testing', level).report.view).toBe(TESTING_REPORT)
      expect(resolveProfile('review', level).report.view).toBe(CODE_REVIEW_REPORT)
      expect(resolveProfile('testing', level).report.sections).toEqual([])
      expect(resolveProfile('review', level).report.sections.map((section) => section.heading)).toEqual(['Blockers', 'Should fix', 'Test improvements', 'Follow-ups'])
    }
  })

  it('puts what each level says and allows in the report in its profile', () => {
    const report = (level: string) => resolveProfile('review', level).report
    expect(report('lite')).toMatchObject({ leftOut: LITE_NOTE, verifierOff: 'Lite', fastApproval: true, suggestsDeep: false, verificationScope: 'claims' })
    expect(report('standard')).toMatchObject({ scopeNote: STANDARD_NOTE, suggestsDeep: true, verificationScope: 'demoted-blockers', lengthTarget: 50, fastApproval: false })
    expect(report('ultra')).toMatchObject({ ultraNotes: true, verifiesEveryFinding: true, verificationScope: 'claims' })
    for (const level of ['deep', 'quick']) {
      expect(report(level)).toMatchObject({ ultraNotes: false, verifiesEveryFinding: false, suggestsDeep: false, fastApproval: false, verificationScope: 'claims' })
      expect(report(level)).not.toHaveProperty('leftOut')
      expect(report(level)).not.toHaveProperty('lengthTarget')
    }
    // A QA report has no findings to shorten.
    expect(resolveProfile('testing', 'standard').report).not.toHaveProperty('lengthTarget')
  })

  it('reads a run by its recorded purpose and level, and a saved review by what review.json records', () => {
    expect(runReportProfile({ level: 'lite', config: { purpose: 'testing' } })).toBe(resolveProfile('testing', 'lite').report)
    expect(runReportProfile({ level: 'deep', config: null })).toBe(resolveProfile('review', 'deep').report)
    expect(reviewReportProfile({ purpose: 'testing', level: 'standard' })).toBe(resolveProfile('testing', 'standard').report)
    expect(reviewReportProfile({ purpose: 'codeReview', level: 'ultra' })).toBe(resolveProfile('review', 'ultra').report)
    expect(reviewReportProfile({ level: 'lite' })).toBe(resolveProfile('review', 'lite').report)
  })

  it('gives a review saved without a level, or a run at a level no run can have, none of a level\'s notes or allowances', () => {
    for (const report of [reviewReportProfile({}), runReportProfile({ level: 'huge' }), reviewReportProfile({ purpose: 'testing' })]) {
      expect(report).toMatchObject({ suggestsDeep: false, ultraNotes: false, verificationScope: 'claims', verifiesEveryFinding: false, fastApproval: false })
      for (const field of ['leftOut', 'scopeNote', 'verifierOff', 'lengthTarget']) expect(report).not.toHaveProperty(field)
    }
    expect(reviewReportProfile({ purpose: 'testing' }).view).toBe(TESTING_REPORT)
    expect(runReportProfile({ level: 'huge' }).view).toBe(CODE_REVIEW_REPORT)
  })

  it('leaves the report and its checks no purpose check or level literal of their own', () => {
    for (const file of ['report.ts', 'check-report.ts', 'check-review.ts', 'delivery.ts', 'adapters.ts', 'verification.ts']) {
      const source = readFileSync(join(root, 'scripts/review', file), 'utf8')
      expect(source, file).not.toMatch(/isTestingRun|isTestingReview|TESTING_PURPOSE|from '\.\/testing'|purpose === 'testing'/)
      expect(source, file).not.toMatch(/level [!=]==? '|'(?:lite|standard|deep|ultra|quick)'/)
    }
  })
})

describe('the stages a run has', () => {
  const on = { run: true }
  const off = { run: false, reason: 'off' }
  const all = { nearby: on, execute: on, handoff: on }
  it('lists what each purpose and level has, not what it skips', () => {
    const has = (purpose: 'review' | 'testing', level: string) => resolveProfile(purpose, level).stages
    expect(has('review', 'lite')).toEqual(['report', 'finish'])
    expect(has('review', 'standard')).toEqual(['plan', 'explain', 'audit', 'execute', 'report', 'handoff', 'finish'])
    expect(has('review', 'deep')).toEqual(['plan', 'explain', 'audit', 'execute', 'nearby', 'report', 'handoff', 'finish'])
    expect(has('review', 'ultra')).toEqual(STAGES)
    expect(has('review', 'quick')).toEqual(['plan', 'explain', 'audit', 'report', 'handoff', 'finish'])
    for (const level of STORED_LEVELS) expect(has('testing', level)).toEqual(['plan', 'execute', 'report', 'handoff', 'finish'])
  })
  it('skips the rest from the start, with the profile\'s reason, and the settings\' only where the profile follows them', () => {
    expect(plannedSkips(resolveProfile('review', 'standard'), { ...all, execute: off })).toEqual({ nearby: STANDARD_NEARBY, execute: 'off' })
    expect(plannedSkips(resolveProfile('review', 'lite'), { nearby: off, execute: off, handoff: off })).toEqual(Object.fromEntries(['plan', 'explain', 'audit', 'execute', 'nearby', 'handoff'].map((s) => [s, 'Lite'])))
    const qa = resolveProfile('testing', 'standard')
    expect(plannedSkips(qa, { nearby: on, execute: off, handoff: off })).toEqual({ explain: 'QA run: no code review', audit: 'QA run: no code review', nearby: 'QA run: no code review' })
    expect(overriddenSettings(qa, { nearby: off, execute: off, handoff: off })).toEqual(['execute', 'handoff'])
    expect(overriddenSettings(resolveProfile('review', 'deep'), { nearby: off, execute: off, handoff: off })).toEqual([])
  })
})

describe('history', () => {
  it('counts a code review as review history and a QA run as none, at every level', () => {
    for (const level of STORED_LEVELS) {
      expect(resolveProfile('review', level).history.countsAsReview).toBe(true)
      expect(resolveProfile('testing', level).history.countsAsReview).toBe(false)
    }
    expect(countsAsReview({ config: null })).toBe(true)
    expect(countsAsReview({ config: { purpose: 'testing' } })).toBe(false)
  })
  it('says the same in SQL as the profiles do, for every recorded purpose, none and one this version does not know', () => {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE runs (key INTEGER PRIMARY KEY, config_json TEXT)')
    const configs = [null, '{}', '{"purpose":"testing"}', '{"purpose":"security"}', '{"purpose":null}']
    for (const config of configs) db.prepare('INSERT INTO runs (config_json) VALUES (?)').run(config)
    const inSql = (db.prepare(`SELECT key FROM runs r WHERE ${reviewHistorySql('r')} ORDER BY key`).all() as { key: number }[]).map(({ key }) => key)
    const inProfiles = configs.flatMap((config, i) => countsAsReview({ config: config === null ? null : JSON.parse(config) }) ? [i + 1] : [])
    expect(inSql).toEqual(inProfiles)
    expect(inSql).toEqual([1, 2, 4, 5])
    expect(reviewHistorySql()).toBe("COALESCE(json_extract(config_json, '$.purpose'), '') <> 'testing'")
    db.close()
  })
})

describe('level traits', () => {
  it('puts what each level does in one place, and gives a level no run can have none of it', () => {
    expect(STORED_LEVELS.filter((level) => levelTraits(level).additions)).toEqual(['ultra'])
    expect(STORED_LEVELS.filter((level) => levelTraits(level).alwaysConfirms)).toEqual(['ultra'])
    expect(STORED_LEVELS.filter((level) => levelTraits(level).recordsCoverage)).toEqual(['lite'])
    expect(STORED_LEVELS.filter((level) => levelTraits(level).escalates)).toEqual(['standard', 'deep', 'ultra'])
    expect(STORED_LEVELS.filter((level) => levelTraits(level).perStageSessions)).toEqual(['lite', 'standard', 'quick'])
    expect(STORED_LEVELS.filter((level) => levelTraits(level).noRevertCheck)).toEqual(['lite'])
    expect(STORED_LEVELS.map((level) => levelTraits(level).explainer.role)).toEqual(['explain', 'explain', 'explainDeep', 'explainDeep', 'explain'])
    expect(levelTraits('huge')).toMatchObject({ additions: false, alwaysConfirms: false, recordsCoverage: false, escalates: false, perStageSessions: false, sharedSession: [] })
    for (const level of STORED_LEVELS) expect(profileOf({ level }).additions).toBe(levelTraits(level).additions)
  })
})
