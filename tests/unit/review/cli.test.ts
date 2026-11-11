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
  env = { ...process.env, REVIEWKIT_STATE_DB: join(repo, 'state.db'), REVIEWKIT_CONFIG_DIR: join(repo, 'config') }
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

const step = (...args: string[]) => {
  const result = run(...args)
  expect(result.status, `${args.join(' ')}: ${result.stderr}`).toBe(0)
}
const taskCommit = (line: number) => {
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, finding.path), '\n'.repeat(line - 1) + '  return  save(task)\n')
  git('add', 'src')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Save task')
  return git('rev-parse', 'HEAD')
}
const sourceLink = (head: string, line: number, origin = 'https://github.com') =>
  `${origin}/example/tasks/blob/${head}/src/task.ts#L${line}`
const summary = (href: string, line: number) =>
  `- Save a task.\n\n## How it's built\n| Change | Where | Why |\n|---|---|---|\n| Save | [src/task.ts:${line}](${href}) | Save the task |\n`
const details = { what: 'Retry a save.', reason: 'A second task could appear.', fix: 'Verify duplicate submissions.' }
const intent = (id: string, origin = 'https://github.com') =>
  write(id, 'intent.md', `# PR #7: Save task\n${origin}/example/tasks/pull/7 — by @test\n`)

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

  it('carries a moved finding into both incremental artifacts after trim', () => {
    const head = taskCommit(12)
    const first = seed({ base: head, head, skip: { explain: 'off', audit: 'off', execute: 'off', nearby: 'off', handoff: 'off' } })
    const saved = JSON.parse(addFinding(first.id).stdout)
    step('stage', 'begin', first.id, 'plan')
    write(first.id, 'plan.md')
    step('stage', 'done', first.id, 'plan')
    step('stage', 'begin', first.id, 'report')
    intent(first.id)
    write(first.id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12), details: { [saved.findingId]: details },
    }))
    step('report', first.id)
    step('stage', 'done', first.id, 'report')
    step('stage', 'begin', first.id, 'finish')
    step('report', first.id, '--final')
    step('cleanup', '--trim', first.id, '--keep-review')
    step('stage', 'done', first.id, 'finish')

    const movedHead = taskCommit(20)
    const next = seed({ base: head, head: movedHead, incremental: true, previous: first.id })
    const moved = { ...finding, startLine: 20, endLine: 20 }
    const result = addFinding(next.id, moved)
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ ...moved, findingId: saved.findingId })
    intent(next.id)
    write(next.id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(movedHead, 20), 20), details: { [saved.findingId]: details },
    }))
    step('report', next.id)
    step('check-review', next.id)
    const markdown = readFileSync(join(repo, next.workspace, 'report.md'), 'utf8')
    expect(markdown).toContain(`**Evidence:** [src/task.ts:20](${sourceLink(movedHead, 20)})`)
    expect(markdown).not.toContain(head)
    const review = JSON.parse(readFileSync(join(repo, next.workspace, 'review.json'), 'utf8'))
    expect(review).toMatchObject({
      supersedes: first.id,
      subject: { base: head, head: movedHead },
      findings: [{ findingId: saved.findingId, path: moved.path, startLine: 20, endLine: 20, quote: moved.quote }],
    })
  })

  it.each(['standard', 'trivial'])('resumes a pre-upgrade %s Markdown draft with no handoff', (kind) => {
    const head = taskCommit(12)
    const { id, workspace } = seed({ base: head, head, skip: { explain: 'off', audit: 'off', execute: 'off', nearby: 'off', handoff: 'off' } })
    intent(id)
    step('stage', 'begin', id, 'plan')
    write(id, 'plan.md')
    step('stage', 'done', id, 'plan')
    step('stage', 'begin', id, 'report')
    const markdown = kind === 'trivial'
      ? 'Trivial: wording only.\n'
      : '**0 blockers · 0 should fix · 0 test improvements · 0 follow-ups**: nothing blocks\n\n' +
        `## What this PR does\n${summary(sourceLink(head, 12), 12)}`
    write(id, 'report.md', markdown)
    step('stage', 'done', id, 'report')
    step('stage', 'begin', id, 'finish')
    step('report', id, '--final')
    step('cleanup', '--trim', id, '--keep-review')
    step('check-report', id, '--final')
    step('stage', 'done', id, 'finish')
    expect(JSON.parse(run('status', id, '--json').stdout).runs[0].state).toBe('finished')
    expect(readFileSync(join(repo, workspace, 'report.md'), 'utf8')).toBe(markdown)
    expect(existsSync(join(repo, workspace, 'review.json'))).toBe(false)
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
  it('uses applicable local rules and carries scope drift from a deleted file into an incremental review', () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
    taskCommit(12)
    writeFileSync(join(repo, 'plan.md'), 'remove me\n')
    git('add', 'plan.md')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Base file')
    git('branch', 'base')
    git('remote', 'add', 'origin', '.')
    git('rm', 'plan.md')
    const head = taskCommit(13)
    const view = (commit: string) => {
      git('update-ref', 'refs/pull/7/head', commit)
      writeFileSync(join(repo, 'pr.json'), JSON.stringify({
        number: 7, url: 'https://github.com/example/tasks/pull/7', title: 'Save task',
        body: '- [x] **Trivial change**\n\n## Expected paths\n- `src/**`',
        baseRefName: 'base', headRefName: 'task', headRefOid: commit,
        author: { login: 'test' }, closingIssuesReferences: [],
      }))
    }
    view(head)
    mkdirSync(join(repo, 'tools'))
    writeFileSync(join(repo, 'tools', 'gh'), '#!/bin/sh\ncat pr.json\n', { mode: 0o755 })
    env.PATH = `${join(repo, 'tools')}:${env.PATH}`
    mkdirSync(join(repo, '.reviewkit', 'org'), { recursive: true })
    writeFileSync(join(repo, '.reviewkit', 'project.md'), [
      '# Project', '## Rules by change type', '### retries', 'Paths: `src/**`', 'Check retry safety.',
      '### migrations', 'Paths: `db/**`', 'Check down migrations.', '## Test levels', 'Vitest',
    ].join('\n'))
    writeFileSync(join(repo, '.reviewkit', 'org', 'rules.md'), '## retries\nCheck the retry policy.')
    writeFileSync(join(repo, '.reviewkit', 'org', 'misses.md'), '## Duplicate saves\nThe review skipped retries.')

    step('run', 'start', '7')
    const artifact = (id: string, file: string) => readFileSync(join(repo, '.review', 'pr-7', 'runs', id.split('-')[1], file), 'utf8')
    const signals = artifact('7-1', 'signals.md')
    expect(signals).toContain('### change:retries')
    expect(signals).toContain('"plan.md"')
    expect(signals).not.toMatch(/org:retries|migrations|Duplicate saves/)
    expect(artifact('7-1', 'project.md')).toContain('## Test levels')
    expect(artifact('7-1', 'project.md')).not.toContain('migrations')
    expect(JSON.parse(artifact('7-1', 'meta.json')).trivialTicked).toBe(false)
    const explain = JSON.parse(run('stage', 'spec', '7-1', 'explain', '--host', 'codex', '--json').stdout)
    expect(explain.inputs).toContain(join(explain.workspace, 'org-misses.md'))
    expect(artifact('7-1', 'org-misses.md')).toContain('The review skipped retries.')

    write('7-1', 'report-prose.json', JSON.stringify({ summary: summary(sourceLink(head, 13), 13) }))
    expect(addFinding('7-1', { ...finding, category: 'Test improvement', startLine: 13, endLine: 13, rule: 'change:retries' }).status).toBe(0)
    step('report', '7-1')
    step('check-review', '7-1')
    const first = JSON.parse(artifact('7-1', 'review.json'))
    expect(first).toMatchObject({
      specVersion: '0.2', scope: { expectedPaths: ['src/**'], outsidePaths: ['plan.md'] },
      verdict: { blocking: false, counts: { Blocker: 0, 'Should fix': 1 } },
      findings: [
        { rule: 'scope:expected-paths', category: 'Should fix', evidence: { kind: 'proof' } },
        { rule: 'change:retries', category: 'Test improvement' },
      ],
    })
    expect(artifact('7-1', 'report.md')).toContain('Changes outside the stated scope')
    step('stage', 'begin', '7-1', 'plan')
    write('7-1', 'plan.md')
    step('stage', 'done', '7-1', 'plan')
    step('stage', 'skip', '7-1', 'explain', 'audit', 'execute', 'nearby', 'handoff', '--reason', 'test')
    step('stage', 'begin', '7-1', 'report')
    step('stage', 'done', '7-1', 'report')
    step('stage', 'begin', '7-1', 'finish')
    step('report', '7-1', '--final')
    step('cleanup', '--trim', '7-1', '--keep-review')
    step('check-review', '7-1')
    step('stage', 'done', '7-1', 'finish')

    const nextHead = taskCommit(14)
    view(nextHead)
    step('run', 'start', '7', '--since-last')
    write('7-2', 'report-prose.json', JSON.stringify({ summary: summary(sourceLink(nextHead, 14), 14) }))
    step('report', '7-2')
    step('check-review', '7-2')
    const next = JSON.parse(artifact('7-2', 'review.json'))
    expect(next).toMatchObject({ supersedes: '7-1', scope: first.scope, findings: [first.findings[0]] })
  })

  it('reports that scope could not be checked when the run has no expected paths', () => {
    const head = taskCommit(12)
    const { id, workspace } = seed({ base: head, head, scope: null })
    intent(id)
    write(id, 'report-prose.json', JSON.stringify({ trivial: 'Trivial: wording only.' }))
    step('report', id)
    step('check-review', id)
    expect(readFileSync(join(repo, workspace, 'report.md'), 'utf8')).toContain('Scope could not be checked')
    expect(JSON.parse(readFileSync(join(repo, workspace, 'review.json'), 'utf8'))).not.toHaveProperty('scope')
  })

  it('renders and validates a draft and final export from the same pinned findings', () => {
    const head = taskCommit(12)
    const r = seed({ base: head, head })
    intent(r.id)
    write(r.id, 'report-prose.json', JSON.stringify({ summary: summary(sourceLink(head, 12), 12) }))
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
      ...prose, details: { [saved.findingId]: details },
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
    const rendered = read('review.json')
    write(r.id, 'review.json', JSON.stringify({ ...JSON.parse(rendered), provenance: { agent: 'edited' } }))
    step('check-review', join(repo, r.workspace, 'review.json'))
    for (const result of [run('check-review', r.id), run('stage', 'done', r.id, 'finish')]) {
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('review.json differs from the rendered review')
    }
    step('report', r.id, '--final')
    step('cleanup', '--trim', r.id, '--keep-review')
    step('stage', 'done', r.id, 'finish')
    step('check-review', r.id)
    const final = JSON.parse(read('review.json'))
    expect(final.phase).toBe('final')
    expect(final.findings[0]).toMatchObject({ findingId: saved.findingId, category: 'Test improvement' })
  })

  it.each(['trivial', 'standard'])('renders and finishes a %s Enterprise review', (level) => {
    const origin = 'https://github.example.test:8443'
    const head = taskCommit(12)
    const { id, workspace } = seed({ base: head, head, skip: { explain: 'off', audit: 'off', execute: 'off', nearby: 'off', handoff: 'off' } })
    intent(id, origin)
    const trivial = level === 'trivial'
    const prose = trivial
      ? { trivial: 'Trivial: wording only.' }
      : { summary: summary(sourceLink(head, 12, origin), 12) }
    if (!trivial) {
      expect(addFinding(id, { ...finding, category: 'Test improvement' }).status).toBe(0)
      write(id, 'report-prose.json', JSON.stringify({ summary: summary(sourceLink(head, 12), 12) }))
      expect(run('report', id).stderr).toContain('every Where location must be a GitHub commit permalink')
    }
    write(id, 'report-prose.json', JSON.stringify(prose))
    step('stage', 'begin', id, 'plan')
    write(id, 'plan.md')
    step('stage', 'done', id, 'plan')
    step('stage', 'begin', id, 'report')
    step('report', id)
    step('stage', 'done', id, 'report')
    step('stage', 'begin', id, 'finish')
    step('report', id, '--final')
    step('cleanup', '--trim', id, '--keep-review')
    step('check-report', id, '--final')
    step('check-review', id)
    step('stage', 'done', id, 'finish')
    const markdown = readFileSync(join(repo, workspace, 'report.md'), 'utf8')
    if (trivial) expect(markdown).toBe(prose.trivial + '\n')
    else expect(markdown).toContain(`**[M] Retry safety**: [src/task.ts:12](${sourceLink(head, 12, origin)})`)
    expect(JSON.parse(readFileSync(join(repo, workspace, 'review.json'), 'utf8')).subject)
      .toMatchObject({ repository: 'example/tasks', origin })
  })

  it('renders each mixed finding once, including findings beyond the section caps', () => {
    const head = taskCommit(12)
    const { id, workspace } = seed({ base: head, head })
    intent(id)
    const categories = ['Blocker', ...Array(6).fill('Should fix'), ...Array(4).fill('Test improvement'), ...Array(4).fill('Follow-up')]
    const saved = categories.map((category, i) => {
      const result = addFinding(id, { ...finding, category, rule: `Finding ${i} marker` })
      expect(result.status, result.stderr).toBe(0)
      return JSON.parse(result.stdout)
    })
    write(id, 'report-prose.json', JSON.stringify({
      summary: summary(sourceLink(head, 12), 12),
      details: Object.fromEntries(saved.map((f) => [f.findingId, details])),
    }))
    step('report', id)
    const markdown = readFileSync(join(repo, workspace, 'report.md'), 'utf8')
    const overflow = markdown.split('## Also noted\n')[1]
    expect(overflow.trim().split('\n').map((line) => line.match(/^- (.+) \[M\]/)?.[1]))
      .toEqual(['Should fix', 'Test improvement', 'Follow-up'])
    const review = JSON.parse(readFileSync(join(repo, workspace, 'review.json'), 'utf8'))
    expect(review.findings).toHaveLength(saved.length)
    for (const f of saved) {
      expect(markdown.split(f.rule)).toHaveLength(2)
      expect(review.findings.filter((row: typeof f) => row.findingId === f.findingId)).toEqual([
        { ...f, evidence: { kind: f.category === 'Blocker' ? 'proof' : 'claim', text: f.evidence } },
      ])
    }
  })

  it('validates the public fixture without needing a run', () => {
    const example = join(clone, 'tests', 'fixtures', 'review.json')
    expect(run('check-review', example).status).toBe(0)
    const review = JSON.parse(readFileSync(example, 'utf8'))
    const [first] = review.findings
    const fixtures = [
      ['verdict does not agree with findings', { verdict: { ...review.verdict, blocking: true } }],
      ['finding ids must be unique', {
        findings: [first, { ...first }],
        verdict: { ...review.verdict, counts: { ...review.verdict.counts, 'Follow-up': 2 } },
      }],
      ['line range is reversed', { findings: [{ ...first, startLine: first.endLine + 1 }] }],
      ['red-green evidence must pin the review base and head', {
        findings: [{ ...first, evidence: { ...first.evidence, kind: 'red-green', base: review.subject.head, head: review.subject.base } }],
      }],
    ] as const
    for (const [problem, patch] of fixtures) {
      writeFileSync(join(repo, 'invalid-review.json'), JSON.stringify({ ...review, ...patch }))
      const result = run('check-review', 'invalid-review.json')
      expect(result.status).toBe(1)
      expect(result.stderr).toContain(problem)
    }
  })
})



describe('stage specs and live model settings, through the bundle', () => {
  it('returns both host contracts, reads model changes without reinstalling, and never mutates stages', () => {
    const r = seed()
    write(r.id, 'meta.json', JSON.stringify({ run: r.id, head: r.head, base: r.base, diffBytes: 100_000 }))
    const spec = (host: string, stage = 'explain') => run('stage', 'spec', r.id, stage, '--host', host, '--json')
    for (const host of ['claude', 'codex']) {
      const result = spec(host)
      expect(result.status, result.stderr).toBe(0)
      const data = JSON.parse(result.stdout)
      expect(data.execution.mode).toBe('subagent')
      expect(data.skillPath).toBe(join(clone, 'skills/review-explain/SKILL.md'))
      expect(data.workspace).toBe(join(repo, r.workspace))
      expect(data.output.files).toEqual(['explain.md'])
      expect(data.inputs).not.toContain(join(repo, r.workspace, 'tests.diff'))
    }
    const before = run('next', r.id, '--json').stdout
    const changed = invoke(['settings', 'set', '--json'], JSON.stringify({ models: { codex: { explain: 'test-model' } }, stages: { nearby: false } }))
    expect(changed.status, changed.stderr).toBe(0)
    expect(JSON.parse(spec('codex').stdout).execution.model).toBe('test-model')
    expect(run('next', r.id, '--json').stdout).toBe(before)
    expect(JSON.parse(changed.stdout).models.codex.nearby).toBe('gpt-6-luna')
    expect(spec('codex', 'audit').stderr).toMatch(/needs plan/)
    expect(spec('bogus').status).toBe(2)
    expect(run('stage', 'spec', r.id, 'explain', '--json').stderr).toContain('--host is required')
    expect(spec('codex', 'not-a-stage').status).toBe(2)
    step('stage', 'begin', r.id, 'explain')
    expect(spec('codex').stderr).toMatch(/already running/)
    expect(JSON.parse(run('next', r.id, '--json').stdout).running).toContain('explain')
    step('stage', 'fail', r.id, 'explain', '--reason', 'Interrupted coordinator session')
    expect(JSON.parse(run('next', r.id, '--json').stdout).ready).toContain('explain')
    expect(spec('codex').status).toBe(0)
  })

  it('refuses mismatched workspace metadata, and rejects malformed settings without overwriting', () => {
    const r = seed()
    write(r.id, 'meta.json', JSON.stringify({ run: r.id, head: 'wrong', base: r.base, diffBytes: 10 }))
    expect(run('stage', 'spec', r.id, 'explain', '--host', 'codex', '--json').stderr).toMatch(/does not match/)
    const good = invoke(['settings', 'set', '--json'], '{"subagents":false}')
    expect(good.status, good.stderr).toBe(0)
    const file = join(env.REVIEWKIT_CONFIG_DIR!, 'settings.json')
    const before = readFileSync(file, 'utf8')
    for (const patch of ['null', '{"subagents":"false"}', '{"models":{"codex":{"explain":""}}}', '{"stages":{"bogus":true}}', '{"models":[]}']) {
      expect(invoke(['settings', 'set', '--json'], patch).status).not.toBe(0)
      expect(readFileSync(file, 'utf8')).toBe(before)
    }
  })
})

it('uses valid legacy settings and routes empty nearby leads inline', () => {
  const r = seed({ skip: { execute: 'disabled' } })
  write(r.id, 'meta.json', JSON.stringify({ run: r.id, head: r.head, base: r.base, diffBytes: 100_000 }))
  mkdirSync(env.REVIEWKIT_CONFIG_DIR!, { recursive: true })
  writeFileSync(join(env.REVIEWKIT_CONFIG_DIR!, 'settings.json'), '{"stages":{"revert":false,"revertCheck":false,"handoff":"old"}}')
  expect(JSON.parse(run('settings').stdout).revertCheck.run).toBe(false)
  for (const [stage, body] of [
    ['plan', '## Noticed nearby (not this PR)\n- None.'],
    ['explain', '## Nearby leads\n_none_'],
    ['audit', 'Audit complete'],
  ]) {
    step('stage', 'begin', r.id, stage)
    write(r.id, stage + '.md', body)
    step('stage', 'done', r.id, stage)
  }
  const nearby = () => JSON.parse(run('stage', 'spec', r.id, 'nearby', '--host', 'claude', '--json').stdout)
  expect(nearby().execution.mode).toBe('inline')
  expect(nearby().instructions.join(' ')).toContain('found no nearby leads')
  write(r.id, 'explain.md', '## Nearby leads\n- src/caller.ts:42: retry can duplicate a save')
  expect(nearby().execution.mode).toBe('subagent')
})
