// Testing runs (#59): plan → execute → report → hand-off → finish, with no code review.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkOf, sarifOf } from '../../../scripts/review/adapters'
import { reviewProblems, type Review } from '../../../scripts/review/check-review'
import { closeoutLines } from '../../../scripts/review/delivery'
import { addFinding, findingsOf } from '../../../scripts/review/findings'
import { findingStats, ledger, recordLifecycle } from '../../../scripts/review/lifecycle'
import { renderReview } from '../../../scripts/review/report'
import { repoKey } from '../../../scripts/review/repo'
import { nextStages, overriddenSettings, plannedSkips as planned, PREREQUISITES, STAGES, type Stage, type StageRow, type StageState } from '../../../scripts/review/runs'
import { countsAsReview, profileOf, resolveProfile, reviewHistorySql, startLevels } from '../../../scripts/review/profiles'
import { mergeSettings } from '../../../scripts/review/settings'
import { executeOnDemand, EXECUTE_NOT_NEEDED, stageSpec } from '../../../scripts/review/stage-spec'
import { stageYield } from '../../../scripts/review/stage-yield'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import { getRun, stagesOf, type Run } from '../../../scripts/review/run-records'
import { reviewOfHead, stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'
import { lastFinished, recordUsage, retentionCandidates, saveUsageCollection, stageHistory, usageHistory } from '../../../scripts/review/history'
import type { StatsRun } from '../../../scripts/review/stats-export'
import {
  NEEDS_RUNNING_THE_APP, NOT_A_CODE_REVIEW, TESTING_FLAG, TESTING_NAME, TESTING_SKIP_REASON, testingOptionProblem,
} from '../../../scripts/review/testing'
import { renderTestingReview, testingReportProblems } from '../../../scripts/review/testing-report'
import draftFixture from '../../fixtures/reviews-v0.8/testing.json'
import finalFixture from '../../fixtures/reviews-v0.8/testing-final.json'

const root = resolve(__dirname, '../../..')
const fixtures = join(root, 'tests', 'fixtures')
const draft = (): Review => structuredClone(draftFixture) as Review
const final = (): Review => structuredClone(finalFixture) as Review
const config = {
  schema: 1 as const, version: '0', host: null, diffBytes: 1000, subagents: true,
  stages: { nearby: true, verifyFindings: true, revertCheck: true, execute: true, handoff: true },
  models: { claude: { explain: 'a', explainDeep: 'a', nearby: 'a', verify: 'a' }, codex: { explain: 'a', explainDeep: 'a', nearby: 'a', verify: 'a' } },
}
const testingConfig = { ...config, purpose: 'testing' as const }
type Effective = Parameters<typeof planned>[1]
/** A QA run's skips and the settings it overrides, from its profile's stages. */
const testingSkips = (effective: Pick<Effective, 'execute' | 'handoff'>) => {
  const all = { nearby: { run: true }, ...effective }
  const profile = resolveProfile('testing', 'standard')
  return { skip: planned(profile, all), overridden: overriddenSettings(profile, all) }
}
const plannedSkips = (level: string, effective: Effective) => planned(resolveProfile('review', level), effective)

describe('sequencing', () => {
  const rows = (skip: Partial<Record<Stage, string>>, states: Partial<Record<Stage, StageState>> = {}): StageRow[] =>
    STAGES
      .map((stage) => ({ stage, state: states[stage] ?? (skip[stage] ? 'skipped' : 'pending') }))
  /** Each stage that becomes ready, in order, when every ready stage is done one at a time. */
  const walk = (skip: Partial<Record<Stage, string>>): Stage[][] => {
    const states: Partial<Record<Stage, StageState>> = {}
    const order: Stage[][] = []
    for (;;) {
      const { ready, done } = nextStages('active', rows(skip, states))
      if (done || !ready.length) return order
      order.push(ready)
      states[ready[0]] = 'done'
    }
  }
  const effective = { nearby: { run: true }, execute: { run: true }, handoff: { run: true } }

  it('runs plan, execute, report, hand-off and finish, and execute never before the plan', () => {
    const { skip, overridden } = testingSkips(effective)
    expect(skip).toEqual({ explain: TESTING_SKIP_REASON, audit: TESTING_SKIP_REASON, nearby: TESTING_SKIP_REASON })
    expect(overridden).toEqual([])
    expect(walk(skip)).toEqual([['plan'], ['execute'], ['report'], ['handoff'], ['finish']])
  })

  it('leaves code-review ordering as it was: execute already waited for the audit, which waits for the plan', () => {
    expect(PREREQUISITES.execute).toEqual(['plan', 'audit'])
    expect(walk(plannedSkips('standard', effective))).toEqual([
      ['plan', 'explain'], ['explain', 'audit'], ['audit'], ['execute'], ['report'], ['handoff'], ['finish'],
    ])
    expect(walk(plannedSkips('deep', effective))).toEqual([
      ['plan', 'explain'], ['explain', 'audit'], ['audit'], ['execute'], ['nearby'], ['report'], ['handoff'], ['finish'],
    ])
    expect(walk(plannedSkips('lite', effective))).toEqual([['report'], ['finish']])
  })

  it('runs execute and hand-off even when settings turn them off, and says so', () => {
    const off = { run: false, reason: 'turned off in your reviewkit settings' }
    const { skip, overridden } = testingSkips({ execute: off, handoff: off })
    expect(skip.execute).toBeUndefined()
    expect(skip.handoff).toBeUndefined()
    expect(overridden).toEqual(['execute', 'handoff'])
  })

  it('refuses options a testing run cannot honor', () => {
    const startsAt = startLevels('testing')
    expect(startsAt).toEqual(['standard', 'deep'])
    expect(testingOptionProblem({ level: 'lite', startsAt })).toBe("reviewkit run start: --qa runs at Standard, or Deep with --deep; --lite doesn't apply")
    expect(testingOptionProblem({ sinceLast: true, startsAt })).toMatch(/drop --since-last/)
    expect(testingOptionProblem({ uncommitted: true, startsAt })).toMatch(/needs --intent/)
    expect(testingOptionProblem({ level: 'deep', uncommitted: true, intent: 'Save tasks', startsAt })).toBeUndefined()
  })
})

describe('stage specs', () => {
  const run: Run = { key: 1, repo: 1, id: '42-1', pr: 42, target: 'pr-42', seq: 1, root: '/repo', workspace: '.review/pr-42/runs/1', base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, mode: 'interactive', previous: null, state: 'active', createdAt: '', finishedAt: null }
  const testing: Run = { ...run, config: testingConfig as Run['config'] }
  const names = (spec: { inputs: string[] }) => spec.inputs.map((path) => path.split('/').pop())

  it('gives execute the plan, not an audit, and marks every stage of a testing run', () => {
    const execute = stageSpec(testing, 'execute', 'claude', mergeSettings({}), root)
    expect(execute).toMatchObject({ purpose: 'testing' })
    expect(names(execute)).toEqual(['meta.json', 'plan.md', 'project.md'])
    expect(execute.instructions.join(' ')).toContain('purpose is "testing"')
    const report = stageSpec(testing, 'report', 'claude', mergeSettings({}), root)
    expect(names(report)).toEqual(['meta.json', 'intent.md', 'plan.md', 'execute.md'])
    expect(report).not.toHaveProperty('verification')
    expect(names(stageSpec(testing, 'handoff', 'claude', mergeSettings({}), root))).not.toContain('audit.md')
  })

  it('leaves code-review specs without a purpose and with their audit inputs', () => {
    for (const stage of STAGES.filter((name) => name !== 'finish')) {
      const spec = stageSpec(run, stage, 'claude', mergeSettings({}), root)
      expect(spec).not.toHaveProperty('purpose')
      expect(spec.instructions.join(' ')).not.toContain('purpose is "testing"')
    }
    expect(names(stageSpec(run, 'execute', 'claude', mergeSettings({}), root))).toEqual(['meta.json', 'plan.md', 'audit.md', 'project.md'])
    expect(stageSpec(run, 'report', 'claude', mergeSettings({}), root)).toHaveProperty('verification')
  })

  it('never skips a testing run’s execute for want of audit leads; a Standard code review still does', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reviewkit-testing-'))
    try {
      mkdirSync(join(dir, 'ws'))
      writeFileSync(join(dir, 'ws', 'audit.md'), '# Audit\n\n## Untested high-risk cases\nnone\n')
      expect(executeOnDemand({ ...run, root: dir, workspace: 'ws' }, 'execute')).toBe(EXECUTE_NOT_NEEDED)
      expect(executeOnDemand({ ...testing, root: dir, workspace: 'ws' }, 'execute')).toBeNull()
      rmSync(join(dir, 'ws', 'audit.md'))
      expect(executeOnDemand({ ...testing, root: dir, workspace: 'ws' }, 'execute')).toBeNull()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('history stays code-review only', () => {
  let dir: string
  let db: Db
  let repo: number
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reviewkit-testing-state-'))
    db = openDb(join(dir, 'state.db'))
    repo = ensureRepo(db, 'example.com/o/r')
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const start = (over: Partial<StartRun> = {}): Run => {
    const result = startRun(db, { repo, pr: 42, root: dir, base: 'b'.repeat(40), mergeBase: 'b'.repeat(40), head: 'h'.repeat(40), level: 'standard', incremental: false, previous: null, skip: {}, config, ...over })
    if (!('started' in result)) throw new Error('expected a new run')
    return result.started
  }
  const finish = (run: Run, reportDone = true) => {
    if (reportDone) db.prepare("INSERT INTO stages (run, stage, state) VALUES (?, 'report', 'done') ON CONFLICT DO UPDATE SET state = 'done'").run(run.key)
    db.prepare("UPDATE runs SET state = 'finished', finished_at = ? WHERE key = ?").run(new Date().toISOString(), run.key)
    return getRun(db, repo, run.id)!
  }

  it('uses one predicate that keeps rows without a purpose and drops testing ones', () => {
    const code = start()
    const testing = start({ config: testingConfig, head: 't'.repeat(40) })
    const ids = db.prepare(`SELECT id FROM runs WHERE ${reviewHistorySql()} ORDER BY seq`).all().map((row) => (row as { id: string }).id)
    expect(ids).toEqual([code.id])
    expect([code, testing].filter(countsAsReview).map((run) => run.id)).toEqual([code.id])
    expect(profileOf(testing).history.countsAsReview).toBe(false)
  })

  it('never builds an incremental review on a testing run (lastFinished)', () => {
    const code = finish(start())
    finish(start({ config: testingConfig }))
    expect(lastFinished(db, repo, 42)?.id).toBe(code.id)
  })

  it('never treats a head as reviewed because a testing run covered it (reviewOfHead)', () => {
    // Through the real stage steps: an interactive report's done step is what leaves a reviewed-head receipt.
    const testing = start({ config: testingConfig, skip: testingSkips({ execute: { run: true }, handoff: { run: true } }).skip })
    for (const stage of ['plan', 'execute', 'report', 'handoff', 'finish'] as const) {
      stageStep(db, testing.key, 'begin', stage)
      stageStep(db, testing.key, 'done', stage)
    }
    expect(getRun(db, repo, testing.id)?.state).toBe('finished')
    expect(db.prepare('SELECT COUNT(*) AS n FROM review_queue').get()).toEqual({ n: 0 })
    expect(reviewOfHead(db, repo, 42, 'h'.repeat(40))).toBeUndefined()
    const code = finish(start())
    expect(reviewOfHead(db, repo, 42, 'h'.repeat(40))).toEqual({ reviewed: expect.objectContaining({ id: code.id }) })
  })

  it('trains no estimate on a testing run (usageHistory, stageHistory)', () => {
    const code = finish(start())
    recordUsage(db, code.key, { level: 'standard', diffBytes: 100, inputTokens: 1000 })
    const testing = finish(start({ config: testingConfig, head: 't'.repeat(40) }))
    recordUsage(db, testing.key, { level: 'standard', diffBytes: 100, inputTokens: 9 })
    expect(usageHistory(db, repo)).toEqual([{ level: 'standard', diffBytes: 100, inputTokens: 1000 }])
    for (const [run, input] of [[code, 5], [testing, 9]] as const) {
      saveUsageCollection(db, run.key, {
        schema: 1, collectedAt: 'now', phase: 'closeout', gaps: [], summary: {
          pr: 42, start: 'now', sessions: { claude: 1, codex: 0 },
          rows: [{ stage: 'plan', agent: 'claude', model: 'm', calls: 1, tokens: { input, cacheWrite: 0, cacheRead: 0, output: 0 } }],
          total: { calls: 1, tokens: { input, cacheWrite: 0, cacheRead: 0, output: 0 } },
        },
      })
    }
    // The testing run is the PR's newest full run: without the predicate it would be the sample.
    expect(stageHistory(db, repo).map((sample) => sample.rows[0].tokens.input)).toEqual([5])
  })

  it('records no lifecycle for a testing run, and a later code review still sees the earlier finding (lifecycle)', () => {
    const finding = { category: 'Should fix' as const, risk: 'M' as const, path: 'src/a.ts', startLine: 1, endLine: 1, quote: 'save()', rule: 'retry', evidence: 'May save twice.' }
    const first = start()
    const raised = addFinding(db, repo, first.id, finding)
    db.prepare("INSERT INTO review_records (run, record) VALUES (?, ?)").run(first.key, JSON.stringify({ review: { findings: [{ ...raised, evidence: { kind: 'claim', text: finding.evidence } }] } }))
    recordLifecycle(db, finish(first))
    const testing = finish(start({ config: testingConfig, head: 't'.repeat(40) }))
    recordLifecycle(db, testing)
    expect(db.prepare('SELECT COUNT(*) AS n FROM finding_status WHERE run = ?').get(testing.key)).toEqual({ n: 0 })
    expect(db.prepare('SELECT findings_tracked_at AS at FROM runs WHERE key = ?').get(testing.key)).toEqual({ at: null })
    const later = start({ head: 'n'.repeat(40) })
    addFinding(db, repo, later.id, finding)
    db.prepare("INSERT INTO review_records (run, record) VALUES (?, ?)").run(later.key, JSON.stringify({ review: { findings: [{ ...findingsOf(db, later.key)[0], evidence: { kind: 'claim', text: finding.evidence } }] } }))
    recordLifecycle(db, finish(later))
    expect(db.prepare("SELECT status FROM finding_status WHERE run = ? AND kind = 'lifecycle'").all(later.key)).toEqual([{ status: 'still there' }])
  })

  it('never lets a testing run stand in for an earlier review’s findings (earlierRuns)', () => {
    const finding = { category: 'Should fix' as const, risk: 'M' as const, path: 'src/a.ts', startLine: 1, endLine: 1, quote: 'save()', rule: 'retry', evidence: 'May save twice.' }
    const first = start()
    addFinding(db, repo, first.id, finding)
    finish(first) // Finished before statuses: its findings stand in for the PR's history.
    finish(start({ config: testingConfig, head: 't'.repeat(40) }))
    const later = start({ head: 'n'.repeat(40) })
    expect(ledger(db, later).map((entry) => [entry.run, entry.status])).toEqual([[first.id, 'unknown']])
  })

  it('keeps the newest code review and the newest testing run apart under retention', () => {
    const code = finish(start())
    finish(start({ config: testingConfig, head: 't'.repeat(40) }))
    expect(retentionCandidates(db, repo, new Set(), { perPr: 1 })).toEqual([])
    const newer = finish(start({ head: 'n'.repeat(40) }))
    expect(retentionCandidates(db, repo, new Set(), { perPr: 1 }).map((run) => run.id)).toEqual([code.id])
    expect(lastFinished(db, repo, 42)?.id).toBe(newer.id)
  })

  it('counts no testing run as untracked in finding stats', () => {
    finish(start({ config: testingConfig }))
    expect(findingStats(db, repo).runs).toEqual({ tracked: 0, untracked: 0 })
  })

  it('refuses code findings on a testing run', () => {
    const testing = start({ config: testingConfig })
    expect(() => addFinding(db, repo, testing.id, { category: 'Should fix', risk: 'M', path: 'a.ts', startLine: 1, endLine: 1, quote: 'x', rule: 'r', evidence: 'e' }))
      .toThrow(`run ${testing.id} is a ${TESTING_NAME} run`)
  })

  it('leaves testing runs out of stage yield', () => {
    const statsRun = (id: string, settings: object) => ({
      repository: 'o/r', id, pr: 42, target: 'pr-42', level: 'standard', settings, usage: null, outcomes: null, findings: null, resolvedFindings: null, withdrawnFindings: null,
    }) as unknown as StatsRun
    expect(stageYield([statsRun('42-1', config), statsRun('42-2', testingConfig)]).runs).toMatchObject({ noStatuses: 1 })
  })
})

describe('the testing review contract (v0.8)', () => {
  it('validates the fixtures and renders them byte-for-byte', () => {
    // v0.8 keeps the layout it was saved with; v0.9 puts what the person must do first.
    for (const folder of ['reviews-v0.8', 'reviews-v0.9']) for (const name of ['testing', 'testing-final']) {
      const review = JSON.parse(readFileSync(join(fixtures, folder, `${name}.json`), 'utf8'))
      expect(reviewProblems(review)).toEqual([])
      expect(renderReview(review)).toBe(readFileSync(join(fixtures, folder, `${name}.md`), 'utf8'))
      expect(testingReportProblems(renderReview(review), review)).toEqual([])
    }
  })

  it('lays a v0.9 report out as what to do, what was tried and what was not tested, with every case named', () => {
    const review = JSON.parse(readFileSync(join(fixtures, 'reviews-v0.9', 'testing.json'), 'utf8'))
    const report = renderReview(review)
    for (const item of review.testing.cases) expect(report, item.title).toContain(item.title)
    const order = ['## Failed', '## Needs you', '## What was tried', '## Not tested', '## What it should do']
    expect(order.map((heading) => report.indexOf(heading))).toEqual([...order.map((heading) => report.indexOf(heading))].sort((a, b) => a - b))
    expect(order.every((heading) => report.includes(heading))).toBe(true)
    expect(report).not.toContain('| Risk | Case |')
    expect(report).toContain('[Manual testing checklist](checklist.md)')
    expect(report).toContain('Not tested\n- **[M] Retry is logged**: no reason was recorded')
  })

  it('still reads every older record', () => {
    for (const file of ['review.json', 'review-v0.2-disputed.json']) {
      expect(reviewProblems(JSON.parse(readFileSync(join(fixtures, file), 'utf8')))).toEqual([])
    }
    for (const file of readdirSync(join(fixtures, 'reviews-v0.7')).filter((name) => name.endsWith('.json'))) {
      const review = JSON.parse(readFileSync(join(fixtures, 'reviews-v0.7', file), 'utf8'))
      expect(reviewProblems(review)).toEqual([])
      expect(renderReview(review)).toBe(readFileSync(join(fixtures, 'reviews-v0.7', file.replace('.json', '.md')), 'utf8'))
    }
  })

  it('refuses findings, a purpose before v0.8, and probed cases without evidence', () => {
    const withFinding = draft()
    withFinding.findings = (JSON.parse(readFileSync(join(fixtures, 'reviews-v0.7', 'pr.json'), 'utf8')) as Review).findings
    expect(reviewProblems(withFinding).join('\n')).toMatch(/findings/)
    expect(reviewProblems({ ...draft(), specVersion: '0.7' }).length).toBeGreaterThan(0)
    expect(reviewProblems({ ...draft(), purpose: undefined }).join('\n')).toMatch(/purpose/)
    const noEvidence = draft()
    delete noEvidence.testing!.cases[0].evidence
    expect(reviewProblems(noEvidence).join('\n')).toMatch(/evidence/)
    const badCheck = draft()
    badCheck.testing!.cases[3].manualCheck = 'M9'
    expect(reviewProblems(badCheck)).toContain('C4: manualCheck M9 is not one of the manual checks')
  })

  it('never reads as a clean code review', () => {
    for (const review of [draft(), final()]) {
      const markdown = renderTestingReview(review)
      const closeout = closeoutLines(review, '/tmp/report.md')
      for (const text of [markdown, closeout]) {
        expect(text).toContain(NOT_A_CODE_REVIEW)
        expect(text).not.toMatch(/nothing blocks|no asks|blockers? ·/)
      }
    }
    const closeout = closeoutLines(draft(), '/tmp/report.md')
    expect(closeout.split('\n')[0]).toBe(`${TESTING_NAME} of PR #7: 6 cases · 1 failed · 1 worked · 1 couldn't tell · 2 left for a person · 1 not tested`)
    expect(closeout).toContain("- Failed [H]: Two timeouts report failure")
    expect(closeout).toContain("- Couldn't tell [H]: Another tenant cannot read the task")
    expect(closeout).toContain('- Manual check pending [H]: M1 Offline retry')
    // A failed check that covers a case is listed once, as the case.
    const closed = closeoutLines(final(), '/tmp/report.md')
    expect(closed).toContain('- Failed [H]: Offline save retries on reconnect')
    expect(closed).not.toContain('Manual check failed')
    const unlinked = final()
    delete unlinked.testing!.cases[4].manualCheck
    unlinked.manualChecks![1].result = { status: 'fail', notes: 'Says Done.' }
    expect(closeoutLines(unlinked, '/tmp/report.md')).toContain('- Manual check failed [L]: M2 Saved banner wording')
  })

  it('catches a report that drifted from its review', () => {
    const review = draft()
    const report = renderTestingReview(review)
    expect(testingReportProblems(report.replace('1 failed', '0 failed'), review)).toContain('the outcome line does not agree with the cases')
    expect(testingReportProblems(report.replace(NOT_A_CODE_REVIEW, ''), review)).toContain('missing the line saying this is not a code review')
  })

  it('publishes a separate neutral check that names the outcome, not a verdict', async () => {
    const { testingCheckOf } = await import('../../../scripts/review/testing-report')
    const check = testingCheckOf(draft())
    expect(check).toMatchObject({ name: `ReviewKit ${TESTING_NAME}`, conclusion: 'neutral', head_sha: 'a'.repeat(40) })
    expect(check.name).not.toBe(checkOf(JSON.parse(readFileSync(join(fixtures, 'reviews-v0.7', 'pr.json'), 'utf8'))).name)
    expect(check.output.title).toBe("6 cases · 1 failed · 1 worked · 1 couldn't tell · 2 left for a person · 1 not tested")
    expect(check.output.summary).toContain(NOT_A_CODE_REVIEW)
    expect(check.output.summary).toContain('M1: Offline retry')
    // The SARIF builder itself would return an empty run: the CLI refuses it (below).
    expect(sarifOf(draft()).runs[0].results).toEqual([])
  })
})

// The CLI, run from the committed bundle as the cli-*.test.ts files do: rebuild with `pnpm build` first.
describe('the CLI', () => {
  const bundle = join(root, 'dist', 'reviewkit.mjs')
  let repo: string
  let env: NodeJS.ProcessEnv
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'reviewkit-testing-cli-'))
    execFileSync('git', ['init', '--quiet', repo])
    mkdirSync(join(repo, 'tmp'))
    env = { ...process.env, TMPDIR: join(repo, 'tmp'), REVIEWKIT_STATE_DB: join(repo, 'state.db'), REVIEWKIT_CONFIG_DIR: join(repo, 'config'),
      CLAUDE_CONFIG_DIR: join(repo, 'claude'), CODEX_HOME: join(repo, 'codex') }
  })
  afterEach(() => rmSync(repo, { recursive: true, force: true }))
  const invoke = (args: string[], input?: string) =>
    spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, ...args], { encoding: 'utf8', cwd: repo, env, input })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim()
  const commit = (line: number) => {
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'task.ts'), '\n'.repeat(line - 1) + '  return  save(task)\n')
    git('add', 'src')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Save task')
    return git('rev-parse', 'HEAD')
  }
  const mockPr = () => {
    git('branch', 'base')
    git('remote', 'add', 'origin', '.')
    mkdirSync(join(repo, 'tools'))
    writeFileSync(join(repo, 'tools', 'gh'), '#!/bin/sh\ntouch gh-called\ncat pr.json\n', { mode: 0o755 })
    env.PATH = `${join(repo, 'tools')}:${env.PATH}`
    return (head: string) => {
      git('update-ref', 'refs/pull/7/head', head)
      writeFileSync(join(repo, 'pr.json'), JSON.stringify({
        number: 7, url: 'https://github.com/example/tasks/pull/7', title: 'Save task', body: 'Save the task.',
        baseRefName: 'base', headRefName: 'task', headRefOid: head, author: { login: 'test' }, closingIssuesReferences: [],
      }))
    }
  }
  const runsApp = () => {
    mkdirSync(join(repo, '.reviewkit'), { recursive: true })
    writeFileSync(join(repo, '.reviewkit', 'project.md'), '# Project\n\n## Running the app\nRun pnpm start on a free port.\n')
  }
  const state = <T>(read: (db: Db, repoId: number) => T): T => {
    const db = openDb(env.REVIEWKIT_STATE_DB!)
    try { return read(db, ensureRepo(db, repoKey(repo))) } finally { db.close() }
  }
  const finishRun = (id: string) => state((db, repoId) => {
    db.prepare("UPDATE runs SET state = 'finished', finished_at = ? WHERE key = ?").run(new Date().toISOString(), getRun(db, repoId, id)!.key)
  })
  const flag = `--${TESTING_FLAG}`

  it('refuses without a "Running the app" section before looking up or fetching anything', () => {
    commit(12)
    const setPr = mockPr()
    setPr(commit(14))
    const result = invoke(['run', 'start', '7', flag])
    expect(result.status).toBe(1)
    expect(result.stderr).toBe(`${NEEDS_RUNNING_THE_APP}\n`)
    expect(existsSync(join(repo, 'gh-called'))).toBe(false)
    expect(existsSync(join(repo, '.review'))).toBe(false)
  })

  it('refuses without the section before inferring a target, so nothing is looked up or announced', () => {
    commit(12)
    mockPr()
    writeFileSync(join(repo, 'src', 'task.ts'), 'dirty\n')
    const result = invoke(['run', 'start', flag])
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe(`${NEEDS_RUNNING_THE_APP}\n`)
    expect(existsSync(join(repo, 'gh-called'))).toBe(false)
  })

  it('refuses Lite, Deep, --since-last and uncommitted work without an intent', () => {
    runsApp()
    for (const args of [['7', flag, '--lite'], ['7', flag, '--deep'], ['7', flag, '--since-last'], ['--uncommitted', flag]]) {
      const result = invoke(['run', 'start', ...args])
      expect(result.status, args.join(' ')).toBe(2)
    }
  })

  it('starts a full Standard run that skips explain, audit and nearby, even after a finished code review', () => {
    commit(12)
    const setPr = mockPr()
    const head = commit(14)
    setPr(head)
    runsApp()
    expect(invoke(['settings', 'set', '--json'], '{"stages":{"execute":false}}').status).toBe(0)
    expect(invoke(['run', 'start', '7']).status).toBe(0)
    finishRun('7-1')
    const started = invoke(['run', 'start', '7', flag])
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain(`${TESTING_NAME}: plan, execute and hand-off only`)
    expect(started.stdout).toContain('execute runs although your settings turn it off')
    expect(started.stdout).not.toContain('Incremental')
    state((db, repoId) => {
      const run = getRun(db, repoId, '7-2')!
      expect(run).toMatchObject({ level: 'standard', incremental: false, previous: null })
      expect(run.config).toMatchObject({ purpose: 'testing' })
      expect(run.config?.escalates).toBeUndefined()
      const stages = Object.fromEntries(stagesOf(db, run.key).map((row) => [row.stage, row.state]))
      expect(stages).toMatchObject({ plan: 'pending', explain: 'skipped', audit: 'skipped', nearby: 'skipped', execute: 'pending', handoff: 'pending' })
    })
    const status = JSON.parse(invoke(['status', '7', '--json']).stdout)
    expect(status.runs.find((row: { run: string }) => row.run === '7-2')).toMatchObject({ purpose: 'testing' })
    expect(status.runs.find((row: { run: string }) => row.run === '7-1')).not.toHaveProperty('purpose')
  })

  it('never joins an active run of the other kind at the same head', () => {
    commit(12)
    const setPr = mockPr()
    setPr(commit(14))
    runsApp()
    expect(invoke(['run', 'start', '7', '--standard']).status).toBe(0)
    const joined = invoke(['run', 'start', '7', flag, '--join'])
    expect(joined.status).toBe(1)
    expect(joined.stderr).toMatch(new RegExp(`^reviewkit run refused: run 7-1 is a code review of this head of PR #7 .*cancel that specific run, before starting a ${TESTING_NAME} run\\.\\n$`))
    expect(invoke(['run', 'cancel', '7-1']).status).toBe(0)
    expect(invoke(['run', 'start', '7', flag]).status).toBe(0)
    const code = invoke(['run', 'start', '7', '--join'])
    expect(code.status).toBe(1)
    expect(code.stderr).toContain(`run 7-2 is a ${TESTING_NAME} run of this head`)
  })

  it('lets a later code review escalate from Lite past a finished testing run (liteRunsToEscalate)', () => {
    commit(12)
    const setPr = mockPr()
    const head = commit(14)
    setPr(head)
    runsApp()
    expect(invoke(['run', 'start', '7']).status).toBe(0)
    finishRun('7-1')
    expect(invoke(['run', 'start', '7', flag]).status).toBe(0)
    finishRun('7-2')
    expect(invoke(['run', 'start', '7', '--standard']).status).toBe(0)
    state((db, repoId) => expect(getRun(db, repoId, '7-3')!.config?.escalates).toMatchObject({ run: '7-1' }))
  })

  it('renders, checks and delivers a testing review, and refuses code findings and code-finding adapters', () => {
    const run = state((db, repoId) => {
      const result = startRun(db, { repo: repoId, pr: 7, root: repo, base: 'b'.repeat(40), mergeBase: 'b'.repeat(40), head: 'a'.repeat(40), level: 'standard', incremental: false, previous: null,
        skip: testingSkips({ execute: { run: true }, handoff: { run: true } }).skip, config: testingConfig })
      if (!('started' in result)) throw new Error('expected a new run')
      return result.started
    })
    const ws = join(repo, run.workspace)
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'intent.md'), '# PR #7: Save tasks\nhttps://github.com/example/tasks/pull/7 — by @test\n')
    const fixture = draft()
    writeFileSync(join(ws, 'report-prose.json'), JSON.stringify({
      summary: fixture.summary!.map((line) => `- ${line}`).join('\n'), cases: fixture.testing!.cases, manualChecks: fixture.manualChecks,
      header: '**Hand-off:** pending, 2 checks for the reviewer',
    }))
    const prose = JSON.parse(readFileSync(join(ws, 'report-prose.json'), 'utf8'))
    writeFileSync(join(ws, 'report-prose.json'), JSON.stringify({ ...prose, notes: 'See plan.md for the cases.' }))
    expect(invoke(['report', run.id]).stderr).toMatch(/report-prose.json: notes names plan.md/)
    writeFileSync(join(ws, 'report-prose.json'), JSON.stringify(prose))
    const rendered = invoke(['report', run.id])
    expect(rendered.status, rendered.stderr).toBe(0)
    const review = JSON.parse(readFileSync(join(ws, 'review.json'), 'utf8'))
    expect(review).toMatchObject({ specVersion: '0.9', purpose: 'testing', findings: [], level: 'standard' })
    expect(review.coverage.skipped.map((row: { stage: string }) => row.stage)).toEqual(['explain', 'audit', 'nearby'])
    expect(readFileSync(join(ws, 'report.md'), 'utf8')).toBe(renderReview(review))
    expect(existsSync(join(ws, 'checklist.md'))).toBe(true)
    expect(invoke(['check', 'review', run.id]).stdout).toBe('review.json ok\n')
    const checked = invoke(['check', 'report', run.id])
    expect(checked.status, checked.stderr).toBe(0)
    expect(invoke(['report', run.id, '--verification-input', '--host', 'claude']).stdout).toBe('{"model":null,"candidates":[]}\n')
    expect(invoke(['closeout', run.id]).stdout).toContain(NOT_A_CODE_REVIEW)
    expect(invoke(['render', join(ws, 'review.json')]).stdout).toBe(renderReview(review))
    for (const format of ['--sarif', '--inline-review']) {
      const refused = invoke(['export', run.id, format])
      expect(refused.status).toBe(1)
      expect(refused.stdout).toBe('')
      expect(refused.stderr).toBe(`reviewkit export: ${format} carries code findings; a ${TESTING_NAME} review has none. Use render, closeout or --github-check.\n`)
    }
    const check = JSON.parse(invoke(['export', join(ws, 'review.json'), '--github-check']).stdout)
    expect(check).toMatchObject({ name: `ReviewKit ${TESTING_NAME}`, conclusion: 'neutral' })
    const finding = invoke(['finding', 'add', run.id, '--json'], JSON.stringify({ category: 'Should fix', risk: 'M', path: 'src/task.ts', startLine: 1, endLine: 1, quote: 'save', rule: 'r', evidence: 'e' }))
    expect(finding.status).toBe(1)
    expect(finding.stderr).toContain(`is a ${TESTING_NAME} run`)
  })
})
