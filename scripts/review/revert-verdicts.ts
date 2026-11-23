import type { CaseResult, FileResult } from './runners'

export type RevertVerdict = 'detects-change' | 'crashed' | 'still-passes' | 'broken-at-head' | 'not-run'

export interface RevertVerdictRow {
  file: string
  runner: string
  name: string
  isNew: boolean
  verdict: RevertVerdict
  evidence?: string
}

// Missing code is weak evidence that a test checked the changed behaviour.
export function isRevertCrash(failure = ''): boolean {
  return /is not a function|is not a constructor|Cannot find module|Failed to (load|resolve)|is not defined|does not provide an export|Cannot read propert(y|ies) of (undefined|null)|No ".+" export is defined/i.test(failure.split('\n')[0])
}

function caseVerdict(head: CaseResult, reverted: FileResult | undefined): Pick<RevertVerdictRow, 'verdict' | 'evidence'> {
  if (head.status === 'failed') return { verdict: 'broken-at-head', evidence: head.failure }
  if (head.status !== 'passed') return { verdict: 'not-run' }
  if (reverted?.loadError) return { verdict: 'crashed', evidence: reverted.loadError }
  const result = reverted?.cases.find(({ name }) => name === head.name)
  if (!result) return { verdict: 'crashed', evidence: 'case missing from reverted run' }
  if (result.status === 'passed') return { verdict: 'still-passes' }
  if (result.status !== 'failed') return { verdict: 'not-run' }

  return { verdict: isRevertCrash(result.failure) ? 'crashed' : 'detects-change', evidence: result.failure }
}

export function revertVerdicts(
  head: CaseResult[], reverted: FileResult | undefined, added: ReadonlySet<number> | 'all', baseSource: string, runner: string,
): RevertVerdictRow[] {
  const sorted = [...head].sort((a, b) => (a.line ?? 0) - (b.line ?? 0))
  const changed = added === 'all' ? [] : [...added]
  return sorted.flatMap((test, i) => {
    if (added !== 'all') {
      const start = test.line ?? 0
      const next = sorted.slice(i + 1).find((other) => (other.line ?? 0) > start)?.line ?? Infinity
      if (!changed.some((line) => line >= start && line < next)) return []
    }
    // Parameterized titles are formatted, so a renamed case reads as new.
    const isNew = added === 'all' || !baseSource.includes(test.title)
    return [{ file: test.file, runner, name: test.name, isNew, ...caseVerdict(test, reverted) }]
  })
}
