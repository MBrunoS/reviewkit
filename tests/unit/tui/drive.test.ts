// What R and the New review popup drive with (#161): which runs `run drive` has something to do
// for, as the TUI reads it (RunSummary.drive), and `run drive` detached from the TUI. The
// detached process is a stand-in script in place of the CLI bundle (selfArgs' `bundle`), so
// no agent starts: it says what it was given, refuses, or keeps running.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../../../scripts/review/db'
import { planCrowded } from '../../../scripts/tui/plan-load'
import { budgetAsk, driveRefusal, handoffRefusalOf, raisedBudget } from '../../../scripts/tui/run-commands'
import { BUDGET_WAIT } from '../../../scripts/review/run-lifecycle'
import { budgetArgs, driveArgs, driveDetached, openSource, type RunSummary } from '../../../scripts/tui/source'
import { makeRepo, seedActive, step } from './seed'

let dir: string
let root: string
let dbFile: string
const saved = { db: process.env.REVIEWKIT_STATE_DB, session: process.env.REVIEWKIT_SESSION }
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-drive-'))
  root = makeRepo(join(dir, 'repo'))
  dbFile = join(dir, 'state.db')
  process.env.REVIEWKIT_STATE_DB = dbFile
})
afterEach(() => {
  for (const [name, value] of [['REVIEWKIT_STATE_DB', saved.db], ['REVIEWKIT_SESSION', saved.session]] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  rmSync(dir, { recursive: true, force: true })
})

const sql = (statement: string, ...values: (string | number)[]) => {
  const db = openDb(dbFile)
  try { db.prepare(statement).run(...values) } finally { db.close() }
}
const listed = (id: string): RunSummary => {
  const source = openSource(root)
  try {
    // Every run of every target: history lists an interrupted one, which active() and recent() leave out.
    return source.targets().flatMap((target) => target.runs).find((run) => run.id === id)!
  } finally {
    source.close()
  }
}

describe('which runs R can run (#161)', () => {
  it('runs one nothing runs yet, runs an interrupted one again, and confirms one waiting for its estimate', () => {
    const run = seedActive(dbFile, root)
    expect(listed(run.id).drive).toBe('start')
    sql("UPDATE runs SET waiting_for = 'confirmation', waiting_reason = 'Ultra: confirm the estimate' WHERE key = ?", run.key)
    expect(listed(run.id).drive).toBe('confirm')
    sql("UPDATE runs SET state = 'interrupted', waiting_for = NULL WHERE key = ?", run.key)
    expect(listed(run.id).drive).toBe('resume')
  })

  it('leaves alone a run partway through in an agent session, one a launcher holds, a headless draft and QA at Deep', () => {
    const partway = seedActive(dbFile, root, { head: 'h1' })
    step(dbFile, partway, 'begin', 'plan')
    expect(listed(partway.id).drive).toBeUndefined()
    expect(driveRefusal(listed(partway.id))).toMatch(/is being reviewed in an agent session.*run drive .* --take-over/)

    const held = seedActive(dbFile, root, { head: 'h2' })
    sql('UPDATE runs SET headless_lease_until = ? WHERE key = ?', Date.now() + 60_000, held.key)
    expect(listed(held.id).drive).toBeUndefined()
    expect(driveRefusal(listed(held.id))).toMatch(/a launcher already runs run/)
    // A launcher whose lease ran out stopped: the run reads as interrupted, and R runs it again.
    sql('UPDATE runs SET headless_lease_until = ? WHERE key = ?', Date.now() - 1, held.key)
    expect(listed(held.id)).toMatchObject({ state: 'interrupted', drive: 'resume' })

    const headless = seedActive(dbFile, root, { head: 'h3', mode: 'headless' })
    expect(listed(headless.id).drive).toBeUndefined()
    expect(driveRefusal(listed(headless.id))).toMatch(/headless draft from an older ReviewKit: cancel it with `reviewkit run cancel /)

    // QA runs execute, which runs at Standard in v1 (#185): a Standard QA run is driven, a Deep one is not.
    const qa = seedActive(dbFile, root, { head: 'h4', testing: true })
    expect(listed(qa.id).drive).toBe('start')
    const deepQa = seedActive(dbFile, root, { head: 'h5', testing: true, level: 'deep' })
    expect(listed(deepQa.id).drive).toBeUndefined()
    expect(driveRefusal(listed(deepQa.id))).toMatch(/QA run at Deep: it needs execute, which runs at Standard in v1/)
  })
})

describe('a run stopped at its budget checkpoint (#161, e)', () => {
  /** As `run drive` leaves one: driven, its lease dropped, waiting for the budget, and the checkpoint recorded. */
  const parked = (used: number) => {
    const run = seedActive(dbFile, root, { tokens: 200_000 })
    step(dbFile, run, 'begin', 'explain')
    step(dbFile, run, 'done', 'explain')
    sql("UPDATE runs SET config_json = json_set(config_json, '$.driver', 'claude'), waiting_for = 'budget', waiting_reason = ?, waiting_since = ? WHERE key = ?", BUDGET_WAIT, new Date().toISOString(), run.key)
    sql('INSERT INTO run_budgets (run, tokens, decision, used, updated_at) VALUES (?, 200000, NULL, ?, ?)', run.key, used, new Date().toISOString())
    return run
  }

  it('is answered by R, with what it spent and what is left, and runs on once answered in a terminal', () => {
    const run = parked(210_000)
    const summary = listed(run.id)
    expect(summary).toMatchObject({ drive: 'budget', waitingFor: 'budget', budget: { tokens: 200_000, used: 210_000, left: ['execute', 'nearby'] } })
    expect(budgetAsk(summary.budget)).toBe('Budget spent: ~210k of 200k. c raise to 410k · f skip optional work')
    // Answered with `reviewkit budget` in a terminal: nothing waits, and R runs it on rather than calling it someone's session.
    sql("UPDATE runs SET waiting_for = NULL, waiting_reason = NULL, waiting_since = NULL WHERE key = ?", run.key)
    expect(listed(run.id)).toMatchObject({ drive: 'resume' })
    expect(listed(run.id).budget).toBeUndefined()
  })

  it('raises the budget by another budget\'s worth past what was used, and answers with reviewkit budget', () => {
    expect(raisedBudget({ tokens: 200_000, used: 210_000 })).toBe(410_000)
    expect(raisedBudget({ tokens: 200_000, used: null })).toBe(400_000)
    expect(raisedBudget({ tokens: 150_000, used: 150_400 })).toBe(301_000)
    expect(budgetArgs('7-1', { continue: 410_000 })).toEqual(['budget', '7-1', '--continue', '410000'])
    expect(budgetArgs('7-1', 'finish')).toEqual(['budget', '7-1', '--finish'])
    // The answer goes to reviewkit budget, never to run drive.
    expect(driveArgs('7-1', { budget: 'finish' } as never)).toEqual(['run', 'drive', '7-1'])
  })
})

describe('the plan path\'s limit (#161)', () => {
  it('counts the runs a launcher holds now on each host, in every repository, and the limit planReviews sets', () => {
    const other = makeRepo(join(dir, 'other'))
    const here = seedActive(dbFile, root, { head: 'h1' })
    const there = seedActive(dbFile, other, { head: 'h2' })
    const own = seedActive(dbFile, root, { head: 'h3' })
    const expired = seedActive(dbFile, root, { head: 'h4' })
    for (const run of [here, there]) sql('UPDATE runs SET headless_lease_until = ? WHERE key = ?', Date.now() + 60_000, run.key)
    sql('UPDATE runs SET headless_lease_until = ? WHERE key = ?', Date.now() - 1, expired.key)
    // Settings from a folder of the test's own, never the developer's.
    const config = join(dir, 'config')
    mkdirSync(config)
    const savedConfig = process.env.REVIEWKIT_CONFIG_DIR
    process.env.REVIEWKIT_CONFIG_DIR = config
    const source = openSource(root)
    try {
      const load = source.planLoad!('claude')
      // A run in a person's own agent session (no lease) isn't counted, nor one whose launcher stopped.
      expect(load).toEqual({ limit: 3, running: [{ id: here.id, where: 'repo' }, { id: there.id, where: 'other' }] })
      expect(load.running.map((run) => run.id)).not.toContain(own.id)
      expect(source.planLoad!('codex').running).toEqual([])
      writeFileSync(join(config, 'settings.json'), '{"planReviews":2}')
      expect(source.planLoad!('claude').limit).toBe(2)
    } finally {
      source.close()
      if (savedConfig === undefined) delete process.env.REVIEWKIT_CONFIG_DIR
      else process.env.REVIEWKIT_CONFIG_DIR = savedConfig
    }
  })

  it('asks at the limit only on a plan, or a bill it can\'t tell, and names what runs', () => {
    const running = [{ id: '7-1', where: 'api' }, { id: '8-2', where: 'web' }, { id: '9-1', where: 'api' }, { id: '3-4', where: 'cli' }]
    expect(planCrowded({ limit: 3, running: running.slice(0, 2) }, 'claude', 'plan')).toBeUndefined()
    const crowded = planCrowded({ limit: 3, running }, 'claude', 'plan')!
    expect(crowded.text).toBe('4 reviews already run on Claude Code (7-1 in api, 8-2 in web, 9-1 in api, and 1 more), and your limit on your plan is 3 (planReviews): another one draws on the same usage limits')
    expect(crowded.short).toBe('4 reviews already run on Claude Code, your limit on a plan is 3')
    expect(planCrowded({ limit: 1, running: running.slice(0, 1) }, 'codex')?.short).toBe('1 review already runs on Codex, your limit on a plan is 1')
    for (const kind of ['api-key', 'cloud'] as const) expect(planCrowded({ limit: 1, running }, 'claude', kind)).toBeUndefined()
    expect(planCrowded(undefined, 'claude', 'plan')).toBeUndefined()
    expect(planCrowded({ limit: 1, running }, undefined, 'plan')).toBeUndefined()
  })
})

describe('run drive, detached from the TUI (#161)', () => {
  /** A stand-in for the CLI bundle: `body` runs with the arguments the TUI gives `reviewkit`. */
  const bundle = (body: string) => {
    const file = join(dir, `bundle-${Math.random().toString(36).slice(2)}.mjs`)
    writeFileSync(file, body)
    return file
  }

  it('gives run drive the run, the host and the confirmation, outside any agent session, and says when it is done', async () => {
    process.env.REVIEWKIT_SESSION = 'an-agent-session'
    const log = join(dir, 'drive.log')
    const said = bundle(`console.log(JSON.stringify({ args: process.argv.slice(2), origin: process.env.REVIEWKIT_ORIGIN, session: process.env.REVIEWKIT_SESSION ?? null, cwd: process.cwd() }))`)
    await expect(driveDetached(root, '7-1', log, { host: 'codex', confirm: true, bundle: said })).resolves.toBe('done')
    const printed = JSON.parse(readFileSync(log, 'utf8'))
    expect(printed).toMatchObject({ args: ['run', 'drive', '7-1', '--host', 'codex', '--confirm'], origin: 'tui', session: null })
    expect(driveArgs('7-1')).toEqual(['run', 'drive', '7-1'])
  })

  it('rejects with run drive\'s refusal when it stops at once, from what this launch wrote', async () => {
    const log = join(dir, 'drive.log')
    writeFileSync(log, 'reviewkit run drive refused: an earlier launch\n')
    const refuses = bundle(`console.error('reviewkit run drive refused: run 7-1 is finished: there is nothing to drive'); process.exit(1)`)
    await expect(driveDetached(root, '7-1', log, { bundle: refuses })).rejects.toThrow(/^run 7-1 is finished: there is nothing to drive$/)
    const interrupted = bundle(`console.error('reviewkit run drive: run 7-1 ended without completing the report\\nRun \`reviewkit run drive 7-1\` to pick it up again.'); process.exit(1)`)
    await expect(driveDetached(root, '7-1', log, { bundle: interrupted })).rejects.toThrow(/^run 7-1 ended without completing the report$/)
  })

  it('leaves a run drive that keeps going to run, and it outlives the wait', async () => {
    const log = join(dir, 'drive.log')
    const marker = join(dir, 'still-ran')
    const slow = bundle(`import { writeFileSync } from 'node:fs'\nsetTimeout(() => writeFileSync(${JSON.stringify(marker)}, String(process.pid)), 400)`)
    await expect(driveDetached(root, '7-1', log, { bundle: slow, settleMs: 100 })).resolves.toBe('running')
    expect(existsSync(marker)).toBe(false)
    for (let i = 0; i < 50 && !existsSync(marker); i++) await new Promise((resolve) => setTimeout(resolve, 50))
    expect(existsSync(marker)).toBe(true)
  })

  it('runs run handoff the same way, and says its refusal in its own words', async () => {
    const log = join(dir, 'handoff.log')
    const said = bundle(`console.log(JSON.stringify({ args: process.argv.slice(2) }))`)
    await expect(driveDetached(root, '7-1', log, { handoff: true, host: 'codex', bundle: said })).resolves.toBe('done')
    expect(JSON.parse(readFileSync(log, 'utf8')).args).toEqual(['run', 'handoff', '7-1', '--host', 'codex'])
    expect(driveArgs('7-1', { handoff: true })).toEqual(['run', 'handoff', '7-1'])
    const refuses = bundle(`console.error('reviewkit run handoff refused: the app was not prepared: CI'); process.exit(1)`)
    await expect(driveDetached(root, '7-1', log, { handoff: true, bundle: refuses })).rejects.toThrow(/^the app was not prepared: CI$/)
    const missing = bundle('process.exit(3)')
    await expect(driveDetached(root, '7-1', join(dir, 'other.log'), { handoff: true, bundle: missing })).rejects.toThrow(/^reviewkit run handoff exited with status 3$/)
  })

  it('says so when it can\'t write the log', async () => {
    await expect(driveDetached(root, '7-1', join(dir, 'missing', 'drive.log'), { bundle: bundle('') })).rejects.toThrow(/can't write/)
  })
})

describe('which runs H can prepare (the app for a delivered review)', () => {
  it('takes a finished review and a delivered one still open, and not one still being prepared or without its report', () => {
    expect(handoffRefusalOf({ id: '7-1', state: 'finished' })).toBeUndefined()
    expect(handoffRefusalOf({ id: '7-1', state: 'active', deliveredAt: '2026-11-20T10:00:00.000Z' })).toBeUndefined()
    // An app that is up is stopped by the same key.
    expect(handoffRefusalOf({ id: '7-1', state: 'finished', handoff: 'ready' })).toBeUndefined()
    expect(handoffRefusalOf({ id: '7-1', state: 'finished', handoff: 'preparing' })).toBe('the app for run 7-1 is being prepared')
    expect(handoffRefusalOf({ id: '7-1', state: 'active' })).toMatch(/has no delivered report yet/)
    expect(handoffRefusalOf({ id: '7-1', state: 'abandoned' })).toMatch(/has no delivered report yet/)
  })

  it('reads what a preparation left: its state, and the section it wrote', () => {
    const run = seedActive(dbFile, root)
    sql("UPDATE runs SET state = 'finished' WHERE key = ?", run.key)
    const ws = join(run.root, run.workspace)
    mkdirSync(ws, { recursive: true })
    expect(listed(run.id).handoff).toBeUndefined()
    writeFileSync(join(ws, 'handoff.json'), JSON.stringify({ state: 'ready', pid: process.pid, startedAt: new Date().toISOString() }))
    writeFileSync(join(ws, 'checklist.md'), '# Manual testing\n\n## Prepared environment\nApp: http://localhost:4100\n')
    expect(listed(run.id).handoff).toBe('ready')
    const source = openSource(root)
    try {
      expect(source.open(run.id).environment).toBe('## Prepared environment\nApp: http://localhost:4100')
    } finally { source.close() }
    // A preparation whose launcher died is neither going nor up.
    writeFileSync(join(ws, 'handoff.json'), JSON.stringify({ state: 'preparing', pid: 2 ** 22 + 12345, startedAt: new Date().toISOString() }))
    expect(listed(run.id).handoff).toBeUndefined()
  })
})
