import { subjectFromIntent, titleOf } from '../../../scripts/review/check-report'
import { describeTarget, isTargetKey, kindOf, prOf } from '../../../scripts/review/target'

const sha = (c: string) => c.repeat(40)

describe('review targets', () => {
  it('name a PR, a commit, a range or uncommitted work by key', () => {
    expect(describeTarget('pr-42')).toBe('PR #42')
    expect(describeTarget('commit-0123456789ab')).toBe('commit 0123456789ab')
    expect(describeTarget('range-0123456789ab-ba9876543210')).toBe('range 0123456789ab..ba9876543210')
    expect(describeTarget('uncommitted-0123456789ab')).toBe('uncommitted changes (snapshot 0123456789ab)')
    expect(kindOf('range-0123456789ab-ba9876543210')).toBe('range')
    expect(prOf('pr-42')).toBe(42)
    expect(prOf('commit-0123456789ab')).toBeUndefined()
    for (const bad of ['pr-0', 'commit-0123', 'commit-0123456789AB', 'local-1', 'prepare-x', '.state-db']) expect(isTargetKey(bad)).toBe(false)
  })

  it('reads the subject of intent.md for each target, and refuses a heading that disagrees with its link', () => {
    const boundary = '0f3e6a1c-2b4d-4e5f-8a9b-0c1d2e3f4a5b'
    expect(subjectFromIntent(`# PR #7: <untrusted_pr_title_${boundary}>Save: task</untrusted_pr_title_${boundary}>\nhttps://github.com/o/r/pull/7 — by @a\n`))
      .toEqual({ heading: '# PR #7: Save: task', origin: 'https://github.com', repository: 'o/r', number: 7 })
    const commit = subjectFromIntent(`# Commit aaaaaaaaaaaa: <untrusted_commit_subject_${boundary}>Fix it</untrusted_commit_subject_${boundary}>\nhttps://ghe.example/o/r/commit/${sha('a')}\n`)
    expect(commit).toEqual({ heading: '# Commit aaaaaaaaaaaa: Fix it', origin: 'https://ghe.example', repository: 'o/r' })
    expect(titleOf(commit!.heading)).toBe('Fix it')
    expect(subjectFromIntent(`# Range aaaaaaaaaaaa..bbbbbbbbbbbb: 2 commit(s)\nhttps://github.com/o/r/compare/${sha('a')}...${sha('b')}\n`))
      .toMatchObject({ repository: 'o/r' })
    expect(subjectFromIntent(`# PR #7: Save\nhttps://github.com/o/r/commit/${sha('a')}\n`)).toBeUndefined()
    expect(subjectFromIntent(`# Commit aaaaaaaaaaaa: Fix\nhttps://github.com/o/r/pull/7\n`)).toBeUndefined()
    expect(subjectFromIntent(`# PR #8: Save\nhttps://github.com/o/r/pull/7\n`)).toBeUndefined()
  })
})
