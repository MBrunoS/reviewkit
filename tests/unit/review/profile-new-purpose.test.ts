// Run profiles (#122): adding a purpose is adding a profile, plus its report and skill text, with no
// edit to the stage engine. Here a "docs" purpose that no module knows (a run that only reads and
// reports on documentation) is given a profile, and a run of it goes through the unchanged engine:
// its start-time skips (runs.ts), its stage order and steps (runs.ts, state.ts) and its stage specs
// (stage-spec.ts). In the product the profile would be one more entry in profiles.ts, whose history
// flag the history queries read from the same table (profiles.test.ts); docs/architecture.md lists
// the steps.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { RunProfile } from '../../../scripts/review/profiles'
import { nextStages, plannedSkips, refusal, STAGES } from '../../../scripts/review/runs'
import { mergeSettings } from '../../../scripts/review/settings'
import { stageSpec } from '../../../scripts/review/stage-spec'
import { ensureRepo, getRun, openDb, stagesOf, stageStep, startRun, type Run } from '../../../scripts/review/state'

const root = resolve(__dirname, '../../..')

/** The new purpose's profile: a Standard code review's, with its own stages, skill, inputs and history. */
const docs = vi.hoisted(() => ({ profile: undefined as RunProfile | undefined }))
vi.mock('../../../scripts/review/profiles', async (original) => {
  const real = await original<typeof import('../../../scripts/review/profiles')>()
  const isDocs = (run: { config?: { purpose?: string } | null }) => run.config?.purpose === 'docs'
  return {
    ...real,
    profileOf: (run: Parameters<typeof real.profileOf>[0]) => isDocs(run) ? docs.profile! : real.profileOf(run),
  }
})

let dir: string
beforeAll(async () => {
  const { resolveProfile } = await vi.importActual<typeof import('../../../scripts/review/profiles')>('../../../scripts/review/profiles')
  const base = resolveProfile('review', 'standard')
  docs.profile = {
    ...base,
    purpose: 'docs' as never,
    recordedPurpose: 'docs' as never,
    label: 'docs',
    codeFindings: false,
    history: { countsAsReview: false },
    stages: ['plan', 'report', 'finish'],
    absentReason: 'docs run: documentation only',
    followsStageSettings: false,
    skills: { ...base.skills, plan: 'review-plan', report: 'review-report' },
    inputs: { ...base.inputs, plan: ['meta.json', 'intent.md', 'files.md', 'project.md'] },
    instructions: { plan: ['purpose is "docs": read the documentation the change touches, and nothing else.'] },
    closingInstructions: {},
    verifiesFindings: false,
    readsSettled: false,
    executeOnDemand: false,
  }
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-new-purpose-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

it('runs a purpose no module knows through the unchanged stage engine, from its profile alone', () => {
  const profile = docs.profile!
  const on = { run: true }
  // The stages it doesn't have are skipped from the start, with its reason, whatever the settings say.
  const skip = plannedSkips(profile, { nearby: on, execute: { run: false, reason: 'off' }, handoff: on })
  expect(skip).toEqual(Object.fromEntries(['explain', 'audit', 'execute', 'nearby', 'handoff'].map((stage) => [stage, profile.absentReason])))

  const db = openDb(join(dir, 'state.db'))
  const repo = ensureRepo(db, 'example.com/o/r')
  const config = { schema: 1 as const, version: '0', host: null, diffBytes: 1, subagents: true, stages: mergeSettings({}).stages, models: mergeSettings({}).models, purpose: 'docs' as never }
  const started = startRun(db, { repo, pr: 7, root: dir, base: 'b'.repeat(40), mergeBase: 'b'.repeat(40), head: 'h'.repeat(40), level: 'standard', incremental: false, previous: null, skip, config })
  if (!('started' in started)) throw new Error('expected a new run')
  const run: Run = started.started

  // Its stage specs come from its profile: skill, inputs, instructions, the purpose it records.
  const plan = stageSpec(run, 'plan', 'claude', mergeSettings({}), root, 1000)
  expect(plan).toMatchObject({ purpose: 'docs', skillPath: join(root, 'skills', 'review-plan', 'SKILL.md') })
  expect(plan.inputs.map((input) => input.split('/').at(-1))).toEqual(['meta.json', 'intent.md', 'files.md', 'project.md'])
  expect(plan.instructions).toContain('purpose is "docs": read the documentation the change touches, and nothing else.')
  expect(stageSpec(run, 'report', 'claude', mergeSettings({}), root, 1000)).not.toHaveProperty('verification')

  // The engine walks exactly its stages, in order, to the end.
  const walked: string[] = []
  for (;;) {
    const { ready, done } = nextStages('active', stagesOf(db, run.key))
    if (done || !ready.length) break
    expect(refusal('active', stagesOf(db, run.key), 'begin', ready[0])).toBeNull()
    stageStep(db, run.key, 'begin', ready[0])
    stageStep(db, run.key, 'done', ready[0])
    walked.push(ready[0])
  }
  expect(walked).toEqual(['plan', 'report', 'finish'])
  expect(getRun(db, repo, run.id)!.state).toBe('finished')
  expect(stagesOf(db, run.key).filter(({ state }) => state === 'skipped').map(({ stage }) => stage))
    .toEqual(STAGES.filter((stage) => !['plan', 'report', 'finish', 'second-explain', 'lenses'].includes(stage)))

  db.close()
})
