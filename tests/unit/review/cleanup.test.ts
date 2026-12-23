import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gh, git, gitOk, ProcError } from '../../../scripts/review/proc'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOUSEKEEPING_INTERVAL_MS, housekeepingDue, markHousekeeping, pruneRevertWorktrees, removeClosedPrs, removePr, selectPrs, stopApp, stopPids, trimRun, unfiledDrafts } from '../../../scripts/review/cleanup'
import { ancestorsOf, processGroupOf } from '../../../scripts/review/process-group'
import { markWorkspaceOwner, workspaceOwner, WORKSPACE_OWNER_FILE } from '../../../scripts/review/repo'
import { openRepoDb } from '../../../scripts/review/db'
import { getRun, runsOf } from '../../../scripts/review/run-records'
import { holdRun } from './record'
import { startRun } from '../../../scripts/review/run-lifecycle'

// Every git and gh call goes through proc.ts (#148): the cleanup's, and repo.ts's when the database opens.
vi.mock('../../../scripts/review/proc', async (actual) => ({ ...(await actual<typeof import('../../../scripts/review/proc')>()), git: vi.fn(), gitOk: vi.fn(), gh: vi.fn() }))

let stateDir: string
beforeEach(() => {
  // Never the real .git: every test gets its own state database.
  stateDir = mkdtempSync(join(tmpdir(), 'review-state-'))
  process.env.REVIEWKIT_STATE_DB = join(stateDir, 'state.db')
  vi.mocked(git).mockReset().mockReturnValue('')
  vi.mocked(gitOk).mockReset().mockReturnValue(true)
  vi.mocked(gh).mockReset().mockReturnValue('')
})

/** Git calls other than the read-only ones that identify the repo when the database opens. */
const gitWrites = () => vi.mocked(git).mock.calls
  .map(([args]) => [...args])
  .filter((args) => !['remote', 'rev-list', 'rev-parse'].includes(String(args[0])))

afterEach(() => {
  delete process.env.REVIEWKIT_STATE_DB
  rmSync(stateDir, { recursive: true, force: true })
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

describe('a forged app.pids (#185)', () => {
  // PR code can write the workspace: a pid that reaches every process the user owns, or ReviewKit itself, is never signalled.
  const forged = () => ['0', '1', '-1', String(process.pid), String(processGroupOf(process.pid)), String(process.ppid), ...ancestorsOf(process.pid).map(String)]

  it('reads the process group this process leads or belongs to, and what started it', () => {
    expect(processGroupOf(process.pid)).toBeGreaterThan(1)
    expect(ancestorsOf(process.pid)[0]).toBe(process.ppid)
  })

  it('signals nothing for pid 0 or 1, a negative pid, ReviewKit\'s own pid and group, or what started it, and still deletes the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-pids-'))
    const kill = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill)
    try {
      const file = join(dir, 'app.pids')
      writeFileSync(file, forged().join('\n') + '\n')
      const log: string[] = []
      stopPids(file, (m) => log.push(m))
      expect(kill).not.toHaveBeenCalled()
      expect(log).toEqual(expect.arrayContaining(['ignored app process 1: not a single process', `ignored app process ${process.pid}: it is ReviewKit itself or started it`, `ignored app process ${process.ppid}: it is ReviewKit itself or started it`]))
      expect(existsSync(file)).toBe(false)
    } finally {
      kill.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('signals nothing from the files stopApp reads, in the target folder and each run folder', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-stop-app-'))
    const kill = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill)
    try {
      const folders = [join(root, '.review', 'pr-7'), join(root, '.review', 'pr-7', 'runs', '1')]
      for (const folder of folders) {
        mkdirSync(folder, { recursive: true })
        writeFileSync(join(folder, 'app.pids'), forged().join('\n'))
      }
      stopApp(root, 'pr-7', () => {})
      expect(kill).not.toHaveBeenCalled()
      for (const folder of folders) expect(existsSync(join(folder, 'app.pids'))).toBe(false)
    } finally {
      kill.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('trimRun', () => {
  // A run of PR 999999 in a temp checkout, with its folder and database record.
  function setup(files: string[], opts: { issues?: Record<string, string>; pr?: number } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'review-trim-'))
    const { db, repo } = openRepoDb(root)
    const result = startRun(db, {
      repo, pr: opts.pr ?? 999999, root, base: 'base', mergeBase: 'base', head: 'head', level: 'standard', incremental: false, previous: null, skip: {},
    })
    if (!('started' in result)) throw new Error('expected a new run')
    const run = result.started
    const ws = join(root, run.workspace)
    mkdirSync(join(ws, 'issues'), { recursive: true })
    for (const f of files) writeFileSync(join(ws, f), 'x')
    for (const [name, body] of Object.entries(opts.issues ?? {})) writeFileSync(join(ws, 'issues', name), body)
    if (!opts.issues) rmSync(join(ws, 'issues'), { recursive: true })
    return { root, ws, run, db, repo }
  }

  it('keeps the plan and explanation for the next --since-last run', () => {
    const { root, ws, run } = setup(['report.md', 'plan.md', 'explain.md', 'audit.md', 'meta.json', 'source.diff'])
    try {
      trimRun(root, run.id, () => {}, { keepReview: true })
      expect(readdirSync(ws).sort()).toEqual(['explain.md', 'plan.md', 'report.md'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps a standalone audit and unfiled drafts when requested', () => {
    const { root, ws, run } = setup(['audit.md', 'plan.md', 'meta.json', 'source.diff'], { issues: { 'open.md': '# Bug' } })
    try {
      trimRun(root, run.id, () => {}, { keepAudit: true })
      expect(readdirSync(ws).sort()).toEqual(['audit.md', 'issues'])
      expect(readdirSync(join(ws, 'issues'))).toEqual(['open.md'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses to trim before a result has been written', () => {
    const { root, ws, run } = setup(['plan.md'])
    try {
      expect(() => trimRun(root, run.id, () => {})).toThrow('no report.md')
      expect(() => trimRun(root, run.id, () => {}, { keepAudit: true })).toThrow('no report.md or audit.md')
      expect(readdirSync(ws)).toEqual(['plan.md'])
      expect(gitWrites()).toEqual([])
      expect(() => trimRun(root, '999999-9', () => {})).toThrow('no run 999999-9')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('preserves inputs and reports a ref-deletion failure instead of claiming success', () => {
    const { root, ws, run } = setup(['report.md', 'plan.md'])
    try {
      vi.mocked(git).mockImplementation((args) => {
        if (args?.[0] === 'for-each-ref') return 'refs/review/pr-999999\n'
        throw new Error('git ref is read-only')
      })
      const log = vi.fn()
      expect(() => trimRun(root, run.id, log)).toThrow('git ref is read-only')
      expect(readdirSync(ws).sort()).toEqual(['plan.md', 'report.md'])
      expect(log).not.toHaveBeenCalled()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps the PR's ref while another run of the PR is still active", () => {
    const { root, run, db, repo } = setup(['report.md'])
    try {
      startRun(db, { repo, pr: 999999, root, base: 'base', mergeBase: 'base', head: 'newer', level: 'standard', incremental: false, previous: null, skip: {} })
      vi.mocked(git).mockImplementation((args) => (args?.[0] === 'for-each-ref' ? 'refs/review/pr-999999\n' : ''))
      trimRun(root, run.id, () => {})
      expect(vi.mocked(git).mock.calls.some(([args]) => args?.[0] === 'update-ref')).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('honours dry-run when trimming and does not delete files or refs', () => {
    const { root, ws, run } = setup(['report.md', 'plan.md'])
    try {
      trimRun(root, run.id, () => {}, { dryRun: true })
      expect(readdirSync(ws).sort()).toEqual(['plan.md', 'report.md'])
      expect(gitWrites()).toEqual([])
      expect(gitOk).not.toHaveBeenCalled()
      expect(gh).not.toHaveBeenCalled()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps report.md and unfiled drafts, deletes everything else', () => {
    const files = ['report.md', 'plan.md', 'audit.md', 'source.diff', 'probe.mjs']
    const { root, ws, run } = setup(files, { issues: { 'open.md': '# Bug', 'done.md': '# Bug\n\nFiled: https://github.com/o/r/issues/1' } })
    try {
      trimRun(root, run.id, () => {})
      expect(readdirSync(ws).sort()).toEqual(['issues', 'report.md'])
      expect(readdirSync(join(ws, 'issues'))).toEqual(['open.md'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('drops the issues folder when every draft was filed', () => {
    const { root, ws, run } = setup(['report.md'], { issues: { 'done.md': 'Filed: https://github.com/o/r/issues/1' } })
    try {
      trimRun(root, run.id, () => {})
      expect(readdirSync(ws)).toEqual(['report.md'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("leaves an earlier run's folder alone", () => {
    const { root, run, db, repo } = setup(['report.md', 'plan.md'])
    try {
      const later = startRun(db, { repo, pr: 999999, root, base: 'base', mergeBase: 'base', head: 'newer', level: 'standard', incremental: false, previous: null, skip: {} })
      if (!('started' in later)) throw new Error('expected a new run')
      const laterWs = join(root, later.started.workspace)
      mkdirSync(laterWs, { recursive: true })
      writeFileSync(join(laterWs, 'report.md'), 'x')
      writeFileSync(join(laterWs, 'source.diff'), 'x')
      trimRun(root, later.started.id, () => {})
      expect(readdirSync(join(root, run.workspace)).sort()).toEqual(['plan.md', 'report.md'])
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
      vi.mocked(git).mockImplementation((args) => args?.[0] === 'for-each-ref' ? 'refs/review/pr-999997\n' : '')
      vi.mocked(gh).mockImplementation(() => {
        throw new ProcError('gh pr list', 'error connecting to api.github.com', 1, '', 'error connecting to api.github.com\n')
      })
      const log = vi.fn()

      removeClosedPrs(root, undefined, log)

      expect(readdirSync(ws)).toEqual(['report.md'])
      expect(log).toHaveBeenCalledWith(expect.stringContaining('cleanup skipped'))
      expect(log).toHaveBeenCalledWith(expect.stringContaining('error connecting to api.github.com'))
      expect(vi.mocked(git).mock.calls.some(([args]) => args?.[0] === 'update-ref')).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('removes closed reviews, keeps open/current reviews, and uses the requested checkout', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-cleanup-'))
    try {
      for (const n of [999997, 999998, 999999]) mkdirSync(join(root, '.review', `pr-${n}`), { recursive: true })
      vi.mocked(git).mockImplementation((args) => args?.[0] === 'for-each-ref' ? 'refs/review/pr-999997\n' : '')
      vi.mocked(gh).mockReturnValue('999998')

      removeClosedPrs(root, 999999, () => {})

      expect(readdirSync(join(root, '.review')).sort()).toEqual(['pr-999998', 'pr-999999'])
      expect(git).toHaveBeenCalledWith(['update-ref', '-d', 'refs/review/pr-999997'], expect.objectContaining({ cwd: root }))
      expect(vi.mocked(git).mock.calls.every(([, opts]) => opts?.cwd === root)).toBe(true)
      expect([...vi.mocked(gh).mock.calls, ...vi.mocked(gitOk).mock.calls].every(([, opts]) => opts?.cwd === root)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('settling runs at start (#153)', () => {
  it('reads the open PRs with their heads, and settles a closed PR\'s run before cleaning it', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-cleanup-'))
    try {
      const { db, repo } = openRepoDb(root)
      const start = (pr: number) => {
        const result = startRun(db, { repo, pr, root, base: 'b', mergeBase: 'b', head: 'a'.repeat(40), level: 'standard', incremental: false, previous: null, skip: {}, waitingFor: 'confirmation' })
        if (!('started' in result)) throw new Error('expected a new run')
        holdRun(db, result.started.key, '11111111-2222-3333-4444-555555555555')
        return getRun(db, repo, result.started.id)!
      }
      const closed = start(999997)
      const open = start(999998)
      // Past the sweep's grace period: nobody is at work on them.
      const before = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
      db.prepare('UPDATE runs SET created_at = ?, waiting_since = ?').run(before, before)
      db.close()
      vi.mocked(gh).mockReturnValue(`999998 ${'a'.repeat(40)}`)
      const log: string[] = []

      expect(removeClosedPrs(root, undefined, (m) => log.push(m))).toBe(true)

      const [args] = vi.mocked(gh).mock.calls[0]
      expect(args).toEqual(expect.arrayContaining(['--json', 'number,headRefOid']))
      expect(log).toContain(`run ${closed.id}: abandoned as stale: PR #999997 is closed`)
      const after = openRepoDb(root)
      try {
        expect(runsOf(after.db, after.repo, 999997)).toEqual([])
        expect(runsOf(after.db, after.repo, 999998)).toMatchObject([{ id: open.id, state: 'active', waitingFor: 'confirmation' }])
      } finally { after.db.close() }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses an open-PR list it cannot read whole', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-cleanup-'))
    try {
      mkdirSync(join(root, '.review', 'pr-999997'), { recursive: true })
      vi.mocked(gh).mockReturnValue('999998 not-a-sha')
      const log: string[] = []
      expect(removeClosedPrs(root, undefined, (m) => log.push(m))).toBe(false)
      expect(log).toContain('cleanup skipped: could not get a complete list of open PRs')
      expect(existsSync(join(root, '.review', 'pr-999997'))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('workspaces another state database owns', () => {
  const closedEverywhere = () => {
    vi.mocked(git).mockImplementation((args) => args?.[0] === 'for-each-ref' ? 'refs/review/pr-999997\nrefs/review/pr-999998\n' : '')
    vi.mocked(gh).mockReturnValue('')
  }

  it("keeps another database's workspace and ref at run start, and removes this one's", () => {
    const root = mkdtempSync(join(tmpdir(), 'review-cleanup-'))
    try {
      const foreign = join(root, '.review', 'pr-999997')
      const ours = join(root, '.review', 'pr-999998')
      mkdirSync(foreign, { recursive: true })
      mkdirSync(ours, { recursive: true })
      writeFileSync(join(foreign, WORKSPACE_OWNER_FILE), '/elsewhere/state.db\n')
      markWorkspaceOwner(ours)
      closedEverywhere()
      const log: string[] = []

      removeClosedPrs(root, undefined, (m) => log.push(m))

      expect(readdirSync(join(root, '.review'))).toEqual(['pr-999997'])
      expect(log).toContain("pr-999997: kept, its runs are recorded in another state database (/elsewhere/state.db); `reviewkit cleanup 999997` removes it anyway")
      expect(gitWrites()).not.toContainEqual(['update-ref', '-d', 'refs/review/pr-999997'])
      expect(gitWrites()).toContainEqual(['update-ref', '-d', 'refs/review/pr-999998'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('removes a foreign workspace when its number is given', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-cleanup-'))
    try {
      const foreign = join(root, '.review', 'pr-999997')
      mkdirSync(foreign, { recursive: true })
      writeFileSync(join(foreign, WORKSPACE_OWNER_FILE), '/elsewhere/state.db\n')
      closedEverywhere()

      expect(removePr(root, 999997, () => {}, { foreign: true })).toBe(true)
      expect(existsSync(foreign)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reads the marker against the database in use', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-owner-'))
    try {
      expect(workspaceOwner(dir)).toEqual({ owner: 'unknown' })
      markWorkspaceOwner(dir)
      expect(workspaceOwner(dir)).toEqual({ owner: 'ours' })
      expect(workspaceOwner(dir, { REVIEWKIT_STATE_DB: join(dir, 'other.db') })).toEqual({ owner: 'foreign', path: readFileSync(join(dir, WORKSPACE_OWNER_FILE), 'utf8').trim() })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('removePr', () => {
  it('allows another database writer during Git cleanup', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-cleanup-'))
    const { db } = openRepoDb(root)
    try {
      db.exec('PRAGMA busy_timeout = 0')
      vi.mocked(git).mockImplementation((args) => {
        if (args?.[0] === 'for-each-ref') return 'refs/review/pr-999999\n'
        if (args?.[0] === 'update-ref') db.exec('BEGIN IMMEDIATE; COMMIT;')
        return ''
      })
      expect(removePr(root, 999999, () => {})).toBe(true)
    } finally {
      db.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("deletes the PR's runs from the database with its folder, and keeps other PRs' runs", () => {
    const root = mkdtempSync(join(tmpdir(), 'review-cleanup-'))
    try {
      const { db, repo } = openRepoDb(root)
      const run = (pr: number) => startRun(db, { repo, pr, root, base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, previous: null, skip: {} })
      run(999999)
      run(999998)
      mkdirSync(join(root, '.review', 'pr-999999', 'runs', '1'), { recursive: true })
      expect(removePr(root, 999999, () => {})).toBe(true)
      expect(readdirSync(join(root, '.review'))).toEqual([])
      expect(runsOf(db, repo, 999999)).toEqual([])
      expect(runsOf(db, repo, 999998)).toHaveLength(1)
      const other = runsOf(db, repo, 999998)[0]
      db.prepare("UPDATE runs SET state = 'finished' WHERE key = ?").run(other.key)
      expect(removePr(root, 999998, () => {})).toBe(false)
      expect(runsOf(db, repo, 999998)).toEqual([expect.objectContaining({ state: 'finished' })])
      expect(removePr(root, 999998, () => {}, { history: true })).toBe(true)
      expect(runsOf(db, repo, 999998)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('preserves the workspace if its ref cannot be deleted', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-cleanup-'))
    try {
      const ws = join(root, '.review', 'pr-999999')
      mkdirSync(ws, { recursive: true })
      writeFileSync(join(ws, 'report.md'), 'x')
      vi.mocked(git).mockImplementation((args) => {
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
  it('resolves the Git common directory once for multiple stale folders', () => {
    const common = mkdtempSync(join(tmpdir(), 'review-common-'))
    const worktrees = ['a', 'b'].map((name) => mkdtempSync(join(tmpdir(), `reviewkit-revert-${name}-`)))
    try {
      for (const folder of worktrees) {
        writeFileSync(join(folder, '.git'), `gitdir: ${join(common, 'worktrees', 'test')}\n`)
        utimesSync(folder, new Date(0), new Date(0))
      }
      vi.mocked(git).mockImplementation((args) => args?.[0] === 'rev-parse' ? common : '')
      pruneRevertWorktrees(() => {})
      expect(worktrees.some(existsSync)).toBe(false)
      expect(vi.mocked(git).mock.calls.filter(([args]) => args?.[0] === 'rev-parse')).toHaveLength(1)
    } finally {
      for (const folder of [...worktrees, common]) rmSync(folder, { recursive: true, force: true })
    }
  })

  it('reports git prune errors instead of claiming cleanup succeeded', () => {
    const log = vi.fn()
    vi.mocked(git).mockImplementation((args) => {
      if (args?.[1] === 'prune') throw new Error('worktree metadata is read-only')
      return ''
    })

    expect(() => pruneRevertWorktrees(log)).toThrow('worktree metadata is read-only')
    expect(log).not.toHaveBeenCalled()
  })

  // A test run's purge can delete a revert worktree's checkout while a tool
  // writes a file back into it: the folder is there, its .git is not, and
  // `git worktree remove` refuses it. Delete the folder; prune drops the entry.
  it('deletes a stale registered worktree whose .git is gone, without git worktree remove', () => {
    const parent = mkdtempSync(join(tmpdir(), 'review-nested-'))
    const broken = join(parent, 'reviewkit-revert-abc')
    const intact = join(parent, 'reviewkit-revert-def')
    mkdirSync(broken)
    writeFileSync(join(broken, 'leftover.json'), '{}')
    mkdirSync(intact)
    writeFileSync(join(intact, '.git'), 'gitdir: /repo/.git/worktrees/reviewkit-revert-def\n')
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    for (const p of [broken, intact]) utimesSync(p, old, old)
    vi.mocked(git).mockImplementation((args) =>
      args?.[1] === 'list' ? `worktree /repo\n\nworktree ${broken}\n\nworktree ${intact}\n` : '',
    )
    const log = vi.fn()

    try {
      expect(pruneRevertWorktrees(log)).toBe(2)
      const removes = vi.mocked(git).mock.calls.filter(([a]) => a?.[1] === 'remove').map(([a]) => a.at(-1))
      expect(removes).toEqual([intact])
      expect(existsSync(broken)).toBe(false)
      expect(vi.mocked(git).mock.calls.some(([a]) => a?.[1] === 'prune')).toBe(true)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })
})

describe('housekeeping at run start', () => {
  it('is due until a look for closed PRs is recorded, then again once the interval passes', () => {
    const root = mkdtempSync(join(tmpdir(), 'reviewkit-housekeeping-'))
    try {
      expect(housekeepingDue(root)).toBe(true)
      markHousekeeping(root)
      expect(housekeepingDue(root)).toBe(false)
      expect(housekeepingDue(root, Date.now() + HOUSEKEEPING_INTERVAL_MS)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('is due once the interval passes even when the stamp carries a fraction of a millisecond', () => {
    const root = mkdtempSync(join(tmpdir(), 'reviewkit-housekeeping-'))
    try {
      markHousekeeping(root)
      // A stamp written at 1000.6ms, read by Date.now() as 1000ms, is not 0.6ms in the future.
      const written = 1_700_000_000_000.6
      utimesSync(join(root, '.review', '.housekeeping'), written / 1000, written / 1000)
      expect(housekeepingDue(root, Math.floor(written) + HOUSEKEEPING_INTERVAL_MS)).toBe(true)
      expect(housekeepingDue(root, Math.floor(written) + HOUSEKEEPING_INTERVAL_MS - 1)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
