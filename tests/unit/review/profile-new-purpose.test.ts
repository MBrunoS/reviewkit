// Run profiles (#122): adding a purpose is adding a profile, plus its report and skill text, with no
// edit to the stage engine. Here a "docs" purpose that no module knows (a run that only reads and
// reports on documentation) is registered through the same table the built-in purposes use, and a
// run of it goes through the unchanged engine: its start-time skips (runs.ts), its stage order and
// steps (runs.ts, run-lifecycle.ts), its stage specs (stage-spec.ts) and its history (history.ts, profiles.ts).
// A shipped purpose would be an entry in BUILT_IN_PURPOSES instead; docs/architecture.md lists the steps.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { countsAsReview, profileOf, registerPurpose, reviewHistorySql, type ReportView } from '../../../scripts/review/profiles'
import { CODE_REVIEW_REPORT } from '../../../scripts/review/report'
import { nextStages, plannedSkips, refusal, STAGES } from '../../../scripts/review/runs'
import { mergeSettings } from '../../../scripts/review/settings'
import { stageSpec } from '../../../scripts/review/stage-spec'
import { ensureRepo, openDb } from '../../../scripts/review/db'
import { getRun, stagesOf, type Run } from '../../../scripts/review/run-records'
import { reviewOfHead, stageStep, startRun } from '../../../scripts/review/run-lifecycle'
import { lastFinished } from '../../../scripts/review/history'

const root = resolve(__dirname, '../../..')
const DOCS_VIEW: ReportView = { ...CODE_REVIEW_REPORT, layout: 'cases', pageLayout: { purposeRow: 'Documentation review', summary: 'What the docs say', checks: 'Check by hand' } }

let dir: string
let unregister: () => void
beforeAll(() => {
  unregister = registerPurpose('docs', {
    label: 'docs',
    codeFindings: false,
    history: { countsAsReview: false },
    startsAt: ['standard'],
    plan: { stages: ['plan', 'report', 'finish'], absentReason: 'docs run: documentation only', followsStageSettings: false },
    inputs: { plan: ['meta.json', 'intent.md', 'files.md', 'project.md'] },
    instruction: 'purpose is "docs": read the documentation the change touches, and nothing else.',
    view: () => DOCS_VIEW,
  })
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-new-purpose-'))
})
afterAll(() => {
  unregister()
  rmSync(dir, { recursive: true, force: true })
})

it('runs a purpose no module knows through the unchanged stage engine, from its profile alone', () => {
  const profile = profileOf({ level: 'standard', config: { purpose: 'docs' } })
  expect(profile).toMatchObject({ purpose: 'docs', recordedPurpose: 'docs', label: 'docs', codeFindings: false, verifiesFindings: false, readsSettled: false, executeOnDemand: false })
  expect(profile.report).toMatchObject({ label: 'docs', codeFindings: false, sections: [] })
  expect(profile.report.view).toBe(DOCS_VIEW)

  const on = { run: true }
  // The stages it doesn't have are skipped from the start, with its reason, whatever the settings say.
  const skip = plannedSkips(profile, { nearby: on, execute: { run: false, reason: 'off' }, handoff: on })
  expect(skip).toEqual(Object.fromEntries(['explain', 'audit', 'execute', 'nearby', 'handoff'].map((stage) => [stage, profile.absentReason])))

  const db = openDb(join(dir, 'state.db'))
  const repo = ensureRepo(db, 'example.com/o/r')
  const config = { schema: 1 as const, version: '0', host: null, diffBytes: 1, subagents: true, stages: mergeSettings({}).stages, models: mergeSettings({}).models, purpose: 'docs' }
  const started = startRun(db, { repo, pr: 7, root: dir, base: 'b'.repeat(40), mergeBase: 'b'.repeat(40), head: 'h'.repeat(40), level: 'standard', incremental: false, previous: null, skip, config })
  if (!('started' in started)) throw new Error('expected a new run')
  const run: Run = started.started

  // Its stage specs come from its profile: skill, inputs, instructions, the purpose it records.
  const plan = stageSpec(run, 'plan', 'claude', mergeSettings({}), root)
  expect(plan).toMatchObject({ purpose: 'docs', skillPath: join(root, 'skills', 'review-plan', 'SKILL.md') })
  expect(plan.inputs.map((input) => input.split('/').at(-1))).toEqual(['meta.json', 'intent.md', 'files.md', 'project.md'])
  expect(plan.instructions).toContain('purpose is "docs": read the documentation the change touches, and nothing else.')
  expect(stageSpec(run, 'report', 'claude', mergeSettings({}), root)).not.toHaveProperty('verification')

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

  // It is no code-review history, as its profile says: in SQL and for runs already read.
  expect(countsAsReview(run)).toBe(false)
  expect(reviewHistorySql()).toBe("COALESCE(json_extract(config_json, '$.purpose'), '') NOT IN ('testing', 'docs')")
  expect(db.prepare('SELECT COUNT(*) AS n FROM review_queue').get()).toEqual({ n: 0 })
  expect(reviewOfHead(db, repo, 7, 'h'.repeat(40))).toBeUndefined()
  expect(lastFinished(db, repo, 7)).toBeUndefined()
  db.close()
})

it('reads a purpose no profile names, as main did, as a code review', () => {
  expect(profileOf({ level: 'deep', config: { purpose: 'security' } }).purpose).toBe('review')
  expect(countsAsReview({ config: { purpose: 'security' } })).toBe(true)
})
