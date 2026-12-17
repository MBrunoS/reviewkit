import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { useCliRepo, clone, bundle, repo, tmp, env, invoke, run, finding, addFinding, seed, write, step, taskCommit, sourceLink, summary, details, intent, git, commit, artifact } from './cli-harness'

useCliRepo()

describe('stage specs and live model settings, through the bundle', () => {
  it('returns both host contracts, reads model changes without reinstalling, and never mutates stages', () => {
    const r = seed({ level: 'deep' })
    write(r.id, 'meta.json', JSON.stringify({ run: r.id, head: r.head, base: r.base, diffBytes: 100_000 }))
    const spec = (host: string, stage = 'explain') => run('stage', 'spec', r.id, stage, '--host', host, '--json')
    for (const host of ['claude', 'codex']) {
      const result = spec(host)
      expect(result.status, result.stderr).toBe(0)
      const data = JSON.parse(result.stdout)
      expect(data.execution.mode).toBe('subagent')
      expect(data.skillPath).toBe(join(clone, 'skills/review-explain/SKILL.md'))
      expect(data.workspace).toBe(join(repo, r.workspace))
      expect(data.output.files).toEqual(['explain.md'])
      expect(data.inputs).not.toContain(join(repo, r.workspace, 'tests.diff'))
    }
    const before = run('next', r.id, '--json').stdout
    const changed = invoke(['settings', 'set', '--json'], JSON.stringify({ models: { codex: { explainDeep: 'test-model' } }, stages: { nearby: false } }))
    expect(changed.status, changed.stderr).toBe(0)
    expect(JSON.parse(spec('codex').stdout).execution.model).toBe('test-model')
    expect(run('next', r.id, '--json').stdout).toBe(before)
    expect(JSON.parse(changed.stdout).models.codex.nearby).toBe('gpt-6-luna')
    expect(spec('codex', 'audit').stderr).toMatch(/needs plan/)
    expect(spec('bogus').status).toBe(2)
    expect(run('stage', 'spec', r.id, 'explain', '--json').stderr).toContain('--host is required')
    expect(spec('codex', 'not-a-stage').status).toBe(2)
    step('stage', 'begin', r.id, 'explain')
    expect(spec('codex').stderr).toMatch(/already running/)
    expect(JSON.parse(run('next', r.id, '--json').stdout).running).toContain('explain')
    step('stage', 'fail', r.id, 'explain', '--reason', 'Interrupted coordinator session')
    expect(JSON.parse(run('next', r.id, '--json').stdout).ready).toContain('explain')
    expect(spec('codex').status).toBe(0)
  })

  it('refuses mismatched workspace metadata, and rejects malformed settings without overwriting', () => {
    const r = seed()
    write(r.id, 'meta.json', JSON.stringify({ run: r.id, head: 'wrong', base: r.base, diffBytes: 10 }))
    expect(run('stage', 'spec', r.id, 'explain', '--host', 'codex', '--json').stderr).toMatch(/does not match/)
    const good = invoke(['settings', 'set', '--json'], '{"subagents":false}')
    expect(good.status, good.stderr).toBe(0)
    const file = join(env.REVIEWKIT_CONFIG_DIR!, 'settings.json')
    const before = readFileSync(file, 'utf8')
    for (const patch of ['null', '{"subagents":"false"}', '{"models":{"codex":{"explain":""}}}', '{"stages":{"bogus":true}}', '{"models":[]}']) {
      expect(invoke(['settings', 'set', '--json'], patch).status).not.toBe(0)
      expect(readFileSync(file, 'utf8')).toBe(before)
    }
  })
})

it('uses valid legacy settings and routes empty nearby leads inline', () => {
  const r = seed({ level: 'deep', skip: { execute: 'disabled' } })
  write(r.id, 'meta.json', JSON.stringify({ run: r.id, head: r.head, base: r.base, diffBytes: 100_000 }))
  mkdirSync(env.REVIEWKIT_CONFIG_DIR!, { recursive: true })
  writeFileSync(join(env.REVIEWKIT_CONFIG_DIR!, 'settings.json'), '{"stages":{"revert":false,"revertCheck":false,"handoff":"old"}}')
  expect(JSON.parse(run('settings').stdout).revertCheck.run).toBe(false)
  for (const [stage, body] of [
    ['plan', '## Noticed nearby (not this PR)\n- None.'],
    ['explain', '## What the diff does\nSaves a task.\n## Nearby leads\n_none_'],
    ['audit', 'Audit complete'],
  ]) {
    step('stage', 'begin', r.id, stage)
    write(r.id, stage + '.md', body)
    step('stage', 'done', r.id, stage)
  }
  const nearby = () => JSON.parse(run('stage', 'spec', r.id, 'nearby', '--host', 'claude', '--json').stdout)
  expect(nearby().execution.mode).toBe('inline')
  expect(nearby().instructions.join(' ')).toContain('found no nearby leads')
  write(r.id, 'explain.md', '## What the diff does\nSaves a task.\n## Nearby leads\n- src/caller.ts:42: retry can duplicate a save')
  expect(nearby().execution.mode).toBe('subagent')
})

describe('evidence and budgets, through the bundle', () => {
  it('records evidence, withholds it from the planner, and carries unchecked work into the report', () => {
    const head = taskCommit(12)
    const r = seed({ base: head, head })
    intent(r.id)
    const evidence = (data: unknown) => invoke(['evidence', 'add', r.id, '--json'], JSON.stringify(data))
    const list = (stage: string) => JSON.parse(run('evidence', 'list', r.id, '--stage', stage, '--json').stdout)

    expect(evidence({ kind: 'source', stage: 'plan', path: finding.path, startLine: 12, endLine: 12 }).stderr).toContain('plan is pending, not running')
    step('stage', 'begin', r.id, 'plan')
    const added = evidence({ kind: 'source', stage: 'plan', path: finding.path, startLine: 12, endLine: 12, supports: 'save is unguarded' })
    expect(added.status, added.stderr).toBe(0)
    expect(JSON.parse(added.stdout).record.excerpt).toBe('  return  save(task)')
    expect(evidence({ kind: 'command', stage: 'plan', command: 'pnpm test', exitCode: 0, output: 'ok', environment: 'local' }).status).toBe(1)
    write(r.id, 'plan.md')
    step('stage', 'done', r.id, 'plan')
    step('stage', 'skip', r.id, 'explain', 'execute', 'nearby', 'handoff', '--reason', 'test')
    step('stage', 'begin', r.id, 'audit')
    expect(evidence({ kind: 'command', stage: 'audit', command: 'pnpm vitest run', exitCode: 1, output: 'FAIL', environment: 'node 22' }).status).toBe(0)
    expect(evidence({ kind: 'unchecked', stage: 'audit', what: 'retry after a lost response', reason: 'limit' }).status).toBe(0)
    expect(evidence({ kind: 'unchecked', stage: 'audit', what: 'the migration rollback', reason: 'blocked', required: true }).status).toBe(0)
    expect(list('audit').items.map((item: { evidenceId: string; status: string }) => `${item.evidenceId} ${item.status}`))
      .toEqual(['E1 valid', 'E2 unconfirmed', 'E3 open', 'E4 open'])
    expect(list('plan')).toMatchObject({ items: [{ evidenceId: 'E1' }], withheld: 3 })
    expect(run('evidence', 'list', r.id, '--stage', 'audit').stdout).toContain('E1 7-1 plan valid  src/task.ts:12-12 at head')


    // A batch is recorded in one call, in order, or not at all (#86).
    const refused = evidence([
      { kind: 'source', stage: 'audit', path: finding.path, startLine: 12, endLine: 12, supports: 'batched' },
      { kind: 'source', stage: 'audit', path: finding.path, startLine: 900, endLine: 900 },
    ])
    expect(refused.status).toBe(1)
    expect(refused.stderr).toMatch(/item 2 of 2: .*lines at the run's head/)
    expect(evidence([{ kind: 'source', stage: 'audit', path: finding.path, startLine: 12, endLine: 12 }, { kind: 'nope', stage: 'audit' }]).stderr)
      .toContain('item 2 of 2: kind must be')
    expect(list('audit').items).toHaveLength(4)
    const batch = evidence([
      { kind: 'source', stage: 'audit', path: finding.path, startLine: 12, endLine: 12, supports: 'batched' },
      { kind: 'source', stage: 'audit', path: finding.path, startLine: 11, endLine: 12, supports: 'batched too' },
    ])
    expect(batch.status, batch.stderr).toBe(0)
    expect(JSON.parse(batch.stdout).map((item: { evidenceId: string }) => item.evidenceId)).toEqual(['E5', 'E6'])
    expect(list('audit').items).toHaveLength(6)

    write(r.id, 'report-prose.json', JSON.stringify({ summary: summary(sourceLink(head, 12), 12) }))
    expect(run('report', r.id).status).toBe(0)
    const review = JSON.parse(artifact(r.id, 'review.json'))
    expect(review.specVersion).toBe('0.7')
    expect(review.level).toBeDefined()
    expect(review.coverage).toEqual({
      complete: false,
      unchecked: [
        { stage: 'audit', what: 'retry after a lost response', reason: 'limit', required: false },
        { stage: 'audit', what: 'the migration rollback', reason: 'blocked', required: true },
      ],
      skipped: ['explain', 'execute', 'nearby', 'handoff'].map((stage) => ({ stage, reason: 'test' })),
    })
    const report = artifact(r.id, 'report.md')
    expect(report).toContain('Incomplete: required work was not done (the migration rollback)')
    expect(report).toContain('Not checked:\n- retry after a lost response (stopped by a limit)\n- the migration rollback (blocked)')
    step('check', 'review', r.id)
    step('check', 'report', r.id)

    // A retry does the blocked check: newer evidence resolves it, and the review is complete again.
    expect(run('evidence', 'resolve', r.id, 'E4', '--stage', 'audit', '--by', 'E2').stderr).toContain('recorded before E4')
    const rollback = evidence({ kind: 'source', stage: 'audit', path: finding.path, startLine: 12, endLine: 12, supports: 'rollback checked' })
    const proof = JSON.parse(rollback.stdout).evidenceId
    const resolved = run('evidence', 'resolve', r.id, 'E4', '--stage', 'audit', '--by', proof)
    expect(resolved.status, resolved.stderr).toBe(0)
    expect(run('evidence', 'resolve', r.id, 'E4', '--stage', 'audit').status).toBe(2)
    step('report', r.id)
    expect(JSON.parse(artifact(r.id, 'review.json')).coverage).toEqual({
      complete: true, unchecked: [{ stage: 'audit', what: 'retry after a lost response', reason: 'limit', required: false }],
      skipped: ['explain', 'execute', 'nearby', 'handoff'].map((stage) => ({ stage, reason: 'test' })),
    })
    expect(artifact(r.id, 'report.md')).not.toContain('Incomplete:')
  })

  it("records a revert check that doesn't apply as not applicable, with no passes (#152)", () => {
    const base = taskCommit(12)
    writeFileSync(join(repo, 'src', 'only-source.ts'), 'export const value = 2\n')
    git('add', 'src')
    const head = commit('Change source only')
    const r = seed({ base, mergeBase: base, head })
    write(r.id, 'meta.json', JSON.stringify({ base, head }))
    const checked = run('revert-check', r.id)
    expect(checked.status, checked.stderr).toBe(0)
    expect(checked.stdout).toContain('revert check not applicable')
    const { timings } = JSON.parse(run('status', r.id, '--json').stdout).runs[0]
    expect(timings.revertCheck).toMatchObject([{ outcome: 'not applicable', steps: [], elapsedMs: expect.any(Number) }])
  })

  it('records both revert-check passes after the worktree is gone, checked against the revisions each pass pinned', () => {
    const save = (verb: string) => `export const save = () => '${verb}'\n`
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ devDependencies: { vitest: '*' } }))
    mkdirSync(join(repo, 'src'))
    writeFileSync(join(repo, 'src/task.ts'), save('insert'))
    // A symlink to a directory that the PR repoints: git stores its link text, not a file.
    for (const version of ['v1', 'v2']) {
      mkdirSync(join(repo, 'src', version))
      writeFileSync(join(repo, 'src', version, 'index.ts'), `export const version = '${version}'\n`)
    }
    symlinkSync('v1', join(repo, 'src/current'))
    git('add', 'package.json', 'src')
    const base = commit('base')
    rmSync(join(repo, 'src/current'))
    symlinkSync('v2', join(repo, 'src/current'))
    writeFileSync(join(repo, 'src/task.ts'), save('upsert'))
    mkdirSync(join(repo, 'tests'))
    writeFileSync(join(repo, 'tests/task.test.ts'), "it('saves with upsert', () => {})\n")
    git('add', 'src', 'tests')
    const head = commit('head')
    // Stand-ins for the package manager and vitest: the case passes only while src/task.ts upserts.
    mkdirSync(join(repo, 'tools'))
    writeFileSync(join(repo, 'tools', 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    writeFileSync(join(repo, 'tools', 'npx'), `#!${process.execPath}
const { readFileSync, writeFileSync } = require('node:fs')
const args = process.argv.slice(2)
const out = args.find((a) => a.startsWith('--outputFile=')).slice('--outputFile='.length)
const files = args.filter((a) => a.endsWith('.test.ts'))
const passed = readFileSync('src/task.ts', 'utf8').includes('upsert')
writeFileSync(out, JSON.stringify({ testResults: files.map((name) => ({ name, status: passed ? 'passed' : 'failed', assertionResults: [
  { fullName: 'saves with upsert', title: 'saves with upsert', status: passed ? 'passed' : 'failed', location: { line: 1 }, failureMessages: passed ? [] : ['expected upsert, got insert'] },
] })) }))
process.exit(passed ? 0 : 1)
`, { mode: 0o755 })
    env.PATH = `${join(repo, 'tools')}:${env.PATH}`
    const r = seed({ base, mergeBase: base, head })
    write(r.id, 'meta.json', JSON.stringify({ base, head }))

    const checked = run('revert-check', r.id)
    expect(checked.status, checked.stderr + checked.stdout).toBe(0)
    const report = JSON.parse(artifact(r.id, 'revert-check.json'))
    expect(report.summary['detects-change']).toBe(1)
    const blob = (rev: string, path: string) => git('rev-parse', `${rev}:${path}`)
    // Each pass's inputs were captured before it ran: the reverted pass saw base source and head tests.
    expect(report.passes).toMatchObject([
      { pass: 'head', exitCode: 0, inputs: { 'src/current': blob(head, 'src/current'), 'src/task.ts': blob(head, 'src/task.ts'), 'tests/task.test.ts': blob(head, 'tests/task.test.ts') } },
      { pass: 'reverted', exitCode: 1, inputs: { 'src/current': blob(base, 'src/current'), 'src/task.ts': blob(base, 'src/task.ts'), 'tests/task.test.ts': blob(head, 'tests/task.test.ts') } },
    ])
    expect(Date.parse(report.passes[0].ranAt)).toBeLessThanOrEqual(Date.parse(report.passes[1].ranAt))
    expect(report.passes[1].output).toContain('detects-change: tests/task.test.ts › saves with upsert')
    expect(readdirSync(tmp).filter((name) => name.startsWith('reviewkit-revert-'))).toEqual([])

    // Run again, it reuses the saved result for the pinned revisions: nothing installs or runs.
    writeFileSync(join(repo, 'tools', 'npm'), '#!/bin/sh\necho installed >&2\nexit 1\n', { mode: 0o755 })
    const again = run('revert-check', r.id)
    expect(again.status, again.stderr).toBe(0)
    expect(again.stdout).toContain('detects-change: 1')
    expect(again.stderr).not.toContain('installed')
    // Each check released its generation of the lock on exit.
    expect(readdirSync(join(repo, '.review', 'pr-7', 'runs', r.id.split('-')[1], 'revert-check.lock')).sort()).toEqual(['1', '1.released', '2', '2.released'])
    // --rerun runs it again, here into the failing install.
    expect(run('revert-check', r.id, '--rerun').stderr).toContain('installed')
    expect(run('revert-check', '--rerun').status).toBe(2)
    // Each check that ran recorded its time and its passes as it exited; the one that reused the saved result, nothing (#152).
    const { timings } = JSON.parse(run('status', r.id, '--json').stdout).runs[0]
    expect(timings.revertCheck.map(({ outcome, steps }: { outcome: string | null; steps: { name: string; outcome: string | null }[] }) =>
      [outcome, steps.map((s) => [s.name, s.outcome])])).toEqual([
      [null, [['install', null], ['head', null], ['reverted', null]]],
      ['failed', [['install', 'failed']]],
    ])

    step('stage', 'begin', r.id, 'plan')
    write(r.id, 'plan.md')
    step('stage', 'done', r.id, 'plan')
    step('stage', 'begin', r.id, 'audit')
    const record = (pass: string) => invoke(['evidence', 'add', r.id, '--json'], JSON.stringify({ kind: 'revert-check', stage: 'audit', pass, environment: 'node 22', supports: 'the test detects the change' }))
    const reverted = record('reverted')
    expect(reverted.status, reverted.stderr).toBe(0)
    expect(JSON.parse(reverted.stdout).record).toMatchObject({ kind: 'command', exitCode: 1, cwd: null, pinned: { pass: 'reverted', base } })
    expect(record('head').status).toBe(0)
    const statuses = () => JSON.parse(run('evidence', 'list', r.id, '--stage', 'report', '--environment', 'node 22', '--json').stdout).items
      .map((item: { evidenceId: string; status: string }) => `${item.evidenceId} ${item.status}`)
    expect(statuses()).toEqual(['E1 valid', 'E2 valid'])
    // The local checkout changing doesn't touch what the passes ran on.
    writeFileSync(join(repo, 'src/task.ts'), save('edited locally'))
    expect(statuses()).toEqual(['E1 valid', 'E2 valid'])
  })

  it('joins a revert check that is already running, then reuses the result it saved', async () => {
    const r = seed({ base: 'b'.repeat(40), head: 'c'.repeat(40) })
    write(r.id, 'meta.json', JSON.stringify({ base: r.base, head: r.head }))
    const ws = join(repo, '.review', 'pr-7', 'runs', r.id.split('-')[1])
    // A stand-in for the running check: it holds the lock, saves its result and exits.
    const holder = spawn(process.execPath, ['-e', `
      const { writeFileSync, rmSync } = require('node:fs')
      setTimeout(() => {
        writeFileSync(${JSON.stringify(join(ws, 'revert-check.json'))}, JSON.stringify({ base: ${JSON.stringify(r.base)}, head: ${JSON.stringify(r.head)}, applicable: false, reason: 'the PR changes no source files' }))
      }, 300)`])
    mkdirSync(join(ws, 'revert-check.lock'))
    writeFileSync(join(ws, 'revert-check.lock', '1'), JSON.stringify({ pid: holder.pid }))
    const exited = new Promise((done) => holder.on('exit', done))
    const joined = await promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, 'revert-check', r.id], { encoding: 'utf8', cwd: repo, env })
    await exited
    expect(joined.stdout).toBe(`waiting for the revert check already running for run ${r.id} (pid ${holder.pid})\nrevert check not applicable: the PR changes no source files\n`)
  })

  it('waits for a forced rerun instead of answering with the result it is replacing', async () => {
    const r = seed({ base: 'b'.repeat(40), head: 'c'.repeat(40) })
    write(r.id, 'meta.json', JSON.stringify({ base: r.base, head: r.head }))
    const ws = join(repo, '.review', 'pr-7', 'runs', r.id.split('-')[1])
    const result = (reason: string) => JSON.stringify({ base: r.base, head: r.head, applicable: false, reason })
    writeFileSync(join(ws, 'revert-check.json'), result('the old result'))
    // A stand-in for `revert-check --rerun`: it holds the lock while a saved result for the same revisions exists.
    const holder = spawn(process.execPath, ['-e', `
      const { writeFileSync, rmSync } = require('node:fs')
      setTimeout(() => {
        writeFileSync(${JSON.stringify(join(ws, 'revert-check.json'))}, ${JSON.stringify(result('the rerun result'))})
      }, 300)`])
    mkdirSync(join(ws, 'revert-check.lock'))
    writeFileSync(join(ws, 'revert-check.lock', '1'), JSON.stringify({ pid: holder.pid }))
    const exited = new Promise((done) => holder.on('exit', done))
    const joined = await promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, 'revert-check', r.id], { encoding: 'utf8', cwd: repo, env })
    await exited
    expect(joined.stdout).toBe(`waiting for the revert check already running for run ${r.id} (pid ${holder.pid})\nrevert check not applicable: the rerun result\n`)
  })

  it('raises the budget, then stops optional work at the reviewer’s request without touching required stages', () => {
    const r = seed()
    expect(run('budget', r.id).stdout).toMatch(/has no token budget/)
    expect(JSON.parse(run('next', r.id, '--json').stdout).budget).toBeUndefined()
    expect(run('budget', r.id, '--continue', 'lots').status).toBe(2)
    const raised = JSON.parse(run('budget', r.id, '--continue', '2_000_000', '--json').stdout)
    expect(raised).toMatchObject({ tokens: 2_000_000, state: 'unmeasured', decisionRequired: false })
    expect(JSON.parse(run('next', r.id, '--json').stdout)).toMatchObject({ ready: ['plan', 'explain'], budget: { state: 'unmeasured' } })
    const finished = JSON.parse(run('budget', r.id, '--finish', '--json').stdout)
    expect(finished).toMatchObject({ decision: 'finish', optionalPending: [] })
    const stages = JSON.parse(run('status', r.id, '--json').stdout).runs[0].stages
    expect(stages.filter((s: { state: string }) => s.state === 'skipped').map((s: { stage: string }) => s.stage)).toEqual(['execute', 'nearby'])
    expect(stages.find((s: { stage: string }) => s.stage === 'audit').state).toBe('pending')
  })
})

describe('trace-check, through the bundle', () => {
  /** A fixture's Claude Code logs, moved from /repo to this test's repository. */
  const installLogs = (name: string) => {
    const from = join(clone, 'tests', 'fixtures', 'traces', 'claude', name)
    const to = join(env.CLAUDE_CONFIG_DIR!, 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'))
    const copy = (dir: string) => {
      for (const entry of readdirSync(join(from, dir), { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) copy(path)
        else {
          mkdirSync(join(to, dir), { recursive: true })
          writeFileSync(join(to, path), readFileSync(join(from, path), 'utf8').replaceAll('/repo', repo))
        }
      }
    }
    copy('')
  }

  it('reports no violations for a review that kept the rules', () => {
    const review = seed()
    installLogs('pass')
    const result = run('check', 'trace', review.id)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('Subagent stages checked: explain, nearby.')
    expect(result.stdout).toContain('No violations.')
  })

  it('reports a broken rule and exits 1', () => {
    const review = seed()
    installLogs('blind-plan')
    const result = run('check', 'trace', review.id, '--json')
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout).violations).toEqual([
      expect.objectContaining({ rule: 'blind-plan', detail: 'read .review/pr-7/runs/1/tests.diff before plan.md was written' }),
    ])
  })

  it('says when no logs belong to the run', () => {
    const review = seed()
    const result = run('check', 'trace', review.id)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`no session logs found for run ${review.id}`)
    expect(run('check', 'trace').stderr).toBe('usage: reviewkit check trace <run> [--json]\n')
  })
})

describe('commit and range targets, through the bundle (#57)', () => {
  const json = (result: ReturnType<typeof run>) => {
    expect(result.status, result.stderr).toBe(0)
    return JSON.parse(result.stdout)
  }
  const at = (id: string) => {
    const [, key, seq] = /^(.+)-(\d+)$/.exec(id)!
    return join(repo, '.review', key, 'runs', seq)
  }
  const github = () => git('remote', 'add', 'origin', 'https://github.com/example/tasks.git')

  it('keeps the path rules and runner from run start after the project config changes', () => {
    writeFileSync(join(repo, 'price.mjs'), 'export const price = 1\n')
    git('add', 'price.mjs')
    commit('Base price')
    writeFileSync(join(repo, 'price.mjs'), 'export const price = 2\n')
    mkdirSync(join(repo, 'checks'))
    writeFileSync(join(repo, 'checks/price.mjs'), [
      "import { test } from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { price } from '../price.mjs'",
      "test('price increases', () => assert.equal(price, 2))",
      '',
    ].join('\n'))
    git('add', 'price.mjs', 'checks')
    const head = commit('Raise price and check it')
    github()
    const config = join(repo, '.reviewkit', 'config.json')
    mkdirSync(join(repo, '.reviewkit'))
    const customTest = '^checks/price[.]mjs$'
    writeFileSync(config, JSON.stringify({
      paths: { test: [customTest] },
      revert: { runners: [{ match: customTest, runner: 'node' }] },
    }))
    step('run', 'start', '--commit', head, '--standard', '--host', 'claude')
    const id = `commit-${head.slice(0, 12)}-1`
    const ws = at(id)
    expect(readFileSync(join(ws, 'tests.diff'), 'utf8')).toContain('checks/price.mjs')
    expect(readFileSync(join(ws, 'source.diff'), 'utf8')).not.toContain('checks/price.mjs')

    writeFileSync(config, JSON.stringify({
      paths: { test: ['^other/'] },
      revert: { runners: [{ match: customTest, runner: 'bun' }] },
    }))
    const claim = json(run('work', id, '--host', 'claude', '--stage', 'plan'))
    expect(claim.spec.closed.tests).toContain(customTest)
    expect(claim.spec.closed.tests).not.toContain('^other/')
    const recorded = invoke(['evidence', 'add', id, '--json'], JSON.stringify({
      kind: 'source', stage: 'plan', path: 'checks/price.mjs', startLine: 1, endLine: 1, at: 'head',
    }))
    expect(recorded.status).toBe(1)
    expect(recorded.stderr).toContain('may not record test files')

    step('revert-check', id)
    const report = JSON.parse(readFileSync(join(ws, 'revert-check.json'), 'utf8'))
    expect(report.revertedSource).toEqual(['price.mjs'])
    expect(report.files).toMatchObject([{ file: 'checks/price.mjs', runner: 'node:test', why: `revert.runners entry "${customTest}"` }])
    expect(report.cases).toMatchObject([{ name: 'price increases', verdict: 'detects-change' }])
  })

  it('routes a mass rename as one change, writes mechanical.md and reports it (#76)', () => {
    mkdirSync(join(repo, 'src', 'auth'), { recursive: true })
    const paths = [...Array.from({ length: 20 }, (_, i) => `src/file${i}.ts`), 'src/auth/session.ts']
    for (const path of paths) writeFileSync(join(repo, path), `import { helper } from './helper'\n\nconst value = loadThing(helper)\n\n\n\nconst limit = 1\n`)
    writeFileSync(join(repo, 'README.md'), 'Call loadThing to load.\n')
    writeFileSync(join(repo, 'src/thing.ts'), 'function loadThing(input) {\n  return input\n}\n')
    git('add', '.')
    commit('Base')
    for (const path of paths) writeFileSync(join(repo, path), `import { helper } from './helper'\n\nconst value = fetchThing(helper)\n\n\n\nconst limit = 1\n`)
    writeFileSync(join(repo, 'src/thing.ts'), 'function fetchThing(input) {\n  return input\n}\n')
    // One logic change hides in the rename.
    writeFileSync(join(repo, 'src/file3.ts'), `import { helper } from './helper'\n\nconst value = fetchThing(helper)\n\n\n\nconst limit = 2\n`)
    git('add', '.')
    const head = commit('Rename loadThing to fetchThing')
    github()
    const key = `commit-${head.slice(0, 12)}`
    const started = run('run', 'start', '--commit', 'HEAD', '--host', 'claude')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain('Review level: lite (mechanical rename `loadThing → fetchThing` in 22 places; 1 other change region in 1 file, 2 non-trivial lines)')
    const ws = at(`${key}-1`)
    const mechanical = readFileSync(join(ws, 'mechanical.md'), 'utf8')
    expect(mechanical).toContain('- `loadThing` → `fetchThing`: 22 occurrence(s)')
    expect(mechanical).toContain('## Not part of a rename (1 hunk(s))')
    expect(mechanical).toContain('- `src/file3.ts:7`')
    expect(mechanical).toMatch(/- `loadThing`: 1 left\.\n<untrusted_repository_text_[a-f0-9-]{36}>\nREADME\.md:1: Call loadThing to load\.\n<\/untrusted_repository_text_/)
    expect(JSON.parse(readFileSync(join(ws, 'meta.json'), 'utf8')).mechanical).toMatchObject({ residual: [{ path: 'src/file3.ts', line: 7 }] })

    const id = `${key}-1`
    const claim = json(run('work', id, '--host', 'claude'))
    expect(claim.spec.inputs).toContain(join(ws, 'mechanical.md'))
    const summary = "- Rename a loader.\n\n## How it's built\n| Change | Where | Why |\n|---|---|---|\n| Rename | `src/file1.ts:3` | New name |\n"
    writeFileSync(join(ws, 'report-prose.json'), JSON.stringify({ summary }))
    step('report', id)
    step('check', 'review', id)
    expect(readFileSync(join(ws, 'report.md'), 'utf8')).toContain([
      '## Mechanical changes',
      '- Rename `loadThing → fetchThing` in 22 places across 22 files.',
      '- Not part of the rename: `src/file3.ts:7`.',
      '- Old name `loadThing` still at the head 1 time: `README.md:1`.',
    ].join('\n'))

    // A logic change on a risk path still routes to Deep.
    writeFileSync(join(repo, 'src/auth/session.ts'), `import { helper } from './helper'\n\nconst value = fetchThing(helper)\n\n\n\nconst limit = 3\n`)
    git('add', '.')
    commit('Change the session limit')
    const risky = run('run', 'start', '--range', 'HEAD~2..HEAD')
    expect(risky.status, risky.stderr).toBe(0)
    expect(risky.stdout).toContain('Review level: deep (risk path src/auth/session.ts; mechanical rename `loadThing → fetchThing` in 22 places; 3 other change regions in 3 files, 4 non-trivial lines)')
  })

  it('routes small changes across workspace units to Standard and keeps explicit Lite (#98)', () => {
    writeFileSync(join(repo, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n")
    for (const unit of ['a', 'b']) {
      const folder = join(repo, 'packages', unit)
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: unit }))
      writeFileSync(join(folder, 'value.ts'), 'const value = 1\n')
      writeFileSync(join(folder, 'value.test.ts'), 'const expected = 1\n')
    }
    git('add', '.')
    const base = commit('Create workspace')
    for (const unit of ['a', 'b']) writeFileSync(join(repo, 'packages', unit, 'value.ts'), 'const value = 2\n')
    git('add', '.')
    const head = commit('Edit both packages')
    github()

    const started = run('run', 'start', '--commit', head)
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain('Review level: standard (2 change regions in 2 files, 4 non-trivial lines across 2 workspace units ("packages/a", "packages/b"))')
    const ws = at(`commit-${head.slice(0, 12)}-1`)
    expect(readFileSync(join(ws, 'files.md'), 'utf8')).toContain('## Workspace units touched')
    // run start's own time, with its steps, written when it activated the run (#152).
    const { timings } = JSON.parse(run('status', `commit-${head.slice(0, 12)}-1`, '--json').stdout).runs[0]
    expect(timings.setupMs).toEqual(expect.any(Number))
    expect(timings.setup.steps.map(({ name }: { name: string }) => name)).toEqual(['args', 'target', 'housekeeping', 'baseline', 'diff', 'routing', 'estimate', 'context', 'workspace'])
    expect(run('status', `commit-${head.slice(0, 12)}-1`).stdout).toMatch(/\n {2}time: setup \d/)

    git('checkout', '--detach', base)
    const forced = run('run', 'start', '--range', `${base}..${head}`, '--lite')
    expect(forced.status, forced.stderr).toBe(0)
    expect(forced.stdout).toContain('Review level: lite (--lite override (automatic: standard,')

    writeFileSync(join(repo, 'packages/a/value.ts'), 'const value = 3\n')
    writeFileSync(join(repo, 'packages/b/value.test.ts'), 'const expected = 2\n')
    git('add', 'packages/a/value.ts', 'packages/b/value.test.ts')
    commit('Edit one package and another package’s test')
    const single = run('run', 'start', '--commit', 'HEAD')
    expect(single.status, single.stderr).toBe(0)
    expect(single.stdout).toContain('Review level: lite (2 change regions in 2 files, 4 non-trivial lines)')
  })

  it('routes shared code to Standard and gives explain the dependent units (#99)', () => {
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }))
    for (const [unit, manifest] of [
      ['a', { name: 'a', devDependencies: { b: 'workspace:*' } }],
      ['b', { name: 'b' }],
    ] as const) {
      const folder = join(repo, 'packages', unit)
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'package.json'), JSON.stringify(manifest))
      writeFileSync(join(folder, 'value.ts'), 'const value = 1\n')
      writeFileSync(join(folder, 'value.test.ts'), 'const expected = 1\n')
    }
    git('add', '.')
    commit('Create workspace')
    github()

    writeFileSync(join(repo, 'packages/b/value.ts'), 'const value = 2\n')
    git('add', '.')
    const head = commit('Edit a shared package')
    const started = run('run', 'start', '--commit', head)
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain('Review level: standard (1 change region in 1 file, 2 non-trivial lines; shared path "packages/b/value.ts"')
    const ws = at(`commit-${head.slice(0, 12)}-1`)
    expect(readFileSync(join(ws, 'files.md'), 'utf8')).toContain('- "packages/b/value.ts" — declared dependency of "packages/a"')
    const claim = json(run('work', `commit-${head.slice(0, 12)}-1`, '--host', 'claude'))
    expect(claim.spec.inputs).toContain(join(ws, 'files.md'))

    for (const path of ['packages/a/value.ts', 'packages/b/value.test.ts']) {
      writeFileSync(join(repo, path), 'const changed = 3\n')
      git('add', path)
      const testHead = commit(`Edit ${path}`)
      const lite = run('run', 'start', '--commit', testHead)
      expect(lite.status, lite.stderr).toBe(0)
      expect(lite.stdout).toContain('Review level: lite (1 change region in 1 file, 2 non-trivial lines)')
    }
  })

  it('reviews one commit at Lite against its parent, with intent from its message, and cleans it up by key', () => {
    const parent = taskCommit(10)
    const head = taskCommit(12)
    github()
    const key = `commit-${head.slice(0, 12)}`
    const started = run('run', 'start', '--commit', 'HEAD', '--host', 'claude')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain(`commit ${head.slice(0, 12)} → run ${key}-1, workspace .review/${key}/runs/1`)
    expect(started.stdout).toContain('Review level: lite')
    const intent = readFileSync(join(at(`${key}-1`), 'intent.md'), 'utf8')
    expect(intent).toMatch(new RegExp(`^# Commit ${head.slice(0, 12)}: <untrusted_commit_subject_[a-f0-9-]{36}>Save task</untrusted_commit_subject_`))
    expect(intent.split('\n')[1]).toBe(`https://github.com/example/tasks/commit/${head}`)
    expect(intent).toContain('Intent is limited to commit messages')
    expect(JSON.parse(readFileSync(join(at(`${key}-1`), 'meta.json'), 'utf8'))).toMatchObject({ target: key, base: parent, head, mergeBase: parent })
    expect(git('rev-parse', `refs/review/${key}`)).toBe(head)
    // A commit has no review threads (#74).
    expect(existsSync(join(at(`${key}-1`), 'comments.md'))).toBe(false)

    const id = `${key}-1`
    const claim = json(run('work', id, '--host', 'claude'))
    expect(claim).toMatchObject({ status: 'claimed', began: 'report' })
    expect(claim.spec).toMatchObject({ target: key, base: parent, head })
    expect(claim.spec).not.toHaveProperty('pr')
    const { findingId } = json(addFinding(id))
    // Not pushed yet: the report cites the commit as path:line.
    const local = "- Save a task.\n\n## How it's built\n| Change | Where | Why |\n|---|---|---|\n| Save | `src/task.ts:12` | Save the task |\n"
    writeFileSync(join(at(id), 'report-prose.json'), JSON.stringify({
      summary: local, details: { [findingId]: { ...details, sourceStages: ['report'] } },
    }))
    step('report', id)
    step('check', 'review', id)
    expect(readFileSync(join(at(id), 'report.md'), 'utf8')).toContain('**Evidence:** `src/task.ts:12`')
    // Pushing mid-review keeps that report valid through --final, and its citations as they were.
    git('update-ref', 'refs/remotes/origin/main', head)
    step('check', 'report', id)
    const review = JSON.parse(readFileSync(join(at(id), 'review.json'), 'utf8'))
    expect(review).toMatchObject({ specVersion: '0.7', reviewId: id, subject: { repository: 'example/tasks', kind: 'commit', base: parent, head } })
    expect(review.subject).not.toHaveProperty('pullRequest')
    expect(readFileSync(join(at(id), 'report.md'), 'utf8')).toMatch(new RegExp(`^# Review: commit ${head.slice(0, 12)}, Save task`))
    // Nothing needs the reviewer: the submission finishes the run, final report and all (#153).
    expect(json(run('submit', id, 'report', '--attempt', claim.attempt, '--no-claim'))).toMatchObject({ submitted: 'report', status: 'finished', finishedOnDelivery: true })
    expect(json(run('status', key, '--json'))).toMatchObject({ target: key, runs: [{ run: id, state: 'finished' }] })
    const final = readFileSync(join(at(id), 'report.md'), 'utf8')
    expect(final).toContain('**Evidence:** `src/task.ts:12`')
    expect(final).not.toContain(`/blob/${head}`)

    // A second start of the same commit is a new run of the same target.
    expect(run('run', 'start', '--commit', head.slice(0, 7), '--host', 'claude').stdout).toContain(`run ${key}-2`)
    step('run', 'cancel', `${key}-2`)
    const cleaned = run('cleanup', key)
    expect(cleaned.status, cleaned.stderr).toBe(0)
    expect(cleaned.stdout).toContain(`removed ${key}`)
    expect(existsSync(join(repo, '.review', key))).toBe(false)
    expect(git('for-each-ref', 'refs/review/')).toBe('')
  })

  it('reviews a range at Standard from its merge base, and records the range in review.json', () => {
    const base = taskCommit(10)
    git('branch', 'side')
    taskCommit(11)
    const head = taskCommit(12)
    github()
    // The range names the side branch: the commits on HEAD that it lacks.
    const key = `range-${base.slice(0, 12)}-${head.slice(0, 12)}`
    const id = `${key}-1`
    const started = run('run', 'start', '--range', 'side..HEAD', '--standard')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain(`range ${base.slice(0, 12)}..${head.slice(0, 12)} → run ${id}`)
    const intent = readFileSync(join(at(id), 'intent.md'), 'utf8')
    expect(intent.split('\n')[1]).toBe(`https://github.com/example/tasks/compare/${base}...${head}`)
    expect(intent.match(/^## Commit [a-f0-9]{12}$/gm)).toHaveLength(2)
    step('stage', 'skip', id, 'explain', 'audit', 'execute', 'nearby', 'handoff', '--reason', 'fixture')
    step('stage', 'begin', id, 'plan')
    writeFileSync(join(at(id), 'plan.md'), 'x')
    step('stage', 'done', id, 'plan')
    step('stage', 'begin', id, 'report')
    const { findingId } = json(addFinding(id))
    // Not pushed: no remote-tracking ref has the head, so a GitHub link to it can't resolve.
    writeFileSync(join(at(id), 'report-prose.json'), JSON.stringify({ summary: summary(sourceLink(head, 12), 12), details: { [findingId]: details } }))
    const linked = run('report', id)
    expect(linked.status).toBe(1)
    expect(linked.stderr).toContain(`links to the reviewed commit ${head.slice(0, 12)} on GitHub`)
    const local = "- Save a task.\n\n## How it's built\n| Change | Where | Why |\n|---|---|---|\n| Save | `src/task.ts:12` | Save the task |\n"
    writeFileSync(join(at(id), 'report-prose.json'), JSON.stringify({ summary: local, details: { [findingId]: details } }))
    step('report', id)
    step('check', 'report', id)
    step('check', 'review', id)
    const report = readFileSync(join(at(id), 'report.md'), 'utf8')
    expect(report).not.toContain(`/blob/${head}`)
    expect(report).toContain('`src/task.ts:12`')
    expect(report).toContain(`Locations are at ${head.slice(0, 12)}, which was not on GitHub when this report was first rendered`)
    expect(JSON.parse(readFileSync(join(at(id), 'review.json'), 'utf8'))).toMatchObject({
      reviewId: id, level: 'standard', subject: { kind: 'range', base, head },
    })
    expect(readFileSync(join(at(id), 'report.md'), 'utf8')).toMatch(new RegExp(`^# Review: range ${base.slice(0, 12)}\\.\\.${head.slice(0, 12)}, `))
  })

  it('refuses what a commit or range review cannot do', () => {
    const root = taskCommit(10)
    taskCommit(12)
    expect(run('run', 'start', '--commit', 'HEAD', '--since-last').status).toBe(2)
    expect(run('run', 'start', '--commit', 'HEAD', '--full').status).toBe(2)
    expect(run('run', 'start', '7', '--commit', 'HEAD').status).toBe(2)
    expect(run('run', 'start', '--commit', 'HEAD', '--range', 'HEAD~1..HEAD').status).toBe(2)
    const noRemote = run('run', 'start', '--commit', 'HEAD')
    expect(noRemote.status).toBe(1)
    expect(noRemote.stderr).toContain('no origin remote')
    github()
    for (const [args, message] of [
      [['--commit', root], 'is a root commit'],
      [['--commit', 'nonsense'], 'nonsense is not a commit in this repository'],
      [['--commit=--output=x'], 'is not a commit'],
      [['--range', 'HEAD..HEAD~1'], 'has no commits'],
      [['--range', 'HEAD...HEAD~1'], '--range takes <base>..<head>'],
    ] as const) {
      const refused = run('run', 'start', ...args)
      expect(refused.status, refused.stderr).toBe(1)
      expect(refused.stderr).toContain(message)
    }
    expect(existsSync(join(repo, '.review'))).toBe(false)
  })
})
