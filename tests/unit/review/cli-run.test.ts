import { dropOwnershipColumns } from '../../fixtures/state-schema'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { recordDecision, recordLifecycle } from '../../../scripts/review/lifecycle'
import { CSV_COLUMNS, statsProblems } from '../../../scripts/review/stats-export'
import { ensureRepo } from '../../../scripts/review/db'
import { getRun, reviewRecordOf, runsOf, saveReviewRecord } from '../../../scripts/review/run-records'
import { stageStep, startRun } from '../../../scripts/review/run-lifecycle'
import { usageOf } from '../../../scripts/review/history'
import { seedRun } from '../tui/seed'
import { codeReview } from '../tui/fixtures'
import { useCliRepo, bundle, repo, tmp, env, invoke, run, finding, addFinding, openState, findingsFor, seed, write, step, taskCommit, sourceLink, summary, details, intent, git, commit, artifact, mockPr } from './cli-harness'

useCliRepo()

describe('a run, through the CLI', () => {
  it('fences out every session but the one that owns a run (the headless launcher\'s, #158)', () => {
    const owner = '37bfc437-c05d-4f2c-9441-91b897c25f24'
    const other = '63ff0c60-e451-4b52-8346-ee966cec81ba'
    const r = seed({ coordinatorSession: owner })
    const as = (session: string | undefined, ...args: string[]) => {
      if (session) env.REVIEWKIT_SESSION = session
      else delete env.REVIEWKIT_SESSION
      try { return run(...args) } finally { delete env.REVIEWKIT_SESSION }
    }
    expect(as(other, 'stage', 'begin', r.id, 'plan').stderr).toContain('another coordinator owns this run')
    expect(as(undefined, 'stage', 'begin', r.id, 'plan').status).toBe(1)
    expect(as(owner, 'stage', 'begin', r.id, 'plan').status).toBe(0)
    write(r.id, 'plan.md')
    expect(as(other, 'stage', 'done', r.id, 'plan').status).toBe(1)
    expect(as(owner, 'stage', 'done', r.id, 'plan').status).toBe(0)
    expect(as(owner, 'stage', 'begin', r.id, 'explain').status).toBe(0)
    expect(as(other, 'stage', 'fail', r.id, 'explain').status).toBe(1)
    // Nothing hands an owned run to another session: the commands that did are gone.
    for (const gone of [['run', 'resume', r.id], ['run', 'wait', r.id, '--reason', 'reviewer']]) {
      const result = as(other, ...gone)
      expect(result.status).toBe(2)
      expect(result.stdout + result.stderr).not.toContain(`usage: reviewkit run ${gone[1]}`)
    }
    expect(as(other, 'stage', 'begin', r.id, 'plan', '--session', other).stderr).toContain("Unknown option '--session'")
    const status = JSON.parse(run('status', r.id, '--json').stdout).runs[0]
    expect(status).toMatchObject({ state: 'active', coordinatorSession: owner })
    expect(status.stages).toEqual(expect.arrayContaining([expect.objectContaining({ stage: 'explain', state: 'running' })]))
  })
  it("marks the PR folder with its state database, and won't start there from another one", () => {
    taskCommit(12)
    const view = mockPr()
    view(taskCommit(13), '')
    step('run', 'start', '7')
    const marker = join(repo, '.review', 'pr-7', '.state-db')
    expect(readFileSync(marker, 'utf8').trim()).toBe(realpathSync(join(repo, 'state.db')))
    step('run', 'cancel', '7-1')
    env.REVIEWKIT_STATE_DB = join(repo, 'other.db')
    const other = run('run', 'start', '7')
    expect(other.status).toBe(1)
    expect(other.stderr).toContain('holds runs recorded in another state database')
    expect(readdirSync(join(repo, '.review', 'pr-7', 'runs'))).toEqual(['1'])
  })

  it('ignores an ambient session for start and cancel: an interactive run belongs to no session', () => {
    taskCommit(12)
    const view = mockPr()
    view(taskCommit(13), '')
    env.REVIEWKIT_SESSION = '37bfc437-c05d-4f2c-9441-91b897c25f24'
    expect(run('run', 'start', '7', '--session', 'invalid').stderr).toContain("Unknown option '--session'")
    step('run', 'start', '7')
    expect(JSON.parse(run('status', '7-1', '--json').stdout).runs[0]).not.toHaveProperty('coordinatorSession')
    expect(run('run', 'cancel', '7-1', '--quick').stderr).toContain("Unknown option '--quick'")
    step('run', 'cancel', '7-1')
  })
  it('refuses filing and dismissal on an interrupted run', () => {
    const r = seed()
    const { findingId } = JSON.parse(addFinding(r.id).stdout)
    const { db } = openState()
    db.prepare("UPDATE runs SET state = 'interrupted' WHERE key = ?").run(r.key)
    db.close()
    for (const action of [['file'], ['dismiss', '--kind', 'not-worth-it']]) {
      const result = run('finding', action[0], r.id, findingId, ...action.slice(1))
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('is interrupted')
    }
  })

  it('reopens a decided finding, and says where each decision came from (#158)', () => {
    const r = seed()
    const { findingId } = JSON.parse(addFinding(r.id).stdout)
    const { db } = openState()
    try {
      for (const stage of ['plan', 'explain', 'audit'] as const) {
        stageStep(db, r.key, 'begin', stage)
        stageStep(db, r.key, 'done', stage)
      }
      for (const stage of ['execute', 'nearby'] as const) stageStep(db, r.key, 'skip', stage, 'off')
      stageStep(db, r.key, 'begin', 'report')
      stageStep(db, r.key, 'done', 'report')
    } finally { db.close() }
    const none = run('finding', 'reopen', r.id, findingId)
    expect(none.status).toBe(1)
    expect(none.stderr).toContain(`no decision on ${findingId} in run ${r.id} to undo`)
    expect(run('finding', 'reopen', r.id, findingId, '--reason', 'x').status).toBe(2)
    expect(run('finding', 'reopen', r.id).status).toBe(2)
    step('finding', 'dismiss', r.id, findingId, '--kind', 'not-worth-it')
    expect(run('finding', 'status', r.id).stdout).toContain(`${findingId}  unknown, dismissed (not-worth-it)`)
    expect(run('finding', 'status', r.id).stdout).toMatch(/dismissed \(not-worth-it\).*  via the CLI\n/)
    // From an agent's shell, it says which host.
    env.CLAUDECODE = '1'
    expect(run('finding', 'file', r.id, findingId, '--reason', 'https://example.com/1').status).toBe(0)
    expect(run('finding', 'status', r.id).stdout).toMatch(/filed.*\(https:\/\/example.com\/1\)  via Claude Code\n/)
    const reopened = run('finding', 'reopen', r.id, findingId)
    expect(reopened.status, reopened.stderr).toBe(0)
    expect(reopened.stdout).toBe(`run ${r.id}: 1 finding reopened: open again, as if never decided
`)
    // status <run> lists what was done to the run, oldest first, with where each came from (#158).
    const lines = run('status', r.id).stdout.split('\n')
    expect(lines.filter((line) => / via /.test(line)).map((line) => line.replace(/^  \d{4}-\d\d-\d\d \d\d:\d\d  /, ''))).toEqual([
      `dismissed ${findingId} (not-worth-it)  via the CLI`,
      `filed ${findingId} (https://example.com/1)  via Claude Code`,
      `reopened ${findingId}  via Claude Code`,
    ])
    expect(JSON.parse(run('status', r.id, '--json').stdout).runs[0].actions.map((a: { kind: string; via: string }) => [a.kind, a.via])).toEqual([['dismiss', 'the CLI'], ['file', 'Claude Code'], ['reopen', 'Claude Code']])
    const status = JSON.parse(run('finding', 'status', r.id, '--json').stdout)
    expect(status.findings[0]).toMatchObject({ findingId, decision: null })
    expect(status.findings[0]).not.toHaveProperty('decidedBy')
  })

  it('lists a run\'s manual checks and records a result, as JSON too, and refuses what it must (#158)', () => {
    const r = seed()
    const check = {
      id: 'M1', title: 'Offline retry', risk: 'H', kind: 'web', startingState: 'Signed in.', steps: ['Save offline'], expected: 'One task.',
      breakCondition: { notApplicable: 'No other path.' },
    }
    const ws = join(repo, r.workspace)
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'report-prose.json'), JSON.stringify({ trivial: 'Trivial.', manualChecks: [check] }))
    const early = run('manual', r.id, 'M1', '--result', 'pass')
    expect(early.status).toBe(1)
    expect(early.stderr).toContain('has no completed report yet')
    const { db } = openState()
    try {
      for (const stage of ['plan', 'explain', 'audit'] as const) {
        stageStep(db, r.key, 'begin', stage)
        stageStep(db, r.key, 'done', stage)
      }
      for (const stage of ['execute', 'nearby'] as const) stageStep(db, r.key, 'skip', stage, 'off')
      stageStep(db, r.key, 'begin', 'report')
      stageStep(db, r.key, 'done', 'report')
    } finally { db.close() }
    expect(run('manual', r.id).stdout).toBe(`run ${r.id}: 1 manual check, 1 without a result\nM1  pending  [H] Offline retry\n`)
    expect(run('manual', r.id, 'M1').status).toBe(2)
    expect(run('manual', r.id, '--result', 'pass').status).toBe(2)
    const bad = run('manual', r.id, 'M1', '--result', 'maybe')
    expect(bad.status).toBe(2)
    expect(bad.stderr).toContain('unknown --result maybe: use one of pass, fail, skip')
    const noNote = run('manual', r.id, 'M1', '--result', 'fail')
    expect(noNote.status).toBe(1)
    expect(noNote.stderr).toContain('a fail needs --note')
    expect(run('manual', r.id, 'M9', '--result', 'pass').stderr).toContain(`run ${r.id} has no manual check M9; its checks are M1`)
    env.CODEX_THREAD_ID = 'thread'
    const recorded = run('manual', r.id, 'M1', '--result', 'fail', '--note', 'Two tasks.')
    expect(recorded.status, recorded.stderr).toBe(0)
    expect(recorded.stdout).toBe(`run ${r.id}: M1 recorded as fail (Two tasks.)\n`)
    expect(run('manual', r.id).stdout).toContain('M1  fail     [H] Offline retry  (Two tasks.)  via Codex\n')
    const listed = JSON.parse(run('manual', r.id, '--json').stdout)
    expect(listed).toMatchObject({ run: r.id, checks: [{ id: 'M1', status: 'fail', note: 'Two tasks.', from: 'recorded', by: { via: 'Codex' } }] })
    // Never in the run's files.
    expect(JSON.parse(readFileSync(join(ws, 'report-prose.json'), 'utf8')).manualChecks[0]).not.toHaveProperty('result')
  })

  it('prints the guide, and the prompt that hands a run to your agent, and closeout and run finish point to it (#158)', () => {
    const guide = run('guide', 'agent')
    expect(guide.status, guide.stderr).toBe(0)
    expect(guide.stdout).toMatch(/^ReviewKit \S+: discussing a review in your agent \(reviewkit guide agent\)\n/)
    expect(run('guide', 'agent', 'extra').status).toBe(2)
    expect(run('guide').status).toBe(2)
    const r = seedRun(env.REVIEWKIT_STATE_DB!, repo, codeReview())
    const prompt = run('guide', 'run', r.id)
    expect(prompt.status, prompt.stderr).toBe(0)
    expect(prompt.stdout).toMatch(new RegExp(`^ReviewKit run ${r.id}: PR #7 in a local repository with no origin, checked out at `))
    expect(prompt.stdout.trimEnd().split('\n').at(-1)).toBe("Use the ReviewKit skill. If you don't have it, run `reviewkit guide agent` first.")
    expect(run('guide', 'run', r.id, '--with-report').stdout).toContain("The report, for a session that can't run reviewkit:")
    const closeout = run('closeout', r.id)
    expect(closeout.status, closeout.stderr).toBe(0)
    expect(closeout.stdout.trimEnd().split('\n').at(-1)).toBe(`Discuss it in Claude or Codex: \`reviewkit guide run ${r.id}\` prints a prompt to paste.`)
    const active = seed()
    const early = run('guide', 'run', active.id)
    expect(early.status).toBe(1)
    expect(early.stderr).toContain(`run ${active.id} has no report yet`)
  })

  it('posts a review and files an issue draft only with the token of the text it printed, once, through gh (#158)', () => {
    const r = seedRun(env.REVIEWKIT_STATE_DB!, repo, { ...codeReview(), findings: codeReview().findings.map((f, i) => i === 1 ? { ...f, draft: 'Draft: `issues/retry.md`' } : f) })
    mkdirSync(join(repo, 'tools'))
    // A stand-in for gh: it logs each call and its stdin, and answers as GitHub's API would. This repository has no
    // origin, so the PR's repository is the one \`gh pr view\` finds (not logged: it sends nothing).
    writeFileSync(join(repo, 'tools', 'gh'), `#!/bin/sh\nif [ "$1" = pr ]; then echo '{"url":"https://github.com/example/tasks/pull/7"}'; exit 0; fi\nprintf '%s ' "$@" >> "${join(repo, 'gh.log')}"\necho >> "${join(repo, 'gh.log')}"\ncase "$*" in *--input*) cat > "${join(repo, 'gh.stdin')}";; esac\ncase "$*" in *labels*) echo '{}';; */issues\\ *) echo '{"html_url":"https://github.com/example/tasks/issues/41"}';; *) echo '{"html_url":"https://github.com/example/tasks/pull/7#issuecomment-9"}';; esac\n`, { mode: 0o755 })
    env.PATH = `${join(repo, 'tools')}:${env.PATH}`
    const preview = run('post', r.id)
    expect(preview.status, preview.stderr).toBe(0)
    const json = JSON.parse(run('post', r.id, '--json').stdout)
    expect(preview.stdout).toBe([
      `reviewkit post ${r.id} would post this comment on PR #7 in example/tasks:`, `----- begin ${json.token} -----`, json.body.trimEnd(), `----- end ${json.token} -----`,
      `Posting records ${json.files.join(', ')} as filed (PR comment).`, `To post exactly this, run: reviewkit post ${r.id} --confirm ${json.token}`, '',
    ].join('\n'))
    // Previewing sends nothing.
    expect(existsSync(join(repo, 'gh.log'))).toBe(false)
    const wrong = run('post', r.id, '--confirm', '0000000000')
    expect(wrong.status).toBe(1)
    expect(wrong.stderr).toContain('reviewkit post refused: the comment, where it goes or what it records changed since that token was printed, or the token is wrong')
    expect(run('post', r.id, '--confirm', '').status).toBe(2)
    expect(existsSync(join(repo, 'gh.log'))).toBe(false)
    env.CODEX_THREAD_ID = 'thread'
    const posted = run('post', r.id, '--confirm', json.token)
    expect(posted.status, posted.stderr).toBe(0)
    expect(posted.stdout).toBe(`run ${r.id}: posted on PR #7: https://github.com/example/tasks/pull/7#issuecomment-9\nrecorded ${json.files.join(', ')} as filed\n`)
    expect(readFileSync(join(repo, 'gh.log'), 'utf8')).toBe('api --hostname github.com --method POST repos/example/tasks/issues/7/comments --input - \n')
    expect(JSON.parse(readFileSync(join(repo, 'gh.stdin'), 'utf8'))).toEqual({ body: json.body })
    const again = run('post', r.id, '--confirm', json.token)
    expect(again.status).toBe(1)
    expect(again.stderr).toContain('already posted with this token: https://github.com/example/tasks/pull/7#issuecomment-9')
    const { db } = openState()
    try {
      const decisions = db.prepare("SELECT s.status, s.reason, a.host FROM finding_status s JOIN run_actions a ON a.run = s.run AND a.subject = s.finding_id AND a.kind = 'file' WHERE s.run = ? AND s.kind = 'decision'").all(r.key)
      expect(decisions).toHaveLength(json.files.length)
      expect(new Set(decisions.map((d) => JSON.stringify(d)))).toEqual(new Set([JSON.stringify({ status: 'filed', reason: 'PR comment https://github.com/example/tasks/pull/7#issuecomment-9', host: 'codex' })]))
    } finally { db.close() }
    // An issue draft: listed, previewed with the label the repository has, filed once.
    mkdirSync(join(repo, r.workspace, 'issues'), { recursive: true })
    writeFileSync(join(repo, r.workspace, 'issues', 'retry.md'), '# Retries save twice\n\nRetry a save offline.\n')
    const findingId = codeReview().findings[1].findingId
    expect(run('issue', r.id).stdout).toBe(`run ${r.id}: 1 issue draft, 1 not filed\n  retry.md  Retries save twice  (${findingId})\n`)
    const issue = JSON.parse(run('issue', r.id, 'retry.md', '--json').stdout)
    expect(issue).toMatchObject({ title: 'Retries save twice', body: 'Retry a save offline.\n', label: 'found-in-review', files: [findingId] })
    expect(run('issue', r.id, '--confirm', issue.token).status).toBe(2)
    const filed = run('issue', r.id, 'retry.md', '--confirm', issue.token)
    expect(filed.status, filed.stderr).toBe(0)
    expect(filed.stdout).toBe(`run ${r.id}: filed issues/retry.md: https://github.com/example/tasks/issues/41\nrecorded ${findingId} as filed\n`)
    expect(JSON.parse(readFileSync(join(repo, 'gh.stdin'), 'utf8'))).toEqual({ title: 'Retries save twice', body: 'Retry a save offline.\n', labels: ['found-in-review'] })
    expect(readFileSync(join(repo, r.workspace, 'issues', 'retry.md'), 'utf8')).toMatch(/\nFiled: https:\/\/github.com\/example\/tasks\/issues\/41\n$/)
    expect(run('issue', r.id).stdout).toContain('filed: https://github.com/example/tasks/issues/41')
  })

  it('refuses a dismissal without a valid --kind, and a contradicted one that cites no path:line', () => {
    const r = seed()
    const { findingId } = JSON.parse(addFinding(r.id).stdout)
    const missing = run('finding', 'dismiss', r.id, findingId, '--reason', 'Intended.')
    expect(missing.status).toBe(2)
    expect(missing.stderr).toContain('finding dismiss needs --kind: one of contradicted, decided, not-worth-it')
    const invalid = run('finding', 'dismiss', r.id, findingId, '--kind', 'wrong')
    expect(invalid.status).toBe(2)
    expect(invalid.stderr).toContain('unknown --kind wrong: use one of contradicted, decided, not-worth-it')
    const uncited = run('finding', 'dismiss', r.id, findingId, '--kind', 'contradicted', '--reason', 'The caller checks it.')
    expect(uncited.status).toBe(2)
    expect(uncited.stderr).toContain('--kind contradicted needs a --reason that cites the code that handles it as path:line')
    expect(run('finding', 'dismiss', r.id, findingId, '--kind', 'decided').stderr).toContain('--kind decided needs a --reason')
    const filed = run('finding', 'file', r.id, findingId, '--kind', 'decided')
    expect(filed.status).toBe(2)
    expect(filed.stderr).toContain('--kind is only for finding dismiss')
    expect(run('finding', 'remove', r.id, findingId, '--kind', 'decided').status).toBe(2)
  })

  it('suggests a non-findings entry when a point is dismissed on a second PR, until the project has it', () => {
    /** Walk a seeded run to its finish stage, or finish it, recording the lifecycle. */
    const walk = (key: number, done: boolean) => {
      const { db } = openState()
      try {
        if (done) stageStep(db, key, 'done', 'finish', undefined, { beforeDone: (current) => recordLifecycle(db, current) })
        else {
          for (const stage of ['plan', 'explain', 'audit'] as const) {
            stageStep(db, key, 'begin', stage)
            stageStep(db, key, 'done', stage)
          }
          for (const stage of ['execute', 'nearby'] as const) stageStep(db, key, 'skip', stage, 'off')
          stageStep(db, key, 'begin', 'report')
          stageStep(db, key, 'done', 'report')
          stageStep(db, key, 'skip', 'handoff', 'off')
          stageStep(db, key, 'begin', 'finish')
        }
      } finally { db.close() }
    }
    const first = seed()
    const earlier = JSON.parse(addFinding(first.id).stdout)
    walk(first.key, false)
    const opened = openState()
    try {
      recordDecision(opened.db, getRun(opened.db, opened.repoId, first.id)!, [earlier.findingId], 'dismissed', 'Retried in src/queue.ts:12.', 'contradicted')
    } finally { opened.db.close() }
    walk(first.key, true)

    const second = seed({ pr: 8 })
    const saved = JSON.parse(addFinding(second.id, { ...finding, path: 'src/other.ts' }).stdout)
    const other = JSON.parse(addFinding(second.id, { ...finding, quote: 'let x' }).stdout)
    walk(second.key, false)
    const entry = '## Retry safety: `return save(task)`\nDismissed as not a problem on PRs #7 and #8 (src/other.ts, src/task.ts):\n' +
      '- #7 (contradicted): Retried in src/queue.ts:12.\n- #8 (decided): https://example.com/adr/7'
    const dismissed = run('finding', 'dismiss', second.id, saved.findingId, '--kind', 'decided', '--reason', 'https://example.com/adr/7')
    expect(dismissed.status, dismissed.stderr).toBe(0)
    expect(dismissed.stdout).toBe(`run ${second.id}: 1 finding dismissed (decided)\n\n` +
      'Dismissed on two or more PRs now. Suggested entry for .reviewkit/org/non-findings.md; if it holds, add it (reviewkit status --verbose lists every suggestion):\n\n' +
      `${entry}\n`)
    expect(run('finding', 'dismiss', second.id, other.findingId, '--kind', 'not-worth-it').stdout).toBe(`run ${second.id}: 1 finding dismissed (not-worth-it)\n`)
    walk(second.key, true)

    const verbose = run('status', '--verbose')
    expect(verbose.status, verbose.stderr).toBe(0)
    expect(verbose.stdout).toContain(`If one holds, add it to .reviewkit/org/non-findings.md.\n\n${entry}\n`)
    const exported = JSON.parse(run('status', '--json').stdout)
    expect(statsProblems(exported)).toEqual([])
    expect(exported.nonFindingSuggestions).toMatchObject([{ rule: finding.rule, entry, dismissals: [{ pr: 7 }, { pr: 8, findingId: saved.findingId }] }])

    mkdirSync(join(repo, '.reviewkit', 'org'), { recursive: true })
    writeFileSync(join(repo, '.reviewkit', 'org', 'non-findings.md'), `# Non-findings\n\n${entry}\n`)
    expect(run('status', '--verbose').stdout).not.toContain('Suggested non-findings')
    expect(JSON.parse(run('status', '--json').stdout).nonFindingSuggestions).toEqual([])
    expect(run('finding', 'dismiss', second.id, saved.findingId, '--kind', 'decided', '--reason', 'https://example.com/adr/7').stdout)
      .toBe(`run ${second.id}: 1 finding dismissed (decided)\n`)
  })

  it('removes the unactivated workspace and reports cancellation during setup', () => {
    taskCommit(12)
    const view = mockPr()
    view(taskCommit(13), '')
    const hook = join(repo, 'cancel-after-install.cjs')
    writeFileSync(hook, `
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const rename = fs.renameSync
fs.renameSync = (from, to) => {
  rename(from, to)
  if (String(to).endsWith('/pr-7/runs/1')) {
    const env = { ...process.env }
    delete env.NODE_OPTIONS
    execFileSync(process.execPath, [process.argv[1], 'run', 'cancel', '7-1'], { env })
  }
}
require('node:module').syncBuiltinESMExports()
`)
    env.NODE_OPTIONS = '--require=' + hook
    const result = run('run', 'start', '7')
    delete env.NODE_OPTIONS
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('run 7-1 was cancelled during workspace setup')
    expect(result.stderr).not.toContain('retry run start')
    expect(existsSync(join(repo, '.review', 'pr-7', 'runs', '1'))).toBe(false)
    expect(JSON.parse(run('status', '7-1', '--json').stdout).runs[0]).toMatchObject({ disposition: 'cancelled' })
  })

  it('keeps an installed workspace id after the setup process is killed', () => {
    taskCommit(12)
    const view = mockPr()
    view(taskCommit(13), '')
    const hook = join(repo, 'kill-after-install.cjs')
    writeFileSync(hook, `
const fs = require('node:fs')
const rename = fs.renameSync
fs.renameSync = (from, to) => {
  rename(from, to)
  if (String(to).endsWith('/pr-7/runs/1')) process.kill(process.pid, 'SIGKILL')
}
require('node:module').syncBuiltinESMExports()
`)
    env.NODE_OPTIONS = '--require=' + hook
    expect(run('run', 'start', '7').signal).toBe('SIGKILL')
    delete env.NODE_OPTIONS
    expect(artifact('7-1', 'intent.md')).toContain('Save task')
    if (process.platform !== 'linux') {
      const { db } = openState()
      db.prepare("UPDATE runs SET created_at = '2000-01-01' WHERE id = '7-1'").run()
      db.close()
    }
    step('run', 'start', '7')
    expect(artifact('7-2', 'intent.md')).toContain('Save task')
    expect(JSON.parse(run('status', '7-1', '--json').stdout).runs[0]).toMatchObject({
      state: 'abandoned', disposition: 'setup failed',
    })
  })

  it('cancels a specific run and replaces it across bases without cancelling a competing review', () => {
    const base = taskCommit(12)
    const view = mockPr()
    const baseline = taskCommit(13)
    const prior = seed({ base, mergeBase: base, head: baseline })
    write(prior.id, 'report.md', 'Previous report')
    const { db, repoId } = openState()
    db.prepare("UPDATE runs SET state = 'finished' WHERE key = ?").run(prior.key)
    db.prepare('INSERT INTO usage (run, level, diff_bytes, input_tokens) VALUES (?, ?, ?, ?)').run(prior.key, 'standard', 12, 34)
    db.close()
    const head = taskCommit(14)
    view(head, '')
    step('run', 'start', '7')
    write('7-2', 'plan.md', 'Prepared work')
    expect(addFinding('7-2').status).toBe(0)
    step('run', 'cancel', '7-2')
    expect(artifact('7-2', 'plan.md')).toBe('Prepared work')
    step('run', 'start', '7', '--since-last')
    const conflict = run('run', 'start', '7', '--since-last', '--replace-run', '7-2')
    expect(conflict.status).toBe(1)
    expect(conflict.stderr).toContain('7-3')
    step('run', 'cancel', '7-3')
    step('run', 'start', '7', '--since-last', '--replace-run', '7-2')
    const { db: saved } = openState()
    try {
      expect(getRun(saved, repoId, '7-4')).toMatchObject({ base: baseline, incremental: true })
      expect(getRun(saved, repoId, '7-2')).toMatchObject({ state: 'abandoned', disposition: 'cancelled', replacedBy: '7-4' })
      expect(getRun(saved, repoId, '7-3')).toMatchObject({ state: 'abandoned', disposition: 'cancelled' })
      expect(findingsFor(saved, repoId, '7-2')).toHaveLength(1)
      expect(usageOf(saved, prior.key)?.inputTokens).toBe(34)
    } finally { saved.close() }
    expect(run('run', 'cancel', prior.id).status).toBe(1)
  })

  it('moves through its stages in order, and refuses steps out of order', () => {
    const r = seed({ skip: { execute: 'Quick', nearby: 'Quick' } })
    expect(run('next', r.id).stdout).toBe('plan, explain\n')
    const early = run('stage', 'begin', r.id, 'audit')
    expect(early.status).toBe(1)
    expect(early.stderr).toBe('reviewkit stage refused: audit needs plan done or skipped first\n')

    expect(run('stage', 'begin', r.id, 'plan').stdout).toMatch(/^PR #7: plan stage, attempt [0-9a-f-]{36} \(run 7-1; next: explain\)\n$/)
    const noFile = run('stage', 'done', r.id, 'plan')
    expect(noFile.status).toBe(1)
    expect(noFile.stderr).toMatch(/^reviewkit stage refused: plan has no plan\.md in \.review\/pr-7\/runs\/1/)
    write(r.id, 'plan.md')
    expect(run('stage', 'done', r.id, 'plan').status).toBe(0)
    expect(run('stage', 'begin', r.id, 'explain').status).toBe(0)
    expect(run('next', r.id).stdout).toBe('audit (running: explain)\n')
    expect(run('stage', 'skip', r.id, 'handoff').status).toBe(2) // needs --reason
    expect(run('stage', 'skip', r.id, 'handoff', '--reason', 'declined').stdout).toMatch(/handoff skipped/)

    const status = JSON.parse(run('status', '7', '--json').stdout)
    expect(status.runs[0]).toMatchObject({ run: '7-1', state: 'active', workspace: '.review/pr-7/runs/1' })
    expect(status.runs[0].stages.find((s: { stage: string }) => s.stage === 'execute')).toEqual({ stage: 'execute', state: 'skipped', reason: 'Quick' })
    expect(run('status', '7').stdout).toMatch(/^run 7-1 {2}active {2}standard {2}head h {2}\.review\/pr-7\/runs\/1 · next: audit\n {2}plan done · explain running/)
  })

  it('marks an older active run stale once a newer run of the PR starts', () => {
    seed()
    seed({ head: 'newer' })
    expect(JSON.parse(run('status', '7', '--json').stdout).runs.map((r: { run: string; state: string }) => `${r.run} ${r.state}`)).toEqual([
      '7-2 active',
      '7-1 stale',
    ])
  })

  it("never reads or changes an earlier run's files when a later run of the PR is trimmed or checked", () => {
    const first = seed()
    for (const f of ['plan.md', 'explain.md', 'report.md', 'meta.json', 'source.diff']) write(first.id, f, `first ${f}`)
    const hash = (dir: string) =>
      createHash('sha256').update(readdirSync(dir).sort().map((f) => `${f}\0${readFileSync(join(dir, f), 'utf8')}`).join('\0')).digest('hex')
    const before = hash(join(repo, first.workspace))
    const second = seed({ head: 'newer' })
    for (const f of ['report.md', 'source.diff']) write(second.id, f, `second ${f}`)
    run('check', 'report', second.id)
    expect(run('cleanup', '--trim', second.id).status).toBe(0)
    expect(readdirSync(join(repo, second.workspace))).toEqual(['report.md'])
    expect(hash(join(repo, first.workspace))).toBe(before)
  })

  it('validates and records findings from stdin and returns the same ID on retry', () => {
    const { id } = seed()
    const invalid = addFinding(id, { ...finding, endLine: 11 })
    expect(invalid.status).toBe(2)
    expect(invalid.stderr).toMatch(/line range/)
    const unicode = { ...finding, evidence: 'Retry after a lost response for task 🧪.' }
    const result = addFinding(id, unicode)
    expect(result.status, result.stderr).toBe(0)
    const saved = JSON.parse(result.stdout)
    expect(saved).toMatchObject({ ...unicode, findingId: expect.any(String) })
    expect(JSON.parse(addFinding(id, unicode).stdout)).toEqual(saved)
    const { db, repoId } = openState()
    try {
      expect(findingsFor(db, repoId, id)).toEqual([saved])
    } finally {
      db.close()
    }
  })

  it('records a batch of findings in one call, and rejects the whole batch when one item is invalid (#86)', () => {
    const { id } = seed()
    const second = { ...finding, rule: 'Second rule', category: 'Test improvement' }
    const invalid = addFinding(id, [finding, { ...second, risk: 'X' }])
    expect(invalid.status).toBe(2)
    expect(invalid.stderr).toContain('item 2 of 2: risk must be H, M or L')
    expect(addFinding(id, []).status).toBe(2)
    const { db, repoId } = openState()
    try {
      expect(findingsFor(db, repoId, id)).toEqual([])
      const result = addFinding(id, [finding, second])
      expect(result.status, result.stderr).toBe(0)
      const saved = JSON.parse(result.stdout)
      expect(saved).toMatchObject([{ ...finding, findingId: expect.any(String) }, { ...second, findingId: expect.any(String) }])
      expect(findingsFor(db, repoId, id)).toEqual(saved)
      // A corrected retry of the same batch returns the same findings.
      expect(JSON.parse(addFinding(id, [finding, second]).stdout)).toEqual(saved)
      // One object still prints one object, and update takes one finding only.
      expect(JSON.parse(addFinding(id).stdout)).toEqual(saved[0])
      expect(invoke(['finding', 'update', id, saved[0].findingId, '--json'], JSON.stringify([finding])).status).toBe(2)
    } finally {
      db.close()
    }
  })

  it('rejects unpaired surrogates on both submissions without persisting a finding', () => {
    const { id } = seed()
    for (const field of ['path', 'quote', 'rule', 'evidence']) {
      const invalid = { ...finding, [field]: '\ud800' }
      for (const attempt of [addFinding(id, invalid), addFinding(id, invalid)]) {
        expect(attempt.status, field).toBe(2)
        expect(attempt.stderr).toContain(`${field} must contain well-formed Unicode`)
      }
    }
    const { db, repoId } = openState()
    try {
      expect(findingsFor(db, repoId, id)).toEqual([])
    } finally {
      db.close()
    }
  })

  it('returns one ID and persists one row when CLI submissions race', async () => {
    const { id } = seed()
    const submit = () => new Promise<string>((resolve, reject) => {
      const args = ['--disable-warning=ExperimentalWarning', bundle, 'finding', 'add', id, '--json']
      const child = execFile(process.execPath, args, { cwd: repo, env }, (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      })
      child.stdin!.on('error', reject).end(JSON.stringify(finding))
    })
    const outputs = await Promise.all(Array.from({ length: 8 }, submit))
    const saved = JSON.parse(outputs[0])
    expect(saved).toEqual({ ...finding, findingId: expect.any(String) })
    for (const output of outputs) expect(JSON.parse(output)).toEqual(saved)
    const { db, repoId } = openState()
    try {
      expect(findingsFor(db, repoId, id)).toEqual([saved])
    } finally {
      db.close()
    }
  })

  it('carries a moved finding into both incremental artifacts after trim', () => {
    const head = taskCommit(12)
    const first = seed({ base: head, head, skip: { explain: 'off', audit: 'off', execute: 'off', nearby: 'off', handoff: 'off' } })
    const saved = JSON.parse(addFinding(first.id).stdout)
    step('stage', 'begin', first.id, 'plan')
    write(first.id, 'plan.md')
    step('stage', 'done', first.id, 'plan')
    step('stage', 'begin', first.id, 'report')
    intent(first.id)
    write(first.id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12), details: { [saved.findingId]: details },
    }))
    step('report', first.id)
    step('stage', 'done', first.id, 'report')
    step('stage', 'begin', first.id, 'finish')
    step('report', first.id, '--final')
    const savedState = openState()
    try {
      // Simulate stale render inputs left by an earlier version.
      const record = reviewRecordOf(savedState.db, first.key)!
      if (!('prose' in record)) throw new Error('expected structured render inputs')
      saveReviewRecord(savedState.db, first.key, { ...record, review: { ...record.review, presentation: { ...record.review.presentation!, notes: 'Earlier notes.' } } })
    } finally { savedState.db.close() }
    const staleFinish = run('stage', 'done', first.id, 'finish')
    expect(staleFinish.status).toBe(1)
    expect(staleFinish.stderr).toContain('render the final review again with reviewkit report --final')
    step('report', first.id, '--final')
    step('cleanup', '--trim', first.id, '--keep-review')
    step('stage', 'done', first.id, 'finish')
    const finished = openState()
    try {
      const record = reviewRecordOf(finished.db, first.key)
      expect(record).toMatchObject({ review: { phase: 'final' }, prose: { details: { [saved.findingId]: details } } })
      expect(record).not.toHaveProperty('markdown')
    } finally { finished.db.close() }
    const status = run('finding', 'status', first.id, '--json')
    expect(status.status, status.stderr).toBe(0)
    expect(JSON.parse(status.stdout)).toMatchObject({ tracked: true, findings: [{ findingId: saved.findingId, status: 'new', decision: null }] })
    const uncited = run('finding', 'dismiss', first.id, saved.findingId, '--kind', 'contradicted', '--reason', 'Covered by the queue.')
    expect(uncited.status).toBe(2)
    step('finding', 'dismiss', first.id, saved.findingId, '--kind', 'contradicted', '--reason', 'Covered by the queue in src/queue.ts:12.')
    expect(run('finding', 'status', first.id).stdout).toContain(`${saved.findingId}  new, dismissed (contradicted)`)
    const stats = run('status', '--verbose')
    expect(stats.status, stats.stderr).toBe(0)
    expect(stats.stdout).toContain(`${finding.rule}\t1\t0\t1\t0\t0`)
    const exported = JSON.parse(run('status', '--json').stdout)
    expect(statsProblems(exported)).toEqual([])
    expect(stats.stdout).toContain(`${finding.rule}\t1\t0\t1\t0\t0\t1\t0\t0\t0`)
    expect(exported.findingOutcomes.byRule).toContainEqual({
      rule: finding.rule, findings: 1, filed: 0, dismissed: 1, resolved: 0, unknown: 0,
      dismissedByKind: { contradicted: 1, decided: 0, 'not-worth-it': 0, unknown: 0 },
    })
    expect(exported.runs).toMatchObject([{ id: first.id, findings: { total: 1, items: [{
      findingId: saved.findingId, decision: 'dismissed', reason: 'Covered by the queue in src/queue.ts:12.', dismissalKind: 'contradicted',
    }] } }])
    const findingsCsv = run('status', '--csv', 'findings')
    expect(findingsCsv.status, findingsCsv.stderr).toBe(0)
    expect(findingsCsv.stdout.split('\n')[0]).toBe(CSV_COLUMNS.findings.join(','))
    expect(findingsCsv.stdout).toContain(`${saved.findingId},Should fix,M,${finding.rule},src/task.ts,12,12,return save(task),,,new,dismissed,Covered by the queue in src/queue.ts:12.,`)
    expect(findingsCsv.stdout.split('\n')[1]).toMatch(/,contradicted,[^,]*$/)
    expect(run('status', '--csv', 'runs').stdout.split('\n').filter(Boolean)).toHaveLength(2)
    expect(run('status', '--csv', 'stages').stdout.split('\n')[0]).toBe(CSV_COLUMNS.stages.join(','))
    expect(run('status', '--csv', 'nope').status).toBe(2)
    expect(run('status', '--json', '--csv', 'runs').status).toBe(2)
    expect(run('status', '--since', 'yesterday').status).toBe(2)
    expect(JSON.parse(run('status', '--json', '--pr', '8').stdout).runs).toEqual([])
    expect(JSON.parse(run('status', '--json', '--since', '2999-01-01').stdout).runs).toEqual([])
    expect(JSON.parse(run('status', '--json', '--all-repos').stdout)).toMatchObject({ filters: { allRepos: true }, runs: [{ id: first.id }] })
    // The findings timeline across a PR's runs is the export's: each finding's lifecycle track, in JSON and CSV.
    expect(JSON.parse(run('status', '--json').stdout)).toMatchObject({
      runs: [{ id: first.id, findings: { items: [{ findingId: saved.findingId, decision: 'dismissed', track: saved.findingId }] } }],
    })
    expect(findingsCsv.stdout.split('\n')[1].split(',').at(CSV_COLUMNS.findings.indexOf('track'))).toBe(saved.findingId)

    const final = artifact(first.id, 'report.md')
    rmSync(join(repo, '.review'), { recursive: true })
    const shown = run('report', first.id, '--show')
    expect(shown.status, shown.stderr).toBe(0)
    expect(shown.stdout).toBe(final)
    expect(run('report', first.id, '--show').stdout).toBe(final)
    expect(run('status').stdout).toMatch(/7-1\s+7\s+[a-f0-9]+\s+standard\s+\S+\s+1/)

    const movedHead = taskCommit(20)
    const next = seed({ base: head, head: movedHead, incremental: true, previous: first.id })
    const moved = { ...finding, startLine: 20, endLine: 20 }
    const result = addFinding(next.id, moved)
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ ...moved, findingId: saved.findingId })
    intent(next.id)
    write(next.id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(movedHead, 20), 20), details: { [saved.findingId]: details },
    }))
    step('report', next.id)
    step('check', 'review', next.id)
    const markdown = readFileSync(join(repo, next.workspace, 'report.md'), 'utf8')
    expect(markdown).toContain(`**Evidence:** [src/task.ts:20](${sourceLink(movedHead, 20)})`)
    expect(markdown).not.toContain(head)
    const review = JSON.parse(readFileSync(join(repo, next.workspace, 'review.json'), 'utf8'))
    expect(review).toMatchObject({
      supersedes: first.id,
      subject: { base: head, head: movedHead },
      findings: [{ findingId: saved.findingId, path: moved.path, startLine: 20, endLine: 20, quote: moved.quote }],
    })
  })

  it('imports an existing finished report and its review JSON once during the database upgrade', () => {
    const head = taskCommit(12)
    const { id, key, workspace } = seed({ base: head, head, skip: { explain: 'off', audit: 'off', execute: 'off', nearby: 'off', handoff: 'off' } })
    intent(id)
    step('stage', 'begin', id, 'plan')
    write(id, 'plan.md')
    step('stage', 'done', id, 'plan')
    step('stage', 'begin', id, 'report')
    write(id, 'report-prose.json', '{"trivial":"Trivial: wording only."}')
    step('report', id)
    step('stage', 'done', id, 'report')
    step('stage', 'begin', id, 'finish')
    step('report', id, '--final')
    step('cleanup', '--trim', id)
    step('stage', 'done', id, 'finish')
    const markdown = artifact(id, 'report.md')
    const review = JSON.parse(artifact(id, 'review.json'))

    const { db } = openState()
    dropOwnershipColumns(db)
    db.exec(`
      DROP TABLE run_estimates;
      DROP TABLE finding_status;
      ALTER TABLE runs DROP COLUMN findings_tracked_at;
      DROP TABLE evidence;
      DROP TABLE run_budgets;
      DROP TABLE usage_collections;
      ALTER TABLE runs DROP COLUMN config_json;
      DROP TABLE review_records;
      DROP INDEX run_baselines;
      DROP TABLE pr_cleanup;
      PRAGMA user_version = 9;
    `)
    db.close()
    const first = run('report', id, '--show')
    expect(first.status, first.stderr).toBe(0)
    expect(first.stdout).toBe(markdown)
    write(id, 'report.md', 'changed after import\n')
    expect(run('report', id, '--show').stdout).toBe(markdown)
    rmSync(join(repo, workspace), { recursive: true })
    expect(run('report', id, '--show').stdout).toBe(markdown)
    const after = openState()
    try {
      expect(reviewRecordOf(after.db, key)).toEqual({ review, markdown })
      expect(after.db.prepare('SELECT COUNT(*) AS count FROM review_records').get()).toEqual({ count: 1 })
    } finally { after.db.close() }
  })

  it.each(['standard', 'trivial'])('resumes a pre-upgrade %s Markdown draft with no handoff', (kind) => {
    // Its review names no repository: posting it goes to the origin's.
    git('remote', 'add', 'origin', 'https://github.com/example/tasks.git')
    const head = taskCommit(12)
    const { id, workspace } = seed({ base: head, head, skip: { explain: 'off', audit: 'off', execute: 'off', nearby: 'off', handoff: 'off' } })
    intent(id)
    step('stage', 'begin', id, 'plan')
    write(id, 'plan.md')
    step('stage', 'done', id, 'plan')
    step('stage', 'begin', id, 'report')
    const markdown = kind === 'trivial'
      ? 'Trivial: wording only.\n'
      : '**0 blockers · 0 should fix · 0 test improvements · 0 follow-ups**: nothing blocks\n\n' +
        `## What this PR does\n${summary(sourceLink(head, 12), 12)}`
    write(id, 'report.md', markdown)
    step('stage', 'done', id, 'report')
    step('stage', 'begin', id, 'finish')
    step('report', id, '--final')
    // A legacy draft posts with `reviewkit post`, as any other: its report.md, without the Usage line.
    const posted = join(repo, 'posted-comment.json')
    mkdirSync(join(repo, 'tools'), { recursive: true })
    // A review that names no repository goes to the PR's, as \`gh pr view\` finds it.
    writeFileSync(join(repo, 'tools', 'gh'), `#!/bin/sh\nif [ "$1" = pr ]; then echo '{"url":"https://github.com/example/tasks/pull/7"}'; exit 0; fi\ncat > "${posted}"\necho '{"html_url":"https://github.com/example/tasks/pull/7#issuecomment-2"}'\n`, { mode: 0o755 })
    env.PATH = `${join(repo, 'tools')}:${env.PATH}`
    write(id, 'report.md', markdown + '\nUsage: private cost details\n')
    const shown = run('post', id, '--json')
    expect(shown.status, shown.stderr).toBe(0)
    const preview = JSON.parse(shown.stdout)
    expect(preview).toMatchObject({ repository: 'example/tasks', body: markdown })
    const post = run('post', id, '--confirm', preview.token)
    expect(post.status, post.stderr).toBe(0)
    expect(JSON.parse(readFileSync(posted, 'utf8'))).toEqual({ body: markdown })
    write(id, 'report.md', markdown)
    step('cleanup', '--trim', id, '--keep-review')
    step('check', 'report', id, '--final')
    step('stage', 'done', id, 'finish')
    expect(JSON.parse(run('status', id, '--json').stdout).runs[0].state).toBe('finished')
    expect(readFileSync(join(repo, workspace, 'report.md'), 'utf8')).toBe(markdown)
    expect(existsSync(join(repo, workspace, 'review.json'))).toBe(false)
  })

  it("removes a PR's runs from the database with cleanup, and only this repo's unfinished runs with purge", () => {
    const first = seed()
    const other = seed({ pr: 8 })
    expect(addFinding(first.id).status).toBe(0)
    expect(addFinding(other.id).status).toBe(0)
    expect(run('cleanup', '7').stdout).toBe('removed pr-7\n')
    const { db, repoId } = openState()
    let elsewhere: number
    try {
      expect(runsOf(db, repoId, 7)).toEqual([])
      expect(runsOf(db, repoId, 8)).toHaveLength(1)
      expect(findingsFor(db, repoId, first.id)).toEqual([])
      expect(findingsFor(db, repoId, other.id)).toHaveLength(1)
      // A finished review of this repo, and a review in another repo sharing the database.
      const done = seed({ pr: 9 })
      db.prepare("UPDATE runs SET state = 'finished' WHERE key = ?").run(done.key)
      elsewhere = ensureRepo(db, 'example.com/other/repo')
      startRun(db, { repo: elsewhere, pr: 8, root: '/elsewhere', base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, previous: null, skip: {} })
    } finally {
      db.close()
    }
    const preview = run('cleanup', '--purge', '--dry-run')
    expect(preview.stdout).toContain('1 unfinished run')
    expect(preview.stdout).not.toContain('finished run,')
    const purged = run('cleanup', '--purge')
    expect(purged.status).toBe(0)
    expect(purged.stdout).toMatch(/unfinished runs \(finished runs stay/)
    const after = openState()
    try {
      expect(runsOf(after.db, after.repoId, 8)).toEqual([])
      expect(runsOf(after.db, after.repoId, 9)).toMatchObject([{ state: 'finished' }])
      expect(runsOf(after.db, elsewhere, 8)).toHaveLength(1)
    } finally {
      after.db.close()
    }
    expect(run('cleanup', '--purge', '--history').stdout).toContain('1 finished run, with usage and findings')
    const cleared = openState()
    try {
      expect(runsOf(cleared.db, cleared.repoId, 9)).toEqual([])
      expect(runsOf(cleared.db, elsewhere, 8)).toHaveLength(1)
    } finally {
      cleared.db.close()
    }
    expect(existsSync(env.REVIEWKIT_STATE_DB!)).toBe(true)
  })

  it('cleanup --purge removes the host log cache, which holds commands and replies copied from the logs (#151)', () => {
    const log = join(env.CLAUDE_CONFIG_DIR!, 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'), 'review.jsonl')
    mkdirSync(dirname(log), { recursive: true })
    writeFileSync(log, JSON.stringify({ type: 'user', cwd: repo, sessionId: 's', timestamp: new Date().toISOString(), message: { content: '/review-pr 7' } }) + '\n')
    run('status', '7', '--verbose')
    const cache = join(dirname(env.REVIEWKIT_STATE_DB!), 'log-cache')
    const files = readdirSync(cache).filter((name) => /^[0-9a-f]{32}\.json$/.test(name))
    expect(files).toHaveLength(1)
    // An entry and the segment it lists (#168).
    const segments = readdirSync(cache).filter((name) => /^[0-9a-f]{32}\.[0-9a-z]+\.seg$/.test(name))
    expect(segments).toHaveLength(1)
    // Only the cache's own files are listed and go; the folder goes once empty.
    const preview = run('cleanup', '--purge', '--dry-run').stdout
    expect(preview).toContain("would remove the host log cache (every repository's; the next measurement parses the logs again):\n")
    expect(preview).toContain(`  - ${join(cache, files[0])}\n`)
    expect(preview).toContain(`  - ${join(cache, segments[0])}\n`)
    expect(preview).not.toContain(`  - ${cache}\n`)
    expect(existsSync(cache)).toBe(true)
    const purged = run('cleanup', '--purge')
    expect(purged.status, purged.stderr).toBe(0)
    expect(existsSync(cache)).toBe(false)
    expect(existsSync(env.REVIEWKIT_STATE_DB!)).toBe(true)
  })

  it('cleanup --purge deletes only the log cache’s own files, wherever REVIEWKIT_STATE_DB points', () => {
    const log = join(env.CLAUDE_CONFIG_DIR!, 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'), 'review.jsonl')
    mkdirSync(dirname(log), { recursive: true })
    writeFileSync(log, JSON.stringify({ type: 'user', cwd: repo, sessionId: 's', timestamp: new Date().toISOString(), message: { content: '/review-pr 7' } }) + '\n')
    // A shared folder: someone else's log-cache/ with their own notes in it.
    const shared = join(repo, 'tmp', 'shared')
    mkdirSync(join(shared, 'log-cache'), { recursive: true })
    writeFileSync(join(shared, 'log-cache', 'notes.txt'), 'keep me')
    const sharedEnv = { ...env, REVIEWKIT_STATE_DB: join(shared, 'state.db') }
    const inShared = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, ...args], { encoding: 'utf8', cwd: repo, env: sharedEnv })
    inShared('status', '7', '--verbose')
    expect(readdirSync(join(shared, 'log-cache')).filter((n) => n.endsWith('.json'))).toHaveLength(1)
    const preview = inShared('cleanup', '--purge', '--dry-run').stdout
    expect(preview).not.toContain('notes.txt')
    expect(inShared('cleanup', '--purge').status).toBe(0)
    expect(readdirSync(join(shared, 'log-cache'))).toEqual(['notes.txt'])

    // A relative path: the cache is ./log-cache in the working directory, here the repository, where a tracked log-cache/ exists.
    mkdirSync(join(repo, 'log-cache'))
    writeFileSync(join(repo, 'log-cache', 'index.ts'), 'export {}\n')
    execFileSync('git', ['-C', repo, 'add', 'log-cache/index.ts'])
    const relEnv = { ...env, REVIEWKIT_STATE_DB: 'state.db' }
    const inRepo = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, ...args], { encoding: 'utf8', cwd: repo, env: relEnv })
    inRepo('status', '7', '--verbose')
    expect(readdirSync(join(repo, 'log-cache')).filter((n) => n.endsWith('.json'))).toHaveLength(1)
    const purged = inRepo('cleanup', '--purge')
    expect(purged.status, purged.stderr).toBe(0)
    expect(readdirSync(join(repo, 'log-cache'))).toEqual(['index.ts'])
    expect(readFileSync(join(repo, 'log-cache', 'index.ts'), 'utf8')).toBe('export {}\n')
  })

  it('previews and prunes runs outside the count or age limits, with baseline and open-PR protection', () => {
    taskCommit(12)
    mockPr('printf "7\\n9\\n"')
    const recent = new Date().toISOString()
    const old = '2020-01-01T00:00:00.000Z'
    const finish = (pr: number, head: string, date: string, previous?: string) => {
      const review = seed({ pr, head, previous: previous ?? null, incremental: previous !== undefined })
      const { db } = openState()
      try {
        db.prepare("UPDATE runs SET state = 'finished', finished_at = ? WHERE key = ?").run(date, review.key)
      } finally { db.close() }
      return review
    }
    const baseline = finish(7, 'baseline', old)
    const excess = finish(7, 'excess', recent, baseline.id)
    const openNewest = finish(7, 'open-newest', recent, excess.id)
    const ageOnly = finish(8, 'age-only', old)
    const oldOpenNewest = finish(9, 'old-open-newest', old)
    const active = seed({ head: 'active', previous: baseline.id, incremental: true })
    const preview = () => run('cleanup', '--retention', '--dry-run')

    expect(preview().stdout).toContain('nothing to prune')
    expect(invoke(['settings', 'set', '--json'], '{"retention":{"perPr":1,"days":30}}').status).toBe(0)
    const result = preview()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe(`would prune run ${excess.id}\nwould prune run ${ageOnly.id}\n`)
    expect(existsSync(join(repo, excess.workspace))).toBe(true)
    expect(run('status').stdout).toContain(ageOnly.id)
    step('cleanup', '--retention')
    const { db, repoId } = openState()
    try {
      for (const run of [baseline, openNewest, oldOpenNewest, active]) expect(getRun(db, repoId, run.id)).toBeDefined()
      for (const run of [excess, ageOnly]) {
        expect(getRun(db, repoId, run.id)).toBeUndefined()
        expect(existsSync(join(repo, run.workspace))).toBe(false)
      }
    } finally { db.close() }
    expect(invoke(['settings', 'set', '--json'], '{"retention":{"perPr":null}}').stdout).toContain('"days": 30')
    expect(invoke(['settings', 'set', '--json'], '{"retention":{"days":-1}}').status).toBe(1)
  })

  it("purges only this repo's temp worktrees, and orphans over an hour old", () => {
    const commit = (dir: string) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'init'], { cwd: dir })
    commit(repo)
    const other = join(repo, 'other-repo')
    execFileSync('git', ['init', '--quiet', other])
    commit(other)

    const mine = join(tmp, 'reviewkit-revert-mine')
    const theirs = join(tmp, 'reviewkit-revert-theirs')
    const freshOrphan = join(tmp, 'reviewkit-app-fresh')
    const oldOrphan = join(tmp, 'reviewkit-app-old')
    execFileSync('git', ['worktree', 'add', '--quiet', '--detach', mine], { cwd: repo })
    execFileSync('git', ['worktree', 'add', '--quiet', '--detach', theirs], { cwd: other })
    mkdirSync(freshOrphan)
    mkdirSync(oldOrphan)
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
    utimesSync(oldOrphan, twoHoursAgo, twoHoursAgo)

    const purged = run('cleanup', '--purge')
    expect(purged.status, purged.stderr).toBe(0)
    expect(existsSync(mine)).toBe(false)
    expect(existsSync(oldOrphan)).toBe(false)
    expect(existsSync(theirs)).toBe(true)
    expect(existsSync(freshOrphan)).toBe(true)
    expect(purged.stdout).not.toMatch(/theirs|fresh/)
  })
})

describe("the coordinator's trivial fast path", () => {
  it('reaches a finished run with only the plan and a one-line report', () => {
    const head = taskCommit(12)
    const r = seed({ base: head, head })
    intent(r.id)
    step('stage', 'begin', r.id, 'plan')
    write(r.id, 'plan.md', 'Trivial: a typo; nothing to plan')
    step('stage', 'done', r.id, 'plan')
    step('stage', 'skip', r.id, 'explain', 'audit', 'execute', 'nearby', 'handoff', '--reason', 'trivial')
    step('stage', 'begin', r.id, 'report')
    write(r.id, 'report-prose.json', '{"trivial":"Trivial: a typo. Nothing to review."}')
    write(r.id, 'verification.json', 'invalid JSON')
    const batch = run('report', r.id, '--verification-input', '--host', 'codex')
    expect(batch.status, batch.stderr).toBe(0)
    expect(JSON.parse(batch.stdout)).toEqual({ model: null, candidates: [] })
    step('report', r.id)
    expect(artifact(r.id, 'report.md')).toBe('Trivial: a typo. Nothing to review.\n')
    expect(JSON.parse(artifact(r.id, 'review.json')).verification).toEqual({ checked: 0, refuted: 0 })
    step('check', 'report', r.id, '--trivial')
    step('stage', 'done', r.id, 'report')
    step('stage', 'begin', r.id, 'finish')
    step('report', r.id, '--final')
    step('cleanup', '--trim', r.id, '--keep-review')
    step('stage', 'done', r.id, 'finish')
    expect(JSON.parse(run('status', r.id, '--json').stdout).runs[0].state).toBe('finished')
  })
})
