// Sending a review's text to GitHub (#158): `reviewkit post` and `reviewkit issue` print the exact text and a
// token, and send only that text with that token, once. Every send goes to a stand-in for gh: nothing here
// reaches GitHub.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actionsOf, actionText } from '../../../scripts/review/actions'
import { openDb, type Db } from '../../../scripts/review/db'
import { recordDecision } from '../../../scripts/review/lifecycle'
import { recordCheckResult } from '../../../scripts/review/manual'
import { BODY_MAX, confirmIssue, confirmPost, confirmToken, issueDrafts, issuePreview, postPreview, type GhApi } from '../../../scripts/review/post'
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
  db?.close()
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
    expect(preview.token).toBe(confirmToken('post', ['github.com', 'example/tasks', '7', preview.body]))
    expect(preview.command).toBe(`reviewkit post ${run.id} --confirm ${preview.token}`)
    expect(postPreview(db, run, []).token).toBe(preview.token)
    // A decision drops a finding from what posting files; a recorded result changes the text, so the token.
    recordDecision(db, run, [F3], 'dismissed', undefined, 'not-worth-it')
    expect(postPreview(db, run, []).files).not.toContain(F3)
    db.close()
    const withChecks = finished({ ...codeReview(), manualChecks: [{ id: 'M1', title: 'Save on Safari', risk: 'H', kind: 'web', startingState: 'Signed in.', steps: ['Save'], expected: 'One task.', breakCondition: { notApplicable: 'n/a' } }] } as Review)
    const before = postPreview(db, withChecks, [])
    recordCheckResult(db, withChecks, 'M1', 'fail', 'Two tasks appear', { origin: 'tui' })
    const after = postPreview(db, withChecks, [])
    expect(after.body).toBe(`${before.body}\n## Checked by hand since the report\n\n- **M1** [H] Save on Safari: fail (Two tasks appear)\n`)
    expect(after.token).not.toBe(before.token)
  })

  it('previews chosen findings as the TUI copies them, and refuses an unknown one', () => {
    const run = finished()
    const preview = postPreview(db, run, [F2, F1, F2])
    expect(preview.findingIds).toEqual([F2, F1])
    expect(preview.body.split('\n')[0]).toBe(`## ReviewKit: PR #7, run ${run.id}: Save tasks`)
    expect(preview.body).toContain('- **A retry can save twice** (Should fix')
    expect(preview.body.indexOf('A retry can save twice')).toBeLessThan(preview.body.indexOf('Tenant check is skipped'))
    expect(preview.files).toEqual([F2, F1])
    expect(preview.command).toBe(`reviewkit post ${run.id} ${F2} ${F1} --confirm ${preview.token}`)
    expect(preview.token).not.toBe(postPreview(db, run, [F1, F2]).token)
    expect(() => postPreview(db, run, ['F9'])).toThrow(`run ${run.id} has no finding F9; its findings are ${F1}, ${F2}`)
  })

  it('sends only clean text: no escape sequence, control or invisible character reaches GitHub', () => {
    const review = codeReview()
    review.findings[0].title = 'Tenant \u001b]52;c;cHduZWQ=\u0007check \u001b[31mskipped‮'
    const run = finished(review)
    const { body } = postPreview(db, run, [F1])
    expect(body).toContain('- **Tenant check skipped**')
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
    // A claim that never heard back (the process died mid-send) blocks the token: it may have posted.
    const next = postPreview(db, run, [F2])
    db.prepare("INSERT INTO run_actions (run, kind, subject, detail, origin, at) VALUES (?, 'post', NULL, ?, 'cli', '2026-11-28T10:00:00.000Z')")
      .run(run.key, JSON.stringify({ token: next.token, findingIds: [F2], status: 'pending' }))
    expect(() => confirmPost(db, run, [F2], next.token, who, ok.api)).toThrow(/began at 2026-11-28T10:00:00.000Z and never recorded GitHub's answer: check PR #7/)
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
    expect(() => confirmIssue(db, run, 'retry-twice.md', unlabelled.token, who, labelled.api)).toThrow(/its label or where it goes changed/)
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
