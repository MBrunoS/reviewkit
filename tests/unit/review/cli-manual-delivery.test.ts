import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getRun, saveReviewRecord } from '../../../scripts/review/run-records'
import { cancelRun } from '../../../scripts/review/run-lifecycle'
import { useCliRepo, clone, repo, tmp, env, run, finding, addFinding, openState, seed, write, step, taskCommit, sourceLink, summary, details, intent, git, commit, artifact } from './cli-harness'

useCliRepo()

describe('reviewer focus and manual testing (#114)', () => {
  const manualCheck = {
    id: 'M1', title: 'Save after losing connection', risk: 'H', kind: 'web',
    startingState: 'Editor signed in with an unsaved task in the reviewer’s dev setup.',
    steps: ['Open the task editor.', 'Save a task named Review.'], expected: 'One task appears.',
    breakCondition: { steps: ['Set Network to Offline.', 'Save and restore Online.'], expected: 'An error appears; no duplicate task is created.' },
  }

  it.each(['lite', 'standard', 'deep'])('renders and checks a %s reading guide and checklist without startup notes', (level) => {
    const base = taskCommit(12)
    const head = taskCommit(13)
    const r = seed({ base, mergeBase: base, head, level: level as 'lite' | 'standard' | 'deep' })
    intent(r.id)
    write(r.id, 'report-prose.json', JSON.stringify({ summary: summary(sourceLink(head, 13), 13), manualChecks: [manualCheck] }))
    step('report', r.id)
    const report = artifact(r.id, 'report.md')
    expect(report.indexOf('## Reading guide')).toBeLessThan(report.indexOf('## What this PR does'))
    expect(report).toContain('[Manual testing checklist](checklist.md)')
    expect(artifact(r.id, 'checklist.md')).toContain('**Break a condition:**')
    step('check', 'report', r.id)
    write(r.id, 'report.md', report.replace('[Manual testing checklist](checklist.md)', 'Manual checks omitted'))
    expect(run('check', 'report', r.id).stderr).toContain('Check manually must link checklist.md')
    write(r.id, 'report.md', report.replace('### Skim', '### Safe to skip'))
    const invalid = run('check', 'report', r.id)
    expect(invalid.status).toBe(1)
    expect(invalid.stderr).toContain('Reading guide differs from stored evidence')
    write(r.id, 'report.md', report)
    write(r.id, 'checklist.md', artifact(r.id, 'checklist.md').replace('**Result:** pending', '**Result:** pass'))
    step('report', r.id)
    expect(artifact(r.id, 'checklist.md')).toContain('**Result:** pass')
    const completed = artifact(r.id, 'checklist.md')
    write(r.id, 'checklist.md', completed.replace('**Expected:** One task appears.', ''))
    expect(run('report', r.id).stderr).toContain('checklist.md M1 is missing')
    expect(artifact(r.id, 'checklist.md')).toContain('**Result:** pass')
    write(r.id, 'checklist.md', completed)
    step('cleanup', '--trim', r.id)
    expect(artifact(r.id, 'checklist.md')).toContain('**Result:** pass')
    step('check', 'report', r.id)
  })

  it.each([['pass', 'fail'], ['fail', 'pass']] as const)('reconciles %s to %s chat corrections with retained preparation', (before, after) => {
    const base = taskCommit(12)
    const head = taskCommit(13)
    const r = seed({ base, mergeBase: base, head })
    intent(r.id)
    const prose = { summary: summary(sourceLink(head, 13), 13), manualChecks: [{ ...manualCheck, result: { status: before, notes: 'Old observation.' } }] }
    write(r.id, 'report-prose.json', JSON.stringify(prose))
    step('report', r.id)
    const preparation = '\n## Prepared environment\nDirectory: /tmp/prepared-app\nNo app was started.\n'
    write(r.id, 'checklist.md', artifact(r.id, 'checklist.md') + preparation)
    const result = { status: after, notes: 'Corrected observation.\nAdditional detail.', checkedBy: 'Reviewer' }
    write(r.id, 'report-prose.json', JSON.stringify({ ...prose, manualChecks: [{ ...manualCheck, result }] }))
    step('report', r.id)
    expect(JSON.parse(artifact(r.id, 'review.json')).manualChecks[0].result).toEqual(result)
    const checklist = artifact(r.id, 'checklist.md')
    expect(checklist).toContain(`**Result:** ${after}`)
    expect(checklist).toContain('**Notes:** Corrected observation.\nAdditional detail.')
    expect(checklist).not.toContain('Old observation.')
    expect(checklist).toContain(preparation)
    step('check', 'report', r.id)
  })

  it('prepares and installs a pinned worktree without project notes, reuses it and cleans it up', () => {
    const base = taskCommit(12)
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { dev: 'node app.js' } }))
    git('add', 'package.json')
    const head = commit('Add app manifest')
    const r = seed({ base, mergeBase: base, head })
    mkdirSync(join(repo, 'tools'))
    writeFileSync(join(repo, 'tools', 'npm'), '#!/bin/sh\nmkdir -p node_modules\nprintf "%s\\n" "$@" > install-args.txt\n', { mode: 0o755 })
    env.PATH = `${join(repo, 'tools')}:${env.PATH}`
    const prepared = run('prepare', r.id, '--install')
    expect(prepared.status, prepared.stderr).toBe(0)
    const result = JSON.parse(prepared.stdout)
    expect(result.installed).toBe(true)
    expect(result.plan.start).toEqual(['npm', 'run', 'dev'])
    expect(git('-C', result.path, 'rev-parse', 'HEAD')).toBe(head)
    expect(readFileSync(join(result.path, 'install-args.txt'), 'utf8')).toContain('--ignore-scripts')
    expect(result.limitations).toContain('App not started; database, logins, flags and seed data are not prepared.')
    step('prepare', r.id, '--install')
    writeFileSync(join(result.path, 'src/task.ts'), 'Changed by a reviewer\n')
    expect(run('prepare', r.id).stderr).toContain('reviewed files were modified')
    // Each preparation's time, its install as a step (#152): installed, reused with nothing to install, refused.
    const { timings } = JSON.parse(run('status', r.id, '--json').stdout).runs[0]
    expect(timings.prepare.map(({ outcome, steps }: { outcome: string | null; steps: { name: string; outcome: string | null }[] }) =>
      [outcome, steps.map((s) => [s.name, s.outcome])])).toEqual([[null, [['install', null]]], [null, []], ['failed', []]])
    git('-C', result.path, 'restore', '--', 'src/task.ts')
    write(r.id, 'report.md', 'A retained report.')
    step('cleanup', '--trim', r.id)
    expect(existsSync(result.path)).toBe(false)
    expect(git('worktree', 'list')).not.toContain(result.path)
  })

  it('refuses preparation for headless runs before creating a worktree', () => {
    const head = taskCommit(12)
    const r = seed({ base: head, mergeBase: head, head, mode: 'headless' })
    const result = run('prepare', r.id, '--install')
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('headless Phase A')
    expect(existsSync(join(tmp, `reviewkit-app-${r.id}`))).toBe(false)
  })

  it('requires structured checks instead of a flat manual list', () => {
    const head = taskCommit(12)
    const r = seed({ base: head, mergeBase: head, head })
    intent(r.id)
    write(r.id, 'report-prose.json', JSON.stringify({ summary: summary(sourceLink(head, 12), 12), notes: '## Check manually\n- Try saving offline.' }))
    expect(run('report', r.id).stderr).toContain('write manualChecks')
  })
})

describe('manual-testing cleanup and guide checks (#114 review)', () => {
  const prepared = (id: string) => {
    const result = run('prepare', id)
    expect(result.status, result.stderr).toBe(0)
    return JSON.parse(result.stdout).path as string
  }
  const cancel = (id: string) => {
    const { db, repoId } = openState()
    try { cancelRun(db, getRun(db, repoId, id)!.key) } finally { db.close() }
  }

  it('trims only its own and inactive runs’ prepared worktrees, and ignores a record naming another run', () => {
    const first = seed({ base: taskCommit(12), head: taskCommit(13) })
    const firstPath = prepared(first.id)
    const second = seed({ base: taskCommit(14), head: taskCommit(15) })
    const secondPath = prepared(second.id)
    const third = seed({ base: taskCommit(16), head: taskCommit(17) })
    prepared(third.id)
    cancel(second.id)
    // A record in the trimmed run's folder that names the still-active first run never removes its worktree.
    write(third.id, 'app-preparation.json', JSON.stringify({ run: first.id, head: first.head, path: firstPath, level: 'worktree', installed: false, limitations: [] }))
    write(third.id, 'report.md', 'A retained report.')
    step('cleanup', '--trim', third.id)
    expect(existsSync(firstPath)).toBe(true)
    expect(existsSync(secondPath)).toBe(false)
    expect(git('worktree', 'list')).toContain(firstPath)
  })

  it('refuses to prepare a run that is no longer active', () => {
    const r = seed({ base: taskCommit(12), head: taskCommit(13) })
    cancel(r.id)
    const result = run('prepare', r.id)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/is (abandoned|cancelled)/)
  })

  it('replaces a preparation lock left by a killed prepare, but not a live one', () => {
    const r = seed({ base: taskCommit(12), head: taskCommit(13) })
    const lock = join(repo, r.workspace, 'prepare.lock')
    mkdirSync(lock)
    writeFileSync(join(lock, 'pid'), `${process.pid}\n`)
    expect(run('prepare', r.id).stderr).toContain('already running')
    writeFileSync(join(lock, 'pid'), '999999999\n')
    step('prepare', r.id)
    expect(existsSync(lock)).toBe(false)
  })

  it('refuses a reading guide placed below another section', () => {
    const base = taskCommit(12)
    const head = taskCommit(13)
    const r = seed({ base, mergeBase: base, head })
    intent(r.id)
    write(r.id, 'report-prose.json', JSON.stringify({ summary: summary(sourceLink(head, 13), 13) }))
    step('report', r.id)
    const report = artifact(r.id, 'report.md')
    const guide = /## Reading guide[\s\S]*?\n---\n/.exec(report)![0]
    write(r.id, 'report.md', `${report.replace(guide, '').trimEnd()}\n\n${guide}`)
    expect(run('check', 'report', r.id).stderr).toContain('Reading guide must be the first section after the verdict')
  })
})

describe('complete review JSON and adapters (#115)', () => {
  const fixtureFile = join(clone, 'tests/fixtures/reviews-v0.7/pr.json')

  it('renders each complete fixture without creating a state database', () => {
    for (const name of ['pr', 'commit', 'lite', 'final-handoff']) {
      const file = join(clone, `tests/fixtures/reviews-v0.7/${name}.json`)
      const result = run('render', file)
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toBe(readFileSync(file.replace('.json', '.md'), 'utf8'))
    }
    expect(existsSync(env.REVIEWKIT_STATE_DB!)).toBe(false)
    const closeout = run('closeout', fixtureFile)
    expect(closeout.status, closeout.stderr).toBe(0)
    expect(closeout.stdout).toContain('Full report command: reviewkit render')
    const sarif = run('export', fixtureFile, '--sarif')
    expect(sarif.status, sarif.stderr).toBe(0)
    expect(JSON.parse(sarif.stdout).runs[0].results[0].level).toBe('warning')
    expect(existsSync(env.REVIEWKIT_STATE_DB!)).toBe(false)
  })

  it('renders exactly the run output using only a copied JSON file', () => {
    const head = taskCommit(12)
    const r = seed({ base: head, mergeBase: head, head })
    intent(r.id)
    const saved = JSON.parse(addFinding(r.id).stdout)
    write(r.id, 'report-prose.json', JSON.stringify({ summary: summary(sourceLink(head, 12), 12), details: { [saved.findingId]: { ...details, title: 'Save twice' } } }))
    step('report', r.id)
    const exported = JSON.parse(artifact(r.id, 'review.json'))
    expect(exported.specVersion).toBe('0.7')
    expect(exported.findings[0]).toMatchObject({ title: 'Save twice', ...details })
    const original = artifact(r.id, 'review.json')
    write(r.id, 'review.json', JSON.stringify({ ...exported, title: 'Changed after rendering' }))
    expect(run('export', r.id, '--sarif').stderr).toContain('differs from the rendered review')
    write(r.id, 'review.json', original)
    const closeout = run('closeout', r.id)
    expect(closeout.status, closeout.stderr).toBe(0)
    expect(closeout.stdout).toContain(`reviewkit report ${r.id} --show`)
    const copied = join(tmp, 'independent.json')
    writeFileSync(copied, JSON.stringify(exported))
    const expected = artifact(r.id, 'report.md')
    rmSync(env.REVIEWKIT_STATE_DB!, { force: true })
    const rendered = run('render', copied)
    expect(rendered.status, rendered.stderr).toBe(0)
    expect(rendered.stdout).toBe(expected)
    expect(existsSync(env.REVIEWKIT_STATE_DB!)).toBe(false)
  })

  it('publishes only a pending review, verifies the pinned head and diff, and exports checks as neutral', () => {
    git('remote', 'add', 'origin', 'https://github.com/example/tasks.git')
    mkdirSync(join(repo, 'tools'))
    const script = `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('POST')) {
  fs.writeFileSync('published.json', fs.readFileSync(0, 'utf8'))
  process.stdout.write(JSON.stringify({ id: 1, html_url: 'https://github.com/example/tasks/pull/7#review', state: 'PENDING', conclusion: 'neutral' }))
} else if (args.includes('Accept: application/vnd.github.diff')) {
  process.stdout.write('diff --git a/src/task.ts b/src/task.ts\\n--- a/src/task.ts\\n+++ b/src/task.ts\\n@@ -12 +12 @@\\n-old\\n+new\\n')
} else process.stdout.write(JSON.stringify({ state: 'open', head: { sha: process.env.FAKE_GH_HEAD } }))
`
    writeFileSync(join(repo, 'tools/gh'), script, { mode: 0o755 })
    env.PATH = `${join(repo, 'tools')}:${env.PATH}`
    env.FAKE_GH_HEAD = 'b'.repeat(40)
    const stale = run('export', fixtureFile, '--inline-review', '--publish')
    expect(stale.status).not.toBe(0)
    expect(stale.stderr).toContain('head changed')
    expect(existsSync(join(repo, 'published.json'))).toBe(false)
    env.FAKE_GH_HEAD = 'a'.repeat(40)
    step('export', fixtureFile, '--inline-review', '--publish')
    const pending = JSON.parse(readFileSync(join(repo, 'published.json'), 'utf8'))
    expect(pending).not.toHaveProperty('event')
    expect(pending.commit_id).toBe('a'.repeat(40))
    expect(pending.comments[0]).toMatchObject({ path: 'src/task.ts', line: 12, side: 'RIGHT' })
    step('export', fixtureFile, '--github-check', '--publish')
    expect(JSON.parse(readFileSync(join(repo, 'published.json'), 'utf8')).conclusion).toBe('neutral')
    rmSync(join(repo, 'published.json'))
    const hostile = JSON.parse(readFileSync(fixtureFile, 'utf8'))
    hostile.subject.origin = 'https://untrusted.example'
    writeFileSync(join(repo, 'wrong-host.json'), JSON.stringify(hostile))
    expect(run('export', 'wrong-host.json', '--github-check', '--publish').stderr).toContain('origin to match')
    expect(existsSync(join(repo, 'published.json'))).toBe(false)
  })
})

describe('delivery refusals (#115 review)', () => {
  const fixtureFile = join(clone, 'tests/fixtures/reviews-v0.7/pr.json')
  const legacyFile = join(clone, 'tests/fixtures/review.json')
  const stubGh = (state: string, diffRange: string) => {
    git('remote', 'add', 'origin', 'https://github.com/example/tasks.git')
    mkdirSync(join(repo, 'tools'), { recursive: true })
    writeFileSync(join(repo, 'tools/gh'), `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('POST')) fs.writeFileSync('published.json', fs.readFileSync(0, 'utf8'))
else if (args.includes('Accept: application/vnd.github.diff')) process.stdout.write('diff --git a/src/task.ts b/src/task.ts\\n--- a/src/task.ts\\n+++ b/src/task.ts\\n@@ ${diffRange} @@\\n-old\\n+new\\n')
else process.stdout.write(JSON.stringify({ state: ${JSON.stringify(state)}, head: { sha: 'a'.repeat(40) } }))
`, { mode: 0o755 })
    env.PATH = `${join(repo, 'tools')}:${env.PATH}`
  }
  const refused = (expected: string | RegExp, ...args: string[]) => {
    const result = run(...args)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(expected)
    expect(existsSync(join(repo, 'published.json'))).toBe(false)
  }

  it('refuses every unsafe publication before posting anything', () => {
    stubGh('open', '-12 +12')
    refused(/--publish is for a GitHub check or pending inline review/, 'export', fixtureFile, '--sarif', '--publish')
    refused(/--publish is for a GitHub check or pending inline review/, 'export', fixtureFile, '--github-check', '--out', join(repo, 'check.json'), '--publish')
    const local = JSON.parse(readFileSync(fixtureFile, 'utf8'))
    local.presentation.localHead = local.subject.head
    writeFileSync(join(repo, 'local.json'), JSON.stringify(local))
    refused(/cannot publish an unpublished review head/, 'export', 'local.json', '--github-check', '--publish')
  })

  it('refuses inline publication on a closed pull request', () => {
    stubGh('closed', '-12 +12')
    refused(/head changed or the PR is closed/, 'export', fixtureFile, '--inline-review', '--publish')
  })

  it('refuses inline publication when a finding is outside the pull request diff', () => {
    stubGh('open', '-40 +40')
    refused(/src\/task\.ts:12 is outside the reviewed diff/, 'export', fixtureFile, '--inline-review', '--publish')
  })

  it('refuses to render, close out or export a legacy export instead of inventing content', () => {
    refused(/standalone rendering needs a complete v0\.7 review/, 'render', legacyFile)
    refused(/delivery needs a v0\.7 or later review; older exports need their saved report$/m, 'closeout', legacyFile)
    refused(/delivery needs a v0\.7 or later review; older exports need their saved report$/m, 'export', legacyFile, '--sarif')
  })

  it('refuses to close out or export a run whose saved review predates v0.7, and names its saved report', () => {
    const { id, key } = seed()
    const { db } = openState()
    try { saveReviewRecord(db, key, { review: JSON.parse(readFileSync(legacyFile, 'utf8')), markdown: '# Review\n' }) } finally { db.close() }
    const expected = `delivery needs a v0.7 or later review; older exports need their saved report (reviewkit report ${id} --show)`
    refused(expected, 'closeout', id)
    refused(expected, 'export', id, '--sarif')
  })
})
