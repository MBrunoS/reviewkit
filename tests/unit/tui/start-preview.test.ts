// The start wizard's preview (start-preview.ts) over seeded git repositories: the target
// run start would pick, its route and the estimate per level, all in a child process
// running dist/reviewkit-tui.mjs, as the TUI runs it. Previewing writes nothing (state
// database, refs, .review/, git objects, the index), and it agrees with what run start
// then records. Both run one plan (start-plan.ts's planReview), so the side-by-side checks
// hold the preview's own sides to run start's: the clone's PR instead of a fetch, the private
// snapshot and the read-only database must not change the plan. Leaving the wizard stops the
// preview and what it waits on; so does aborting run start, and leaving run progress its token
// measurement. Runs dist/, like the pty test: `pnpm build` first.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { repoKey } from '../../../scripts/review/repo'
import { ensureRepo, openDb } from '../../../scripts/review/db'
import { getRun } from '../../../scripts/review/run-records'
import { runEstimateOf } from '../../../scripts/review/history'
import { describeTarget } from '../../../scripts/review/target'
import { startArgv, startedRun, type TargetChoice } from '../../../scripts/tui/start'
import { previewEnv, previewInChild, runCli, type PreviewInput, type StartPreview } from '../../../scripts/tui/start-preview'
import { measureInChild } from '../../../scripts/tui/source'
import { edit, GIT_ENV, LIST, seedGit, TASK, useEnv, type Seeded } from './git-seed'
import { codeReview } from './fixtures'
import { seedRun } from './seed'

const clone = join(__dirname, '..', '..', '..')
const cli = join(clone, 'dist', 'reviewkit.mjs')

let dir: string
let repo: Seeded
let restore: () => void
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-start-preview-'))
  repo = seedGit(join(dir, 'repo'))
  restore = useEnv({
    REVIEWKIT_SESSION: '', REVIEWKIT_HEADLESS_RUN: '',
    ...GIT_ENV, PATH: `${repo.tools}:${process.env.PATH}`, TMPDIR: dir,
    REVIEWKIT_STATE_DB: join(dir, 'state.db'), REVIEWKIT_CONFIG_DIR: join(dir, 'config'),
    CLAUDE_CONFIG_DIR: join(dir, 'claude'), CODEX_HOME: join(dir, 'codex'),
  })
  delete process.env.REVIEWKIT_SESSION
  delete process.env.REVIEWKIT_HEADLESS_RUN
})
afterEach(() => {
  restore()
  rmSync(dir, { recursive: true, force: true })
})

const preview = (input: Partial<PreviewInput> = {}) => previewInChild(repo.root, { purpose: 'review', full: false, exclude: [], ...input })
const runStart = (...args: string[]) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'run', 'start', ...args], { cwd: repo.root, encoding: 'utf8', env: process.env })

/** Everything previewing could write: every table of the state database, the refs, .review/, the object store, the index. */
function everything(): Record<string, unknown> {
  const db = join(dir, 'state.db')
  const tables: Record<string, unknown[]> = {}
  if (existsSync(db)) {
    const opened = openDb(db)
    try {
      for (const { name } of opened.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]) {
        tables[name] = opened.prepare(`SELECT * FROM "${name}"`).all()
      }
    } finally {
      opened.close()
    }
  }
  const files = (at: string): string[] => (existsSync(at) ? readdirSync(at, { recursive: true, encoding: 'utf8' }).map((f) => relative(at, join(at, f))).sort() : [])
  const index = join(repo.root, '.git', 'index')
  return {
    tables,
    // Read before anything here runs git, which could refresh it.
    index: createHash('sha256').update(readFileSync(index)).digest('hex'),
    indexTime: statSync(index).mtimeMs,
    refs: repo.git('for-each-ref', '--format=%(refname) %(objectname)'),
    review: files(join(repo.root, '.review')),
    objects: files(join(repo.root, '.git', 'objects')),
    exclude: readFileSync(join(repo.root, '.git', 'info', 'exclude'), 'utf8'),
  }
}

describe('previewing a start', () => {
  it('finds uncommitted work as run start does, snapshots it to the same key, and writes nothing', async () => {
    seedRun(join(dir, 'state.db'), repo.root, codeReview())
    repo.put('src/task.ts', edit(TASK, [3, 4]))
    repo.put('src/new.ts', 'export const fresh = 1\n')
    const before = everything()
    const found = await preview()
    expect(everything()).toEqual(before)
    expect(found.target).toEqual({ kind: 'uncommitted', staged: false })
    expect(found.notes.join('\n')).toMatch(/no open PR for this branch, so reviewing uncommitted work/)
    expect(found.label).toMatch(/^uncommitted changes \(snapshot [0-9a-f]{12}\)$/)
    expect(found.change).toEqual({ files: 2, lines: 5, excluded: 0 })
    expect(found.route).toMatchObject({ level: 'lite' })
    expect(found.estimates.map((e) => e.level)).toEqual(['lite', 'standard', 'deep', 'ultra'])

    // run start snapshots the same changes into the same commit.
    const started = runStart('--uncommitted')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toContain(`${found.label} → run `)
  })

  it('finds the branch\'s commits when the tree is clean, and previews a commit and a range named outright', async () => {
    repo.git('checkout', '-q', '-b', 'task')
    repo.commit('Save tasks', { 'src/task.ts': edit(TASK, [1, 2, 3]) })
    const head = repo.commit('List tasks', { 'src/list.ts': edit(LIST, [5]) })
    const found = await preview()
    expect(found.target).toEqual({ kind: 'range', range: 'origin/main..HEAD' })
    expect(found.notes.join('\n')).toMatch(/reviewing its 2 commits since origin\/main/)
    expect(found.change).toMatchObject({ files: 2, lines: 8 })

    const one = await preview({ target: { kind: 'commit', rev: 'HEAD' } })
    expect(one.label).toBe(`commit ${head.slice(0, 12)}`)
    expect(one.change).toMatchObject({ files: 1, lines: 2 })
    const range = await preview({ target: { kind: 'range', range: 'HEAD~2..HEAD' } })
    expect(range.label).toMatch(/^range [0-9a-f]{12}\.\.[0-9a-f]{12}$/)
  })

  it('previews the branch\'s open PR from this clone, without fetching it', async () => {
    repo.git('checkout', '-q', '-b', 'task')
    const head = repo.commit('Save tasks', { 'src/task.ts': edit(TASK, [1, 2]) })
    repo.openPr(head)
    const before = everything()
    const found = await preview()
    expect(everything()).toEqual(before)
    expect(found.target).toEqual({ kind: 'pr', pr: 7 })
    expect(found.label).toBe('PR #7')
    expect(found.notes[0]).toMatch(/reviewing PR #7, the open PR for branch task/)
    expect(found.change).toMatchObject({ files: 1, lines: 4 })

    // A head this clone doesn't have yet: no estimate, and why.
    repo.openPr('f'.repeat(40))
    const missing = await preview({ target: { kind: 'pr', pr: 7 } })
    expect(missing.problem).toMatch(/PR #7's head ffffffffffff isn't in this clone yet\. run start fetches it/)
    expect(missing.estimates).toEqual([])
  })

  it('builds on the PR\'s last finished review as run start would, and says when there is nothing new since it', async () => {
    repo.git('checkout', '-q', '-b', 'task')
    const first = repo.commit('Save tasks', { 'src/task.ts': edit(TASK, [1, 2]) })
    const main = repo.git('rev-parse', 'main')
    const reviewed = seedRun(join(dir, 'state.db'), repo.root, codeReview(), { head: first, mergeBase: main })
    repo.openPr(first)
    const same = await preview()
    expect(same.unchanged).toBe(reviewed.id)
    // Estimates for a new look at all of it, which a level or --full asks for.
    expect(same.incremental).toBeUndefined()
    expect(same.change).toMatchObject({ files: 1, lines: 4 })

    const next = repo.commit('List tasks', { 'src/list.ts': edit(LIST, [5]) })
    repo.openPr(next)
    const newer = await preview()
    expect(newer.unchanged).toBeUndefined()
    expect(newer.incremental).toEqual({ run: reviewed.id, since: first.slice(0, 12) })
    expect(newer.change).toMatchObject({ files: 1, lines: 2 })
    // --full and QA cover the whole PR.
    expect((await preview({ target: { kind: 'pr', pr: 7 }, full: true })).incremental).toBeUndefined()
    expect((await preview({ target: { kind: 'pr', pr: 7 }, full: true })).change).toMatchObject({ files: 2, lines: 6 })
  })

  it('says why when there is nothing to review, as run start does', async () => {
    await expect(preview()).rejects.toThrow(/nothing to review: no open PR for this branch, no uncommitted changes, and no commits beyond origin\/main/)
    await expect(preview({ target: { kind: 'uncommitted', staged: true } })).resolves.toMatchObject({ problem: 'nothing is staged' })
    await expect(preview({ target: { kind: 'commit', rev: 'nope' } })).resolves.toMatchObject({ problem: 'nope is not a commit in this repository' })
  })

  it('applies excludes, and refuses a glob run start would refuse', async () => {
    repo.git('checkout', '-q', '-b', 'task')
    repo.commit('Save tasks', { 'src/task.ts': edit(TASK, [1, 2]), 'src/list.ts': edit(LIST, [1]) })
    const all = await preview({ target: { kind: 'commit', rev: 'HEAD' } })
    const less = await preview({ target: { kind: 'commit', rev: 'HEAD' }, exclude: ['src/list.ts'] })
    expect(all.change).toEqual({ files: 2, lines: 6, excluded: 0 })
    expect(less.change).toEqual({ files: 1, lines: 4, excluded: 1 })
    const bad = await preview({ target: { kind: 'commit', rev: 'HEAD' }, exclude: ['/etc/**'] })
    expect(bad.problem).toMatch(/^exclude "\/etc\/\*\*" is not a valid glob/)
  })

  it('agrees with the route and estimate run start records for the same target', async () => {
    repo.git('checkout', '-q', '-b', 'task')
    const big = Array.from({ length: 20 }, (_, i) => i * 3)
    repo.commit('Save tasks', { 'src/task.ts': edit(TASK, big), 'src/list.ts': edit(LIST, big), 'src/auth/session.ts': 'export const s = 1\n' })
    for (const [purpose, flags] of [['review', []], ['testing', ['--qa']]] as const) {
      if (purpose === 'testing') repo.put('.reviewkit/project.md', '# Notes\n\n## Running the app\n\npnpm dev\n')
      const shown: StartPreview = await preview({ target: { kind: 'commit', rev: 'HEAD' }, purpose })
      const started = runStart('--commit', 'HEAD', ...(purpose === 'testing' ? [] : ['--deep']), ...flags)
      expect(started.status, started.stderr).toBe(0)
      const id = /→ run (\S+),/.exec(started.stdout)![1]
      const db = openDb(join(dir, 'state.db'))
      try {
        const run = getRun(db, ensureRepo(db, repoKey(repo.root)), id)!
        if (purpose === 'review') {
          expect(shown.route).toMatchObject({ level: run.config!.routing!.automatic, reason: run.config!.routing!.reason })
          expect(shown.route!.level).toBe('deep')
        }
        const level = purpose === 'testing' ? 'standard' : 'deep'
        expect(run.level).toBe(level)
        expect(shown.estimates.find((e) => e.level === level)!.inputTokens).toBe(runEstimateOf(db, run.key)!.inputTokens)
      } finally {
        db.close()
      }
      execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'run', 'cancel', id], { cwd: repo.root, env: process.env, stdio: 'ignore' })
    }
  })
})

/**
 * Preview `target`, then run `run start …args` for it, and check the two agree: the target,
 * what it builds on, the route, the excluded files and the estimate at the level run start used.
 */
async function agrees(target: TargetChoice, args: string[], input: Partial<PreviewInput> = {}): Promise<StartPreview> {
  const shown = await preview({ target, ...input })
  expect(shown.problem).toBeUndefined()
  const started = runStart(...args)
  expect(started.status, started.stderr).toBe(0)
  const id = /→ run (\S+),/.exec(started.stdout)![1]
  const db = openDb(join(dir, 'state.db'))
  try {
    const run = getRun(db, ensureRepo(db, repoKey(repo.root)), id)!
    expect(shown.label).toBe(describeTarget(run.target))
    expect(shown.route).toMatchObject({ level: run.config!.routing!.automatic, reason: run.config!.routing!.reason })
    expect(run.incremental).toBe(shown.incremental !== undefined)
    expect(run.previous ?? undefined).toBe(shown.incremental?.run)
    expect(shown.change!.excluded).toBe(run.config!.exclude!.files.length)
    expect(shown.estimates.find((e) => e.level === run.level)!.inputTokens).toBe(runEstimateOf(db, run.key)!.inputTokens)
  } finally {
    db.close()
  }
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'run', 'cancel', id], { cwd: repo.root, env: process.env, stdio: 'ignore' })
  return shown
}

describe('the preview and run start, side by side', () => {
  it('agree on uncommitted work, with and without an intent, and on only what is staged', async () => {
    repo.put('src/task.ts', edit(TASK, [3, 4]))
    repo.put('src/new.ts', 'export const fresh = 1\n')
    await agrees({ kind: 'uncommitted', staged: false }, ['--uncommitted'])
    await agrees({ kind: 'uncommitted', staged: false, intent: 'Retry saves' }, ['--uncommitted', '--intent', 'Retry saves', '--standard'])
    repo.git('add', 'src/new.ts')
    const staged = await agrees({ kind: 'uncommitted', staged: true }, ['--uncommitted', '--staged'])
    expect(staged.change).toMatchObject({ files: 1, lines: 1 })
  }, 60_000)

  it('agree on a PR in this clone, and on an incremental review of it', async () => {
    // origin is this repository, so run start's fetches stay on this machine.
    repo.git('remote', 'set-url', 'origin', '.')
    repo.git('checkout', '-q', '-b', 'task')
    const first = repo.commit('Save tasks', { 'src/task.ts': edit(TASK, [1, 2]) })
    repo.git('update-ref', 'refs/pull/7/head', first)
    repo.openPr(first)
    await agrees({ kind: 'pr', pr: 7 }, ['7'])

    seedRun(join(dir, 'state.db'), repo.root, codeReview(), { head: first, mergeBase: repo.git('rev-parse', 'main') })
    const next = repo.commit('List tasks', { 'src/list.ts': edit(LIST, [5]) })
    repo.git('update-ref', 'refs/pull/7/head', next)
    repo.openPr(next)
    const incremental = await agrees({ kind: 'pr', pr: 7 }, ['7'])
    expect(incremental.incremental).toBeDefined()
    expect(incremental.asOf).toMatch(/^As of your last fetch/)
  }, 60_000)

  it('agree with the project\'s own excludes, and on a risk path', async () => {
    repo.git('checkout', '-q', '-b', 'task')
    repo.commit('Save tasks', { 'src/task.ts': edit(TASK, [1, 2]), 'src/list.ts': edit(LIST, [1]), 'src/payments/charge.ts': 'export const charge = 1\n' })
    repo.put('.reviewkit/config.json', JSON.stringify({ exclude: ['src/list.ts'] }))
    const shown = await agrees({ kind: 'commit', rev: 'HEAD' }, ['--commit', 'HEAD'])
    expect(shown.change!.excluded).toBe(1)
    expect(shown.route).toMatchObject({ level: 'deep', risk: true })
  }, 60_000)
})

describe('the run the wizard starts', () => {
  it('belongs to no session, even with REVIEWKIT_SESSION set in the shell, so an agent can resume it', async () => {
    repo.git('checkout', '-q', '-b', 'task')
    repo.commit('Save tasks', { 'src/task.ts': edit(TASK, [1]) })
    process.env.REVIEWKIT_SESSION = '11111111-1111-4111-8111-111111111111'
    process.env.REVIEWKIT_HEADLESS_RUN = 'x-1'
    expect(previewEnv(repo.root, dir).REVIEWKIT_SESSION).toBeUndefined()
    const outcome = await runCli(repo.root, startArgv({ target: { kind: 'commit', rev: 'HEAD' }, level: 'auto', purpose: 'review', full: false, existing: 'refuse', exclude: [] }))
    expect(outcome.code, outcome.stderr).toBe(0)
    const id = startedRun(outcome.stdout)!.id
    const db = openDb(join(dir, 'state.db'))
    try {
      expect(getRun(db, ensureRepo(db, repoKey(repo.root)), id)!.coordinatorSession).toBeUndefined()
    } finally {
      db.close()
    }
    // What the review skill runs when asked to resume it, from its own session.
    const resumed = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'run', 'resume', id, '--session', '22222222-2222-4222-8222-222222222222'],
      { cwd: repo.root, encoding: 'utf8', env: { ...process.env, REVIEWKIT_SESSION: '22222222-2222-4222-8222-222222222222' } })
    expect(resumed.status, resumed.stderr).toBe(0)
    expect(resumed.stdout).toContain(`run ${id}: resumed`)
  }, 60_000)
})

/** A stand-in `name` that never answers, first on PATH; `hanging()` lists the sleeps it left running. */
function hangingTool(name: string, base: number, { ignoreTerm = false } = {}) {
  const seconds = base + (process.pid % 1000)
  const tools = join(dir, `hang-${name}`)
  mkdirSync(tools)
  writeFileSync(join(tools, name), `#!/bin/sh\n${ignoreTerm ? "trap '' TERM\n" : ''}exec sleep ${seconds}\n`, { mode: 0o755 })
  process.env.PATH = `${tools}:${process.env.PATH}`
  return () => spawnSync('ps', ['-eo', 'args='], { encoding: 'utf8' }).stdout.split('\n').filter((line) => line.trim() === `sleep ${seconds}`)
}

const until = async (check: () => boolean, ms = 10_000) => {
  const deadline = Date.now() + ms
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
  return check()
}

describe('leaving the wizard while it previews', () => {
  it.skipIf(process.platform === 'win32')('stops the preview and the gh it waits on, on abort and on timeout', async () => {
    // A gh that never answers: the preview waits on it in execFileSync.
    const hanging = hangingTool('gh', 8000)
    const input: PreviewInput = { target: { kind: 'pr', pr: 7 }, purpose: 'review', full: false, exclude: [] }

    // Leaving the wizard aborts it.
    const abort = new AbortController()
    const stopped = previewInChild(repo.root, input, abort.signal)
    expect(await until(() => hanging().length === 1)).toBe(true)
    abort.abort()
    await expect(stopped).rejects.toThrow('the preview was stopped')
    expect(await until(() => hanging().length === 0)).toBe(true)

    // So does running out of time.
    const timedOut = previewInChild(repo.root, input, undefined, undefined, 2_000)
    await expect(timedOut).rejects.toThrow('the preview timed out after 2 s')
    expect(await until(() => hanging().length === 0)).toBe(true)
  }, 60_000)
})

describe('stopping the wizard\'s run start', () => {
  it.skipIf(process.platform === 'win32')('stops run start and the gh it waits on, on an explicit abort and on timeout', async () => {
    // run start for PR 7 asks gh about it, and gh never answers.
    const hanging = hangingTool('gh', 6000)
    const argv = startArgv({ target: { kind: 'pr', pr: 7 }, level: 'auto', purpose: 'review', full: false, existing: 'refuse', exclude: [] })

    const abort = new AbortController()
    const stopped = runCli(repo.root, argv, abort.signal, cli)
    expect(await until(() => hanging().length === 1)).toBe(true)
    abort.abort()
    const outcome = await stopped
    expect(outcome.code).not.toBe(0)
    expect(outcome.stderr).toContain('reviewkit run start was stopped')
    expect(await until(() => hanging().length === 0)).toBe(true)

    const timedOut = await runCli(repo.root, argv, undefined, cli, 2_000)
    expect(timedOut.code).not.toBe(0)
    expect(timedOut.stderr).toContain('reviewkit run start timed out after 2 s')
    expect(await until(() => hanging().length === 0)).toBe(true)
  }, 60_000)
})

/**
 * The TUI's side of run start, in a stand-in TUI process (run-start-driver.ts) in its own
 * process group, as a terminal's foreground job is. Every process it starts carries
 * RK_MARK in its environment, so `survivors()` finds any left behind, whatever its group.
 */
describe('the TUI closing while run start runs', () => {
  const driver = join(__dirname, 'run-start-driver.ts')
  const tsx = join(clone, 'node_modules', '.bin', 'tsx')
  let unmark: () => void
  beforeEach(() => { unmark = useEnv({ RK_MARK: dir }) })
  afterEach(() => unmark())
  const survivors = () => readdirSync('/proc').filter((pid) => /^\d+$/.test(pid) && pid !== String(process.pid)).filter((pid) => {
    try {
      return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`RK_MARK=${dir}`)
    } catch {
      return false
    }
  })
  const tui = (argv: string[], ...rest: string[]) => {
    const child = spawn(tsx, [driver, repo.root, cli, JSON.stringify(argv), ...rest], { cwd: repo.root, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    child.stdout!.on('data', (chunk) => { stdout += chunk })
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string }>((resolve) => child.on('close', (code, signal) => resolve({ code, signal, stdout })))
    return { child, closed }
  }
  const runs = () => {
    const db = openDb(join(dir, 'state.db'))
    try {
      return db.prepare('SELECT state FROM runs').all()
    } finally {
      db.close()
    }
  }
  const commitArgv = () => {
    repo.git('checkout', '-q', '-b', 'task')
    repo.commit('Save tasks', { 'src/task.ts': edit(TASK, [1]) })
    return startArgv({ target: { kind: 'commit', rev: 'HEAD' }, level: 'auto', purpose: 'review', full: false, existing: 'refuse', exclude: [] })
  }

  it.skipIf(process.platform !== 'linux')('waits for run start to finish, and leaves nothing running', async () => {
    const { closed } = tui(commitArgv())
    const done = await closed
    expect(done.code).toBe(0)
    expect(startedRun((JSON.parse(done.stdout) as { stdout: string }).stdout)).toBeDefined()
    expect(runs()).toEqual([{ state: 'active' }])
    expect(await until(() => survivors().length === 0)).toBe(true)
  }, 60_000)

  it.skipIf(process.platform !== 'linux')('lets run start finish writing the run when the TUI exits first', async () => {
    // A slow git keeps run start going well past the TUI's exit.
    const argv = commitArgv()
    const slow = join(dir, 'slow')
    mkdirSync(slow)
    const git = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    writeFileSync(join(slow, 'git'), `#!/bin/sh\nsleep 0.25\nexec '${git}' "$@"\n`, { mode: 0o755 })
    process.env.PATH = `${slow}:${process.env.PATH}`
    const { closed } = tui(argv, 'exit', '800')
    expect((await closed).code).toBe(0)
    expect(survivors().length).toBeGreaterThan(0)
    expect(await until(() => survivors().length === 0, 45_000)).toBe(true)
    expect(runs()).toEqual([{ state: 'active' }])
  }, 90_000)

  for (const ignoreTerm of [false, true]) it.skipIf(process.platform !== 'linux')(`stops run start and the gh it waits on when the TUI gets ctrl-c, then dies of it${ignoreTerm ? ', even a gh that ignores SIGTERM' : ''}`, async () => {
    const hanging = hangingTool('gh', ignoreTerm ? 3000 : 4000, { ignoreTerm })
    const { child, closed } = tui(startArgv({ target: { kind: 'pr', pr: 7 }, level: 'auto', purpose: 'review', full: false, existing: 'refuse', exclude: [] }))
    expect(await until(() => hanging().length === 1)).toBe(true)
    // The terminal's ctrl-c goes to its foreground group: the TUI's, which run start is not in.
    process.kill(-child.pid!, 'SIGINT')
    // tsx runs the driver in a child node and exits 128 + 2 when that child dies of SIGINT.
    const died = await closed
    expect(died.signal === 'SIGINT' || died.code === 130, JSON.stringify(died)).toBe(true)
    expect(await until(() => survivors().length === 0)).toBe(true)
    expect(hanging()).toEqual([])
  }, 60_000)
})

describe('leaving run progress while it measures tokens', () => {
  it.skipIf(process.platform === 'win32')('stops reviewkit status and the git it waits on, on abort and on timeout', async () => {
    // status finds the repository with git first, and git never answers.
    const hanging = hangingTool('git', 5000)

    const abort = new AbortController()
    const stopped = measureInChild(repo.root, '7-1', true, abort.signal, { bundle: cli })
    expect(await until(() => hanging().length === 1)).toBe(true)
    abort.abort()
    await expect(stopped).rejects.toThrow('tokens not measured: reviewkit status was stopped')
    expect(await until(() => hanging().length === 0)).toBe(true)

    const timedOut = measureInChild(repo.root, '7-1', true, undefined, { bundle: cli, timeoutMs: 2_000 })
    await expect(timedOut).rejects.toThrow('tokens not measured: reviewkit status timed out after 2 s')
    expect(await until(() => hanging().length === 0)).toBe(true)
  }, 60_000)
})

describe('a token measurement reviewkit status refuses', () => {
  it('says the exit code and what status said', async () => {
    await expect(measureInChild(repo.root, '7-1', true, undefined, { bundle: cli }))
      .rejects.toThrow('tokens not measured: reviewkit status exited with 1 and printed no JSON: reviewkit status: no run 7-1 in this repository')
  }, 30_000)
})
