import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveProfile } from '../../../scripts/review/profiles'
import { gapLinks, isPublished, lengthWarning, removedBehaviourVerdicts, reportProblems, type GapLinks } from '../../../scripts/review/check-report'

const where = `[apps/api/src/lib/storage/note-store.ts:998](https://github.com/acme/app/blob/${'a'.repeat(40)}/apps/api/src/lib/storage/note-store.ts#L998)`

const good = `# Review: PR #1, x
**0 blockers · 1 should fix · 0 test improvements · 1 follow-up**: nothing blocks; **1 ask** before approving

## What this PR does
- Saves the task on an empty program.

## How it's built
| Change | Where | Why (AC / decision) |
|---|---|---|
| Guard the cursor insert | ${where} | AC1 |

## Focus
Low risk.
`

const blocker = `
## Blockers
1. **[H] A user can delete another organization's task.**
   **What happens:** A user submits a task ID belonging to another organization, and that task is deleted instead of the request being rejected.
   **Evidence:** The delete query at ${where} filters by task ID only.
   **Why this is a blocker:** This permits one organization to destroy another organization's data.
   **Fix:** Filter by both task ID and organization ID, and add a test proving a foreign task remains unchanged.
`

const shouldFix = `
## Should fix
1. **[H] Verify that a repeated request cannot create two tasks.**
   **What happens:** A client can retry after losing the response; the tests do not show whether this creates a duplicate task.
   **Evidence:** The test at ${where} calls the endpoint only once.
   **Why ask before approving:** Duplicate tasks could cause a worker to repeat a job. This is an unverified risk, not a reproduced defect.
   **Fix:** Send the same request twice in an integration test and assert that only one task exists.
`

describe('reportProblems', () => {
  it('accepts a complete report', () => {
    expect(reportProblems(good)).toEqual([])
  })

  it.each([
    '\`apps/api/src/lib/storage/note-store.ts:998\`',
    where.replace(/https:\/\/[^)]+/, '/apps/api/src/lib/storage/note-store.ts:998'),
    where.replace('github.com', 'example.com'),
    where.replace('a'.repeat(40), 'main'),
    where.replace('#L998', ''),
    where.replace('#L998', '#L999'),
    where.replace('#L998', '#L0'),
    where.replace('apps/api/src/lib/storage/note-store.ts#', 'wrong-file.ts#'),
    where.replace('apps/api/src/lib/storage/note-store.ts#', 'bad%XX.ts#'),
    `${where}, \`other.ts:12\``,
  ])('rejects a Where cell without matching GitHub line permalinks: %s', (location) => {
    expect(reportProblems(good.replace(where, location))).toContain(
      '"## How it\'s built" row 1: every Where location must be a GitHub commit permalink labelled with the matching full path:line',
    )
  })

  it('accepts multiple locations, encoded paths, and line ranges', () => {
    const range = `[libs/core/src/a file.ts:12-14](https://github.com/acme/app/blob/${'b'.repeat(40)}/libs/core/src/a%20file.ts#L12-L14)`
    expect(reportProblems(good.replace(where, `${where}, ${range}`))).toEqual([])
    expect(reportProblems(good.replace(where, `${where}<br>${range}`))).toEqual([])
    expect(reportProblems(good.replace(where, range.replace(':12-14]', ':14-12]').replace('#L12-L14', '#L14-L12')))).not.toEqual([])
  })

  it('accepts self-contained blocker and approval-question comments', () => {
    expect(reportProblems(good + blocker + shouldFix)).toEqual([])
  })

  it('rejects an approval section written as prose instead of separate findings', () => {
    expect(reportProblems(good + '\n## Should fix\nThe tests are weak.\n')).toContain(
      '"## Should fix" has no finding list',
    )
  })

  it.each([
    ['What happens', blocker],
    ['Evidence', blocker],
    ['Why this is a blocker', blocker],
    ['Fix', blocker],
    ['Why ask before approving', shouldFix],
  ])('rejects a finding missing %s', (field, finding) => {
    const bad = finding.replace(new RegExp(`^.*\\*\\*${field}:\\*\\*.*\\n`, 'm'), '')
    expect(reportProblems(good + bad).some((p) => p.includes(`missing or empty "${field}:"`))).toBe(true)
  })

  it('checks each finding, including empty fields', () => {
    const bad = blocker.replace('1. **[H]', '2. **[H]').replace(/^.*\*\*Evidence:\*\*.*$/m, '   **Evidence:**')
    expect(reportProblems(good + blocker + bad.replace('\n## Blockers\n', '\n'))).toEqual([
      '"## Blockers" finding 2: missing or empty "Evidence:". Each finding must stand alone as a PR comment',
    ])
  })

  it('catches a report that dropped the explanation (the missing-explanation failure)', () => {
    const noExplain = good.replace(/## What this PR does[\s\S]*?(?=## Focus)/, '')
    expect(reportProblems(noExplain)).toEqual([
      'missing "## What this PR does"',
      `missing "## How it's built"`,
    ])
  })

  it('catches an empty change table and a missing verdict', () => {
    const bad = good
      .replace(/^\*\*0 blockers.*$/m, 'Recommend requesting changes')
      .replace(/\| Guard the cursor insert.*\n/, '')
    expect(reportProblems(bad)).toEqual([
      'missing the verdict line ("**n blockers · n should fix · n test improvements · n follow-ups**: …")',
      `"## How it's built" has no table rows`,
    ])
  })

  it('catches leftover template placeholders', () => {
    expect(reportProblems(good.replace('Low risk.', '<1–2 sentences>'))).toEqual([
      'still contains template placeholders like <finding>',
    ])
  })

  it('rejects pointers to files the trim deletes, and plan IDs', () => {
    const bad = good.replace('Low risk.', 'See `audit.md` and `nearby.md`; covers P3 and P4/P6.')
    expect(reportProblems(bad)).toEqual([
      'points at files the trim deletes: audit.md, nearby.md. Put what matters in the report itself',
      'uses plan case IDs like "P3", which mean nothing once plan.md is gone. Describe the case',
    ])
  })

  it.each(['verification.json', 'verification-input.json'])('rejects workspace references to %s', (basename) => {
    const workspaceFile = `.review/pr-7/runs/1/${basename}`
    for (const reference of [workspaceFile, `[verifier output](${workspaceFile})`, `[verifier output](./${basename})`]) {
      const bad = good.replace('Low risk.', `See ${reference}.`)
      expect(reportProblems(bad)).toEqual([
        `points at files the trim deletes: ${basename}. Put what matters in the report itself`,
      ])
    }
  })

  it('accepts an unfiled draft that exists, rejects one that does not', () => {
    const withDraft = good + '\n## Follow-ups\n- [M] Race: `issues/race.md`\n'
    expect(reportProblems(withDraft, (n) => n === 'race.md')).toEqual([])
    expect(reportProblems(withDraft, () => false)).toEqual([
      "names issues/race.md, which doesn't exist. Use the filed issue's URL",
    ])
  })
})

describe('reportProblems: project without a runnable app', () => {
  // No execute stage and no hand-off: the header says so, manual checks are listed, nothing is pending.
  const noApp = good.replace(
    /^(\*\*\d+ blockers.*)$/m,
    '$1\nIntent: clear · Plan: 6 cases (H: 2) · Tests: 2 verified by revert, 0 weak, 1 missing · Executed: skipped · Not run here: e2e 1\nRemoved behaviour: 0 not fully replaced\nSkipped: nearby (turned off in your reviewkit settings), execute (no "Running the app" section in .reviewkit/project.md), handoff (no "Running the app" section in .reviewkit/project.md)',
  ) + shouldFix + '\n## Check manually\n- The empty-program screen shows the saved task: open a program with no tasks and add one.\n'

  it('passes as a draft and as the final report', () => {
    const report = noApp.replace('**0 blockers · 1 should fix · 0 test improvements · 1 follow-up**', '**0 blockers · 1 should fix · 0 test improvements · 0 follow-ups**')
    expect(reportProblems(report)).toEqual([])
    expect(reportProblems(report, () => true, { final: true })).toEqual([])
  })
})

describe('reportProblems: hand-off', () => {
  const draft = good.replace(/^(\*\*\d+ blockers.*)$/m, '$1\n**Hand-off:** pending, 3 checks for the reviewer')

  it('accepts a pending hand-off in the draft', () => {
    expect(reportProblems(draft)).toEqual([])
  })

  it('rejects a pending hand-off in the final report', () => {
    expect(reportProblems(draft, () => true, { final: true })).toEqual([
      'the hand-off is still pending: merge the reviewer\'s checklist results ("## Checked by hand") and remove the "Hand-off: pending" line',
    ])
    expect(reportProblems(good, () => true, { final: true })).toEqual([])
  })

  it('lets the report link the checklist, which survives trim', () => {
    expect(reportProblems(good + '\n[Manual testing checklist](checklist.md)\n')).toEqual([])
  })
})

describe('reportProblems: removed behaviour from explain.md', () => {
  const explain = (verdicts: string[]) =>
    `# PR #1: explanation\n## Removed behaviour\n| What it did (base) | Now done by (head) | Same situations? | Verdict |\n|---|---|---|---|\n` +
    verdicts.map((v, i) => `| effect ${i} | x | y | ${v} |`).join('\n') +
    '\n## Claims vs. diff\n'
  const withHeader = (n: number, report = good) => report.replace(/^(\*\*\d+ blockers.*)$/m, `$1\nRemoved behaviour: ${n} not fully replaced`)

  it('reads the verdict column and flags free-text verdicts', () => {
    expect(removedBehaviourVerdicts(explain(['Replaced', 'Fewer situations: not while offline', 'Verify X'])).map(({ verdict, known }) => ({ verdict, known }))).toEqual([
      { verdict: 'Replaced', known: true },
      { verdict: 'Fewer situations', known: true },
      { verdict: 'Verify X', known: false },
    ])
    expect(reportProblems(withHeader(1), () => true, { explain: explain(['Fewer situations', 'Verify X']) }).join()).toContain('"Verify X"')
  })

  it('reads a verdict written in bold or italics as that verdict', () => {
    expect(removedBehaviourVerdicts(explain(['**Dropped on purpose**: PR body', '_Mechanical_: types only', '**Verify X**'])).map(({ verdict, known }) => ({ verdict, known }))).toEqual([
      { verdict: 'Dropped on purpose', known: true },
      { verdict: 'Mechanical', known: true },
      { verdict: 'Verify X', known: false },
    ])
  })

  it('requires the header count to match explain.md', () => {
    const e = explain(['Fewer situations', 'Dropped, not explained', 'Replaced', 'Mechanical'])
    expect(reportProblems(good, () => true, { explain: e }).join()).toContain('Removed behaviour: 2 not fully replaced')
    expect(reportProblems(withHeader(1), () => true, { explain: e }).join()).toContain('header says 1')
    expect(reportProblems(withHeader(2), () => true, { explain: e })).toEqual([])
  })

  it('refuses a hand-written report with gaps but no Blocker or Should fix', () => {
    const clean = withHeader(1, good.replace(/\*\*0 blockers · 1 should fix/, '**0 blockers · 0 should fix').replace(/## Should fix[\s\S]*?(?=^## )/m, ''))
    expect(reportProblems(clean, () => true, { explain: explain(['Fewer situations']) }).join()).toContain('no Blocker or Should fix')
    expect(reportProblems(withHeader(1), () => true, { explain: explain(['Fewer situations']) })).toEqual([])
  })

  it('requires every gap row to be linked from its own finding', () => {
    const gapProblem = (rows: string[], links: GapLinks, report = withHeader(rows.filter((r) => r !== 'Replaced').length)) =>
      reportProblems(report, () => true, { explain: explain(rows), gapLinks: links }).some((p) => p.includes('no Blocker or Should fix covers'))
    const two = ['Fewer situations', 'Dropped, not explained']
    // A Should fix about something else doesn't account for a gap.
    expect(gapProblem(['Fewer situations'], { covered: [], disputed: [] })).toBe(true)
    expect(gapProblem(two, { covered: [1], disputed: [] })).toBe(true)
    expect(gapProblem(two, { covered: [2, 1], disputed: [] })).toBe(false)
    expect(gapProblem(['Replaced', 'Fewer situations'], { covered: [1], disputed: [] })).toBe(true)
    // A refuted finding linked to the gap row accounts for it, wherever it points in the code.
    const clean = withHeader(1, good.replace(/\*\*0 blockers · 1 should fix/, '**0 blockers · 0 should fix').replace(/## Should fix[\s\S]*?(?=^## )/m, ''))
    expect(gapProblem(['Fewer situations'], { covered: [], disputed: [1] }, clean)).toBe(false)
    expect(gapProblem(two, { covered: [1], disputed: [2] })).toBe(false)
    // The rendered Markdown isn't evidence of a link.
    const disputed = clean + '\n## Also noted\n- Should fix [H]: **Disputed** · Retry is still supported.\n'
    expect(gapProblem(['Fewer situations'], { covered: [], disputed: [] }, disputed)).toBe(true)
  })

  it('needs nothing when explain.md has no removed behaviour, or is gone', () => {
    expect(reportProblems(good, () => true, { explain: '# PR #1: explanation\n## Change map\n' })).toEqual([])
    expect(reportProblems(good)).toEqual([])
  })
})

describe('gapLinks', () => {
  it('collects the rows Blockers and Should fixes link, keeping disputed findings apart', () => {
    expect(gapLinks([
      { category: 'Should fix', removedBehaviour: [1, 3] },
      { category: 'Blocker', removedBehaviour: [2], verification: { outcome: 'confirmed' } },
      { category: 'Should fix', removedBehaviour: [4], verification: { outcome: 'disputed' } },
      { category: 'Follow-up', removedBehaviour: [5] },
      { category: 'Should fix', removedBehaviour: 'x' },
      { category: 'Should fix' },
    ])).toEqual({ covered: [1, 3, 2], disputed: [4] })
  })
})

describe('lengthWarning', () => {
  it('warns, without failing, when a Standard report passes its length target', () => {
    const long = good + Array.from({ length: 60 }, (_, i) => `- line ${i}`).join('\n')
    expect(reportProblems(long, () => true, {})).toEqual(reportProblems(good, () => true, {}))
    const standard = resolveProfile('review', 'standard').report
    expect(lengthWarning(standard, long)).toMatch(/past Standard's target of 50/)
    expect(lengthWarning(standard, good)).toBeNull()
    expect(lengthWarning(resolveProfile('review', 'deep').report, long)).toBeNull()
    expect(lengthWarning(resolveProfile('testing', 'standard').report, long)).toBeNull()
    expect(lengthWarning(standard, 'Trivial: copy only')).toBeNull()
  })
})

describe('reportProblems: uncommitted snapshot', () => {
  const snapshot = 'c'.repeat(40)
  const local = '`apps/api/src/lib/storage/note-store.ts:998`'
  const atSnapshot = where.replace('a'.repeat(40), snapshot)

  it('accepts code-span locations, ranges, and links at other commits', () => {
    expect(reportProblems(good.replace(where, local), undefined, { localHead: snapshot, refuseLinks: true })).toEqual([])
    expect(reportProblems(good.replace(where, `${local}, \`src/a b.ts:12-14\`<br>${where}`), undefined, { localHead: snapshot, refuseLinks: true })).toEqual([])
    expect(reportProblems(good.replace(where, '`` src/`odd`.ts:3 ``'), undefined, { localHead: snapshot, refuseLinks: true })).toEqual([])
  })

  it.each(['`note-store.ts`', '`note-store.ts:0`', '`a.ts:14-12`', `${local} removed`])('rejects a Where cell that is no location: %s', (location) => {
    expect(reportProblems(good.replace(where, location), undefined, { localHead: snapshot, refuseLinks: true })[0]).toMatch(/row 1: every Where location must be the full path:line in backticks/)
  })

  it('rejects GitHub links at the snapshot, which never resolve', () => {
    expect(reportProblems((good + blocker).replace(where, local), undefined, { localHead: snapshot, refuseLinks: true })).toEqual([])
    const linked = reportProblems(good.replace(where, atSnapshot) + blocker.replace(where, atSnapshot), undefined, { localHead: snapshot, refuseLinks: true })
    expect(linked[0]).toMatch(/row 1: every Where location must be the full path:line in backticks/)
    expect(linked[1]).toMatch(/^links to the reviewed commit cccccccccccc on GitHub/)
  })

  it('keeps requiring permalinks when the review is not of uncommitted work', () => {
    expect(reportProblems(good.replace(where, local))).toContain(
      '"## How it\'s built" row 1: every Where location must be a GitHub commit permalink labelled with the matching full path:line',
    )
  })
})

describe('isPublished', () => {
  it('counts a commit a remote-tracking ref or a fetched PR head contains, and nothing else', () => {
    const repo = mkdtempSync(join(tmpdir(), 'reviewkit-published-'))
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd: repo, encoding: 'utf8' }).trim()
    git('init', '-q')
    git('commit', '-q', '--allow-empty', '-m', 'one')
    const one = git('rev-parse', 'HEAD')
    git('commit', '-q', '--allow-empty', '-m', 'two')
    const two = git('rev-parse', 'HEAD')
    git('update-ref', `refs/review/commit-${two.slice(0, 12)}`, two)
    expect(isPublished(repo, one)).toBe(false)
    git('update-ref', 'refs/remotes/origin/main', one)
    expect(isPublished(repo, one)).toBe(true)
    expect(isPublished(repo, two)).toBe(false)
    git('update-ref', 'refs/review/pr-3', two)
    expect(isPublished(repo, two)).toBe(true)
    expect(isPublished(repo, 'f'.repeat(40))).toBe(false)
  })
})

describe('reportProblems: a commit pushed after its report was written', () => {
  const head = 'a'.repeat(40)
  const local = '`apps/api/src/lib/storage/note-store.ts:998`'

  it('keeps accepting path:line, and accepts links to the head now that GitHub has it', () => {
    expect(reportProblems(good.replace(where, local), undefined, { localHead: head, refuseLinks: false })).toEqual([])
    expect(reportProblems(good, undefined, { localHead: head, refuseLinks: false })).toEqual([])
    expect(reportProblems(good.replace(where, `${local}, ${where}`), undefined, { localHead: head, refuseLinks: false })).toEqual([])
    expect(reportProblems(good.replace(where, '`note-store.ts`'), undefined, { localHead: head, refuseLinks: false })).toEqual([
      '"## How it\'s built" row 1: every Where location must be a GitHub commit permalink labelled with the matching full path:line, or the full path:line in backticks',
    ])
  })

  it('refuses links to the head while GitHub lacks it', () => {
    expect(reportProblems(good, undefined, { localHead: head, refuseLinks: true })[0]).toMatch(/is not on GitHub/)
  })
})
