import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { useCliRepo, clone, bundle, repo, env, invoke, run, finding, addFinding, write, step, taskCommit, sourceLink, summary, details, intent, git, commit, artifact, mockPr } from './cli-harness'

useCliRepo()

describe('uncommitted work, through the bundle (#58)', () => {
  const json = (result: ReturnType<typeof run>) => {
    expect(result.status, result.stderr).toBe(0)
    return JSON.parse(result.stdout)
  }
  const keyIn = (stdout: string) => /run (uncommitted-[a-f0-9]{12})-1, workspace/.exec(stdout)![1]
  const ws = (key: string) => join(repo, '.review', key, 'runs', '1')
  const edit = (line: number) => writeFileSync(join(repo, finding.path), '\n'.repeat(line - 1) + '  return  save(task)\n')
  beforeEach(() => {
    taskCommit(10)
    git('remote', 'add', 'origin', 'https://github.com/example/tasks.git')
    // The fixture keeps its database and temp files in the repository: they aren't the work under review.
    writeFileSync(join(repo, '.git', 'info', 'exclude'), 'state.db*\ntmp/\nconfig/\nclaude/\ncodex/\n')
  })

  it('reviews a pinned snapshot at Lite without --intent, leaves the checkout alone, and is cleaned up by a plain cleanup', () => {
    const head = git('rev-parse', 'HEAD')
    edit(12)
    writeFileSync(join(repo, 'src', 'new.ts'), 'export const fresh = 1\n')
    const status = git('status', '--porcelain')
    const started = run('run', 'start', '--uncommitted', '--host', 'claude')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain('Review level: lite (uncommitted work without --intent: Lite only)')
    const key = keyIn(started.stdout)
    const snapshot = git('rev-parse', `refs/review/${key}`)
    expect(snapshot.startsWith(key.slice('uncommitted-'.length))).toBe(true)
    expect(git('rev-parse', `${snapshot}^`)).toBe(head)
    expect(git('show', `${snapshot}:src/new.ts`)).toBe('export const fresh = 1')
    expect(git('status', '--porcelain')).toBe(status)
    expect(git('diff', '--cached')).toBe('')
    expect(JSON.parse(readFileSync(join(ws(key), 'meta.json'), 'utf8'))).toMatchObject({ target: key, base: head, head: snapshot })
    const intent = readFileSync(join(ws(key), 'intent.md'), 'utf8')
    expect(intent.split('\n').slice(0, 2)).toEqual([`# Uncommitted changes on ${head.slice(0, 12)}: no stated intent`, `https://github.com/example/tasks/commit/${head}`])
    expect(intent).toContain('**Intent was not given:**')

    // Editing during the review changes nothing it reads.
    const diff = readFileSync(join(ws(key), 'source.diff'), 'utf8')
    edit(14)
    expect(readFileSync(join(ws(key), 'source.diff'), 'utf8')).toBe(diff)
    expect(git('rev-parse', `refs/review/${key}`)).toBe(snapshot)

    const id = `${key}-1`
    const claim = json(run('work', id, '--host', 'claude'))
    expect(claim).toMatchObject({ began: 'report', spec: { target: key, base: head, head: snapshot } })
    const { findingId } = json(addFinding(id))
    // The snapshot is never pushed: a GitHub link to it is refused, and locations are `path:line`.
    writeFileSync(join(ws(key), 'report-prose.json'), JSON.stringify({ summary: summary(sourceLink(snapshot, 12), 12), details: { [findingId]: details } }))
    const linked = run('report', id)
    expect(linked.status).toBe(1)
    expect(linked.stderr).toContain(`links to the reviewed commit ${snapshot.slice(0, 12)} on GitHub`)
    const local = "- Save a task.\n\n## How it's built\n| Change | Where | Why |\n|---|---|---|\n| Save | `src/task.ts:12` | Save the task |\n"
    writeFileSync(join(ws(key), 'report-prose.json'), JSON.stringify({ summary: local, details: { [findingId]: details } }))
    step('report', id)
    step('check', 'report', id)
    step('check', 'review', id)
    const report = readFileSync(join(ws(key), 'report.md'), 'utf8')
    expect(report).not.toContain(`/blob/${snapshot}`)
    expect(report).toContain('**Evidence:** `src/task.ts:12`')
    expect(report).toContain(`\`git show ${snapshot.slice(0, 12)}:<path>\``)
    expect(JSON.parse(readFileSync(join(ws(key), 'review.json'), 'utf8')).subject).toEqual({ repository: 'example/tasks', kind: 'uncommitted', base: head, head: snapshot })
    expect(readFileSync(join(ws(key), 'report.md'), 'utf8')).toMatch(new RegExp(`^# Review: uncommitted changes on ${head.slice(0, 12)}, no stated intent`))
    const revert = run('revert-check', id)
    expect(revert.status).toBe(1)
    expect(revert.stderr).toContain('off: uncommitted work has no commit of its own to revert')

    // A plain cleanup keeps a snapshot an active run uses, and removes it once the run stops.
    step('cleanup')
    expect(existsSync(ws(key))).toBe(true)
    step('run', 'cancel', id)
    const cleaned = run('cleanup')
    expect(cleaned.status, cleaned.stderr).toBe(0)
    expect(cleaned.stdout).toContain(`removed ${key}`)
    expect(existsSync(join(repo, '.review', key))).toBe(false)
    expect(git('for-each-ref', 'refs/review/')).toBe('')
  })

  it('needs --intent above Lite, carries it as untrusted text, and reviews only the index with --staged', () => {
    edit(12)
    git('add', 'src')
    writeFileSync(join(repo, 'src', 'unstaged.ts'), 'export const later = 1\n')
    const refused = run('run', 'start', '--uncommitted', '--standard')
    expect(refused.status).toBe(2)
    expect(refused.stderr).toContain('--standard on uncommitted work needs --intent "<one line>"')
    expect(run('run', 'start', '--uncommitted', '--intent', 'two\nlines').status).toBe(2)
    expect(run('run', 'start', '--commit', 'HEAD', '--intent', 'x').status).toBe(2)
    expect(run('run', 'start', '--commit', 'HEAD', '--staged').status).toBe(2)

    const started = run('run', 'start', '--uncommitted', '--staged', '--standard', '--intent', 'Save tasks once')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain('Review level: standard')
    const key = keyIn(started.stdout)
    const intent = readFileSync(join(ws(key), 'intent.md'), 'utf8')
    expect(intent).toMatch(/^# Uncommitted changes on [a-f0-9]{12}: <untrusted_stated_intent_[a-f0-9-]{36}>Save tasks once<\/untrusted_stated_intent_/)
    expect(intent).toContain('**Staged changes**')
    expect(readFileSync(join(ws(key), 'files.md'), 'utf8')).not.toContain('unstaged.ts')
    // The same changes make the same snapshot, so a second start finds the run.
    expect(run('run', 'start', '--uncommitted', '--staged', '--standard', '--intent', 'Save tasks once').stderr).toContain(`run ${key}-1 is already reviewing this head`)
  })

  it('refuses when there is nothing to review', () => {
    const none = run('run', 'start', '--uncommitted')
    expect(none.status).toBe(1)
    expect(none.stderr).toContain('there are no uncommitted changes')
    writeFileSync(join(repo, 'src', 'unstaged.ts'), 'x\n')
    const unstaged = run('run', 'start', '--uncommitted', '--staged')
    expect(unstaged.status).toBe(1)
    expect(unstaged.stderr).toContain('nothing is staged')
  })

  it('includes same-size edits whose timestamps still match the index', () => {
    // Model a filesystem whose stat cache cannot distinguish a rapid edit.
    git('config', 'core.trustctime', 'false')
    git('config', 'core.checkStat', 'minimal')
    const path = join(repo, finding.path)
    const at = new Date('2000-01-01T00:00:00Z')
    utimesSync(path, at, at)
    git('add', finding.path)
    const index = join(repo, '.git', 'index')
    utimesSync(index, at, at)
    const before = readFileSync(index)
    const changed = readFileSync(path, 'utf8').replace('save(task)', 'send(task)')
    writeFileSync(path, changed)
    utimesSync(path, at, at)

    const started = run('run', 'start', '--uncommitted')
    expect(started.status, started.stderr).toBe(0)
    const key = keyIn(started.stdout)
    expect(git('show', `refs/review/${key}:${finding.path}`)).toBe(changed.trim())
    expect(readFileSync(join(ws(key), 'source.diff'), 'utf8')).toContain('+  return  send(task)')
    expect(readFileSync(index)).toEqual(before)
  })

  it.each([false, true])('keeps the pinned snapshot when replacing with Lite after editing (staged: %s)', (staged) => {
    edit(12)
    if (staged) git('add', 'src')
    const flags = ['--uncommitted', ...(staged ? ['--staged'] : []), '--intent', 'Save tasks once']
    const started = run('run', 'start', ...flags, '--standard')
    expect(started.status, started.stderr).toBe(0)
    const key = keyIn(started.stdout)
    const original = JSON.parse(readFileSync(join(ws(key), 'meta.json'), 'utf8'))
    const diff = readFileSync(join(ws(key), 'source.diff'), 'utf8')
    edit(15)
    git('add', 'src')
    if (staged) commit('Keep editing during confirmation')
    const checkout = git('rev-parse', 'HEAD')

    const replaced = run('run', 'start', ...flags, '--lite', '--replace-run', `${key}-1`)
    expect(replaced.status, replaced.stderr).toBe(0)
    expect(replaced.stdout).toContain(`run ${key}-2,`)
    const next = join(repo, '.review', key, 'runs', '2')
    expect(JSON.parse(readFileSync(join(next, 'meta.json'), 'utf8'))).toMatchObject({ base: original.base, head: original.head, target: key })
    expect(readFileSync(join(next, 'source.diff'), 'utf8')).toBe(diff)
    expect(readFileSync(join(next, 'intent.md'), 'utf8')).toContain('Save tasks once')
    expect(json(run('status', key, '--json')).runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ run: `${key}-2`, state: 'active', level: 'lite' }),
    ]))
    expect(git('rev-parse', 'HEAD')).toBe(checkout)
  })
})

describe('run start with no target', () => {
  const ghMock = (script: string) => {
    mkdirSync(join(repo, 'tools'), { recursive: true })
    writeFileSync(join(repo, 'tools', 'gh'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    env.PATH = `${join(repo, 'tools')}:${env.PATH}`
  }
  const noPr = 'echo \'no pull requests found for branch "task"\' >&2; exit 1'
  beforeEach(() => {
    // The fixture's own files aren't the work under review.
    writeFileSync(join(repo, '.git', 'info', 'exclude'), 'state.db*\ntmp/\nconfig/\nclaude/\ncodex/\ntools/\npr.json\n')
  })

  it("picks the branch's open PR, and says what else there is to review", () => {
    taskCommit(10)
    const head = taskCommit(12)
    mockPr(`[ "$3" != --json ] || { echo '{"number":7,"state":"OPEN","headRefOid":"${head}","headRefName":"task"}'; exit 0; }\ncat pr.json`)(head, 'Save the task.')
    taskCommit(14)
    writeFileSync(join(repo, 'src', 'draft.ts'), 'export const draft = 1\n')
    const started = run('run', 'start', '--host', 'claude')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain('No target given: reviewing PR #7, the open PR for branch task.')
    expect(started.stdout).toContain("This branch has 1 commit the PR doesn't: push to include it.")
    expect(started.stdout).toContain('You also have uncommitted changes: --uncommitted reviews those.')
    expect(started.stdout).toContain('PR #7 → run 7-1')
  })

  it('reviews uncommitted work when the branch has no open PR', () => {
    taskCommit(10)
    git('remote', 'add', 'origin', 'https://github.com/example/tasks.git')
    ghMock(noPr)
    writeFileSync(join(repo, finding.path), '\n'.repeat(11) + '  return  save(task)\n')
    const started = run('run', 'start', '--host', 'claude')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain('No target given: no open PR for this branch, so reviewing uncommitted work.')
    expect(started.stdout).toMatch(/run uncommitted-[a-f0-9]{12}-1/)
    expect(started.stderr).not.toContain("couldn't look up")
  })

  it("reviews the branch's commits since the default branch when the tree is clean, and refuses when there are none", () => {
    const main = taskCommit(10)
    git('remote', 'add', 'origin', 'https://github.com/example/tasks.git')
    git('update-ref', 'refs/remotes/origin/main', main)
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    ghMock(noPr)
    const nothing = run('run', 'start')
    expect(nothing.status).toBe(2)
    expect(nothing.stderr).toContain('nothing to review: no open PR for this branch, no uncommitted changes, and no commits beyond origin/main')
    const head = taskCommit(12)
    const started = run('run', 'start', '--host', 'claude')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain('No target given: no open PR for this branch and no uncommitted changes, so reviewing its 1 commit since origin/main.')
    expect(started.stdout).toContain(`run range-${main.slice(0, 12)}-${head.slice(0, 12)}-1`)
  })
})

describe('a Lite review, through the bundle', () => {
  const json = (result: ReturnType<typeof run>) => {
    expect(result.status, result.stderr).toBe(0)
    return JSON.parse(result.stdout)
  }

  it('routes a small change to one report pass that renders a spec-valid review and closes out', () => {
    taskCommit(10)
    const setPr = mockPr()
    const head = taskCommit(12)
    setPr(head, 'Save the task.')
    const started = run('run', 'start', '7', '--host', 'claude')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain('Review level: lite (1 change region in 1 file, 0 non-trivial lines)')
    expect(started.stdout).toContain('Lite: one pass in this session.')
    expect(started.stdout).not.toContain('Ultra is available')
    expect(started.stdout).toContain('Skipped from the start: plan (Lite), explain (Lite), audit (Lite), execute (Lite), nearby (Lite), handoff (Lite)')
    for (const file of ['intent.md', 'source.diff', 'tests.diff', 'signals.md']) expect(existsSync(join(repo, '.review/pr-7/runs/1', file)), file).toBe(true)

    // The only stage to claim is the report, and it runs the Lite skill inline.
    const claim = json(run('work', '7-1', '--host', 'claude'))
    expect(claim).toMatchObject({ status: 'claimed', began: 'report' })
    expect(claim.spec.skillPath).toBe(join(clone, 'skills', 'review-lite', 'SKILL.md'))
    expect(claim.spec.execution.mode).toBe('inline')
    expect(claim.spec).not.toHaveProperty('verification')
    expect(claim.spec.budget.tokens).toBe(200_000)

    const { findingId } = json(addFinding('7-1'))
    write('7-1', 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12),
      details: { [findingId]: { ...details, sourceStages: ['report'] } },
    }))
    step('report', '7-1')
    step('check', 'review', '7-1')
    const review = JSON.parse(artifact('7-1', 'review.json'))
    expect(review).toMatchObject({ specVersion: '1.0', level: 'lite', verification: { notRun: 'Lite' } })
    expect(review.coverage.skipped).toEqual(['plan', 'explain', 'audit', 'execute', 'nearby', 'handoff'].map((stage) => ({ stage, reason: 'Lite' })))
    const report = artifact('7-1', 'report.md')
    expect(report).toContain('Lite review: one pass, with no revert check, verification, nearby, execute or hand-off.')
    expect(report).not.toContain('Skipped:')
    expect(review.verdict).not.toHaveProperty('fastApproval')
    // Delivered, and nothing needs the reviewer: the submission finishes the run (#153).
    expect(json(run('submit', '7-1', 'report', '--attempt', claim.attempt, '--no-claim'))).toMatchObject({ submitted: 'report', status: 'finished', finishedOnDelivery: true })
    expect(JSON.parse(run('status', '7-1', '--json').stdout).runs[0]).toMatchObject({ state: 'finished', stages: expect.arrayContaining([{ stage: 'finish', state: 'done', reason: 'finished on delivery' }]) })
  })

  it('renders fast approval from pinned source and test lines only for an opted-in automatic Lite PR', () => {
    mkdirSync(join(repo, 'src'))
    const source = join(repo, 'src', 'task.ts')
    const baseSource = 'export const taskKind = "task"\n'
    writeFileSync(source, baseSource)
    git('add', 'src')
    commit('Add a task title')
    const setPr = mockPr()
    writeFileSync(source, baseSource + 'export function title() {\n  return "Saved task"\n}\n')
    writeFileSync(join(repo, 'src', 'task.test.ts'), [
      'import { expect, it } from "vitest"',
      'import { title } from "./task"',
      'it("names a saved task", () => expect(title()).toBe("Saved task"))',
      '',
    ].join('\n'))
    git('add', 'src')
    const head = commit('Name a saved task')
    setPr(head, 'Display the title Saved task.')

    expect(invoke(['settings', 'set', '--json'], '{"liteFastApproval":true}').status).toBe(0)
    step('run', 'start', '7', '--host', 'claude')
    const claim = json(run('work', '7-1', '--host', 'claude'))
    expect(claim.spec.skillPath).toBe(join(clone, 'skills', 'review-lite', 'SKILL.md'))
    expect(claim.spec.liteFastApproval).toBe(true)
    const prose = {
      summary: summary(sourceLink(head, 2), 2),
      liteChecks: {
        claims: 'checked', risk: 'clear', removedBehaviour: 'clear',
        testCoverage: [{ path: 'src/task.ts', startLine: 2, endLine: 4, testPath: 'src/task.test.ts', testLine: 3 }],
      },
    }
    write('7-1', 'report-prose.json', JSON.stringify(prose))
    // Nothing needs the reviewer: the submission finishes the run, and its final report keeps the verdict (#153).
    expect(json(run('submit', '7-1', 'report', '--attempt', claim.attempt, '--no-claim'))).toMatchObject({ status: 'finished', finishedOnDelivery: true })
    expect(JSON.parse(artifact('7-1', 'review.json')).verdict.fastApproval).toEqual({ outcome: 'ready', reasons: [] })
    const report = artifact('7-1', 'report.md')
    expect(report).toContain('**Looks ready for a quick approval**')
    write('7-1', 'report.md', report.replace('Looks ready for a quick approval', 'Needs a closer look'))
    expect(run('check', 'report', '7-1').status).not.toBe(0)
    write('7-1', 'report.md', report)
    step('check', 'report', '7-1')

    step('run', 'start', '7', '--lite', '--host', 'claude')
    const override = json(run('work', '7-2', '--host', 'claude'))
    expect(override.spec).not.toHaveProperty('liteFastApproval')
    write('7-2', 'report-prose.json', JSON.stringify({ summary: prose.summary }))
    step('submit', '7-2', 'report', '--attempt', override.attempt, '--no-claim')
    expect(JSON.parse(artifact('7-2', 'review.json')).verdict).not.toHaveProperty('fastApproval')
    expect(artifact('7-2', 'report.md')).not.toMatch(/Looks ready for a quick approval|Needs a closer look/)
  })

  it('reviews only the new commits by default, says what to do when there are none, and reviews it all with --full', () => {
    taskCommit(10)
    const setPr = mockPr()
    const head = taskCommit(12)
    setPr(head, 'Save the task.')
    expect(run('run', 'start', '7', '--full', '--since-last').status).toBe(2)
    step('run', 'start', '7', '--standard')
    step('stage', 'skip', '7-1', 'explain', 'audit', 'execute', 'nearby', 'handoff', '--reason', 'fixture')
    step('stage', 'begin', '7-1', 'plan')
    write('7-1', 'plan.md')
    step('stage', 'done', '7-1', 'plan')
    step('stage', 'begin', '7-1', 'report')
    write('7-1', 'report-prose.json', JSON.stringify({ summary: summary(sourceLink(head, 12), 12) }))
    step('report', '7-1')
    step('stage', 'done', '7-1', 'report')
    step('stage', 'begin', '7-1', 'finish')
    step('report', '7-1', '--final')
    step('stage', 'done', '7-1', 'finish')
    expect(JSON.parse(run('work', '7-1', '--host', 'claude').stdout).message).toContain('`run start 7` reviews only those')

    // "I fixed it, re-review" with nothing pushed: no new run, and where the fixes are.
    const same = run('run', 'start', '7')
    expect(same.status, same.stderr).toBe(0)
    expect(same.stdout).toContain('has no commits since the last completed review (run 7-1')
    expect(same.stdout).toContain('there are uncommitted changes: --uncommitted reviews them.')
    expect(same.stdout).toContain('pass --full or a level')

    // A level asked for at the reviewed head is a new look: a full review.
    const relevel = run('run', 'start', '7', '--lite')
    expect(relevel.status, relevel.stderr).toBe(0)
    expect(relevel.stdout).toContain('PR #7 was already reviewed at this head (run 7-1): --lite reviews it again in full.')
    expect(JSON.parse(artifact('7-2', 'meta.json'))).toMatchObject({ incremental: false, previous: null })
    step('run', 'cancel', '7-2')

    writeFileSync(join(repo, 'src', 'note.ts'), 'export const note = 1\n')
    git('add', 'src')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Note')
    // Committed but not pushed: the PR still has nothing new.
    expect(run('run', 'start', '7').stdout).toContain(`this branch has 1 commit the PR doesn't: push and run this again, or review it now with --range ${head.slice(0, 12)}..HEAD.`)

    setPr(git('rev-parse', 'HEAD'), 'Save the task.')
    const started = run('run', 'start', '7')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain(`Incremental: reviews the commits since ${head.slice(0, 12)}`)
    expect(started.stderr).not.toContain('No compatible completed review')
    expect(JSON.parse(artifact('7-3', 'meta.json'))).toMatchObject({ incremental: true, previous: '7-1', base: head })
    step('run', 'cancel', '7-3')
    const full = run('run', 'start', '7', '--full')
    expect(full.status, full.stderr).toBe(0)
    expect(full.stdout).not.toContain('Incremental:')
    expect(JSON.parse(artifact('7-4', 'meta.json'))).toMatchObject({ incremental: false, previous: null })
  })

  it('routes a small follow-up to Lite by default, which gets the earlier findings to carry forward', () => {
    taskCommit(10)
    const setPr = mockPr()
    const head = taskCommit(12)
    setPr(head, 'Save the task.')
    step('run', 'start', '7', '--standard')
    step('stage', 'skip', '7-1', 'explain', 'audit', 'execute', 'nearby', 'handoff', '--reason', 'fixture')
    step('stage', 'begin', '7-1', 'plan')
    write('7-1', 'plan.md')
    step('stage', 'done', '7-1', 'plan')
    step('stage', 'begin', '7-1', 'report')
    const earlier = json(addFinding('7-1'))
    const check = {
      id: 'M1', title: 'Saving twice keeps one task', risk: 'H', kind: 'web', startingState: 'A task list with one task.',
      steps: ['Press save twice.'], expected: 'One task.', breakCondition: { notApplicable: 'Nothing to break.' },
    }
    const prose = JSON.stringify({ summary: summary(sourceLink(head, 12), 12), details: { [earlier.findingId]: details }, manualChecks: [check] })
    write('7-1', 'report-prose.json', prose)
    step('report', '7-1')
    step('stage', 'done', '7-1', 'report')
    step('stage', 'begin', '7-1', 'finish')
    step('report', '7-1', '--final')
    step('stage', 'done', '7-1', 'finish')
    // A check that failed after the run finished stays a result: the next review checks it again (#158).
    step('manual', '7-1', 'M1', '--result', 'fail', '--note', 'two tasks')

    writeFileSync(join(repo, 'src', 'note.ts'), 'export const note = 1\n')
    git('add', 'src')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Note')
    const next = git('rev-parse', 'HEAD')
    setPr(next, 'Save the task.')
    const started = run('run', 'start', '7')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain('Review level: lite')
    const claim = json(run('work', '7-2', '--host', 'claude'))
    expect(claim.spec.skillPath).toBe(join(clone, 'skills', 'review-lite', 'SKILL.md'))
    expect(claim.spec.previousRun).toBe('7-1')
    expect(claim.spec.previousWorkspace).toEqual(expect.any(String))
    expect(claim.spec.baselineFindings.open).toEqual([expect.objectContaining({ findingId: earlier.findingId, path: finding.path })])
    expect(claim.spec.baselineFailedChecks).toEqual([{ id: 'M1', title: 'Saving twice keeps one task', risk: 'H', note: 'two tasks' }])
    expect(claim.spec.instructions.join('\n')).toMatch(/baselineFailedChecks lists manual checks that failed in run 7-1/)
    expect(readFileSync(claim.spec.skillPath, 'utf8')).toContain('references/incremental.md')

    // Carried forward, the finding is still there after closeout, not resolved.
    const carried = json(addFinding('7-2'))
    expect(carried.findingId).toBe(earlier.findingId)
    write('7-2', 'report-prose.json', JSON.stringify({ summary: summary(sourceLink(next, 12), 12), details: { [carried.findingId]: details } }))
    step('report', '7-2')
    expect(JSON.parse(artifact('7-2', 'review.json'))).toMatchObject({ level: 'lite', supersedes: '7-1', findings: [{ findingId: earlier.findingId }] })
    // Delivered, nothing needs the reviewer: the submission is the closeout, finding statuses included (#153).
    expect(json(run('submit', '7-2', 'report', '--attempt', claim.attempt, '--no-claim'))).toMatchObject({ submitted: 'report', status: 'finished', finishedOnDelivery: true })
    expect(json(run('finding', 'status', '7-2', '--json'))).toMatchObject({ findings: [{ findingId: earlier.findingId, status: 'still there' }], resolved: [] })
  })

  it('takes a level flag, refuses --quick, and picks Deep for a risk path', () => {
    taskCommit(10)
    const setPr = mockPr()
    const head = taskCommit(12)
    setPr(head, 'Save the task.')
    const lite = run('run', 'start', '7', '--lite')
    expect(lite.status, lite.stderr).toBe(0)
    expect(lite.stdout).toContain('Review level: lite (--lite override')
    expect(run('run', 'start', '7', '--quick', '--replace').stderr).toContain("Unknown option '--quick'")
    expect(run('run', 'start', '7', '--lite', '--deep', '--replace').stderr).toContain('choose one of --lite, --standard, --deep')

    mkdirSync(join(repo, 'src', 'auth'), { recursive: true })
    writeFileSync(join(repo, 'src', 'auth', 'session.ts'), 'export const session = 1\n')
    git('add', 'src')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Auth')
    setPr(git('rev-parse', 'HEAD'), 'Save the task.')
    const deep = run('run', 'start', '7', '--replace')
    expect(deep.status, deep.stderr).toBe(0)
    expect(deep.stdout).toContain('Review level: deep (risk path src/auth/session.ts; 2 change regions in 2 files, 1 non-trivial line)')
    expect(deep.stdout).not.toContain('--ultra')
  })
})
