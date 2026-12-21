import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { useCliRepo, repo, env, run, step, addFinding, git, commit, details, taskCommit } from './cli-harness'

useCliRepo()

/** Two PRs stacked on main: #1 adds src/task.ts, #2 builds on it and adds src/other.ts. */
function stackedRepo() {
  git('remote', 'add', 'origin', 'https://github.com/example/tasks.git')
  writeFileSync(join(repo, 'README.md'), 'tasks\n')
  git('add', 'README.md')
  const main = commit('Start')
  git('branch', '-M', 'main')
  git('update-ref', 'refs/remotes/origin/main', main)
  git('checkout', '-qb', 'part-1')
  const first = taskCommit(12)
  git('checkout', '-qb', 'part-2')
  writeFileSync(join(repo, 'src', 'other.ts'), '\n\nexport const other = 1\n')
  git('add', 'src')
  const second = commit('Add other')
  mkdirSync(join(repo, 'tools'))
  const open = (extra = '') => [1, 2].map((number) => ({
    number, url: `https://github.com/example/tasks/pull/${number}`, title: number === 1 ? 'Save a task' : 'Add other', body: number === 1 ? 'Saves tasks.' : 'Builds on #1.',
    baseRefName: number === 1 ? 'main' : 'part-1', headRefName: `part-${number}`, headRefOid: number === 1 ? first : second,
    isDraft: false, author: { login: 'test' }, isCrossRepository: false,
  }))
  writeFileSync(join(repo, 'prs.json'), JSON.stringify(open()))
  writeFileSync(join(repo, 'tools', 'gh'), '#!/bin/sh\ncat prs.json\n', { mode: 0o755 })
  env.PATH = `${join(repo, 'tools')}:${env.PATH}`
  return { main, first, second }
}

describe('a stack of PRs, through the bundle', () => {
  it('reviews the stack as one change, with each PR\'s description as intent, and names the PR of each finding', () => {
    const { main, second } = stackedRepo()
    const key = `stack-${main.slice(0, 12)}-${second.slice(0, 12)}`
    const id = `${key}-1`
    const started = run('run', 'start', '--stack', '2', '--standard')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain(`stack ${main.slice(0, 12)}..${second.slice(0, 12)} → run ${id}`)
    const ws = join(repo, '.review', key, 'runs', '1')
    const intent = readFileSync(join(ws, 'intent.md'), 'utf8')
    expect(intent.split('\n')[0]).toMatch(/^# Stack of 2 PRs: <untrusted_commit_subject_[a-f0-9-]{36}>#1 → #2<\/untrusted_commit_subject_[a-f0-9-]{36}>$/)
    expect(intent.split('\n')[1]).toBe(`https://github.com/example/tasks/compare/${main}...${second}`)
    expect(intent).toContain('## PR #1 (1 of 2), by @test: https://github.com/example/tasks/pull/1')
    expect(intent).toContain('Saves tasks.')
    expect(intent).toContain('Builds on #1.')
    expect(intent).toMatch(/^## PR #2, commit [a-f0-9]{12}$/m)
    // Both PRs' changes are in the one diff.
    const diff = readFileSync(join(ws, 'source.diff'), 'utf8')
    expect(diff).toContain('src/task.ts')
    expect(diff).toContain('src/other.ts')

    step('stage', 'skip', id, 'explain', 'audit', 'execute', 'nearby', 'handoff', '--reason', 'fixture')
    step('stage', 'begin', id, 'plan')
    writeFileSync(join(ws, 'plan.md'), 'x')
    step('stage', 'done', id, 'plan')
    step('stage', 'begin', id, 'report')
    const one = JSON.parse(addFinding(id).stdout).findingId
    const two = JSON.parse(addFinding(id, {
      category: 'Follow-up', risk: 'L', path: 'src/other.ts', startLine: 3, endLine: 3, quote: 'export const other = 1', rule: 'Naming',
      evidence: 'The name says nothing.',
    }).stdout).findingId
    const table = '| Save | `src/task.ts:12` | Save the task |\n| Other | `src/other.ts:3` | Add a constant |\n'
    writeFileSync(join(ws, 'report-prose.json'), JSON.stringify({
      summary: `- Save a task.\n\n## How it's built\n| Change | Where | Why |\n|---|---|---|\n${table}`,
      details: { [one]: details, [two]: { ...details, what: 'A vague name.' } },
    }))
    step('report', id)
    step('check', 'report', id)
    step('check', 'review', id)
    const review = JSON.parse(readFileSync(join(ws, 'review.json'), 'utf8'))
    expect(review.subject).toMatchObject({ kind: 'stack', base: main, head: second })
    expect(review.subject.pullRequest).toBeUndefined()
    const byId = Object.fromEntries(review.findings.map((f: { findingId: string; pullRequest?: number }) => [f.findingId, f.pullRequest]))
    expect(byId).toEqual({ [one]: 1, [two]: 2 })
    const report = readFileSync(join(ws, 'report.md'), 'utf8')
    expect(report).toMatch(/^- \*\*\[M\] Retry safety \(PR #1\)\*\*$/m)
    expect(report).toMatch(/^- \*\*\[L\] Naming \(PR #2\)\*\*: /m)
    expect(report).toMatch(new RegExp(`^# Review: stack ${main.slice(0, 12)}\\.\\.${second.slice(0, 12)}, `))
  })

  it('warns when a PR is not built on the latest head of the PR below it', () => {
    const { main, second } = stackedRepo()
    git('checkout', '-q', 'part-1')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--amend', '-m', 'Save task, amended')
    const amended = git('rev-parse', 'HEAD')
    const prs = JSON.parse(readFileSync(join(repo, 'prs.json'), 'utf8'))
    prs[0].headRefOid = amended
    writeFileSync(join(repo, 'prs.json'), JSON.stringify(prs))
    const started = run('run', 'start', '--stack', '2', '--standard')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stderr).toContain("PR #2 isn't built on PR #1's latest head")
    expect(started.stdout).toContain(`stack ${main.slice(0, 12)}..${second.slice(0, 12)}`)
  })

  it('refuses a PR that is not stacked, an unknown PR, and options that are for a PR', () => {
    stackedRepo()
    const alone = run('run', 'start', '--stack', '1')
    expect(alone.status).toBe(1)
    expect(alone.stderr).toContain('PR #1 is not stacked on another open PR')
    const unknown = run('run', 'start', '--stack', '9')
    expect(unknown.status).toBe(1)
    expect(unknown.stderr).toContain('PR #9 is not an open PR')
    expect(run('run', 'start', '--stack', 'two').status).toBe(2)
    expect(run('run', 'start', '--stack', '2', '--full').status).toBe(2)
    expect(run('run', 'start', '--stack', '2', '--since-last').status).toBe(2)
    expect(run('run', 'start', '--stack', '2', '--post').status).toBe(2)
    expect(run('run', 'start', '2', '--stack', '2').status).toBe(2)
    expect(run('run', 'start', '--stack', '2', '--range', 'HEAD~1..HEAD').status).toBe(2)
  })
})
