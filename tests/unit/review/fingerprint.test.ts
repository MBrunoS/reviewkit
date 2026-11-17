import { fingerprint, matchFindings } from '../../../scripts/review/fingerprint'

const code = { findingId: 'a', rule: 'retry', path: 'src/task.ts', startLine: 3, endLine: 4, quote: 'task.save()' }

describe('finding fingerprint', () => {
  it('ignores lines, whitespace in the quote and evidence wording of code findings', () => {
    expect(fingerprint({ ...code, startLine: 40, endLine: 41 })).toBe(fingerprint(code))
    expect(fingerprint({ ...code, quote: '  task.save()\n' })).toBe(fingerprint(code))
    expect(fingerprint({ ...code, quote: 'task\n  .save()' })).toBe(fingerprint({ ...code, quote: 'task .save()' }))
    expect(fingerprint({ ...code, evidence: 'Reworded evidence.' })).toBe(fingerprint({ ...code, evidence: 'Original evidence.' }))
  })

  it('changes with the rule, the path or edited quote wording', () => {
    expect(fingerprint({ ...code, rule: 'other' })).not.toBe(fingerprint(code))
    expect(fingerprint({ ...code, path: 'src/other.ts' })).not.toBe(fingerprint(code))
    expect(fingerprint({ ...code, quote: 'task.persist()' })).not.toBe(fingerprint(code))
  })

  it('uses normalized evidence for findings without a path, as text or an evidence object', () => {
    const scope = { findingId: 's', rule: 'scope:expected-paths', evidence: { text: 'Changed  outside: a.ts' } }
    expect(fingerprint(scope)).toBe(fingerprint({ rule: scope.rule, evidence: 'Changed outside: a.ts ' }))
    expect(fingerprint(scope)).not.toBe(fingerprint({ rule: scope.rule, evidence: 'Changed outside: b.ts' }))
  })
})

describe('finding matching', () => {
  it('follows a finding to moved lines', () => {
    const moved = { ...code, findingId: 'b', startLine: 30, endLine: 31 }
    expect(matchFindings([code], [moved])).toEqual({ matched: [{ before: code, after: moved }], added: [], removed: [] })
  })

  it('tells repeated quotes apart by range, and leaves them unmatched when both moved', () => {
    const second = { ...code, findingId: 'b', startLine: 12, endLine: 13 }
    const same = { ...code, findingId: 'c' }
    const moved = { ...second, findingId: 'd', startLine: 22, endLine: 23 }
    expect(matchFindings([code, second], [moved, same])).toEqual({
      matched: [{ before: code, after: same }, { before: second, after: moved }], added: [], removed: [],
    })
    const both = [{ ...code, findingId: 'e', startLine: 50, endLine: 51 }, { ...code, findingId: 'f', startLine: 60, endLine: 61 }]
    expect(matchFindings([code, second], both)).toEqual({ matched: [], added: both, removed: [code, second] })
  })

  it('treats edited quote wording as a new finding and keeps a reused ID with its fingerprint', () => {
    const edited = { ...code, findingId: 'a', quote: 'task.persist()' }
    expect(matchFindings([code], [edited])).toEqual({ matched: [], added: [edited], removed: [code] })
    // A kept ID wins over a closer range: --since-last already chose the predecessor.
    const second = { ...code, findingId: 'b', startLine: 12, endLine: 13 }
    const kept = { ...code, findingId: 'b', startLine: 3, endLine: 4 }
    expect(matchFindings([code, second], [kept]).matched).toEqual([{ before: second, after: kept }])
  })
})
