import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import reviewSchema from '../../../spec/review.schema.json'
import { mergeConfig } from '../../../scripts/review/config'
import { FINDING_STAGES } from '../../../scripts/review/findings'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { type StartRun } from '../../../scripts/review/run-lifecycle'
import { useCliRepo, clone, repo, env, invoke, run, finding, addFinding, openState, seed, write, step, taskCommit, sourceLink, summary, details, intent, git, commit, artifact } from './cli-harness'

useCliRepo()

describe('structured reports', () => {
  it('renders each mixed finding once, including findings beyond the section caps', () => {
    const head = taskCommit(12)
    const { id, workspace } = seed({ base: head, head })
    intent(id)
    const categories = ['Blocker', ...Array(6).fill('Should fix'), ...Array(4).fill('Test improvement'), ...Array(4).fill('Follow-up')]
    const saved = categories.map((category, i) => {
      const result = addFinding(id, { ...finding, category, rule: `Finding ${i} marker` })
      expect(result.status, result.stderr).toBe(0)
      return JSON.parse(result.stdout)
    })
    write(id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12),
      details: Object.fromEntries(saved.map((f) => [f.findingId, details])),
    }))
    step('report', id)
    const markdown = readFileSync(join(repo, workspace, 'report.md'), 'utf8')
    const overflow = markdown.split('## Also noted\n')[1]
    expect(overflow.trim().split('\n').map((line) => line.match(/^- (.+) \[M\]/)?.[1]))
      .toEqual(['Should fix', 'Test improvement', 'Follow-up'])
    const review = JSON.parse(readFileSync(join(repo, workspace, 'review.json'), 'utf8'))
    expect(review.findings).toHaveLength(saved.length)
    for (const f of saved) {
      expect(markdown.split(f.rule)).toHaveLength(2)
      expect(review.findings.filter((row: typeof f) => row.findingId === f.findingId)).toEqual([
        { ...f, ...details, title: f.rule, evidence: { kind: f.category === 'Blocker' ? 'proof' : 'claim', text: f.evidence } },
      ])
    }
  })

  it('renders and checks the report in its submit, and asks once for the verifier with its input (#91)', () => {
    const head = taskCommit(12)
    const skipped = Object.fromEntries(['plan', 'explain', 'audit', 'execute', 'nearby', 'handoff'].map((stage) => [stage, 'test']))
    const { id, workspace } = seed({ base: head, head, level: 'deep', skip: skipped })
    intent(id)
    const begun = run('stage', 'begin', id, 'report')
    expect(begun.status, begun.stderr).toBe(0)
    const attempt = /attempt ([0-9a-f-]{36})/.exec(begun.stdout)![1]
    const saved = JSON.parse(addFinding(id, { ...finding, category: 'Should fix' }).stdout)
    const submit = () => run('submit', id, 'report', '--attempt', attempt, '--no-claim')
    const prose = (extra = '') => write(id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12) + extra,
      details: { [saved.findingId]: { ...details, sourceModels: ['gpt-6-luna'] } },
    }))
    const states = () => JSON.parse(run('status', id, '--json').stdout).runs[0].stages.find((s: { stage: string }) => s.stage === 'report').state

    // No report or check-review call first: submit renders, and a render problem refuses with the stage still running.
    prose('\nSee <placeholder>.')
    const broken = submit()
    expect(broken.status).toBe(1)
    expect(broken.stderr).toContain('the report did not render')
    expect(broken.stderr).toContain(`report is still running as attempt ${attempt}`)
    expect(states()).toBe('running')

    // An unproven claim: submit returns the verifier's input, the batch report --verification-input prints.
    prose()
    const verify = submit()
    expect(verify.status).toBe(1)
    expect(verify.stderr).toContain('1 unproven claim(s) need the independent verifier')
    const input = JSON.parse(verify.stderr.split('\n').find((line) => line.startsWith('{"model"'))!)
    expect(input).toEqual(JSON.parse(run('report', id, '--verification-input', '--host', 'claude').stdout))
    expect(input.candidates.map((c: { findingId: string }) => c.findingId)).toEqual([saved.findingId])
    expect(states()).toBe('running')

    // Once the protocol has written the batch, a host that can't run the verifier goes on without it.
    write(id, 'verification-input.json', JSON.stringify(input.candidates))
    const done = submit()
    expect(done.status, done.stderr).toBe(0)
    expect(JSON.parse(done.stdout)).toMatchObject({ submitted: 'report' })
    expect(states()).toBe('done')
    // Each submit's script work is timed apart from the agent's, under the report's attempt (#152): three renders, and the checks
    // that marked it done. Nothing needed the reviewer, so it finished on delivery, reading the host logs for usage at closeout.
    const { timings } = JSON.parse(run('status', id, '--json').stdout).runs[0]
    expect(timings.scripts.map(({ name, stage, attempt: of }: { name: string; stage: string; attempt: string | null }) => [name, stage, of === attempt])).toEqual([
      ['render', 'report', true], ['render', 'report', true], ['render', 'report', true], ['checks', 'report', true], ['usage', 'finish', false],
    ])
    expect(timings.attempts.map(({ stage, outcome }: { stage: string; outcome: string }) => [stage, outcome])).toEqual([['report', 'done'], ['finish', 'done']])
    expect(readFileSync(join(repo, workspace, 'report.md'), 'utf8')).toContain('Independent verification: not run')
    expect(JSON.parse(artifact(id, 'review.json')).verification).toMatchObject({ checked: 0, notRun: 'no verifier result was recorded' })
  })

  it('keeps plan case IDs out of the text the report copies, and names that text when a render fails on it (#91)', () => {
    const head = taskCommit(12)
    const skipped = Object.fromEntries(['explain', 'audit', 'execute', 'nearby', 'handoff'].map((stage) => [stage, 'test']))
    const { id } = seed({ base: head, head, skip: skipped })
    intent(id)
    step('stage', 'begin', id, 'plan')
    const plan = (line: string) => write(id, 'plan.md', `| ID | Risk |\n|---|---|\n| P3 | H |\n\n## Needs Deep\n\n- ${line}\n`)
    // Codex Standard #6: the report stage can't edit another stage's line, so plan hears about it while it still can.
    plan('Retry timing behind P3')
    const refused = run('stage', 'done', id, 'plan')
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('plan.md\'s "## Needs Deep" line "Retry timing behind P3" names plan case ID "P3"')
    plan('Retry timing behind the Checks outage cases')
    step('stage', 'done', id, 'plan')

    // A run whose plan wrote the ID before this check: the refusal says where it is, not only that it is there.
    plan('Retry timing behind P3')
    const begun = run('stage', 'begin', id, 'report')
    const attempt = /attempt ([0-9a-f-]{36})/.exec(begun.stdout)![1]
    const saved = JSON.parse(addFinding(id, { ...finding, category: 'Test improvement' }).stdout)
    write(id, 'report-prose.json', JSON.stringify({ summary: summary(sourceLink(head, 12), 12), details: { [saved.findingId]: details } }))
    const broken = run('submit', id, 'report', '--attempt', attempt, '--no-claim')
    expect(broken.status).toBe(1)
    expect(broken.stderr).toContain('uses plan case IDs like "P3"')
    expect(broken.stderr).toContain('The report copies these as written, so they can cause it: plan.md\'s "## Needs Deep" line "Retry timing behind P3"')
  })


  it('verifies with the settings the run saved at start, and an older run with the current settings', () => {
    const head = taskCommit(12)
    const config = {
      schema: 1, version: '0.0.0', host: null, diffBytes: 1, subagents: true,
      stages: DEFAULT_SETTINGS.stages, models: DEFAULT_SETTINGS.models,
    } as NonNullable<StartRun['config']>
    const { id, key } = seed({ base: head, head, level: 'deep', config })
    intent(id)
    const saved = JSON.parse(addFinding(id).stdout)
    write(id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12), details: { [saved.findingId]: { ...details, sourceModels: ['gpt-6-luna'] } },
    }))
    const verifyInput = () => {
      const result = run('report', id, '--verification-input', '--host', 'codex')
      expect(result.status, result.stderr).toBe(0)
      return JSON.parse(result.stdout) as { model: string | null; candidates: { findingId: string }[] }
    }
    /** A run started before run settings were saved. */
    const forgetSettings = () => {
      const { db } = openState()
      try { db.prepare('UPDATE runs SET config_json = NULL WHERE key = ?').run(key) } finally { db.close() }
    }
    expect(verifyInput()).toMatchObject({ model: 'gpt-6.1-sol', candidates: [{ findingId: saved.findingId }] })

    // Settings changed after run start: the run still verifies, on the model it saved.
    expect(invoke(['settings', 'set', '--json'], '{"subagents":false,"stages":{"verifyFindings":false},"models":{"codex":{"explainDeep":"gpt-6.2-sol"}}}').status).toBe(0)
    expect(verifyInput()).toMatchObject({ model: 'gpt-6.1-sol', candidates: [{ findingId: saved.findingId }] })
    step('report', id)
    expect(JSON.parse(artifact(id, 'review.json')).verification.notRun).toBe('no verifier result was recorded')

    // Without saved settings, the current ones decide.
    forgetSettings()
    expect(verifyInput()).toEqual({ model: null, candidates: [] })
    step('report', id)
    expect(JSON.parse(artifact(id, 'review.json')).verification.notRun).toMatch(/turned off/)
    expect(invoke(['settings', 'set', '--json'], '{"subagents":true,"stages":{"verifyFindings":true}}').status).toBe(0)
    expect(verifyInput()).toMatchObject({ model: 'gpt-6.2-sol', candidates: [{ findingId: saved.findingId }] })
  })

  it("builds an older workspace's reading guide from the run's saved config, not the checkout's", () => {
    const base = taskCommit(10)
    const head = taskCommit(12)
    const project = mergeConfig({ paths: { generated: ['^src/task\\.ts$'] } })
    const config = {
      schema: 1, version: '0.0.0', host: null, diffBytes: 1, subagents: true, project,
      stages: DEFAULT_SETTINGS.stages, models: DEFAULT_SETTINGS.models,
    } as NonNullable<StartRun['config']>
    const { id, key } = seed({ base, head, level: 'deep', config })
    intent(id)
    write(id, 'report-prose.json', JSON.stringify({ summary: summary(sourceLink(head, 12), 12) }))
    // The checkout's config changed after run start; the workspace has no meta.json reading files.
    mkdirSync(join(repo, '.reviewkit'), { recursive: true })
    writeFileSync(join(repo, '.reviewkit', 'config.json'), JSON.stringify({ paths: { docs: ['^src/task\\.ts$'] } }))
    const kind = () => {
      step('report', id)
      return JSON.parse(artifact(id, 'review.json')).readingGuide.find((entry: { path: string }) => entry.path === 'src/task.ts').kind
    }
    expect(kind()).toBe('generated')
    // A run without a saved config uses the checkout's (the guide the first render saved aside).
    const { db } = openState()
    try {
      db.prepare('UPDATE runs SET config_json = NULL WHERE key = ?').run(key)
      db.prepare('DELETE FROM review_records WHERE run = ?').run(key)
    } finally { db.close() }
    expect(kind()).toBe('docs')
  })

  it('verifies one batch against pinned code and retains disputes outside the verdict', () => {
    const head = taskCommit(12)
    const { id } = seed({ base: head, head, level: 'deep' })
    intent(id)
    const saved = ['Should fix', 'Should fix', 'Blocker'].map((category, i) =>
      JSON.parse(addFinding(id, { ...finding, category, rule: `Verification marker ${i}` }).stdout))
    const prose = (evidenceKind?: 'proof' | 'red-green') => JSON.stringify({
      summary: summary(sourceLink(head, 12), 12),
      details: Object.fromEntries(saved.map((f, i) => [
        f.findingId, { ...details, sourceModels: ['gpt-6-luna'], evidenceKind: i === 0 ? evidenceKind : undefined, ...(i === 1 ? { removedBehaviour: [1] } : {}) },
      ])),
    })
    write(id, 'report-prose.json', prose())
    write(id, 'explain.md', '## What the diff does\nSaves a task.\n## Removed behaviour\n| Behaviour | Verdict |\n|---|---|\n| Retry | Fewer situations |\n')
    writeFileSync(join(repo, finding.path), 'uncommitted source\n')
    expect(run('report', id, '--verification-input').stderr).toContain('--verification-input --host')
    const batch = run('report', id, '--verification-input', '--host', 'codex')
    expect(batch.status, batch.stderr).toBe(0)
    const { model: selected, candidates } = JSON.parse(batch.stdout)
    expect(selected).toBe('gpt-6.1-sol')
    expect(candidates.map((c: { findingId: string }) => c.findingId)).toEqual(saved.slice(0, 2).map((f) => f.findingId))
    expect(candidates[0]).toMatchObject({ code: '  return  save(task)', sourceModels: ['gpt-6-luna'] })
    const decisions = candidates.map(({ findingId, fingerprint }: { findingId: string; fingerprint: string }, index: number) => ({
      findingId, fingerprint, outcome: index === 0 ? 'disputed' : 'confirmed', reason: 'The cited code resolves the question.',
    }))
    const record = (model: string) => write(id, 'verification.json', JSON.stringify({ model, decisions }))
    record('gpt-6-luna')
    expect(run('report', id).stderr).toContain('must differ from the source models')
    record('gpt-6.1-sol')
    expect(invoke(['settings', 'set', '--json'], '{"stages":{"verifyFindings":false}}').status).toBe(0)
    expect(JSON.parse(run('report', id, '--verification-input', '--host', 'codex').stdout)).toEqual({ model: null, candidates: [] })
    // A verifier finished after opt-out, before the first draft was published.
    step('report', id)
    step('check', 'review', id)
    const review = JSON.parse(artifact(id, 'review.json'))
    expect(review.verification).toEqual({ checked: 2, refuted: 1, model: 'gpt-6.1-sol' })
    expect(review.verdict.counts).toMatchObject({ Blocker: 1, 'Should fix': 1 })
    expect(review.findings[0]).toMatchObject({
      findingId: saved[0].findingId, category: 'Should fix',
      sourceModels: ['gpt-6-luna'],
      verification: { model: 'gpt-6.1-sol', outcome: 'disputed' },
    })
    const markdown = artifact(id, 'report.md')
    expect(markdown).toContain('Independent verification: 2 checked, 1 refuted')
    expect(markdown.split('## Also noted\n')[1]).toContain('Verification marker 0')
    expect(markdown.split('## Also noted\n')[0]).not.toContain('Verification marker 0')
    write(id, 'bad-review.json', JSON.stringify({ ...review, verification: { checked: 1, refuted: 0 } }))
    expect(run('check', 'review', join(repo, '.review/pr-7/runs/1/bad-review.json')).stderr)
      .toContain('verification counts do not agree with findings')

    step('report', id, '--final')
    expect(JSON.parse(artifact(id, 'review.json'))).toMatchObject({ verdict: review.verdict, verification: review.verification })
    expect(artifact(id, 'report.md').split('## Also noted\n')[1]).toContain('Verification marker 0')

    expect(invoke(['settings', 'set', '--json'], '{"stages":{"verifyFindings":true}}').status).toBe(0)
    for (const kind of ['proof', 'red-green'] as const) {
      write(id, 'report-prose.json', prose(kind))
      const input = run('report', id, '--verification-input', '--host', 'codex')
      expect(input.status, input.stderr).toBe(0)
      expect(JSON.parse(input.stdout).candidates.map((f: { findingId: string }) => f.findingId)).toEqual([saved[1].findingId])
      step('report', id, '--final')
      step('check', 'review', id)
      const final = JSON.parse(artifact(id, 'review.json'))
      expect(final.verification).toEqual({ checked: 1, refuted: 0, model: 'gpt-6.1-sol' })
      expect(final.verdict.counts['Should fix']).toBe(2)
      expect(final.findings[0].evidence.kind).toBe(kind)
      expect(final.findings[0]).not.toHaveProperty('verification')
    }
    write(id, 'report-prose.json', prose())
    // A different scenario in `what` is a claim the verifier never saw: the
    // dispute no longer applies, and the renderer says so.
    const rescoped = JSON.parse(prose())
    rescoped.details[saved[0].findingId].what = 'Retries fail for anonymous users.'
    write(id, 'report-prose.json', JSON.stringify(rescoped))
    const rescopedRun = run('report', id, '--final')
    expect(rescopedRun.status, rescopedRun.stderr).toBe(0)
    expect(rescopedRun.stdout).toContain('ignored 1 saved verifier decision(s)')
    expect(JSON.parse(artifact(id, 'review.json')).verification).toEqual({ checked: 1, refuted: 0, model: 'gpt-6.1-sol' })
    write(id, 'report-prose.json', prose())

    const updated = invoke(['finding', 'update', id, saved[0].findingId, '--json'],
      JSON.stringify({ ...finding, rule: saved[0].rule, evidence: 'A revised claim.' }))
    expect(updated.status, updated.stderr).toBe(0)
    const revised = run('report', id, '--final')
    expect(revised.status, revised.stderr).toBe(0)
    expect(revised.stdout).toContain('ignored 1 saved verifier decision(s) that no longer match a finding')
    expect(JSON.parse(artifact(id, 'review.json')).verification).toEqual({ checked: 1, refuted: 0, model: 'gpt-6.1-sol' })

    const prior = ['report.md', 'review.json'].map((file) => artifact(id, file))
    const unchanged = () => expect(['report.md', 'review.json'].map((file) => artifact(id, file))).toEqual(prior)
    for (const flags of [['--host', 'claude'], ['--verification-input', '--host', 'invalid'], ['--final', '--verification-input']]) {
      const invalid = run('report', id, ...flags)
      expect(invalid.status).toBe(2)
      expect(invalid.stderr).toContain('usage: reviewkit report')
      unchanged()
    }
    for (const [input, message] of [
      ['{', 'verification.json'],
      [JSON.stringify({ model: 'gpt-6.1-sol', decisions: [null] }), 'decisions need a finding ID'],
      [JSON.stringify({ model: 'gpt-6.1-sol', decisions: [decisions[0], decisions[0]] }), 'repeats finding'],
    ]) {
      write(id, 'verification.json', input)
      const invalid = run('report', id)
      expect(invalid.status).toBe(1)
      expect(invalid.stderr).toContain(message)
      unchanged()
    }
  })

  it('routes attributed claims to one independent verifier and keeps undecided claims active', () => {
    const head = taskCommit(12)
    const { id } = seed({ base: head, head, level: 'deep' })
    intent(id)
    write(id, 'meta.json', JSON.stringify({ run: id, head, base: head, diffBytes: 100_000 }))
    mkdirSync(env.REVIEWKIT_CONFIG_DIR!, { recursive: true })
    writeFileSync(join(env.REVIEWKIT_CONFIG_DIR!, 'settings.json'), '{"models":{"claude":{"nearby":"haiku"}}}')
    const spec = (stage: string) => {
      const result = run('stage', 'spec', id, stage, '--host', 'claude', '--json')
      expect(result.status, result.stderr).toBe(0)
      return JSON.parse(result.stdout)
    }
    const explain = spec('explain').execution
    expect(explain).toMatchObject({ mode: 'subagent', model: 'opus' })
    step('stage', 'begin', id, 'explain')
    write(id, 'explain.md', '## What the diff does\nThe change saves a task.')
    const explainerModel = 'claude-sonnet-4-6'
    expect(run('stage', 'done', id, 'explain', '--model', 'inherit').status).toBe(2)
    step('stage', 'done', id, 'explain', '--model', explainerModel)
    step('stage', 'begin', id, 'plan')
    write(id, 'plan.md')
    step('stage', 'done', id, 'plan')
    const audit = spec('audit').execution
    expect(audit).toMatchObject({ mode: 'inline', model: 'inherit' })
    step('stage', 'begin', id, 'audit')
    write(id, 'audit.md', 'Check save retries.')
    const inlineModel = 'claude-haiku-4-5-20251001'
    step('stage', 'done', id, 'audit', '--model', inlineModel)
    step('stage', 'skip', id, 'execute', 'nearby', 'handoff', '--reason', 'workflow test')
    const reportSpec = spec('report')
    expect(reportSpec.verification).toMatchObject({ run: true, models: ['haiku', 'sonnet', 'opus'] })
    step('stage', 'begin', id, 'report')
    // A fresh coordinator reads the recorded models, including the actual inline model.
    const status = run('status', id, '--json')
    expect(status.status, status.stderr).toBe(0)
    const stages = JSON.parse(status.stdout).runs[0].stages
    expect(stages).toContainEqual({ stage: 'explain', state: 'done', model: explainerModel })
    expect(stages).toContainEqual({ stage: 'audit', state: 'done', model: inlineModel })
    const source = (stage: string): string => stages.find((row: { stage: string }) => row.stage === stage).model
    const inputs = [
      { rule: 'Weak blocker', risk: 'H', category: 'Blocker', sources: [source('audit')] },
      { rule: 'Merged claim', sources: [source('audit'), source('explain')] },
      { rule: 'Delegated claim', sources: [source('explain')] },
      { rule: 'Unknown claim', sources: [source('audit'), 'inherit'] },
      { rule: 'No independent verifier', sources: [source('audit'), source('explain'), 'opus'] },
      { rule: 'No attribution' },
    ]
    const saved = inputs.map(({ sources, ...input }) => JSON.parse(addFinding(id, { ...finding, ...input }).stdout))
    const weak = invoke(['finding', 'update', id, saved[0].findingId, '--json'], JSON.stringify({
      ...finding, category: 'Should fix', risk: 'H', rule: inputs[0].rule,
    }))
    expect(weak.status, weak.stderr).toBe(0)
    write(id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12),
      details: Object.fromEntries(saved.map((f, i) => [f.findingId, { ...details, sourceModels: inputs[i].sources }])),
    }))
    const batch = () => {
      const result = run('report', id, '--verification-input', '--host', reportSpec.host)
      expect(result.status, result.stderr).toBe(0)
      return JSON.parse(result.stdout)
    }
    const { model, candidates, excluded } = batch()
    expect(model).toBe('opus')
    expect(excluded).toEqual({ unknownAttribution: 2, modelOverlap: 1 })
    expect(candidates.map((f: { findingId: string }) => f.findingId)).toEqual(saved.slice(0, 3).map((f) => f.findingId))
    expect(candidates[0]).toMatchObject({ category: 'Should fix', sourceModels: [inlineModel], code: '  return  save(task)' })
    const { findingId, fingerprint } = candidates[0]
    const decisions = [{ findingId, fingerprint, outcome: 'disputed', reason: 'The save is idempotent.' }]
    write(id, 'verification.json', JSON.stringify({ model: 'haiku', decisions }))
    expect(run('report', id).stderr).toContain('must differ from the source models')
    write(id, 'verification.json', JSON.stringify({ model, decisions }))
    step('report', id)
    step('check', 'review', id)
    const review = JSON.parse(artifact(id, 'review.json'))
    expect(review.verification).toEqual({ checked: 1, refuted: 1, model, excluded })
    expect(review.verdict).toMatchObject({ risk: 'M', counts: { Blocker: 0, 'Should fix': 5 } })
    expect(review.findings[1]).not.toHaveProperty('verification')
    const [, shouldFix, coverage, alsoNoted] = artifact(id, 'report.md').split(/## Should fix\n|## Review coverage\n|## Also noted\n/)
    expect(coverage).toContain('Excluded from verification: 2 with unknown producer attribution, 1 with model overlap')
    for (const input of inputs.slice(1)) expect(shouldFix).toContain(input.rule)
    expect(alsoNoted).toContain('**Disputed** · Weak blocker')

    step('stage', 'done', id, 'report')
    expect(invoke(['settings', 'set', '--json'], '{"subagents":false}').status).toBe(0)
    expect(batch()).toEqual({ model: null, candidates: [] })
    step('stage', 'begin', id, 'finish')
    step('report', id, '--final')
    expect(JSON.parse(artifact(id, 'review.json')).verification).toEqual({ checked: 1, refuted: 1, model, excluded })
    step('check', 'review', id)
  })

  it('uses legacy verdict rules for disputed findings in v0.1 and v0.2', () => {
    const example = join(clone, 'tests', 'fixtures', 'review-v0.2-disputed.json')
    step('check', 'review', example)
    const review = JSON.parse(readFileSync(example, 'utf8'))
    writeFileSync(join(repo, 'v0.1.json'), JSON.stringify({ ...review, specVersion: '0.1', scope: undefined }))
    step('check', 'review', 'v0.1.json')
    writeFileSync(join(repo, 'v0.3.json'), JSON.stringify({ ...review, specVersion: '0.3', verification: { checked: 1, refuted: 1 } }))
    expect(run('check', 'review', 'v0.3.json').stderr).toContain('verdict does not agree with findings')
  })

  it('reports model overlap when every configured verifier produced the claim', () => {
    const head = taskCommit(12)
    const { id } = seed({ base: head, head, level: 'deep' })
    intent(id)
    const { findingId } = JSON.parse(addFinding(id).stdout)
    write(id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12),
      details: { [findingId]: { ...details, sourceModels: ['gpt-6-luna', 'gpt-6.1-sol'] } },
    }))
    const batch = run('report', id, '--verification-input', '--host', 'codex')
    expect(batch.status, batch.stderr).toBe(0)
    const excluded = { unknownAttribution: 0, modelOverlap: 1 }
    expect(JSON.parse(batch.stdout)).toEqual({ model: null, candidates: [], excluded })
    write(id, 'verification.json', '{"model":null,"decisions":[]}')
    step('report', id)
    const review = JSON.parse(artifact(id, 'review.json'))
    expect(review.verification).toEqual({ checked: 0, refuted: 0, model: null, excluded })
    expect(review.verdict.counts['Should fix']).toBe(1)
    write(id, 'understated.json', JSON.stringify({ ...review, verification: { ...review.verification, excluded: { ...excluded, modelOverlap: 0 } } }))
    expect(run('check', 'review', join(repo, '.review/pr-7/runs/1/understated.json')).stderr)
      .toContain('verification exclusions do not agree with findings')
  })

  it('verifies only demoted Blockers at Standard, and says so in the header', () => {
    const head = taskCommit(12)
    const { id } = seed({ base: head, head })
    intent(id)
    const [plain, demoted] = [0, 1].map((i) => JSON.parse(addFinding(id, { ...finding, rule: `Standard marker ${i}` }).stdout))
    const prose = (raisedAs: unknown) => JSON.stringify({
      summary: summary(sourceLink(head, 12), 12),
      details: {
        [plain.findingId]: { ...details, sourceModels: ['gpt-6-luna'] },
        [demoted.findingId]: { ...details, sourceModels: ['gpt-6-luna'], raisedAs },
      },
    })
    write(id, 'report-prose.json', prose('Blocker'))
    const batch = run('report', id, '--verification-input', '--host', 'codex')
    expect(batch.status, batch.stderr).toBe(0)
    const { candidates, excluded } = JSON.parse(batch.stdout)
    expect(candidates.map((c: { findingId: string }) => c.findingId)).toEqual([demoted.findingId])
    // The claim Standard leaves out on purpose is not counted as excluded.
    expect(excluded).toEqual({ unknownAttribution: 0, modelOverlap: 0 })
    step('report', id)
    expect(artifact(id, 'report.md')).toContain('Standard review: the explanation covers removed behaviour')
    expect(artifact(id, 'report.md')).not.toContain('Deep suggested')
    write(id, 'report-prose.json', prose('Should fix'))
    expect(run('report', id).stderr).toContain('raisedAs may only be "Blocker"')

    // A plain claim with no known producer and a demoted Blocker every verifier produced: exclusions count only the demoted one.
    write(id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12),
      details: {
        [plain.findingId]: details,
        [demoted.findingId]: { ...details, sourceModels: ['gpt-6-luna', 'gpt-6.1-sol'], raisedAs: 'Blocker' },
      },
    }))
    const overlap = JSON.parse(run('report', id, '--verification-input', '--host', 'codex').stdout)
    expect(overlap).toEqual({ model: null, candidates: [], excluded: { unknownAttribution: 0, modelOverlap: 1 } })
    write(id, 'verification.json', '{"model":null,"decisions":[]}')
    step('report', id)
    step('check', 'review', id)
    expect(JSON.parse(artifact(id, 'review.json')).verification).toEqual({ checked: 0, refuted: 0, model: null, excluded: { unknownAttribution: 0, modelOverlap: 1 } })
  })

  it('lets a refuted finding account for the removed-behaviour row it links, across files', () => {
    const head = taskCommit(12)
    const { id } = seed({ base: head, head, level: 'deep' })
    intent(id)
    // The row cites only a deleted base file; the finding cites a surviving head site.
    write(id, 'explain.md', '## What the diff does\nSaves a task.\n## Removed behaviour\n| What it did (base) | Now done by (head) | Same situations? | Verdict |\n|---|---|---|---|\n' +
      '| Retried failed saves ([deleted.ts:4](https://github.com/o/r/blob/' + 'b'.repeat(40) + '/deleted.ts#L4)) | Nothing | No | Dropped, not explained |\n')
    const { findingId } = JSON.parse(addFinding(id, { ...finding, rule: 'Retry dropped' }).stdout)
    const prose = (removedBehaviour?: unknown) => write(id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12),
      details: { [findingId]: { ...details, sourceModels: ['gpt-6-luna'], ...(removedBehaviour === undefined ? {} : { removedBehaviour }) } },
    }))
    prose([1])
    const { candidates } = JSON.parse(run('report', id, '--verification-input', '--host', 'codex').stdout)
    write(id, 'verification.json', JSON.stringify({
      model: 'gpt-6.1-sol', decisions: [{ findingId, fingerprint: candidates[0].fingerprint, outcome: 'disputed', reason: 'The caller retries.' }],
    }))
    step('report', id)
    step('check', 'report', id)
    step('check', 'review', id)
    const review = JSON.parse(artifact(id, 'review.json'))
    expect(review.verdict.counts['Should fix']).toBe(0)
    expect(review.findings[0]).toMatchObject({ findingId, removedBehaviour: [1] })

    // The finish workflow trims the run, deleting report-prose.json, before the final check.
    step('report', id, '--final')
    step('cleanup', '--trim', id, '--keep-review')
    expect(existsSync(join(repo, '.review/pr-7/runs/1/report-prose.json'))).toBe(false)
    expect(existsSync(join(repo, '.review/pr-7/runs/1/explain.md'))).toBe(true)
    step('check', 'report', id, '--final')
  })

  it("keeps report.md's v0.7 counts wording, so a saved \"1 blockers\" report still checks and delivers", () => {
    const head = taskCommit(12)
    const { id } = seed({ base: head, head, level: 'deep' })
    intent(id)
    const blocker = JSON.parse(addFinding(id, { ...finding, category: 'Blocker', rule: 'Duplicate save' }).stdout)
    const followUp = JSON.parse(addFinding(id, { ...finding, category: 'Follow-up', rule: 'Retry naming' }).stdout)
    write(id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12),
      details: { [blocker.findingId]: { ...details, evidenceKind: 'proof' }, [followUp.findingId]: details },
    }))
    step('report', id)
    step('report', id, '--final')
    expect(artifact(id, 'report.md')).toContain('**1 blockers · 0 should fix · 0 test improvements · 1 follow-ups**')
    step('check', 'report', id, '--final')
    step('check', 'review', id)
    const closeout = run('closeout', id)
    expect(closeout.status, closeout.stderr).toBe(0)
    // The closeout is never compared with a re-render, so it counts in the singular.
    expect(closeout.stdout).toContain('1 blocker · 0 should fix · 0 test improvements · 1 follow-up: recommend requesting changes')
    step('export', id, '--sarif')
  })

  it('rejects removed-behaviour links that name no gap row', () => {
    const head = taskCommit(12)
    const { id } = seed({ base: head, head })
    intent(id)
    write(id, 'explain.md', '## What the diff does\nSaves a task.\n## Removed behaviour\n| What it did (base) | Now done by (head) | Same situations? | Verdict |\n|---|---|---|---|\n' +
      '| Retried failed saves | Nothing | No | Dropped, not explained |\n')
    const { findingId } = JSON.parse(addFinding(id, { ...finding, rule: 'Retry dropped' }).stdout)
    const prose = (removedBehaviour?: unknown) => write(id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12),
      details: { [findingId]: { ...details, ...(removedBehaviour === undefined ? {} : { removedBehaviour }) } },
    }))
    // A Should fix that links no row doesn't account for the gap.
    prose()
    expect(run('report', id).stderr).toContain('no Blocker or Should fix covers them')
    prose([1])
    step('report', id)
    for (const link of [[2], [], ['1'], [1, 1], [0]]) {
      prose(link)
      expect(run('report', id).stderr).toContain('removedBehaviour must list')
    }
  })

  it('records the stages that raised each finding, and rejects unknown ones', () => {
    const head = taskCommit(12)
    const { id } = seed({ base: head, head })
    intent(id)
    const gap = JSON.parse(addFinding(id, { ...finding, rule: 'Gap' }).stdout)
    const plain = JSON.parse(addFinding(id, { ...finding, rule: 'Unattributed' }).stdout)
    const prose = (sourceStages?: unknown) => write(id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12),
      details: { [gap.findingId]: { ...details, ...(sourceStages === undefined ? {} : { sourceStages }) }, [plain.findingId]: details },
    }))
    prose(['plan', 'audit'])
    step('report', id)
    step('check', 'review', id)
    const review = JSON.parse(artifact(id, 'review.json'))
    expect(review.findings.find((f: { findingId: string }) => f.findingId === gap.findingId).sourceStages).toEqual(['plan', 'audit'])
    expect(review.findings.find((f: { findingId: string }) => f.findingId === plain.findingId)).not.toHaveProperty('sourceStages')
    for (const stages of [[], ['verify'], ['plan', 'plan'], 'audit']) {
      prose(stages)
      expect(run('report', id).stderr).toContain('sourceStages must list distinct stages')
    }
    writeFileSync(join(repo, 'bad-stage.json'), JSON.stringify({
      ...review, findings: review.findings.map((f: object) => ({ ...f, sourceStages: ['handoff'] })),
    }))
    expect(run('check', 'review', 'bad-stage.json').status).not.toBe(0)
    // The schema also takes lenses, a stage of the removed Ultra level, so older reviews still check.
    expect(reviewSchema.$defs.finding.properties.sourceStages.items.enum.filter((s: string) => s !== 'lenses')).toEqual([...FINDING_STAGES])
  })

  it('says when verification never ran and still counts unattributed claims', () => {
    const head = taskCommit(12)
    const { id } = seed({ base: head, head, level: 'deep' })
    intent(id)
    const known = JSON.parse(addFinding(id, { ...finding, rule: 'Attributed claim' }).stdout)
    const unknown = JSON.parse(addFinding(id, { ...finding, rule: 'Unattributed claim' }).stdout)
    write(id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12),
      details: { [known.findingId]: { ...details, sourceModels: ['gpt-6-luna'] }, [unknown.findingId]: details },
    }))
    // The verifier was selected but never wrote verification.json.
    step('report', id)
    step('check', 'review', id)
    const notRun = 'no verifier result was recorded'
    expect(JSON.parse(artifact(id, 'review.json')).verification)
      .toEqual({ checked: 0, refuted: 0, notRun, excluded: { unknownAttribution: 1 } })
    const [, coverage] = artifact(id, 'report.md').split(/## Review coverage\n|## What this PR does\n/)
    expect(coverage).toContain(`Independent verification: not run (${notRun})`)
    expect(coverage).toContain('Excluded from verification: 1 with unknown producer attribution')
    expect(coverage).not.toContain('model overlap')

    expect(invoke(['settings', 'set', '--json'], '{"stages":{"verifyFindings":false}}').status).toBe(0)
    step('report', id)
    step('check', 'review', id)
    const off = JSON.parse(artifact(id, 'review.json')).verification
    expect(off).toMatchObject({ checked: 0, refuted: 0 })
    expect(off).not.toHaveProperty('excluded')
    expect(artifact(id, 'report.md')).toContain(`Independent verification: not run (${off.notRun})`)
    expect(artifact(id, 'report.md')).not.toContain('0 checked')
  })

  it('rejects v0.3 verification on proven blockers and claims without known producers', () => {
    const legacy = JSON.parse(readFileSync(join(clone, 'tests', 'fixtures', 'review-v0.2-disputed.json'), 'utf8'))
    const report = {
      ...legacy, specVersion: '0.3', verification: { checked: 1, refuted: 1 },
      verdict: { ...legacy.verdict, counts: { ...legacy.verdict.counts, 'Should fix': 0 }, risk: 'L' },
    }
    const [claim] = report.findings
    const proven = { ...claim, category: 'Blocker', evidence: { kind: 'proof', text: 'A retry creates a duplicate.' } }
    for (const [candidate, message] of [
      [{ ...proven, sourceModels: ['opus'] }, 'only Should fix findings can have verification'],
      [claim, 'verification requires known source models'],
      [{ ...claim, sourceModels: ['opus', 'inherit'] }, 'verification requires known source models'],
    ]) {
      writeFileSync(join(repo, 'invalid-review.json'), JSON.stringify({ ...report, findings: [candidate] }))
      const result = run('check', 'review', 'invalid-review.json')
      expect(result.status).toBe(1)
      expect(result.stderr).toContain(message)
    }
  })

  it.each([
    ['config', 'verification.json'],
    ['config_files', 'verification-input.json'],
  ])('publishes a dispute citing and naming %s/%s', (directory, basename) => {
    const path = `${directory}/${basename}`
    mkdirSync(join(repo, directory))
    writeFileSync(join(repo, path), '{"enabled":true}\n')
    git('add', path)
    const head = commit('Add verifier configuration')
    const { id } = seed({ base: head, head, level: 'deep' })
    intent(id)
    const result = addFinding(id, { ...finding, path, startLine: 1, endLine: 1, quote: '{"enabled":true}' })
    expect(result.status, result.stderr).toBe(0)
    const { findingId } = JSON.parse(result.stdout)
    const link = `https://github.com/example/tasks/blob/${head}/${path}#L1`
    write(id, 'report-prose.json', JSON.stringify({
      summary: `- Enable verification.\n\n## How it's built\n| Change | Where | Why |\n|---|---|---|\n| Enable | [${path}:1](${link}) | Verify claims |\n`,
      details: { [findingId]: { ...details, sourceModels: ['gpt-6-luna'] } },
    }))
    const batch = run('report', id, '--verification-input', '--host', 'codex')
    expect(batch.status, batch.stderr).toBe(0)
    const { model, candidates: [{ fingerprint }] } = JSON.parse(batch.stdout)
    const reason = `The setting in ${path} keeps verification enabled.`
    write(id, 'verification.json', JSON.stringify({
      model, decisions: [{ findingId, fingerprint, outcome: 'disputed', reason }],
    }))
    step('report', id)
    step('report', id, '--final')
    step('check', 'report', id, '--final')
    step('check', 'review', id)
    const markdown = artifact(id, 'report.md')
    expect(markdown.split(link)).toHaveLength(3)
    expect(markdown.split('## Also noted\n')[1]).toContain(reason.replaceAll('_', '\\_'))
    const review = JSON.parse(artifact(id, 'review.json'))
    expect(review.findings[0].verification).toMatchObject({ outcome: 'disputed', reason })
  })

  it('validates the public fixture without needing a run', () => {
    const example = join(clone, 'tests', 'fixtures', 'review.json')
    expect(run('check', 'review', example).status).toBe(0)
    const review = JSON.parse(readFileSync(example, 'utf8'))
    const [first] = review.findings
    const fixtures = [
      ['verdict does not agree with findings', { verdict: { ...review.verdict, blocking: true } }],
      ['finding ids must be unique', {
        findings: [first, { ...first }],
        verdict: { ...review.verdict, counts: { ...review.verdict.counts, 'Follow-up': 2 } },
      }],
      ['line range is reversed', { findings: [{ ...first, startLine: first.endLine + 1 }] }],
      ['red-green evidence must pin the review base and head', {
        findings: [{ ...first, evidence: { ...first.evidence, kind: 'red-green', base: review.subject.head, head: review.subject.base } }],
      }],
    ] as const
    for (const [problem, patch] of fixtures) {
      writeFileSync(join(repo, 'invalid-review.json'), JSON.stringify({ ...review, ...patch }))
      const result = run('check', 'review', 'invalid-review.json')
      expect(result.status).toBe(1)
      expect(result.stderr).toContain(problem)
    }
  })
})
