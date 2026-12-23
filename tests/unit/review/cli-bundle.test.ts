import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { COMMAND_REGISTRY, COMMANDS, helpText } from '../../../scripts/review/cli'
import { verdictOf } from '../../../scripts/review/check-review'
import { mergeConfig } from '../../../scripts/review/config'
import type { FastApproval } from '../../../scripts/review/fast-approval'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { getRun, saveReviewRecord } from '../../../scripts/review/run-records'
import { recordSpans } from '../../../scripts/review/timings'
import { usageOf } from '../../../scripts/review/history'
import { useCliRepo, clone, bundle, repo, tmp, env, invoke, run, finding, openState, seed, write, step, taskCommit, summary, intent, git, commit, mockPr } from './cli-harness'

useCliRepo()

describe('the bundled CLI', () => {
  it('runs only the command it was given', () => {
    const result = run('status', '--line')
    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('reviewkit status: --line needs a PR or run\n')
  })

  it('refuses an unknown command, and an unknown flag naming the command and its usage', () => {
    for (const name of ['bogus', 'toString', 'context']) {
      const result = run(name)
      expect(result.status).toBe(2)
      expect(result.stderr).toBe(`reviewkit: unknown command '${name}' (reviewkit help)\n`)
    }
    const flag = run('settings', '--bogus')
    expect(flag.status).toBe(2)
    expect(flag.stderr).toBe("reviewkit settings: Unknown option '--bogus'\nusage: reviewkit settings [init | set --json]\n")
  })

  it('lists the user commands in its help, the plumbing under help agent, and prints the clone for root', () => {
    const help = run('help')
    expect(help.status).toBe(0)
    expect(help.stdout).toBe(helpText() + '\n')
    expect(run('--help').stdout).toBe(help.stdout)
    const agent = run('help', 'agent').stdout
    expect(agent).toBe(helpText({ audience: 'agent' }) + '\n')
    expect(run('--help', 'agent').stdout).toBe(agent)
    expect(run('help', '--all').stdout).toBe(helpText({ all: true }) + '\n')
    // A person's help shows each name, then its summary; the agent's shows each usage without its options.
    const byName = (text: string, name: string) => text.split('\n').some((line) => line.startsWith(`  ${name}  `))
    const byUsage = (text: string, usage: string) => text.split('\n').includes(`  ${usage.split(' [')[0].split(' |')[0]}`)
    for (const entry of COMMAND_REGISTRY) {
      // Forms that share a row (finding file|dismiss|reopen) are listed by it.
      expect(byName(help.stdout, entry.row?.name ?? entry.name), entry.name).toBe(entry.audience === 'user')
      expect(byUsage(agent, entry.usage), entry.name).toBe(entry.audience === 'agent')
    }
    expect(run('root').stdout).toBe(clone + '\n')
  })

  it('puts every command in exactly one audience', () => {
    // Every command, group subcommand and form has exactly one registry entry.
    const names = COMMAND_REGISTRY.map((entry) => entry.name)
    expect(new Set(names).size).toBe(names.length)
    for (const [name, command] of Object.entries(COMMANDS)) {
      const expected = 'subcommands' in command ? Object.keys(command.subcommands).map((sub) => `${name} ${sub}`)
        : command.forms ? Object.keys(command.forms) : [name]
      for (const entry of expected) expect(names, entry).toContain(entry)
      if (!('subcommands' in command) && command.forms) {
        for (const form of Object.keys(command.forms)) expect(form === name || form.startsWith(`${name} `), form).toBe(true)
        expect(command.audience).toBeUndefined()
      }
    }
    expect(names.length).toBe(Object.entries(COMMANDS).reduce((count, [, command]) =>
      count + ('subcommands' in command ? Object.keys(command.subcommands).length : command.forms ? Object.keys(command.forms).length : 1), 0))
    for (const entry of COMMAND_REGISTRY) expect(['user', 'agent'], entry.name).toContain(entry.audience)
    // What a person types, and only that (#123); everything else is plumbing. Moving a command between
    // audiences, adding one or dropping one changes one of these lists.
    const audience = (wanted: string) => COMMAND_REGISTRY.filter((entry) => entry.audience === wanted).map((entry) => entry.name)
    expect(audience('user')).toEqual([
      'run start', 'run cancel', 'run drive', 'run handoff', 'run finish', 'status', 'ui', 'report --show', 'finding file', 'finding dismiss', 'finding reopen', 'finding status', 'manual', 'post', 'issue',
      'guide agent', 'guide run', 'check config', 'compare', 'revert-check --base', 'export', 'init', 'settings', 'doctor', 'update', 'cleanup',
    ])
    expect(audience('agent')).toEqual([
      'status --record', 'report', 'finding add', 'finding update', 'finding remove', 'finding resolved',
      'check review', 'check report', 'check trace', 'revert-check', 'work', 'submit', 'next',
      'stage spec', 'stage begin', 'stage fail', 'stage done', 'stage skip', 'evidence add', 'evidence list', 'evidence resolve',
      'budget', 'render', 'closeout', 'prepare', 'headless-guard', 'root',
    ])
  })

  it('fits the user help on one screen, and keeps deprecated aliases out of every help', () => {
    const lines = helpText().split('\n')
    expect(lines.length).toBeLessThanOrEqual(24)
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(100)
    expect(helpText()).toContain('reviewkit help agent')
    const helps = [helpText({ all: true }), run('run', 'start', '--help').stdout]
    for (const text of helps) expect(text).not.toContain('--quick')
  })

  it('groups the flags of run start by concept', () => {
    const help = run('run', 'start', '--help').stdout
    const headings = ['What to review', 'Level', 'Purpose', 'Reviewing again', 'The agent that runs it']
    const at = headings.map((heading) => help.indexOf(`\n${heading}`))
    for (const [i, heading] of headings.entries()) expect(at[i], heading).toBeGreaterThan(0)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    for (const option of ['--commit', '--range', '--uncommitted', '--staged', '--intent', '--exclude', '--lite', '--qa', '--full', '--join', '--replace', '--replace-run', '--host']) {
      expect(help.split('\n').slice(2).join('\n'), option).toContain(option)
    }
    expect(help).toContain('docs/getting-started.md')
  })

  it('prints the help of one form of a command that takes a verb', () => {
    expect(run('help', 'finding', 'file').stdout).toBe('usage: reviewkit finding file <run> <finding-id>… [--reason <text>]\n  record that you filed a finding, and where\n')
    const finding = run('finding', '--help').stdout
    for (const verb of ['add', 'update', 'remove', 'file', 'dismiss', 'reopen', 'status']) expect(finding).toContain(`usage: reviewkit finding ${verb} `)
    expect(run('help', 'status').stdout).toContain('usage: reviewkit status <pr|run> --record')
    expect(run('help', 'agent', 'stage', 'begin').stdout).toBe(run('help', 'stage', 'begin').stdout)
    expect(run('help', 'agent', 'work').stdout).toMatch(/^usage: reviewkit work <run>/)
    expect(run('help', 'report', '--show').stdout).toBe('usage: reviewkit report <run> --show\n  print a finished review, even after cleanup\n')
  })

  it('prints a command\'s help for --help or -h, but not for a string option\'s value', () => {
    for (const args of [['cleanup', '--help'], ['settings', '-h'], ['run', 'start', '--help'], ['status', '--json', '-h']]) {
      const result = run(...args)
      expect(result.status, args.join(' ')).toBe(0)
      expect(result.stdout, args.join(' ')).toMatch(new RegExp(`^usage: reviewkit ${args[0]}`))
      expect(result.stderr, args.join(' ')).toBe('')
    }
    const group = run('run', '--help')
    expect(group.status).toBe(0)
    expect(group.stdout).toContain('usage: reviewkit run cancel <run>')
    expect(run('run', 'start', '--intent', '-h').stderr).toMatch(/'--intent' argument is ambiguous/)
  })

  it('says what failed without a stack trace, unless REVIEWKIT_DEBUG is set', () => {
    const outside = mkdtempSync(join(tmp, 'outside-'))
    const plain = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, 'status'], { encoding: 'utf8', cwd: outside, env: { ...env, GIT_CEILING_DIRECTORIES: tmp } })
    expect(plain.status).toBe(1)
    expect(plain.stderr).toBe(`reviewkit: ${outside} is not inside a git repository. Run reviewkit from the repository under review\n`)
    const debug = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, 'status'], { encoding: 'utf8', cwd: outside, env: { ...env, GIT_CEILING_DIRECTORIES: tmp, REVIEWKIT_DEBUG: '1' } })
    expect(debug.status).toBe(1)
    expect(debug.stderr).toMatch(/^Error: .* is not inside a git repository[^\n]*\n\s+at /)
  })

  it('gives the same one-line error outside a repository for every command that needs one', () => {
    const outside = mkdtempSync(join(tmp, 'outside-'))
    const at = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, ...args], { encoding: 'utf8', cwd: outside, env: { ...env, GIT_CEILING_DIRECTORIES: tmp } })
    for (const args of [['check', 'config'], ['cleanup', '--dry-run'], ['cleanup', '--purge', '--dry-run'], ['revert-check', '--base', 'HEAD']]) {
      const result = at(...args)
      expect(result.status, args.join(' ')).toBe(1)
      expect(result.stderr, args.join(' ')).toBe(`reviewkit: ${outside} is not inside a git repository. Run reviewkit from the repository under review\n`)
    }
    // Settings are the user's, not the repository's: they still print.
    const settings = at('settings')
    expect(settings.status).toBe(0)
    expect(JSON.parse(settings.stdout).settingsFile).toBe(join(repo, 'config', 'settings.json'))
  })

  it('has no old names for the merged commands', () => {
    for (const old of ['runs', 'stats', 'usage', 'purge', 'setup', 'check-config', 'check-review', 'check-report', 'trace-check']) {
      expect(run(old).status, old).toBe(2)
      expect(run(old).stderr, old).toContain(`unknown command '${old}'`)
    }
    expect(run('help', 'bogus').status).toBe(2)
    expect(run('cleanup', '--purge', '--all').stderr).toMatch(/--purge takes only --history and --dry-run, not --all/)
  })

  it('takes run ids where a command works on one run', () => {
    for (const args of [['check', 'report', '7'], ['next', '7'], ['stage', 'begin', '7', 'plan'], ['revert-check', '7']]) {
      const result = run(...args)
      expect(result.status, args.join(' ')).toBe(2)
      expect(result.stderr, args.join(' ')).toMatch(/run id|<run>/)
    }
    expect(run('next', '7-1').stderr).toMatch(/no run 7-1 in this repository/)
  })

  it('includes the host flag in run start usage errors', () => {
    const result = run('run', 'start', 'seven')
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('[--host claude|codex]')
  })
})

describe('saved review stats', () => {
  const logPath = () => join(env.CLAUDE_CONFIG_DIR!, 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'), 'review.jsonl')
  const mockUsage = (review: ReturnType<typeof seed>, model?: string, input = 100) => {
    const path = logPath()
    mkdirSync(resolve(path, '..'), { recursive: true })
    const time = new Date(Date.parse(review.createdAt) - 100).toISOString()
    const cwd = repo
    const start = {
      type: 'assistant', cwd, timestamp: time,
      message: { id: '1', content: [{ type: 'tool_use', id: 'start', input: { command: 'reviewkit run start 7' } }] },
    }
    const result = {
      type: 'user', cwd, timestamp: time,
      message: { content: [{ type: 'tool_result', tool_use_id: 'start', content: `PR #7 → run ${review.id}, workspace ${review.workspace}` }] },
    }
    const usage = {
      type: 'assistant', cwd, timestamp: review.createdAt,
      message: { id: '2', model, usage: { input_tokens: input, cache_creation_input_tokens: 20, cache_read_input_tokens: 500, output_tokens: 5 } },
    }
    writeFileSync(path, [start, result, usage].map((event) => JSON.stringify(event)).join('\n'))
  }
  const json = (...args: string[]) => {
    const result = run(...args, '--json')
    expect(result.status, result.stderr).toBe(0)
    return JSON.parse(result.stdout)
  }

  it('persists incremental rows through trim and log deletion, without training the full-run estimate', () => {
    const review = seed({ incremental: true })
    write(review.id, 'meta.json', JSON.stringify({ depth: { level: 'standard' }, diffBytes: 1 }))
    mockUsage(review, 'claude-test')
    const first = json('status', review.id, '--record', '--verbose')
    expect(first.rows).toEqual([{ agent: 'claude', stage: 'setup', model: 'claude-test', calls: 1,
      tokens: { input: 100, cacheWrite: 20, cacheRead: 500, output: 5 } }])
    expect(json('status', review.id, '--record', '--verbose').total).toEqual(first.total)
    mockUsage(review, 'claude-test', 50)
    expect(json('status', review.id, '--record', '--verbose')).toMatchObject({
      total: first.total, collection: { fromRecord: true },
    })
    write(review.id, 'report.md', 'Trivial: fixture review.\n')
    step('cleanup', '--trim', review.id)
    expect(existsSync(join(repo, review.workspace, 'meta.json'))).toBe(false)
    rmSync(logPath())
    expect(json('status', review.id, '--record', '--verbose')).toMatchObject({
      rows: first.rows, total: first.total, collection: { available: true, fromRecord: true },
    })
    const { db } = openState()
    try { expect(usageOf(db, review.key)).toBeUndefined() } finally { db.close() }
  })

  it('exposes missing usage and unknown model attribution', () => {
    const review = seed()
    const missing = run('status', review.id, '--record', '--json', '--verbose')
    expect(missing.status).toBe(1)
    expect(JSON.parse(missing.stdout)).toEqual({ collection: {
      collectedAt: expect.any(String), available: false, fromRecord: false,
      gaps: ['No attributable host token records were found.'],
    } })
    mockUsage(review)
    expect(json('status', review.id, '--record', '--verbose').collection.gaps).toContain('Some calls have unknown models.')
  })

  it('compares completed runs with different heads and calculates a labelled estimate only when rates cover the model', () => {
    const before = seed()
    const after = seed({ head: 'new-head', incremental: true, previous: before.id })
    const { db } = openState()
    try {
      db.prepare("UPDATE runs SET state = 'finished' WHERE key IN (?, ?)").run(before.key, after.key)
    } finally { db.close() }
    mockUsage(after, 'claude-test')
    expect(json('status', after.id, '--record', '--verbose').total.calls).toBe(1)
    const rates = join(repo, 'rates.json')
    writeFileSync(rates, JSON.stringify({ currency: 'USD', source: 'Example rates', asOf: '2026-11-13',
      models: { 'claude-test': { input: 1, cacheWrite: 2, cacheRead: 3, output: 4 } } }))
    rmSync(logPath())
    // Setup and script time from the spans a run recorded (#152); a run without them reads unavailable.
    const spans = openState()
    try {
      recordSpans(spans.db, before.key, [
        { name: 'setup', startedAt: '2026-11-27T10:00:00.000Z', endedAt: '2026-11-27T10:00:05.000Z' },
        { name: 'setup/diff', startedAt: '2026-11-27T10:00:01.000Z', endedAt: '2026-11-27T10:00:03.000Z' },
        { name: 'script/render', stage: 'report', startedAt: '2026-11-27T10:05:00.000Z', endedAt: '2026-11-27T10:05:02.000Z' },
      ])
    } finally { spans.db.close() }
    const timed = json('compare', before.id, after.id)
    expect(timed.before.timing).toMatchObject({ setupMs: 5000, scriptMs: 2000 })
    expect(timed.before.timings.setup.steps).toMatchObject([{ name: 'diff', elapsedMs: 2000 }])
    expect(timed.after.timing).toMatchObject({ setupMs: null, scriptMs: null })
    expect(timed.after.timings).toBeNull()
    const printed = run('compare', before.id, after.id).stdout
    expect(printed).toContain('  Setup 5.000s; script work (render, checks, usage) 2.000s')
    expect(printed).toContain('  Setup unavailable; script work (render, checks, usage) unavailable')
    const result = json('compare', before.id, after.id, '--rates', rates)
    expect(result.warnings).toEqual(expect.arrayContaining(['Different head.', 'Different incremental.']))
    expect(result.before.cost.amount).toBeNull()
    expect(result.after.cost.amount).toBeCloseTo(0.00166)
    expect(result.rates.source).toBe('Example rates')
    expect(result.findings).toBeNull()
    expect(run('compare', before.id, after.id, '--rates', rates).stdout).toContain('Subscription charges are outside this estimate')
    writeFileSync(rates, JSON.stringify({ ...result.rates, models: { different: result.rates.models['claude-test'] } }))
    expect(json('compare', before.id, after.id, '--rates', rates).after.cost)
      .toEqual({ amount: null, missingModels: ['claude-test'] })
    writeFileSync(rates, JSON.stringify({ ...result.rates, asOf: '2026-02-30' }))
    const invalid = run('compare', before.id, after.id, '--rates', rates)
    expect(invalid.status).toBe(1)
    expect(invalid.stderr).toContain('rates need a currency code')
  })

  it('pairs heads reviewed twice with --pairs, reading saved records only, and refuses run ids with it', () => {
    const empty = run('compare', '--pairs')
    expect(empty.status, empty.stderr).toBe(0)
    expect(empty.stdout).toContain('No head was reviewed twice by measured runs')
    expect(JSON.parse(run('compare', '--pairs', '--json').stdout)).toEqual({ paired: 0, unmeasured: 0, pairs: [], byVariation: [] })
    expect(run('compare', '--pairs', '1-1').stderr).toContain('compare --pairs [--all-repos] [--json]')
    expect(run('compare', '1-1', '1-2', '--all-repos').stderr).toContain('usage: reviewkit compare')
  })

  it('collects draft usage on demand and compares shared settings when a host is unknown', () => {
    const config = {
      schema: 1 as const, version: '0.2.0', diffBytes: 100,
      subagents: DEFAULT_SETTINGS.subagents, stages: DEFAULT_SETTINGS.stages, models: DEFAULT_SETTINGS.models,
    }
    const privateCommand = 'private-runner {files} {report}'
    const project = mergeConfig({ revert: { runners: [{ match: 'private-path', command: privateCommand, format: 'junit' }] } })
    const before = seed({ config: { ...config, host: null, project } })
    const after = seed({ head: 'new-head', config: { ...config, host: 'claude', project: mergeConfig({}) } })
    mockUsage(after, 'claude-test')
    const { db } = openState()
    try {
      for (const draft of [before, after]) {
        db.prepare("INSERT INTO stages (run, stage, state) VALUES (?, 'report', 'done')").run(draft.key)
      }
    } finally { db.close() }
    const result = json('compare', before.id, after.id)
    expect(result.warnings).toContain('Host unavailable for at least one run.')
    expect(result.warnings).not.toContain('Different settings or configured models.')
    expect(result.warnings).toContain('Different project settings.')
    expect(result.before.config).not.toHaveProperty('project')
    expect(result.after.config).not.toHaveProperty('project')
    const rendered = run('compare', before.id, after.id)
    expect(rendered.status, rendered.stderr).toBe(0)
    expect(rendered.stdout).toContain('Different project settings.')
    expect(rendered.stdout).not.toContain(privateCommand)
    expect(rendered.stdout).not.toContain('private-path')
    expect(result.after).toMatchObject({ phase: 'draft', usage: { summary: { total: { calls: 1 } },
      gaps: expect.arrayContaining(['No usage attributed to report.']) } })
    rmSync(logPath())
    expect(json('compare', before.id, after.id).after.usage).toEqual(result.after.usage)

    const { db: legacyDb } = openState()
    try {
      legacyDb.prepare('UPDATE runs SET config_json = ? WHERE key = ?').run(JSON.stringify({ ...config, host: null }), before.key)
    } finally { legacyDb.close() }
    expect(json('compare', before.id, after.id).warnings).toEqual(result.warnings.filter((warning: string) => warning !== 'Different project settings.'))
  })

  it('keeps a cleared Lite budget and Lite limits cleared through settings set', () => {
    const budget = () => JSON.parse(run('settings').stdout).budget
    expect(invoke(['settings', 'set', '--json'], '{"budget":{"tokens":{"lite":null}}}').status).toBe(0)
    expect(budget().tokens.lite).toBeNull()
    expect(invoke(['settings', 'set', '--json'], '{"budget":{"limits":{"lite":{"additionalFiles":null}}}}').status).toBe(0)
    expect(budget().limits.lite).toEqual({ additionalFiles: null })
    expect(invoke(['settings', 'set', '--json'], '{"budget":{"limits":{"lite":null}}}').status).toBe(0)
    expect(budget().limits.lite).toBeNull()
    // Setting one Lite limit after a clear doesn't bring the cleared default back.
    expect(invoke(['settings', 'set', '--json'], '{"budget":{"limits":{"lite":{"leads":1}}}}').status).toBe(0)
    expect(budget().limits.lite).toEqual({ additionalFiles: null, leads: 1 })
    expect(budget().tokens.lite).toBeNull()
  })

  it('refuses in one line a PR head that shares no history with the base', () => {
    taskCommit(12)
    const setPr = mockPr()
    // A head from before the base was rewritten: no common ancestor.
    const head = git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', 'HEAD^{tree}', '-m', 'Old head')
    setPr(head, 'Save the task.')
    const result = run('run', 'start', '7', '--standard')
    expect(result.status).toBe(1)
    expect(result.stderr.trim()).toBe(`reviewkit run start: PR #7: head ${head} isn't reachable from origin/base. Fetch the PR again, or review its current head`)
  })

  it('captures the host and settings at run start and keeps them when settings change', () => {
    taskCommit(12)
    const setPr = mockPr()
    const head = taskCommit(14)
    setPr(head, 'Save the task.')
    step('run', 'start', '7', '--host', 'codex', '--standard')
    expect(invoke(['settings', 'set', '--json'], '{"subagents":false}').status).toBe(0)
    const { db, repoId } = openState()
    try {
      expect(getRun(db, repoId, '7-1')?.config).toMatchObject({
        schema: 1, version: expect.any(String), host: 'codex', diffBytes: expect.any(Number), subagents: true,
      })
    } finally { db.close() }
  })

  it('records routing and Lite’s lines, and links a full deeper review of Lite’s head as an escalation (#97)', () => {
    taskCommit(12)
    const setPr = mockPr()
    const head = taskCommit(14)
    setPr(head, 'Save the task.')
    const finishRun = (id: string) => {
      write(id, 'report.md', 'Report')
      const { db, repoId } = openState()
      try { db.prepare("UPDATE runs SET state = 'finished', finished_at = ? WHERE key = ?").run(new Date().toISOString(), getRun(db, repoId, id)!.key) }
      finally { db.close() }
    }
    const configOf = (id: string) => {
      const { db, repoId } = openState()
      try { return getRun(db, repoId, id)!.config! } finally { db.close() }
    }

    step('run', 'start', '7')
    expect(configOf('7-1')).toMatchObject({
      routing: { source: 'automatic', automatic: 'lite', reason: '1 change region in 1 file, 0 non-trivial lines' },
      coverage: [{ path: 'src/task.ts', lines: [[12, 13]] }],
    })
    expect(configOf('7-1').escalates).toBeUndefined()
    finishRun('7-1')

    // A Standard review of the same head is one escalation.
    step('run', 'start', '7', '--standard')
    expect(configOf('7-2')).toMatchObject({
      routing: { source: 'override', automatic: 'lite' },
      escalates: { run: '7-1', head, covered: [{ path: 'src/task.ts', lines: [[12, 13]] }] },
    })
    expect(configOf('7-2').coverage).toBeUndefined()
    step('run', 'cancel', '7-2')

    // A new head: the default review covers only the new commits, so it escalates nothing.
    writeFileSync(join(repo, 'src', 'other.ts'), 'export const other = 1\n')
    git('add', 'src')
    const next = commit('Unrelated change')
    setPr(next, 'Save the task.')
    step('run', 'start', '7', '--standard')
    expect(configOf('7-3')).toMatchObject({ routing: { source: 'override' } })
    expect(configOf('7-3').escalates).toBeUndefined()
    step('run', 'cancel', '7-3')

    // A full review of the new head is deeper than Lite and includes Lite's lines.
    step('run', 'start', '7', '--standard', '--full')
    expect(configOf('7-4').escalates).toEqual({ run: '7-1', head, covered: [{ path: 'src/task.ts', lines: [[12, 13]] }] })
  })

  it('tracks ready Lite coverage independently when a deeper run follows a mixed Lite chain', () => {
    taskCommit(12)
    const setPr = mockPr()
    const readyHead = taskCommit(14)
    setPr(readyHead, 'Save the task.')
    const saveLiteReport = (id: string, fastApproval: FastApproval, finishedAt: string) => {
      const { db, repoId } = openState()
      try {
        const { key, base, head } = getRun(db, repoId, id)!
        saveReviewRecord(db, key, {
          review: {
            specVersion: '1.0', purpose: 'codeReview', reviewId: id, phase: 'final', mode: 'interactive', level: 'lite',
            subject: { repository: 'example/tasks', kind: 'pullRequest', pullRequest: 7, base, head },
            verdict: { ...verdictOf([]), producedBy: { tool: 'reviewkit', version: '0.2.0' }, fastApproval },
            findings: [], provenance: {},
            verification: { checked: 0, refuted: 0, notRun: 'Lite' }, coverage: { complete: true, unchecked: [], skipped: [] },
            title: 'Save task', summary: [], changes: [], readingGuide: [], manualChecks: [],
            presentation: { stageNotes: [], scopeUnknown: false, trivial: 'Trivial: wording only.' },
          },
          title: 'Save task', prose: {}, stageNotes: [], scopeUnknown: false,
        })
        db.prepare("UPDATE runs SET state = 'finished', finished_at = ? WHERE key = ?").run(finishedAt, key)
      } finally { db.close() }
    }

    expect(invoke(['settings', 'set', '--json'], '{"liteFastApproval":true}').status).toBe(0)
    step('run', 'start', '7')
    saveLiteReport('7-1', { outcome: 'ready', reasons: [] }, '2026-11-20T10:00:00.000Z')

    writeFileSync(join(repo, 'src', 'other.ts'), 'export const other = 1\n')
    git('add', 'src')
    const closerLookHead = commit('Add another file')
    setPr(closerLookHead, 'Save the task.')
    step('run', 'start', '7')
    saveLiteReport('7-2', { outcome: 'closer-look', reasons: ['unchecked-claim'] }, '2026-11-20T11:00:00.000Z')

    step('run', 'start', '7', '--standard', '--full')
    const { db, repoId } = openState()
    try {
      expect(getRun(db, repoId, '7-3')?.config?.escalates).toEqual({
        run: '7-2', head: closerLookHead,
        covered: [
          { path: 'src/other.ts', lines: [[1, 1]] },
          { path: 'src/task.ts', lines: [[12, 13]] },
        ],
        readyCovered: [{ path: 'src/task.ts', lines: [[12, 13]] }],
      })
    } finally { db.close() }
  })

  it('stores the start-time estimate and shows it against actual usage in usage and compare', () => {
    taskCommit(12)
    const setPr = mockPr()
    const head = taskCommit(14)
    setPr(head, 'Save the task.')
    const rates = join(repo, 'rates.json')
    writeFileSync(rates, JSON.stringify({ currency: 'USD', source: 'Example rates', asOf: '2026-11-13',
      models: { 'claude-test': { input: 1, cacheWrite: 2, cacheRead: 3, output: 4 } } }))
    expect(invoke(['settings', 'set', '--json'], JSON.stringify({ rates: 'rates.json' })).stderr).toContain('rates must be an absolute path')
    expect(invoke(['settings', 'set', '--json'], JSON.stringify({ rates })).status).toBe(0)
    const started = run('run', 'start', '7', '--standard')
    expect(started.status, started.stderr).toBe(0)
    expect(started.stdout).toMatch(/Estimated input: ~[\d,]+ tokens \(rough guess: no past review at this level to compare; no per-stage history from Standard full review\(s\) here yet\)/)
    expect(started.stdout).toContain('API-equivalent estimate unavailable: no per-stage history for setup, plan, explain, audit, report, handoff, finish, other.')
    const { db, repoId } = openState()
    const review = getRun(db, repoId, '7-1')!
    try {
      db.prepare("UPDATE runs SET state = 'finished' WHERE key = ?").run(review.key)
    } finally { db.close() }
    mockUsage(review, 'claude-test')
    const usage = json('status', review.id, '--record', '--verbose')
    expect(usage.estimate).toMatchObject({ schema: 1, level: 'standard', basis: 'total', skipped: ['nearby', 'execute'],
      cost: { currency: 'USD', source: 'Example rates', amount: null } })
    const table = run('status', review.id, '--verbose')
    expect(table.stdout.startsWith(`run ${review.id}  `), table.stdout).toBe(true)
    expect(run('status', review.id).stdout).not.toContain('Estimate at run start')
    expect(run('status', review.id, '--verbose', '--line', '--json').status).toBe(2)
    expect(table.stdout).toMatch(/Estimate at run start \(whole-review model: no per-stage history\): input ~[\d.]+k estimated, 620 used \(0\.00\d+× the estimate\)/)
    expect(table.stdout).toContain('setup no history, 620 used; plan no history, 0 used')
    const compared = json('compare', review.id, review.id)
    expect(compared.before.estimate).toEqual(usage.estimate)
    expect(run('compare', review.id, review.id).stdout).toContain('Estimate at run start (whole-review model')
    expect(JSON.parse(run('settings').stdout).rates).toBe(rates)
    expect(invoke(['settings', 'set', '--json'], '{"rates":null}').status).toBe(0)
    expect(JSON.parse(run('settings').stdout)).not.toHaveProperty('rates')
  })

  it.each([false, true])('reuses usage recorded during finish after closeout (retry: %s)', (retry) => {
    const review = seed()
    mockUsage(review, 'claude-test')
    const { db } = openState()
    try {
      db.prepare("INSERT INTO stages (run, stage, state, started_at) VALUES (?, 'finish', 'running', ?)").run(review.key, review.createdAt)
      const closeout = json('status', review.id, '--record', '--verbose').collection
      const retriedAt = new Date(Date.parse(closeout.collectedAt) + 1).toISOString()
      const finishedAt = new Date(Date.parse(closeout.collectedAt) + 2).toISOString()
      if (retry) {
        db.prepare("UPDATE stages SET started_at = ? WHERE run = ? AND stage = 'finish'").run(retriedAt, review.key)
      }
      db.prepare("UPDATE runs SET state = 'finished', finished_at = ? WHERE key = ?").run(finishedAt, review.key)
      db.prepare("UPDATE stages SET state = 'done', ended_at = ? WHERE run = ? AND stage = 'finish'").run(finishedAt, review.key)

      // A rescan would pick up the higher token count in the live log.
      mockUsage(review, 'claude-test', 200)
      const saved = json('compare', review.id, review.id).after.usage
      expect(saved.collectedAt).toBe(closeout.collectedAt)
      expect(saved.summary.total.tokens.input).toBe(100)

      rmSync(logPath())
      expect(json('compare', review.id, review.id).after.usage).toEqual(saved)
      expect(saved.gaps).not.toContain('Saved usage was collected before closeout.')
    } finally { db.close() }
  })

  it.each([true, false])('refreshes draft usage after finish when logs survive (%s)', (logsSurvive) => {
    const review = seed({ config: {
      schema: 1, version: '0.2.0', host: 'claude', diffBytes: 100,
      subagents: DEFAULT_SETTINGS.subagents, stages: DEFAULT_SETTINGS.stages, models: DEFAULT_SETTINGS.models,
    } })
    mockUsage(review, 'claude-test')
    const { db } = openState()
    try {
      db.prepare("INSERT INTO stages (run, stage, state) VALUES (?, 'report', 'done')").run(review.key)
      const draft = json('compare', review.id, review.id).after.usage
      expect(draft.summary.total.calls).toBe(1)
      expect(usageOf(db, review.key)).toBeUndefined()

      const finishedAt = new Date(Date.parse(draft.collectedAt) + 1).toISOString()
      db.prepare("UPDATE runs SET state = 'finished', finished_at = ? WHERE key = ?").run(finishedAt, review.key)
      db.prepare("INSERT INTO stages (run, stage, state, started_at, ended_at) VALUES (?, 'finish', 'done', ?, ?)").run(review.key, finishedAt, finishedAt)
      if (logsSurvive) {
        const finish = {
          type: 'assistant', cwd: repo, timestamp: finishedAt,
          message: {
            id: '3', model: 'claude-test', usage: { input_tokens: 25 },
            content: [{ type: 'tool_use', input: { command: `reviewkit stage begin ${review.id} finish` } }],
          },
        }
        writeFileSync(logPath(), readFileSync(logPath(), 'utf8') + '\n' + JSON.stringify(finish))
      } else rmSync(logPath())

      const final = json('compare', review.id, review.id).after.usage
      expect(final.summary.total.calls).toBe(logsSurvive ? 2 : 1)
      if (logsSurvive) {
        expect(final.summary.rows).toContainEqual(expect.objectContaining({ stage: 'finish' }))
        expect(usageOf(db, review.key)?.inputTokens).toBe(645)
      } else {
        expect(final.collectedAt).toBe(draft.collectedAt)
        expect(final.gaps).toContain('Saved usage was collected before closeout.')
        expect(usageOf(db, review.key)).toBeUndefined()
      }
    } finally { db.close() }
  })
})
