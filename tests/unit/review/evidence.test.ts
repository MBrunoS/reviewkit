import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addEvidence, listEvidence, parseEvidence, recordUnchecked, repoGit, resolveUnchecked, uncheckedOf, type EvidenceInput } from '../../../scripts/review/evidence'
import { classifyPath } from '../../../scripts/review/paths'
import type { Stage } from '../../../scripts/review/runs'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import type { Run } from '../../../scripts/review/run-records'
import { Refused, stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'

let dir: string
let db: Db
let repo: number
const isTest = (path: string) => classifyPath(path) === 'test'

const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
function commit(files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  git('add', '-A')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'c')
  return git('rev-parse', 'HEAD')
}

let base: string
let head: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-evidence-'))
  git('init', '-q')
  base = commit({ 'src/task.ts': 'export function save(task) {\n  return db.insert(task)\n}\n', 'src/other.ts': 'export const other = 1\n' })
  head = commit({ 'src/task.ts': 'export function save(task) {\n  return db.upsert(task)\n}\n', 'tests/task.test.ts': 'it("saves", () => {})\n' })
  db = openDb(join(dir, 'state.db'))
  repo = ensureRepo(db, 'example.com/o/r')
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const start = (over: Partial<StartRun> = {}): Run => {
  const result = startRun(db, { repo, pr: 42, root: dir, base, mergeBase: base, head, level: 'standard', incremental: false, previous: null, skip: {}, ...over })
  if (!('started' in result)) throw new Error('expected a new run')
  return result.started
}
const begin = (run: Run, ...stages: Stage[]) => stages.forEach((stage) => stageStep(db, run.key, 'begin', stage))
const toAudit = (run: Run) => {
  begin(run, 'plan')
  stageStep(db, run.key, 'done', 'plan')
  begin(run, 'audit')
}
const add = (run: Run, input: Record<string, unknown>) => addEvidence(db, repo, run.id, parseEvidence(input) as EvidenceInput, repoGit(dir), isTest)
const resolve = (run: Run, target: string, stage: Stage, by: string, environment = 'node 22, sqlite') =>
  resolveUnchecked(db, repo, run.id, target, stage, by, repoGit(dir), environment)
const source = { kind: 'source', path: 'src/task.ts', startLine: 2, endLine: 2 }
const command = () => ({ kind: 'command', command: 'pnpm vitest run tests/task.test.ts', exitCode: 1, output: 'FAIL saves', environment: 'node 22, sqlite', cwd: dir, inputs: ['src/task.ts', 'tests/task.test.ts'] })

describe('the evidence ledger', () => {
  it('reads the excerpt itself at the recorded revision and returns the same item on retry', () => {
    const run = start()
    begin(run, 'explain')
    const item = add(run, { ...source, stage: 'explain', supports: 'save now upserts' })
    expect(item).toMatchObject({ evidenceId: 'E1', run: run.id, stage: 'explain', test: false })
    expect(item.record).toMatchObject({ kind: 'source', rev: head, excerpt: '  return db.upsert(task)', supports: 'save now upserts' })
    expect(add(run, { ...source, stage: 'explain', supports: 'save now upserts' })).toEqual(item)
    expect(add(run, { ...source, stage: 'explain', at: 'base' }).record).toMatchObject({ rev: base, excerpt: '  return db.insert(task)' })
  })

  it('refuses evidence from a stage that is not running, and ranges the file does not have', () => {
    const run = start()
    expect(() => add(run, { ...source, stage: 'plan' })).toThrow(Refused)
    begin(run, 'plan')
    expect(() => add(run, { ...source, stage: 'plan', endLine: 9 })).toThrow(/has 3 lines/)
    expect(() => add(run, { ...source, stage: 'plan', path: 'src/missing.ts' })).toThrow(/does not exist/)
  })

  it('keeps tests and execution results away from the blind stages, both ways', () => {
    const run = start()
    begin(run, 'plan', 'explain')
    expect(() => add(run, { ...source, stage: 'plan', path: 'tests/task.test.ts', startLine: 1, endLine: 1 })).toThrow(/may not record test files/)
    expect(() => add(run, { ...command(), stage: 'explain' })).toThrow(/does not run commands/)
    add(run, { ...source, stage: 'plan' })
    stageStep(db, run.key, 'done', 'plan')
    begin(run, 'audit')
    add(run, { ...source, stage: 'audit', path: 'tests/task.test.ts', startLine: 1, endLine: 1 })
    add(run, { ...command(), stage: 'audit' })
    add(run, { kind: 'unchecked', stage: 'audit', what: 'retry after a lost response', reason: 'limit' })
    // Audit sees everything, plan only what a blind stage wrote.
    expect(listEvidence(db, repo, run, 'audit', repoGit(dir)).items.map((item) => item.evidenceId)).toEqual(['E1', 'E2', 'E3', 'E4'])
    const blind = listEvidence(db, repo, run, 'explain', repoGit(dir))
    expect(blind.items.map((item) => item.evidenceId)).toEqual(['E1'])
    expect(blind.withheld).toBe(3)
  })

  it('reuses an execution result only in its own run, with unchanged inputs, in a confirmed environment', () => {
    const run = start()
    begin(run, 'plan')
    stageStep(db, run.key, 'done', 'plan')
    begin(run, 'audit')
    add(run, { ...command(), stage: 'audit' })
    const status = (environment?: string) => listEvidence(db, repo, run, 'report', repoGit(dir), environment).items[0]
    expect(status()).toMatchObject({ status: 'unconfirmed' })
    expect(status('node 22, sqlite')).toMatchObject({ status: 'valid' })
    expect(status('node 24, postgres')).toMatchObject({ status: 'stale', reason: expect.stringMatching(/different environment/) })
  })

  it('checks a result against the files where it ran, not the head', () => {
    // A revert check runs in a worktree whose source differs from the head.
    const tree = join(dir, 'revert-tree')
    git('worktree', 'add', '-q', '--detach', tree, base)
    const run = start()
    begin(run, 'plan')
    stageStep(db, run.key, 'done', 'plan')
    begin(run, 'audit')
    const reverted = add(run, { ...command(), stage: 'audit', cwd: tree, inputs: ['src/task.ts'] })
    add(run, { ...command(), stage: 'audit', command: 'curl /tasks', cwd: undefined })
    const local = add(run, { ...command(), stage: 'audit', command: 'pnpm vitest run -t local' })
    const status = (id: string) => listEvidence(db, repo, run, 'report', repoGit(dir), 'node 22, sqlite').items.find((item) => item.evidenceId === id)!
    expect(status(reverted.evidenceId)).toMatchObject({ status: 'valid' })
    expect(status('E2')).toMatchObject({ status: 'unconfirmed', reason: expect.stringMatching(/no execution directory/) })
    expect(status(local.evidenceId)).toMatchObject({ status: 'valid' })

    // The head never changes during a run, but the checkouts the commands ran in can.
    writeFileSync(join(dir, 'src/task.ts'), 'edited locally\n')
    expect(status(local.evidenceId)).toMatchObject({ status: 'stale', reason: expect.stringMatching(/inputs changed in .*: src\/task\.ts/) })
    expect(status(reverted.evidenceId).status).toBe('valid')
    git('worktree', 'remove', '--force', tree)
    expect(status(reverted.evidenceId)).toMatchObject({ status: 'unconfirmed', reason: expect.stringMatching(/is gone/) })
    expect(() => add(run, { ...command(), stage: 'audit', cwd: tree })).toThrow(/does not exist/)
  })

  it('resolves unchecked work only with newer evidence the resolving stage may see', () => {
    const run = start()
    begin(run, 'plan')
    const early = add(run, { ...source, stage: 'plan' })
    stageStep(db, run.key, 'done', 'plan')
    begin(run, 'audit')
    const gap = add(run, { kind: 'unchecked', stage: 'audit', what: 'the rollback check', reason: 'blocked', required: true })
    const testExcerpt = add(run, { ...source, stage: 'audit', path: 'tests/task.test.ts', startLine: 1, endLine: 1 })
    stageStep(db, run.key, 'fail', 'audit')
    expect(uncheckedOf(db, run.key)).toEqual([{ stage: 'audit', what: 'the rollback check', reason: 'blocked', required: true }])
    expect(() => resolve(run, gap.evidenceId, 'audit', testExcerpt.evidenceId)).toThrow(/not running/)

    // The retry does the work.
    begin(run, 'audit')
    expect(() => resolve(run, gap.evidenceId, 'audit', early.evidenceId)).toThrow(/recorded before/)
    expect(() => resolve(run, gap.evidenceId, 'audit', gap.evidenceId)).toThrow(/not source or command/)
    const proof = add(run, { ...command(), stage: 'audit' })
    const resolved = resolve(run, gap.evidenceId, 'audit', proof.evidenceId)
    expect(resolved.record).toMatchObject({ kind: 'unchecked', resolved: { stage: 'audit', by: proof.evidenceId } })
    expect(uncheckedOf(db, run.key)).toEqual([])
    expect(listEvidence(db, repo, run, 'report', repoGit(dir)).items.find((item) => item.evidenceId === gap.evidenceId))
      .toMatchObject({ status: 'resolved' })
    expect(() => resolve(run, gap.evidenceId, 'audit', proof.evidenceId)).toThrow(/already resolved/)
  })

  it('never closes required work with stale or unconfirmed evidence', () => {
    const run = start()
    toAudit(run)
    const gap = add(run, { kind: 'unchecked', stage: 'audit', what: 'the rollback check', reason: 'blocked', required: true })
    const noDirectory = add(run, { ...command(), stage: 'audit', cwd: undefined })
    expect(() => resolve(run, gap.evidenceId, 'audit', noDirectory.evidenceId)).toThrow(/is unconfirmed .*no execution directory.*only valid evidence/)

    const proof = add(run, { ...command(), stage: 'audit' })
    expect(() => resolveUnchecked(db, repo, run.id, gap.evidenceId, 'audit', proof.evidenceId, repoGit(dir))).toThrow(/is unconfirmed .*confirm the environment/)
    expect(() => resolve(run, gap.evidenceId, 'audit', proof.evidenceId, 'node 20')).toThrow(/is stale .*different environment/)
    writeFileSync(join(dir, 'src/task.ts'), 'edited after the run\n')
    expect(() => resolve(run, gap.evidenceId, 'audit', proof.evidenceId)).toThrow(/is stale .*inputs changed in .*src\/task\.ts/)
    expect(uncheckedOf(db, run.key)).toHaveLength(1)

    git('checkout', '--', 'src/task.ts')
    expect(resolve(run, gap.evidenceId, 'audit', proof.evidenceId).record).toMatchObject({ resolved: { by: proof.evidenceId } })
  })

  it('lets a retry that repeats the same result close the gap recorded since', () => {
    const run = start()
    toAudit(run)
    const first = add(run, { ...command(), stage: 'audit' })
    // Recording it again in the same breath returns the same item.
    expect(add(run, { ...command(), stage: 'audit' }).evidenceId).toBe(first.evidenceId)
    const gap = add(run, { kind: 'unchecked', stage: 'audit', what: 'the rollback check', reason: 'blocked', required: true })
    stageStep(db, run.key, 'fail', 'audit')
    begin(run, 'audit')
    // The retry observes the identical result after the gap: a new item, which can resolve it.
    const again = add(run, { ...command(), stage: 'audit' })
    expect(again.evidenceId).not.toBe(first.evidenceId)
    expect(add(run, { ...command(), stage: 'audit' }).evidenceId).toBe(again.evidenceId)
    expect(resolve(run, gap.evidenceId, 'audit', again.evidenceId).record).toMatchObject({ resolved: { by: again.evidenceId } })
    expect(uncheckedOf(db, run.key)).toEqual([])
  })

  it('records a revert-check pass from the report it captured before the worktree was removed', () => {
    const blob = (rev: string, path: string) => git('rev-parse', `${rev}:${path}`)
    const ranAt = new Date(Date.now() - 60_000).toISOString()
    const report = (over: Record<string, unknown> = {}, at = ranAt) => ({
      base, head, applicable: true, revertedSource: ['src/task.ts'],
      passes: [
        { pass: 'head', ranAt: at, command: 'reviewkit revert-check: vitest at the PR head', exitCode: 0, output: '1 passed, 0 failed, 0 skipped',
          inputs: { 'src/task.ts': blob(head, 'src/task.ts'), 'tests/task.test.ts': blob(head, 'tests/task.test.ts') } },
        { pass: 'reverted', ranAt: at, command: 'reviewkit revert-check: vitest with source reverted', exitCode: 1, output: '0 passed, 1 failed\ndetects-change: tests/task.test.ts › saves',
          inputs: { 'src/task.ts': blob(base, 'src/task.ts'), 'tests/task.test.ts': blob(head, 'tests/task.test.ts') } },
      ],
      ...over,
    })
    const run = start()
    begin(run, 'explain')
    const addPass = (stage: Stage, pass: string, read: () => unknown) =>
      addEvidence(db, repo, run.id, parseEvidence({ kind: 'revert-check', stage, pass, environment: 'node 22, sqlite' }) as EvidenceInput, repoGit(dir), isTest, read)
    expect(() => addPass('explain', 'reverted', () => report())).toThrow(/before the PR's tests are read/)
    stageStep(db, run.key, 'done', 'explain')
    toAudit(run)
    expect(() => addPass('audit', 'reverted', () => undefined)).toThrow(/no revert-check result/)
    expect(() => addPass('audit', 'reverted', () => report({ head: base }))).toThrow(/other revisions/)
    expect(() => addPass('audit', 'reverted', () => report({ passes: [] }))).toThrow(/no reverted pass with captured inputs/)
    expect(() => addPass('audit', 'reverted', () => report({}, 'not a time'))).toThrow(/no reverted pass with captured inputs/)

    const reverted = addPass('audit', 'reverted', () => report())
    expect(reverted.record).toMatchObject({ kind: 'command', exitCode: 1, cwd: null, pinned: { pass: 'reverted', base, reverted: ['src/task.ts'] } })
    const atHead = addPass('audit', 'head', () => report())
    // A pass whose captured files weren't the pinned ones: the worktree was dirty.
    const dirty = report()
    ;(dirty.passes as { inputs: Record<string, string> }[])[0].inputs['src/task.ts'] = blob(base, 'src/other.ts')
    const wrong = addPass('audit', 'head', () => dirty)

    const status = (id: string) => listEvidence(db, repo, run, 'report', repoGit(dir), 'node 22, sqlite').items.find((item) => item.evidenceId === id)!
    expect(status(reverted.evidenceId).status).toBe('valid')
    expect(status(atHead.evidenceId).status).toBe('valid')
    expect(status(wrong.evidenceId)).toMatchObject({ status: 'stale', reason: expect.stringMatching(/head pass ran on files that differ .*: src\/task\.ts/) })
    // Local edits don't touch a pinned pass, and an unconfirmed environment still isn't proof.
    writeFileSync(join(dir, 'src/task.ts'), 'edited locally\n')
    expect(status(reverted.evidenceId).status).toBe('valid')
    expect(listEvidence(db, repo, run, 'report', repoGit(dir)).items.find((item) => item.evidenceId === reverted.evidenceId)?.status).toBe('unconfirmed')
    git('checkout', '--', 'src/task.ts')

    // A required rerun: re-adding the cached report is not one, however late it is recorded.
    const gap = add(run, { kind: 'unchecked', stage: 'audit', what: 'rerun the revert check on a clean database', reason: 'blocked', required: true })
    expect(addPass('audit', 'reverted', () => report()).evidenceId).toBe(reverted.evidenceId)
    expect(() => resolve(run, gap.evidenceId, 'audit', reverted.evidenceId)).toThrow(/recorded before/)
    const cached = addPass('audit', 'reverted', () => report({ revertedSource: ['src/task.ts', 'src/other.ts'] }))
    expect(cached.evidenceId).not.toBe(reverted.evidenceId)
    expect(() => resolve(run, gap.evidenceId, 'audit', cached.evidenceId)).toThrow(/ran before .* run the revert check again/)
    expect(uncheckedOf(db, run.key)).toHaveLength(1)
    // A pass that actually ran after the gap closes it.
    const rerun = addPass('audit', 'reverted', () => report({}, new Date(Date.now() + 1000).toISOString()))
    expect(resolve(run, gap.evidenceId, 'audit', rerun.evidenceId).record).toMatchObject({ resolved: { by: rerun.evidenceId } })
    expect(uncheckedOf(db, run.key)).toEqual([])
  })

  it('keeps a blind stage from resolving work with test or execution evidence', () => {
    const run = start()
    begin(run, 'explain')
    const gap = add(run, { kind: 'unchecked', stage: 'explain', what: 'the caller in jobs/', reason: 'limit' })
    stageStep(db, run.key, 'done', 'explain')
    begin(run, 'plan')
    const ownProof = add(run, { kind: 'source', stage: 'plan', path: 'src/other.ts', startLine: 1, endLine: 1 })
    stageStep(db, run.key, 'done', 'plan')
    begin(run, 'audit')
    const testProof = add(run, { ...source, stage: 'audit', path: 'tests/task.test.ts', startLine: 1, endLine: 1 })
    stageStep(db, run.key, 'done', 'audit')
    // A blind stage can't be running now, so check the rule as it would apply.
    db.prepare("UPDATE stages SET state = 'running' WHERE run = ? AND stage = 'explain'").run(run.key)
    expect(() => resolve(run, gap.evidenceId, 'explain', testProof.evidenceId)).toThrow(/before the PR's tests are read/)
    expect(resolve(run, gap.evidenceId, 'explain', ownProof.evidenceId).record).toMatchObject({ resolved: { by: ownProof.evidenceId } })
  })

  it('records unchecked work on the CLI’s behalf once', () => {
    const run = start()
    recordUnchecked(db, run.key, 'nearby', 'nearby leads were not investigated', 'budget')
    recordUnchecked(db, run.key, 'nearby', 'nearby leads were not investigated', 'budget')
    expect(uncheckedOf(db, run.key)).toEqual([{ stage: 'nearby', what: 'nearby leads were not investigated', reason: 'budget', required: false }])
  })

  it("revalidates a baseline's evidence by content: unchanged files stay valid, changed ones and executions go stale", () => {
    const first = start()
    begin(first, 'plan', 'explain')
    add(first, { ...source, stage: 'plan' })
    add(first, { kind: 'source', stage: 'explain', path: 'src/other.ts', startLine: 1, endLine: 1 })
    stageStep(db, first.key, 'done', 'plan')
    begin(first, 'audit')
    add(first, { ...command(), stage: 'audit' })
    add(first, { kind: 'unchecked', stage: 'audit', what: 'concurrent saves', reason: 'budget' })

    const next = commit({ 'src/task.ts': 'export function save(task) {\n  return db.upsert(task, { retry: true })\n}\n' })
    const second = start({ base: head, head: next, incremental: true, previous: first.id })
    const items = listEvidence(db, repo, second, 'audit', repoGit(dir)).items
    expect(items.map((item) => [item.evidenceId, item.run, item.status])).toEqual([
      ['E1', first.id, 'stale'], ['E2', first.id, 'valid'], ['E3', first.id, 'stale'],
    ])
    expect(items[2].reason).toMatch(/not reused across runs/)
    // A baseline's unchecked items describe another revision; they are not this run's gaps.
    expect(uncheckedOf(db, second.key)).toEqual([])
    expect(listEvidence(db, repo, second, 'plan', repoGit(dir)).items.map((item) => item.evidenceId)).toEqual(['E1', 'E2'])
  })

  it('validates input shapes before touching the database', () => {
    expect(() => parseEvidence({ ...source })).toThrow(/stage/)
    expect(() => parseEvidence({ ...source, stage: 'plan', startLine: 3, endLine: 2 })).toThrow(/line range/)
    expect(() => parseEvidence({ ...source, stage: 'plan', startLine: 1, endLine: 200 })).toThrow(/at most 80 lines/)
    expect(() => parseEvidence({ ...source, stage: 'plan', path: '../x' })).toThrow(/repository-relative/)
    expect(() => parseEvidence({ ...source, stage: 'plan', at: 'tip' })).toThrow(/head, base or mergeBase/)
    expect(() => parseEvidence({ ...command(), stage: 'audit', environment: '' })).toThrow(/environment/)
    expect(() => parseEvidence({ ...command(), stage: 'audit', cwd: 'relative/dir' })).toThrow(/absolute directory/)
    expect(() => parseEvidence({ ...command(), stage: 'audit', output: 'x'.repeat(5000) })).toThrow(/shorter excerpt/)
    expect(() => parseEvidence({ kind: 'unchecked', stage: 'audit', what: 'x', reason: 'tired' })).toThrow(/reason/)
    expect(() => parseEvidence({ ...source, stage: 'plan', excerpt: 'trust me' })).toThrow(/unknown source evidence field: excerpt/)
  })

  it('refuses unchecked work the report could not copy: a plan case ID or a file the trim deletes', () => {
    const unchecked = (what: string) => parseEvidence({ kind: 'unchecked', stage: 'plan', what, reason: 'limit' })
    // Codex Standard #6 (#91): plan wrote "for P01–P03", and the report stage had no way to change it.
    expect(() => unchecked('Trace retry handling for P01–P03')).toThrow(/plan case ID "P01"/)
    expect(() => unchecked('Cases in plan.md need the worker')).toThrow(/plan\.md, which the trim deletes/)
    expect(unchecked('Trace retry handling for the Checks API outage cases')).toMatchObject({ what: 'Trace retry handling for the Checks API outage cases' })
    // Codex Standard #5 and #7 (#91): audit made the tests it could not run headless required, so the draft read as incomplete.
    expect(() => parseEvidence({ kind: 'unchecked', stage: 'audit', what: 'Run the unit tests', reason: 'headless', required: true })).toThrow(/headless work is never required/)
    expect(parseEvidence({ kind: 'unchecked', stage: 'audit', what: 'Run the unit tests', reason: 'blocked', required: true })).toMatchObject({ required: true })
    // A code span is the report check's own exception.
    expect(unchecked('Read `P1` in the config')).toMatchObject({ kind: 'unchecked' })
  })
})
