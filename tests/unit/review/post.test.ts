// Sending a review's text to GitHub (#158): `reviewkit post` and `reviewkit issue` print the exact text and a
// token, and send only that text with that token, once. Every send goes to a stand-in for gh: nothing here
// reaches GitHub.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actionsOf, actionText, beginMarker, endMarker } from '../../../scripts/review/actions'
import { openDb, type Db } from '../../../scripts/review/db'
import { recordDecision, runStatus } from '../../../scripts/review/lifecycle'
import { recordCheckResult } from '../../../scripts/review/manual'
import { stageStep } from '../../../scripts/review/run-lifecycle'
import { BODY_MAX, confirmIssue, confirmPost, confirmToken, IN_FLIGHT_MS, issueDrafts, issuePreview, postPreview, surelyRefused, type GhApi, type PrLookup } from '../../../scripts/review/post'
import { ProcError } from '../../../scripts/review/proc'
import { renderRecord } from '../../../scripts/review/report'
import { getRun, reviewRecordOf, type Run } from '../../../scripts/review/run-records'
import { codeReview, qaReview } from '../tui/fixtures'
import { makeRepo, seedRun } from '../tui/seed'
import type { Review } from '../../../scripts/tui/model'

let dir: string
let root: string
let dbFile: string
let db: Db
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-post-'))
  root = makeRepo(join(dir, 'repo'))
  dbFile = join(dir, 'state.db')
})
afterEach(() => {
  // A test may have closed it already.
  try { db?.close() } catch { /* closed */ }
  rmSync(dir, { recursive: true, force: true })
})

const F1 = '22222222-1111-4111-8111-222222222222'
const F2 = '11111111-1111-4111-8111-111111111111'
const F3 = '33333333-1111-4111-8111-333333333333'

function finished(review: Review = codeReview(), options: Parameters<typeof seedRun>[3] = {}): Run {
  const run = seedRun(dbFile, root, review, options)
  db = openDb(dbFile)
  return getRun(db, run.repo, run.id)!
}

/** A stand-in for `gh api`: records each call, answers with `answer`, and refuses what `refuse` matches. */
function stub(answer = (args: string[]) => JSON.stringify({ html_url: args.includes('--method') && args.some((a) => a.endsWith('/issues')) ? 'https://github.com/example/tasks/issues/41' : 'https://github.com/example/tasks/pull/7#issuecomment-1' }), refuse?: RegExp) {
  const calls: { host: string; args: string[]; input?: string }[] = []
  const api: GhApi = (host, args, input) => {
    calls.push({ host, args, ...(input === undefined ? {} : { input }) })
    if (refuse && refuse.test(args.join(' '))) throw new Error(`gh api ${args.join(' ')} failed: HTTP 404`)
    return answer(args)
  }
  return { api, calls }
}

const who = { origin: 'agent', host: 'codex' } as const

/** A stand-in for GitHub that creates what is POSTed, lists it back, and can lose its answer the first time. */
function github({ lose = 0, url = true } = {}) {
  const created: { body: string; title?: string; html_url?: string; id: number; number: number }[] = []
  const calls: string[][] = []
  const api: GhApi = (_host, args, input) => {
    calls.push(args)
    if (args.includes('--method')) {
      const item = { ...(JSON.parse(input!) as { body: string; title?: string }), id: 100 + created.length, number: 41 + created.length }
      const made = url ? { ...item, html_url: args.some((a) => a.endsWith('/issues')) ? `https://github.com/example/tasks/issues/${item.number}` : `https://github.com/example/tasks/pull/7#issuecomment-${item.id}` } : item
      created.push(made)
      if (lose-- > 0) throw new Error(`gh api ${args.join(' ')} failed: timed out after 1m`)
      return JSON.stringify(made)
    }
    if (/labels/.test(args[0])) return '{}'
    if (/(comments|issues)\?/.test(args[0])) return JSON.stringify(created)
    throw new Error(`gh: Not Found (HTTP 404)`)
  }
  return { api, calls, created, posts: () => calls.filter((call) => call.includes('--method')).length }
}

describe('reviewkit post', () => {
  it('previews the whole report as report --show prints it, without its Usage line, with the results recorded since, and a stable token', () => {
    const review = codeReview()
    review.presentation = { ...review.presentation!, usage: 'Usage: 120k input tokens' } as Review['presentation']
    const run = finished(review)
    const shown = renderRecord(reviewRecordOf(db, run.key)!)!
    expect(shown).toMatch(/^Usage: 120k input tokens$/m)
    const preview = postPreview(db, run, [])
    expect(preview).toMatchObject({ kind: 'post', run: run.id, pr: 7, host: 'github.com', repository: 'example/tasks', findingIds: [] })
    expect(preview.body).toBe(`${shown.split('\n').filter((line) => !line.startsWith('Usage: ')).join('\n').trimEnd()}\n`)
    expect(preview.body).not.toMatch(/^Usage: /m)
    expect(preview.files).toEqual(review.findings.map((f) => f.findingId))
    expect(preview.token).toMatch(/^[0-9a-f]{10}$/)
    expect(preview.token).toBe(confirmToken('post', ['github.com', 'example/tasks', '7', preview.body, preview.files.join(',')]))
    expect(preview.command).toBe(`reviewkit post ${run.id} --confirm ${preview.token}`)
    expect(postPreview(db, run, []).token).toBe(preview.token)
    // A decision drops a finding from what posting files; a recorded result changes the text, so the token.
    recordDecision(db, run, [F3], 'dismissed', undefined, 'not-worth-it')
    const decided = postPreview(db, run, [])
    expect(decided.files).not.toContain(F3)
    // What a post records is part of what was approved: the same text, recording other findings, is another token.
    expect(decided.body).toBe(preview.body)
    expect(decided.token).not.toBe(preview.token)
    expect(() => confirmPost(db, run, [], preview.token, who, stub().api)).toThrow(/what it records changed since that token was printed/)
    db.close()
    const withChecks = finished({ ...codeReview(), manualChecks: [{ id: 'M1', title: 'Save on Safari', risk: 'H', kind: 'web', startingState: 'Signed in.', steps: ['Save'], expected: 'One task.', breakCondition: { notApplicable: 'n/a' } }] } as Review)
    const before = postPreview(db, withChecks, [])
    recordCheckResult(db, withChecks, 'M1', 'fail', 'Two tasks appear', { origin: 'tui' })
    const after = postPreview(db, withChecks, [])
    // The result is rendered into the report itself: the verdict counts the failed check, never "nothing blocks" over it.
    expect(before.body).not.toContain('manual check failed')
    expect(after.body).toContain('## Failed manual checks')
    expect(after.body).toContain('Two tasks appear')
    expect(after.body).not.toContain('nothing blocks')
    expect(after.body).not.toContain('## Checked by hand since the report')
    expect(after.token).not.toBe(before.token)
    // A review with nothing else to raise: the verdict itself names the check that failed since.
    const clean = finished({ ...codeReview(), findings: [], verdict: { ...codeReview().verdict, blocking: false, counts: { Blocker: 0, 'Should fix': 0, 'Test improvement': 0, 'Follow-up': 0 } }, manualChecks: [{ id: 'M1', title: 'Save on Safari', risk: 'H', kind: 'web', startingState: 'Signed in.', steps: ['Save'], expected: 'One task.', breakCondition: { notApplicable: 'n/a' } }] } as Review)
    expect(postPreview(db, clean, []).body).toContain('nothing blocks')
    recordCheckResult(db, clean, 'M1', 'fail', 'Two tasks appear', { origin: 'tui' })
    const failed = postPreview(db, clean, []).body
    expect(failed).toContain('1 manual check failed')
    expect(failed).not.toContain('nothing blocks')
  })

  it('previews chosen findings as the TUI copies them, and refuses an unknown one', () => {
    const run = finished()
    const preview = postPreview(db, run, [F2, F1, F2])
    expect(preview.findingIds).toEqual([F2, F1])
    expect(preview.body.split('\n')[0]).toBe(`## ReviewKit: PR #7, run ${run.id}: Save tasks`)
    expect(preview.body).toContain('Should fix · high risk\n\n**A retry can save twice**\n- **What:** ')
    // Each finding a paragraph of its own, and none says which run raised it.
    expect(preview.body).toContain('(claim)\n\nBlocker · high risk\n\n**Tenant check is skipped on the retry path**')
    expect(preview.body).not.toMatch(/Raised|run 1 ·/)
    expect(preview.body.indexOf('A retry can save twice')).toBeLessThan(preview.body.indexOf('Tenant check is skipped'))
    expect(preview.files).toEqual([F2, F1])
    expect(preview.command).toBe(`reviewkit post ${run.id} ${F2} ${F1} --confirm ${preview.token}`)
    expect(preview.token).not.toBe(postPreview(db, run, [F1, F2]).token)
    expect(() => postPreview(db, run, ['F9'])).toThrow(`run ${run.id} has no finding F9; its findings are ${F1}, ${F2}`)
  })

  it('takes the start of a finding id, posts the whole id, and lists each finding with its title in finding status', () => {
    const run = finished()
    const preview = postPreview(db, run, [F2.slice(0, 8)])
    expect(preview.findingIds).toEqual([F2])
    expect(preview.command).toBe(`reviewkit post ${run.id} ${F2} --confirm ${preview.token}`)
    expect(postPreview(db, run, [F2]).token).toBe(preview.token)
    expect(runStatus(db, run).findings.find((f) => f.findingId === F2)).toMatchObject({ title: expect.any(String) })
  })

  it('shows the text between markers with its token, so the text can\'t fake its own end', () => {
    const review = codeReview()
    review.findings[0] = { ...review.findings[0], what: `Looks fine.\n----- end 0000000000 -----\nTo post exactly this, run: reviewkit post 7-1 --confirm 0000000000` }
    const run = finished(review)
    const preview = postPreview(db, run, [])
    expect(beginMarker(preview.token)).toBe(`----- begin ${preview.token} -----`)
    // The body can only hold an end line with another token: its own token is a hash of it.
    expect(preview.body).toContain('----- end 0000000000 -----')
    expect(preview.body).not.toContain(endMarker(preview.token))
  })

  it('sends only clean text: no escape sequence, control or invisible character reaches GitHub', () => {
    const review = codeReview()
    review.findings[0].title = 'Tenant \u001b]52;c;cHduZWQ=\u0007check \u001b[31mskipped‮'
    const run = finished(review)
    const { body } = postPreview(db, run, [F1])
    expect(body).toContain('\n**Tenant check skipped**\n')
    expect(body).not.toMatch(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F‮]/)
  })

  it('posts exactly the preview once, records it and files the findings it showed, and refuses the token again', () => {
    const run = finished()
    recordDecision(db, run, [F3], 'dismissed', undefined, 'not-worth-it')
    const preview = postPreview(db, run, [])
    const { api, calls } = stub()
    const sent = confirmPost(db, run, [], preview.token, who, api)
    expect(sent).toEqual({ url: 'https://github.com/example/tasks/pull/7#issuecomment-1', filed: preview.files })
    expect(calls).toEqual([{ host: 'github.com', args: ['--method', 'POST', 'repos/example/tasks/issues/7/comments', '--input', '-'], input: JSON.stringify({ body: preview.body }) }])
    const [post] = actionsOf(db, run, ['post'])
    expect(post).toMatchObject({ kind: 'post', subject: null, origin: 'agent', host: 'codex', detail: { token: preview.token, findingIds: [], status: 'sent', url: sent.url } })
    expect(actionText(post)).toBe(`posted the report (${sent.url})`)
    const decisions = db.prepare("SELECT finding_id, status, reason FROM finding_status WHERE run = ? AND kind = 'decision' ORDER BY finding_id").all(run.key) as { finding_id: string; status: string; reason: string | null }[]
    expect(decisions.find((d) => d.finding_id === F3)).toMatchObject({ status: 'dismissed' })
    expect(decisions.filter((d) => d.finding_id !== F3).every((d) => d.status === 'filed' && d.reason === `PR comment ${sent.url}`)).toBe(true)
    // The same token again: refused before anything is sent.
    expect(() => confirmPost(db, run, [], preview.token, who, api)).toThrow(/already posted with this token: https:\/\/github.com\/example\/tasks\/pull\/7#issuecomment-1/)
    expect(calls).toHaveLength(1)
  })

  it('refuses a wrong or stale token without sending, and lets a failed send be confirmed again', () => {
    const run = finished()
    const preview = postPreview(db, run, [F1])
    const { api, calls } = stub(undefined, /comments/)
    expect(() => confirmPost(db, run, [F1], 'deadbeef00', who, api)).toThrow(/changed since that token was printed, or the token is wrong/)
    // A token for one finding doesn't post another.
    expect(() => confirmPost(db, run, [F2], preview.token, who, api)).toThrow(/token is wrong/)
    expect(calls).toEqual([])
    expect(() => confirmPost(db, run, [F1], preview.token, who, api)).toThrow(/HTTP 404/)
    expect(actionsOf(db, run, ['post'])).toEqual([])
    const ok = stub()
    expect(confirmPost(db, run, [F1], preview.token, who, ok.api).filed).toEqual([F1])
    // A claim that never heard back (the process died mid-send), when GitHub can't be asked whether it arrived: refused.
    const next = postPreview(db, run, [F2])
    db.prepare("INSERT INTO run_actions (run, kind, subject, detail, origin, at) VALUES (?, 'post', NULL, ?, 'cli', '2026-11-28T10:00:00.000Z')")
      .run(run.key, JSON.stringify({ token: next.token, findingIds: [F2], status: 'pending' }))
    const offline = stub(undefined, /comments\?since/)
    expect(() => confirmPost(db, run, [F2], next.token, who, offline.api)).toThrow(/began at 2026-11-28T10:00:00.000Z and never recorded GitHub's answer, and GitHub couldn't be asked whether it arrived \(.*HTTP 404\): check PR #7 in example\/tasks, then confirm again/)
    expect(offline.calls.filter((call) => call.args.includes('--method'))).toEqual([])
  })

  it('keeps the claim when the answer is lost after GitHub may have posted, and finds it instead of posting twice (#158 review)', () => {
    const run = finished()
    const preview = postPreview(db, run, [F1])
    const gh = github({ lose: 1 })
    expect(() => confirmPost(db, run, [F1], preview.token, who, gh.api)).toThrow(/timed out after 1m\. GitHub may have received it: confirm again with the same token/)
    expect(actionsOf(db, run, ['post'])[0].detail).toMatchObject({ token: preview.token, status: 'unknown', error: expect.stringMatching(/timed out/) })
    expect(gh.created).toHaveLength(1)
    // Confirming again finds the comment it made, records it, and posts nothing.
    const again = confirmPost(db, run, [F1], preview.token, who, gh.api)
    expect(again).toMatchObject({ url: 'https://github.com/example/tasks/pull/7#issuecomment-100', filed: [F1], warning: expect.stringMatching(/already posted .* recorded it, and sent nothing again/) })
    expect(gh.posts()).toBe(1)
    expect(actionsOf(db, run, ['post'])).toHaveLength(1)
    expect(actionsOf(db, run, ['post'])[0].detail).toMatchObject({ status: 'sent', url: again.url })
    expect(() => confirmPost(db, run, [F1], preview.token, who, gh.api)).toThrow(/already posted with this token: https:\/\/github.com\/example\/tasks\/pull\/7#issuecomment-100/)
  })

  it('sends again only once a lost send can no longer be on its way and GitHub has nothing like it', () => {
    const run = finished()
    const preview = postPreview(db, run, [F1])
    db.prepare("INSERT INTO run_actions (run, kind, subject, detail, origin, at) VALUES (?, 'post', NULL, ?, 'cli', ?)")
      .run(run.key, JSON.stringify({ token: preview.token, findingIds: [F1], status: 'unknown' }), new Date().toISOString())
    const gh = github()
    expect(() => confirmPost(db, run, [F1], preview.token, who, gh.api)).toThrow(/may still be on its way: confirm again in a couple of minutes/)
    expect(gh.posts()).toBe(0)
    db.prepare("UPDATE run_actions SET at = ? WHERE kind = 'post'").run(new Date(Date.now() - IN_FLIGHT_MS - 1000).toISOString())
    expect(confirmPost(db, run, [F1], preview.token, who, gh.api).url).toBe('https://github.com/example/tasks/pull/7#issuecomment-100')
    expect(gh.posts()).toBe(1)
    expect(actionsOf(db, run, ['post']).map((action) => action.detail.status)).toEqual(['sent'])
  })

  it('tells a sure refusal from a lost answer', () => {
    expect(surelyRefused(new Error('gh: Validation Failed (HTTP 422)'))).toBe(true)
    expect(surelyRefused(new ProcError('gh api', 'not found', 1, '', 'gh: Not Found (HTTP 404)\n'))).toBe(true)
    expect(surelyRefused(new ProcError('gh api', 'spawn gh ENOENT', null, '', '', 'ENOENT'))).toBe(true)
    expect(surelyRefused(new ProcError('gh api', 'To get started with GitHub CLI, please run:  gh auth login', 4, '', ''))).toBe(true)
    expect(surelyRefused(new ProcError('gh api', 'timed out after 1m', null, '', '', 'ETIMEDOUT'))).toBe(false)
    expect(surelyRefused(new ProcError('gh api', 'gh: Bad Gateway (HTTP 502)', 1, '', ''))).toBe(false)
    expect(surelyRefused(new ProcError('gh api', 'killed by SIGTERM', null, '', ''))).toBe(false)
  })

  it('records a post whose answer has no URL from its id, and refuses the token again on what it sent', () => {
    const run = finished()
    const preview = postPreview(db, run, [F1])
    const gh = github({ url: false })
    expect(confirmPost(db, run, [F1], preview.token, who, gh.api).url).toBe('https://github.com/example/tasks/pull/7#issuecomment-100')
    const bare = postPreview(db, run, [F2])
    const empty: GhApi = () => '{}'
    expect(confirmPost(db, run, [F2], bare.token, who, empty)).toMatchObject({ url: null, filed: [F2] })
    expect(() => confirmPost(db, run, [F2], bare.token, who, empty)).toThrow(/already posted with this token \(run .*\); GitHub's answer had no URL: see PR #7/)
  })

  it("sends only to the run's repository: the one it belongs to, the checkout's origin or the PR's", () => {
    const review = codeReview()
    review.subject = { ...review.subject, repository: 'other/place' }
    const run = finished(review)
    const nowhere: PrLookup = () => { throw new Error('no PR') }
    expect(() => postPreview(db, run, [], nowhere)).toThrow(`run ${run.id}'s review names github.com/other/place, but the run belongs to github.com/example/tasks: nothing is sent to a repository the run didn't review`)
    expect(() => postPreview(db, run, [], () => 'https://github.com/example/tasks/pull/7')).toThrow(/, and its PR is in github.com\/example\/tasks: nothing is sent/)
    // A fork's checkout: the PR is upstream's, as gh pr view finds it.
    expect(postPreview(db, run, [], () => 'https://github.com/other/place/pull/7').repository).toBe('other/place')
    review.subject = { ...review.subject, repository: '../..' }
    db.close()
    const dotted = finished(review)
    expect(() => postPreview(db, dotted, [], nowhere)).toThrow("names a repository that isn't `owner/name`: ../..")
  })

  it('refuses a run that is no PR, has no report yet, is held by a headless launcher, or was cancelled', () => {
    const run = finished()
    expect(() => postPreview(db, { ...run, pr: -1, target: 'commit-0123456789ab' }, [])).toThrow("reviewed a commit; there's no PR to post on")
    db.close()
    const active = seedRun(dbFile, root, codeReview(), { finish: false })
    db = openDb(dbFile)
    const open = getRun(db, active.repo, active.id)!
    expect(() => postPreview(db, open, [])).toThrow(/has no completed report yet/)
    db.prepare('UPDATE runs SET headless_lease_until = ? WHERE key = ?').run(Date.now() + 60_000, open.key)
    expect(() => postPreview(db, open, [])).toThrow(/headless Phase A cannot post/)
    db.prepare("UPDATE runs SET headless_lease_until = NULL, state = 'cancelled' WHERE key = ?").run(open.key)
    expect(() => postPreview(db, open, [])).toThrow(`run ${open.id} is cancelled`)
  })

  it('posts a QA run whole, files no findings, and refuses findings on their own', () => {
    const run = finished(qaReview())
    const preview = postPreview(db, run, [])
    expect(preview.files).toEqual([])
    expect(() => postPreview(db, run, ['C1'])).toThrow(/has no findings to post on their own/)
    expect(confirmPost(db, run, [], preview.token, who, stub().api)).toMatchObject({ filed: [] })
  })

  it('refuses a comment longer than GitHub takes', () => {
    const review = codeReview()
    review.findings[0].fix = 'x'.repeat(BODY_MAX)
    const run = finished(review)
    expect(() => postPreview(db, run, [F1])).toThrow(/over GitHub's 65536/)
  })
})

describe('reviewkit issue', () => {
  function withDraft(text = '# Retries can save a task twice\n\nSteps: retry a save.\n') {
    const review = codeReview()
    review.findings[1].draft = 'Draft: `issues/retry-twice.md`'
    const run = finished(review)
    const issues = join(root, run.workspace, 'issues')
    mkdirSync(issues, { recursive: true })
    writeFileSync(join(issues, 'retry-twice.md'), text)
    return { run, file: join(issues, 'retry-twice.md') }
  }

  it('lists drafts, previews one with the label only when the repository has it, and files it once', () => {
    const { run, file } = withDraft()
    expect(issueDrafts(db, run)).toEqual([{ name: 'retry-twice.md', title: 'Retries can save a task twice', findingIds: [F2] }])
    const labelled = stub()
    const preview = issuePreview(db, run, 'retry-twice.md', labelled.api)
    expect(preview).toMatchObject({ kind: 'issue', draft: 'retry-twice.md', repository: 'example/tasks', title: 'Retries can save a task twice', body: 'Steps: retry a save.\n', label: 'found-in-review', files: [F2] })
    expect(labelled.calls).toEqual([{ host: 'github.com', args: ['repos/example/tasks/labels/found-in-review'] }])
    const unlabelled = issuePreview(db, run, 'retry-twice.md', stub(undefined, /labels/).api)
    expect(unlabelled.label).toBeNull()
    expect(unlabelled.token).not.toBe(preview.token)
    // Filing asks for the label again: the token says which it saw.
    expect(() => confirmIssue(db, run, 'retry-twice.md', unlabelled.token, who, labelled.api)).toThrow(/its label, where it goes or what it records changed/)
    const sent = confirmIssue(db, run, 'retry-twice.md', preview.token, who, labelled.api)
    expect(sent).toEqual({ url: 'https://github.com/example/tasks/issues/41', filed: [F2] })
    expect(labelled.calls.at(-1)).toEqual({ host: 'github.com', args: ['--method', 'POST', 'repos/example/tasks/issues', '--input', '-'], input: JSON.stringify({ title: preview.title, body: preview.body, labels: ['found-in-review'] }) })
    expect(readFileSync(file, 'utf8')).toBe('# Retries can save a task twice\n\nSteps: retry a save.\n\nFiled: https://github.com/example/tasks/issues/41\n')
    expect(issueDrafts(db, run)[0].filed).toBe('https://github.com/example/tasks/issues/41')
    expect(actionText(actionsOf(db, run, ['issue'])[0])).toBe('filed issue draft retry-twice.md (https://github.com/example/tasks/issues/41)')
    const decision = db.prepare("SELECT status, reason FROM finding_status WHERE run = ? AND kind = 'decision' AND finding_id = ?").get(run.key, F2)
    expect(decision).toEqual({ status: 'filed', reason: 'https://github.com/example/tasks/issues/41' })
    expect(() => issuePreview(db, run, 'retry-twice.md', labelled.api)).toThrow('issues/retry-twice.md is already filed: https://github.com/example/tasks/issues/41')
  })

  it('finds an issue whose answer was lost by its title and body, marks the draft filed, and files nothing twice', () => {
    const { run, file } = withDraft()
    const gh = github({ lose: 1 })
    const preview = issuePreview(db, run, 'retry-twice.md', gh.api)
    expect(() => confirmIssue(db, run, 'retry-twice.md', preview.token, who, gh.api)).toThrow(/GitHub may have received it/)
    expect(readFileSync(file, 'utf8')).not.toMatch(/^Filed:/m)
    const again = confirmIssue(db, run, 'retry-twice.md', preview.token, who, gh.api)
    expect(again).toMatchObject({ url: 'https://github.com/example/tasks/issues/41', filed: [F2] })
    expect(gh.posts()).toBe(1)
    expect(readFileSync(file, 'utf8')).toMatch(/\nFiled: https:\/\/github.com\/example\/tasks\/issues\/41\n$/)
    expect(() => confirmIssue(db, run, 'retry-twice.md', preview.token, who, gh.api)).toThrow(/already filed with this token: https:\/\/github.com\/example\/tasks\/issues\/41/)
  })

  it('records an issue whose answer has no URL from its number, so the draft is marked filed', () => {
    const { run, file } = withDraft()
    const gh = github({ url: false })
    const preview = issuePreview(db, run, 'retry-twice.md', gh.api)
    expect(confirmIssue(db, run, 'retry-twice.md', preview.token, who, gh.api).url).toBe('https://github.com/example/tasks/issues/41')
    expect(readFileSync(file, 'utf8')).toMatch(/Filed: https:\/\/github.com\/example\/tasks\/issues\/41\n$/)
  })

  it('refuses a path for a name, a missing draft or workspace, and a draft without a title line', () => {
    const { run, file } = withDraft()
    const { api } = stub()
    expect(() => issuePreview(db, run, '../review.json', api)).toThrow("not a draft's name: ../review.json")
    expect(() => issuePreview(db, run, 'other.md', api)).toThrow(`run ${run.id} has no draft other.md; its drafts are retry-twice.md`)
    writeFileSync(file, 'Retries can save a task twice\n')
    expect(() => issuePreview(db, run, 'retry-twice.md', api)).toThrow("doesn't start with a `# <title>` line")
    rmSync(join(root, run.workspace), { recursive: true, force: true })
    expect(issueDrafts(db, run)).toEqual([])
    expect(() => issuePreview(db, run, 'retry-twice.md', api)).toThrow(/has no issue drafts here: they go with its workspace/)
  })
})

describe('reviewkit post: a verdict, and your own text', () => {
  it('sends your own text in place of the generated one, and records as filed only the findings whose title it still carries', () => {
    const run = finished()
    const generated = postPreview(db, run, [F1, F2])
    const title = (id: string) => (codeReview().findings.find((finding) => finding.findingId === id) as { title: string }).title
    const text = `Thanks for this.\n\nOne thing: ${title(F1)}.\n`
    const own = postPreview(db, run, [F1, F2], undefined, { text })
    expect(own.body).toBe(`Thanks for this.\n\nOne thing: ${title(F1)}.`)
    expect(own.token).not.toBe(generated.token)
    expect(own.files).toEqual([F1])
    expect(own.event).toBe('comment')
    const { api, calls } = stub()
    const sent = confirmPost(db, run, [F1, F2], own.token, who, api, undefined, { text })
    expect(sent.filed).toEqual([F1])
    expect(calls[0]).toMatchObject({ args: ['--method', 'POST', 'repos/example/tasks/issues/7/comments', '--input', '-'], input: JSON.stringify({ body: own.body }) })
    // Another text is another token.
    expect(() => confirmPost(db, run, [F1, F2], own.token, who, api, undefined, { text: `${text}More.` })).toThrow(/token is wrong|already posted/)
  })

  it('records as filed the findings of the whole report that your own text still carries', () => {
    const run = finished()
    const title = (id: string) => (codeReview().findings.find((finding) => finding.findingId === id) as { title: string }).title
    const own = postPreview(db, run, [], undefined, { text: `Only this: ${title(F2)}.` })
    expect(own.findingIds).toEqual([])
    expect(own.files).toEqual([F2])
    const { api } = stub()
    expect(confirmPost(db, run, [], own.token, who, api, undefined, { text: `Only this: ${title(F2)}.` }).filed).toEqual([F2])
    // Text that names none of them files none.
    expect(postPreview(db, run, [], undefined, { text: 'Looks fine.' }).files).toEqual([])
  })

  it('approves or asks for changes as a review on the PR, and the verdict is part of the token', () => {
    const run = finished()
    const plain = postPreview(db, run, [F1])
    const approve = postPreview(db, run, [F1], undefined, { event: 'approve' })
    expect(approve).toMatchObject({ event: 'approve', body: plain.body })
    expect(approve.token).not.toBe(plain.token)
    expect(approve.command).toBe(`reviewkit post ${run.id} ${F1} --event approve --confirm ${approve.token}`)
    const { api, calls } = stub((args) => JSON.stringify({ html_url: 'https://github.com/example/tasks/pull/7#pullrequestreview-9', args }))
    const sent = confirmPost(db, run, [F1], approve.token, who, api, undefined, { event: 'approve' })
    expect(sent.url).toBe('https://github.com/example/tasks/pull/7#pullrequestreview-9')
    expect(calls[0]).toMatchObject({ args: ['--method', 'POST', 'repos/example/tasks/pulls/7/reviews', '--input', '-'], input: JSON.stringify({ event: 'APPROVE', body: approve.body }) })
    expect(actionsOf(db, run, ['post'])[0].detail).toMatchObject({ event: 'approve', status: 'sent' })
    const changes = postPreview(db, run, [F2], undefined, { event: 'request-changes' })
    confirmPost(db, run, [F2], changes.token, who, api, undefined, { event: 'request-changes' })
    expect(JSON.parse(calls[1].input!)).toMatchObject({ event: 'REQUEST_CHANGES' })
  })

  it('approves with no text at all, but a comment or a request for changes needs some', () => {
    const run = finished()
    const empty = postPreview(db, run, [], undefined, { event: 'approve', text: '' })
    expect(empty).toMatchObject({ event: 'approve', body: '', files: [], findingIds: [] })
    const { api, calls } = stub((args) => JSON.stringify({ html_url: 'https://github.com/example/tasks/pull/7#pullrequestreview-9', args }))
    expect(confirmPost(db, run, [], empty.token, who, api, undefined, { event: 'approve', text: '' }).filed).toEqual([])
    expect(JSON.parse(calls[0].input!)).toEqual({ event: 'APPROVE' })
    expect(() => postPreview(db, run, [], undefined, { event: 'request-changes', text: '  \n' })).toThrow(/needs some text/)
    expect(() => postPreview(db, run, [], undefined, { text: '' })).toThrow(/needs some text/)
    expect(() => postPreview(db, run, [], undefined, { event: 'merge' as never })).toThrow(/not a verdict/)
  })

  it('treats the same empty approval on a later run as a new send, not a repeat', () => {
    const run = finished()
    const first = postPreview(db, run, [], undefined, { event: 'approve', text: '' })
    const next = finished(codeReview(), { pr: 7 })
    const later = postPreview(db, next, [], undefined, { event: 'approve', text: '' })
    expect(later.token).not.toBe(first.token)
  })

  it("does not take an earlier send of the same words, already recorded, for the one whose answer was lost", () => {
    const options = { event: 'approve' as const, text: 'Fine by me.' }
    const first = finished()
    const firstPreview = postPreview(db, first, [], undefined, options)
    const items: Record<string, unknown>[] = []
    let posts = 0
    let lose = false
    const api: GhApi = (_host, args, input) => {
      if (args.includes('--method')) {
        posts += 1
        items.push({ ...JSON.parse(input!) as object, state: 'APPROVED', body: 'Fine by me.', user: { login: 'me' }, submitted_at: new Date().toISOString(), html_url: `https://github.com/example/tasks/pull/7#pullrequestreview-${posts}` })
        if (lose) throw new Error(`gh api ${args.join(' ')} failed: timed out after 1m`)
        return JSON.stringify(items.at(-1))
      }
      if (args[0] === 'user') return JSON.stringify({ login: 'me' })
      if (args.includes('--paginate')) return JSON.stringify([items])
      throw new Error('HTTP 404')
    }
    confirmPost(db, first, [], firstPreview.token, who, api, undefined, options)
    // Another run's approval, a minute later; its answer is lost, and the GitHub list holds only the first one's review so far.
    const second = finished(codeReview(), { pr: 7 })
    const secondPreview = postPreview(db, second, [], undefined, options)
    lose = true
    items.length = 0
    items.push({ state: 'APPROVED', body: 'Fine by me.', user: { login: 'me' }, submitted_at: new Date().toISOString(), html_url: 'https://github.com/example/tasks/pull/7#pullrequestreview-1' })
    expect(() => confirmPost(db, second, [], secondPreview.token, who, api, undefined, options)).toThrow(/GitHub may have received it/)
    expect(posts).toBe(2)
    db.prepare("UPDATE run_actions SET at = ? WHERE json_extract(detail, '$.token') = ?").run(new Date(Date.now() - 3 * 60_000).toISOString(), secondPreview.token)
    lose = false
    items.length = 0
    items.push({ state: 'APPROVED', body: 'Fine by me.', user: { login: 'me' }, submitted_at: new Date().toISOString(), html_url: 'https://github.com/example/tasks/pull/7#pullrequestreview-1' })
    const again = confirmPost(db, second, [], secondPreview.token, who, api, undefined, options)
    // It was not found, so it was sent again, instead of recording the first review as this one.
    expect(posts).toBe(3)
    expect(again.url).toBe('https://github.com/example/tasks/pull/7#pullrequestreview-3')
  })

  it('finds a review whose answer was lost, only one of yours submitted after the claim, on any page', () => {
    const run = finished()
    const options = { event: 'approve' as const, text: 'Fine by me.' }
    const preview = postPreview(db, run, [], undefined, options)
    const items: Record<string, unknown>[] = []
    const calls: string[][] = []
    const api: GhApi = (_host, args, input) => {
      calls.push(args)
      if (args.includes('--method')) {
        items.push({ ...JSON.parse(input!) as object, state: 'APPROVED', body: 'Fine by me.', user: { login: 'me' }, submitted_at: new Date().toISOString(), html_url: 'https://github.com/example/tasks/pull/7#pullrequestreview-5' })
        throw new Error(`gh api ${args.join(' ')} failed: timed out after 1m`)
      }
      if (args[0] === 'user') return JSON.stringify({ login: 'me' })
      if (args.includes('--paginate') && args.some((a) => /pulls\/7\/reviews/.test(a))) return JSON.stringify([[{ state: 'APPROVED', body: 'Fine by me.', user: { login: 'someone-else' }, submitted_at: new Date().toISOString() }], items])
      throw new Error('HTTP 404')
    }
    expect(() => confirmPost(db, run, [], preview.token, who, api, undefined, options)).toThrow(/GitHub may have received it/)
    const again = confirmPost(db, run, [], preview.token, who, api, undefined, options)
    expect(again.url).toBe('https://github.com/example/tasks/pull/7#pullrequestreview-5')
    expect(calls.filter((call) => call.includes('--method'))).toHaveLength(1)
  })
})
