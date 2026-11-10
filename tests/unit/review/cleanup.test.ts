import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pruneRevertWorktrees, removeClosedPrs, removePr, selectPrs, stopPids, trimPr, unfiledDrafts } from '../../../scripts/review/cleanup'

vi.mock('node:child_process', () => ({ execFileSync: vi.fn(), spawnSync: vi.fn() }))

beforeEach(() => {
  vi.mocked(execFileSync).mockReset().mockReturnValue('')
  vi.mocked(spawnSync).mockReset().mockReturnValue({ status: 0, stdout: '', stderr: '' } as ReturnType<typeof spawnSync>)
})

describe('unfiledDrafts', () => {
  it('treats a draft without a Filed: line as unfiled', () => {
    expect(
      unfiledDrafts({
        'race.md': '# Race\n\nbody',
        'done.md': '# Done\n\nbody\n\nFiled: https://github.com/o/r/issues/12',
      }),
    ).toEqual(['race.md'])
  })
})

describe('selectPrs', () => {
  const local = [3355, 3368, 3378]

  it('cleans only PRs that are no longer open by default', () => {
    expect(selectPrs(local, { explicit: [], all: false, open: new Set([3368]) })).toEqual([3355, 3378])
  })

  it('deletes nothing when the open list is unknown', () => {
    expect(selectPrs(local, { explicit: [], all: false, open: null })).toEqual([])
  })

  it('honours explicit PRs and --all', () => {
    expect(selectPrs(local, { explicit: [3368], all: false, open: null })).toEqual([3368])
    expect(selectPrs(local, { explicit: [], all: true, open: null })).toEqual(local)
  })
})

describe('stopPids', () => {
  it('stops each listed process group, falls back to the pid, and deletes the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-pids-'))
    const kill = vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid === -222) throw new Error('ESRCH')
      return true
    }) as typeof process.kill)
    try {
      const file = join(dir, 'app.pids')
      writeFileSync(file, '111\n222\n\nnot-a-pid\n')
      const log: string[] = []
      stopPids(file, (m) => log.push(m))
      expect(kill.mock.calls).toEqual([[-111, 'SIGTERM'], [-222, 'SIGTERM'], [222, 'SIGTERM']])
      expect(log).toEqual(['stopped app process 111', 'stopped app process 222'])
      expect(readdirSync(dir)).toEqual([])
    } finally {
      kill.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('trimPr', () => {
  it('preserves a completed review for incremental runs, including after a standalone trim', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-trim-'))
    try {
      const ws = join(root, '.review', 'pr-999999')
      mkdirSync(ws, { recursive: true })
      const usage = { level: 'standard', diffBytes: 2000, inputTokens: 1500000 }
      writeFileSync(join(ws, 'meta.json'), JSON.stringify({ base: 'previous', mergeBase: 'base', head: 'head' }))
      writeFileSync(join(ws, 'usage-current.json'), JSON.stringify(usage))
      writeFileSync(join(ws, 'plan.md'), 'plan')
      writeFileSync(join(ws, 'explain.md'), 'explanation')
      writeFileSync(join(ws, 'report.md'), 'report')
      writeFileSync(join(ws, 'report-head.json'), JSON.stringify({ head: 'head' }))
      trimPr(root, 999999, () => {}, { keepReview: true })
      trimPr(root, 999999, () => {})
      expect(readdirSync(ws).sort()).toEqual(['last-review.json', 'report.md'])
      expect(JSON.parse(readFileSync(join(ws, 'last-review.json'), 'utf8'))).toEqual({
        base: 'base', head: 'head', plan: 'plan', explanation: 'explanation', report: 'report', usage,
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("doesn't save a report left from an earlier head as the new head's review", () => {
    const root = mkdtempSync(join(tmpdir(), 'review-trim-'))
    try {
      const ws = join(root, '.review', 'pr-999999')
      mkdirSync(ws, { recursive: true })
      const earlier = { base: 'base', head: 'commit-a', plan: 'plan a', explanation: '', report: 'report a' }
      writeFileSync(join(ws, 'last-review.json'), JSON.stringify(earlier))
      // context ran again at B and the planner wrote a new plan; report.md is still A's
      writeFileSync(join(ws, 'meta.json'), JSON.stringify({ base: 'commit-a', mergeBase: 'base', head: 'commit-b' }))
      writeFileSync(join(ws, 'plan.md'), 'plan b')
      writeFileSync(join(ws, 'report.md'), 'report a')
      writeFileSync(join(ws, 'report-head.json'), JSON.stringify({ head: 'commit-a' }))
      const log: string[] = []
      trimPr(root, 999999, (m) => log.push(m), { keepReview: true })
      expect(JSON.parse(readFileSync(join(ws, 'last-review.json'), 'utf8'))).toEqual(earlier)
      expect(log.join('\n')).toMatch(/not saving pr-999999 as a completed review: report\.md was drafted for commit-a, but the workspace is now at commit-b/)
      // with no binding at all, it isn't saved either
      writeFileSync(join(ws, 'meta.json'), JSON.stringify({ base: 'commit-a', mergeBase: 'base', head: 'commit-b' }))
      writeFileSync(join(ws, 'plan.md'), 'plan b')
      trimPr(root, 999999, (m) => log.push(m), { keepReview: true })
      expect(JSON.parse(readFileSync(join(ws, 'last-review.json'), 'utf8'))).toEqual(earlier)
      expect(log.at(-2)).toMatch(/was never checked as a draft at commit-b/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps a standalone audit and unfiled drafts when requested', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-trim-'))
    try {
      const ws = join(root, '.review', 'pr-999999')
      mkdirSync(join(ws, 'issues'), { recursive: true })
      for (const f of ['audit.md', 'plan.md', 'meta.json', 'source.diff']) writeFileSync(join(ws, f), 'x')
      writeFileSync(join(ws, 'issues', 'open.md'), '# Bug')

      trimPr(root, 999999, () => {}, { keepAudit: true })

      expect(readdirSync(ws).sort()).toEqual(['audit.md', 'issues'])
      expect(readdirSync(join(ws, 'issues'))).toEqual(['open.md'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses to trim before a result has been written', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-trim-'))
    try {
      const ws = join(root, '.review', 'pr-999999')
      mkdirSync(ws, { recursive: true })
      writeFileSync(join(ws, 'plan.md'), 'x')

      expect(() => trimPr(root, 999999, () => {})).toThrow('no report.md')
      expect(() => trimPr(root, 999999, () => {}, { keepAudit: true })).toThrow('no report.md or audit.md')
      expect(readdirSync(ws)).toEqual(['plan.md'])
      expect(execFileSync).not.toHaveBeenCalled()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('preserves inputs and reports a ref-deletion failure instead of claiming success', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-trim-'))
    try {
      const ws = join(root, '.review', 'pr-999999')
      mkdirSync(ws, { recursive: true })
      writeFileSync(join(ws, 'report.md'), 'x')
      writeFileSync(join(ws, 'plan.md'), 'x')
      vi.mocked(execFileSync).mockImplementation(() => { throw new Error('git ref is read-only') })
      const log = vi.fn()

      expect(() => trimPr(root, 999999, log)).toThrow('git ref is read-only')
      expect(readdirSync(ws).sort()).toEqual(['plan.md', 'report.md'])
      expect(log).not.toHaveBeenCalled()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('honours dry-run when trimming and does not delete files or refs', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-trim-'))
    try {
      const ws = join(root, '.review', 'pr-999999')
      mkdirSync(ws, { recursive: true })
      writeFileSync(join(ws, 'report.md'), 'x')
      writeFileSync(join(ws, 'plan.md'), 'x')

      trimPr(root, 999999, () => {}, { dryRun: true })

      expect(readdirSync(ws).sort()).toEqual(['plan.md', 'report.md'])
      expect(execFileSync).not.toHaveBeenCalled()
      expect(spawnSync).not.toHaveBeenCalled()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps report.md and unfiled drafts, deletes everything else', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-trim-'))
    try {
      const ws = join(root, '.review', 'pr-999999')
      mkdirSync(join(ws, 'issues'), { recursive: true })
      for (const f of ['report.md', 'plan.md', 'audit.md', 'source.diff', 'probe.mjs']) writeFileSync(join(ws, f), 'x')
      writeFileSync(join(ws, 'issues', 'open.md'), '# Bug')
      writeFileSync(join(ws, 'issues', 'done.md'), '# Bug\n\nFiled: https://github.com/o/r/issues/1')

      trimPr(root, 999999, () => {})

      expect(readdirSync(ws).sort()).toEqual(['issues', 'report.md'])
      expect(readdirSync(join(ws, 'issues'))).toEqual(['open.md'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('drops the issues folder when every draft was filed', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-trim-'))
    try {
      const ws = join(root, '.review', 'pr-999998')
      mkdirSync(join(ws, 'issues'), { recursive: true })
      writeFileSync(join(ws, 'report.md'), 'x')
      writeFileSync(join(ws, 'issues', 'done.md'), 'Filed: https://github.com/o/r/issues/1')

      trimPr(root, 999998, () => {})

      expect(readdirSync(ws)).toEqual(['report.md'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('removeClosedPrs', () => {
  it('explains a GitHub failure and preserves every workspace', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-cleanup-'))
    try {
      const ws = join(root, '.review', 'pr-999999')
      mkdirSync(ws, { recursive: true })
      writeFileSync(join(ws, 'report.md'), 'x')
      vi.mocked(execFileSync).mockImplementation((_, args) => args?.[0] === 'for-each-ref' ? 'refs/review/pr-999997\n' : '')
      vi.mocked(spawnSync).mockImplementation((command) => ({
        status: command === 'gh' ? 1 : 0,
        stdout: '',
        stderr: command === 'gh' ? 'error connecting to api.github.com' : '',
      } as ReturnType<typeof spawnSync>))
      const log = vi.fn()

      removeClosedPrs(root, undefined, log)

      expect(readdirSync(ws)).toEqual(['report.md'])
      expect(log).toHaveBeenCalledWith(expect.stringContaining('cleanup skipped'))
      expect(log).toHaveBeenCalledWith(expect.stringContaining('error connecting to api.github.com'))
      expect(vi.mocked(execFileSync).mock.calls.some(([, args]) => args?.[0] === 'update-ref')).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('removes closed reviews, keeps open/current reviews, and uses the requested checkout', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-cleanup-'))
    try {
      for (const n of [999997, 999998, 999999]) mkdirSync(join(root, '.review', `pr-${n}`), { recursive: true })
      vi.mocked(execFileSync).mockImplementation((_, args) => args?.[0] === 'for-each-ref' ? 'refs/review/pr-999997\n' : '')
      vi.mocked(spawnSync).mockImplementation((command) => ({
        status: 0,
        stdout: command === 'gh' ? '999998\n' : 'refs/review/pr-999997\n',
        stderr: '',
      } as ReturnType<typeof spawnSync>))

      removeClosedPrs(root, 999999, () => {})

      expect(readdirSync(join(root, '.review')).sort()).toEqual(['pr-999998', 'pr-999999'])
      expect(execFileSync).toHaveBeenCalledWith('git', ['update-ref', '-d', 'refs/review/pr-999997'], expect.objectContaining({ cwd: root }))
      expect(vi.mocked(execFileSync).mock.calls.every(([, , opts]) => opts?.cwd === root)).toBe(true)
      expect(vi.mocked(spawnSync).mock.calls.every(([, , opts]) => opts?.cwd === root)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('removePr', () => {
  it('preserves the workspace if its ref cannot be deleted', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-cleanup-'))
    try {
      const ws = join(root, '.review', 'pr-999999')
      mkdirSync(ws, { recursive: true })
      writeFileSync(join(ws, 'report.md'), 'x')
      vi.mocked(execFileSync).mockImplementation((_, args) => {
        if (args?.[0] === 'for-each-ref') return 'refs/review/pr-999999\n'
        throw new Error('git ref is read-only')
      })

      expect(() => removePr(root, 999999, () => {})).toThrow('git ref is read-only')
      expect(readdirSync(ws)).toEqual(['report.md'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('pruneRevertWorktrees', () => {
  it('reports git prune errors instead of claiming cleanup succeeded', () => {
    const log = vi.fn()
    vi.mocked(execFileSync).mockImplementation((_, args) => {
      if (args?.[1] === 'prune') throw new Error('worktree metadata is read-only')
      return ''
    })

    expect(() => pruneRevertWorktrees(log)).toThrow('worktree metadata is read-only')
    expect(log).not.toHaveBeenCalled()
  })
})
