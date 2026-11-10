import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COMMANDS, helpText } from '../../../scripts/review/cli'
import { findingsOf } from '../../../scripts/review/findings'
import { openDb, runsOf, startRun, type StartRun } from '../../../scripts/review/state'

// Runs the committed bundle, not the sources: in one bundle every module shares
// import.meta.url, so a command that ran on import would leak into the others.
const clone = join(__dirname, '..', '..', '..')
const bundle = join(clone, 'dist', 'reviewkit.mjs')

// A throwaway repository and state database, so nothing touches this checkout's .git.
let repo: string
let env: NodeJS.ProcessEnv
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'reviewkit-cli-'))
  execFileSync('git', ['init', '--quiet', repo])
  env = { ...process.env, REVIEWKIT_STATE_DB: join(repo, 'state.db') }
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

const invoke = (args: string[], input?: string) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, ...args], { encoding: 'utf8', cwd: repo, env, input })

const run = (...args: string[]) => invoke(args)

const finding = {
  category: 'Should fix',
  risk: 'M',
  path: 'src/task.ts',
  startLine: 12,
  endLine: 12,
  quote: 'return save(task)',
  rule: 'Retry safety',
  evidence: 'Check whether a retry can create a second task.',
}
const addFinding = (id: string, data: unknown = finding) =>
  invoke(['finding', 'add', id, '--json'], JSON.stringify(data))

const seed = (over: Partial<StartRun> = {}) => {
  const db = openDb(env.REVIEWKIT_STATE_DB!)
  try {
    const result = startRun(db, { pr: 7, root: repo, base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, previous: null, skip: {}, ...over })
    if (!('started' in result)) throw new Error('expected a new run')
    mkdirSync(join(repo, result.started.workspace), { recursive: true })
    return result.started
  } finally {
    db.close()
  }
}
const write = (id: string, file: string, text = 'x') => writeFileSync(join(repo, '.review', 'pr-7', 'runs', id.split('-')[1], file), text)

describe('the bundled CLI', () => {
  it('runs only the command it was given', () => {
    const result = run('usage')
    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('usage: reviewkit usage <run|pr> [--line | --json] [--record]\n')
  })

  it('refuses an unknown command, and an unknown flag naming the command and its usage', () => {
    for (const name of ['bogus', 'toString', 'context']) {
      const result = run(name)
      expect(result.status).toBe(2)
      expect(result.stderr).toBe(`reviewkit: unknown command '${name}' (reviewkit help)\n`)
    }
    const flag = run('usage', '5', '--bogus')
    expect(flag.status).toBe(2)
    expect(flag.stderr).toBe("reviewkit usage: Unknown option '--bogus'\nusage: reviewkit usage <run|pr> [--line|--json] [--record]\n")
  })

  it('lists every command in its help, and prints the clone for root', () => {
    const help = run('help')
    expect(help.status).toBe(0)
    expect(help.stdout).toBe(helpText() + '\n')
    for (const name of Object.keys(COMMANDS)) expect(help.stdout).toContain(`\n  ${name}`)
    expect(run('root').stdout).toBe(clone + '\n')
  })

  it('takes run ids where a command works on one run', () => {
    for (const args of [['check-report', '7'], ['next', '7'], ['stage', 'begin', '7', 'plan'], ['revert-check', '7']]) {
      const result = run(...args)
      expect(result.status, args.join(' ')).toBe(2)
      expect(result.stderr, args.join(' ')).toMatch(/run id|<run>/)
    }
    expect(run('next', '7-1').stderr).toMatch(/no run 7-1 in this repository/)
  })
})

describe('a run, through the CLI', () => {
  it('moves through its stages in order, and refuses steps out of order', () => {
    const r = seed({ skip: { execute: 'Quick', nearby: 'Quick' } })
    expect(run('next', r.id).stdout).toBe('plan, explain\n')
    const early = run('stage', 'begin', r.id, 'audit')
    expect(early.status).toBe(1)
    expect(early.stderr).toBe('reviewkit stage refused: audit needs plan done or skipped first\n')

    expect(run('stage', 'begin', r.id, 'plan').stdout).toBe('PR #7: plan stage (run 7-1; next: explain)\n')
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
    run('check-report', second.id)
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
    const db = openDb(env.REVIEWKIT_STATE_DB!)
    try {
      expect(findingsOf(db, id)).toEqual([saved])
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
    const db = openDb(env.REVIEWKIT_STATE_DB!)
    try {
      expect(findingsOf(db, id)).toEqual([])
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
    const db = openDb(env.REVIEWKIT_STATE_DB!)
    try {
      expect(findingsOf(db, id)).toEqual([saved])
    } finally {
      db.close()
    }
  })

  it('keeps a finding through normal trim for the next incremental run', () => {
    const first = seed({ skip: { explain: 'off', audit: 'off', execute: 'off', nearby: 'off', handoff: 'off' } })
    const step = (...args: string[]) => {
      const result = run(...args)
      expect(result.status, `${args.join(' ')}: ${result.stderr}`).toBe(0)
    }
    const saved = JSON.parse(addFinding(first.id).stdout)
    for (const stage of ['plan', 'report']) {
      step('stage', 'begin', first.id, stage)
      write(first.id, `${stage}.md`)
      step('stage', 'done', first.id, stage)
    }
    step('stage', 'begin', first.id, 'finish')
    step('cleanup', '--trim', first.id, '--keep-review')
    step('stage', 'done', first.id, 'finish')

    const next = seed({ head: 'next', incremental: true, previous: first.id })
    const moved = { ...finding, startLine: 20, endLine: 20 }
    const result = addFinding(next.id, moved)
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ ...moved, findingId: saved.findingId })
  })

  it("removes a PR's runs from the database with cleanup, and the whole database with purge", () => {
    const first = seed()
    const other = seed({ pr: 8 })
    expect(addFinding(first.id).status).toBe(0)
    expect(addFinding(other.id).status).toBe(0)
    expect(run('cleanup', '7').stdout).toBe('removed pr-7\n')
    const db = openDb(env.REVIEWKIT_STATE_DB!)
    try {
      expect(runsOf(db, 7)).toEqual([])
      expect(runsOf(db, 8)).toHaveLength(1)
      expect(findingsOf(db, first.id)).toEqual([])
      expect(findingsOf(db, other.id)).toHaveLength(1)
    } finally {
      db.close()
    }
    const purged = run('purge')
    expect(purged.status).toBe(0)
    expect(purged.stdout).toMatch(/the state database/)
    expect(existsSync(env.REVIEWKIT_STATE_DB!)).toBe(false)
  })
})

describe("the coordinator's trivial fast path", () => {
  it('reaches a finished run with only the plan and a one-line report', () => {
    const r = seed()
    const step = (...args: string[]) => {
      const result = run(...args)
      expect(result.status, `${args.join(' ')}: ${result.stderr}`).toBe(0)
    }
    step('stage', 'begin', r.id, 'plan')
    write(r.id, 'plan.md', 'Trivial: a typo; nothing to plan')
    step('stage', 'done', r.id, 'plan')
    step('stage', 'skip', r.id, 'explain', 'audit', 'execute', 'nearby', 'handoff', '--reason', 'trivial')
    step('stage', 'begin', r.id, 'report')
    write(r.id, 'report.md', 'Trivial: a typo. Nothing to review.')
    step('check-report', r.id, '--trivial')
    step('stage', 'done', r.id, 'report')
    step('stage', 'begin', r.id, 'finish')
    step('cleanup', '--trim', r.id, '--keep-review')
    step('stage', 'done', r.id, 'finish')
    expect(JSON.parse(run('status', r.id, '--json').stdout).runs[0].state).toBe('finished')
  })
})

describe('structured reports', () => {
  it('renders and validates a draft and final export from the same pinned findings', () => {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
    mkdirSync(join(repo, 'src'))
    writeFileSync(join(repo, finding.path), '\n'.repeat(11) + '  return  save(task)\n')
    git('add', 'src')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Save task')
    const head = git('rev-parse', 'HEAD')
    const r = seed({ base: head, head })
    write(r.id, 'intent.md', '# PR #7: Save task\nhttps://github.com/example/tasks/pull/7 — by @test\n')
    write(r.id, 'report-prose.json', JSON.stringify({
      summary: '- Save a task.\n\n## How it\'s built\n| Change | Where | Why |\n|---|---|---|\n' +
        `| Save | [src/task.ts:12](https://github.com/example/tasks/blob/${head}/src/task.ts#L12) | Save the task |\n`,
    }))
    expect(addFinding(r.id, { ...finding, startLine: 11, endLine: 11 }).status).toBe(0)
    const wrong = run('report', r.id)
    expect(wrong.stderr).toContain('src/task.ts:11')
    expect(existsSync(join(repo, r.workspace, 'report.md'))).toBe(false)
    const db = openDb(env.REVIEWKIT_STATE_DB!)
    const [wrongFinding] = findingsOf(db, r.id)
    db.close()
    expect(run('finding', 'remove', r.id, wrongFinding.findingId).status).toBe(0)
    const saved = JSON.parse(addFinding(r.id).stdout)
    const prose = JSON.parse(readFileSync(join(repo, r.workspace, 'report-prose.json'), 'utf8'))
    write(r.id, 'report-prose.json', JSON.stringify({
      ...prose, details: { [saved.findingId]: { what: 'Retry a save.', reason: 'A second task could appear.', fix: 'Verify duplicate submissions.' } },
    }))
    writeFileSync(join(repo, finding.path), 'changed in the working tree\n')
    expect(run('report', r.id).status).toBe(0)
    const read = (file: string) => readFileSync(join(repo, r.workspace, file), 'utf8')
    const review = JSON.parse(read('review.json'))
    expect(review.subject.head).toBe(head)
    expect(review.findings[0].findingId).toBe(saved.findingId)
    expect(review.verdict.counts['Should fix']).toBe(1)
    expect(read('report.md')).toContain('0 blockers · 1 should fix')
    expect(read('report.md')).toContain(`blob/${head}/src/task.ts#L12`)
    expect(run('check-report', r.id).status).toBe(0)
    expect(run('check-review', r.id).status).toBe(0)
    const step = (...args: string[]) => {
      const result = run(...args)
      expect(result.status, result.stderr).toBe(0)
    }
    step('stage', 'begin', r.id, 'plan')
    write(r.id, 'plan.md')
    step('stage', 'done', r.id, 'plan')
    step('stage', 'skip', r.id, 'explain', 'audit', 'execute', 'nearby', 'handoff', '--reason', 'test')
    step('stage', 'begin', r.id, 'report')
    write(r.id, 'report.md', read('report.md') + '\nAltered after render\n')
    expect(run('check-review', r.id).stderr).toContain('report.md differs')
    expect(run('stage', 'done', r.id, 'report').status).toBe(1)
    step('report', r.id)
    step('stage', 'done', r.id, 'report')
    step('stage', 'begin', r.id, 'finish')
    expect(run('stage', 'done', r.id, 'finish').status).toBe(1)
    const updated = invoke(['finding', 'update', r.id, saved.findingId, '--json'], JSON.stringify({ ...finding, category: 'Test improvement' }))
    expect(updated.status, updated.stderr).toBe(0)
    expect(run('check-review', r.id).stderr).toContain('findings changed')
    step('report', r.id, '--final')
    step('cleanup', '--trim', r.id, '--keep-review')
    step('stage', 'done', r.id, 'finish')
    step('check-review', r.id)
    const final = JSON.parse(read('review.json'))
    expect(final.phase).toBe('final')
    expect(final.findings[0]).toMatchObject({ findingId: saved.findingId, category: 'Test improvement' })
    write(r.id, 'review.json', JSON.stringify({ ...review, subject: { ...review.subject, head: 'bad' } }))
    expect(run('check-review', r.id).status).toBe(1)
  })

  it('validates the public fixture without needing a run', () => {
    const example = join(clone, 'tests', 'fixtures', 'review.json')
    expect(run('check-review', example).status).toBe(0)
    const review = JSON.parse(readFileSync(example, 'utf8'))
    writeFileSync(join(repo, 'wrong-counts.json'), JSON.stringify({
      ...review, verdict: { ...review.verdict, blocking: true },
    }))
    expect(run('check-review', 'wrong-counts.json').stderr).toContain('verdict does not agree with findings')
  })
})
