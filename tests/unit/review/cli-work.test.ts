import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { helpText } from '../../../scripts/review/cli'
import { getRun } from '../../../scripts/review/run-records'
import { interruptStages } from '../../../scripts/review/run-lifecycle'
import { useCliRepo, clone, bundle, repo, tmp, env, invoke, run, finding, openState, seed, write, step, taskCommit, intent } from './cli-harness'

useCliRepo()

describe('work and submit, through the bundle', () => {
  const owner = '37bfc437-c05d-4f2c-9441-91b897c25f24'
  const successor = '63ff0c60-e451-4b52-8346-ee966cec81ba'
  const meta = (r: { id: string; head: string; base: string }, diffBytes = 100_000) =>
    write(r.id, 'meta.json', JSON.stringify({ run: r.id, head: r.head, base: r.base, diffBytes }))
  const json = (result: ReturnType<typeof run>) => {
    expect(result.status, result.stderr).toBe(0)
    return JSON.parse(result.stdout)
  }
  const work = (id: string, ...args: string[]) => run('work', id, '--host', 'claude', ...args)
  const submit = (id: string, stage: string, attempt: string, ...args: string[]) => run('submit', id, stage, '--attempt', attempt, ...args)
  const stageOf = (id: string, stage: string) =>
    JSON.parse(run('status', id, '--json').stdout).runs[0].stages.find((s: { stage: string }) => s.stage === stage)




  it("skips a Standard run's execute when the audit lists no untested high-risk case, and runs it otherwise", () => {
    const go = (level: string, audit: string) => {
      const r = seed({ level })
      meta(r)
      for (const stage of ['plan', 'explain', 'audit']) {
        step('stage', 'begin', r.id, stage)
        write(r.id, `${stage}.md`, { plan: 'x', explain: '## What the diff does\nSaves a task.\n', audit }[stage])
        step('stage', 'done', r.id, stage)
      }
      const claim = json(run('work', r.id, '--host', 'claude'))
      const result = { claim, execute: stageOf(r.id, 'execute') }
      step('run', 'cancel', r.id)
      return result
    }
    const none = go('standard', '## Untested high-risk cases\nnone\n')
    expect(none.execute).toMatchObject({ state: 'skipped', reason: 'Standard: the audit left no untested high-risk case' })
    expect(none.claim.began).not.toBe('execute')
    // A listed case, a missing section, or Deep: execute runs.
    expect(go('standard', '## Untested high-risk cases\n- Retry after a timeout saves twice\n').claim.began).toBe('execute')
    expect(go('standard', 'Audit with no such section.').claim.began).toBe('execute')
    // A bare heading is an unfinished audit, not an explicit none.
    expect(go('standard', '## Untested high-risk cases\n\n## Findings\n').claim.began).toBe('execute')
    expect(go('deep', '## Untested high-risk cases\nnone\n').claim.began).toBe('execute')
  })

  it('skips nearby when the CLI found no lead for it, claims it when there is one, and keeps it claimable by name', () => {
    const go = (explainLeads: string, name?: string, { plan = '## Noticed nearby (not this PR)\nnone\n', execute = '## Probes\nRetry saved once.\n', executeSkipped = false } = {}) => {
      const r = seed({ level: 'deep', skip: { handoff: 'test' } })
      meta(r)
      const outputs: Record<string, string> = {
        plan,
        explain: `## What the diff does\nSaves a task.\n## Nearby leads\n${explainLeads}\n`,
        audit: '## Untested high-risk cases\nnone\n',
        execute,
      }
      for (const stage of ['plan', 'explain', 'audit', 'execute']) {
        step('stage', 'begin', r.id, stage)
        write(r.id, `${stage}.md`, outputs[stage])
        if (stage === 'execute' && executeSkipped) step('stage', 'fail', r.id, stage, '--reason', 'the app would not start')
        step('stage', executeSkipped && stage === 'execute' ? 'skip' : 'done', r.id, stage, ...(executeSkipped && stage === 'execute' ? ['--reason', 'test'] : []))
      }
      const claim = json(run('work', r.id, '--host', 'claude', ...(name ? ['--stage', name] : [])))
      const result = { claim, nearby: stageOf(r.id, 'nearby') }
      step('run', 'cancel', r.id)
      return result
    }
    const none = go('none')
    expect(none.nearby).toMatchObject({ state: 'skipped', reason: 'no nearby leads' })
    expect(none.claim.began).toBe('report')
    expect(go('- src/caller.ts:42: retry can duplicate a save').claim.began).toBe('nearby')
    // A plan with no "Noticed nearby" section is a lead, never none.
    expect(go('none', undefined, { plan: '## Cases\n- P1 retry\n' }).claim.began).toBe('nearby')
    // An execute that wrote leads and then failed and was skipped: its leads still count.
    expect(go('none', undefined, { execute: '## Nearby leads\n- src/queue.ts:9: drops a retry\n', executeSkipped: true }).claim.began).toBe('nearby')
    // Asked for by name, it runs, with the spec's one-line instruction.
    const named = go('none', 'nearby')
    expect(named.claim.began).toBe('nearby')
    expect(named.claim.spec.instructions.join(' ')).toContain('found no nearby leads')
  })

  it('claims subagent stages first, returns the spec with the ledger, and completes only the current attempt', () => {
    const r = seed({ level: 'deep' })
    meta(r)
    const explain = json(work(r.id))
    expect(explain).toMatchObject({ run: r.id, status: 'claimed', began: 'explain', ready: ['plan'], running: ['explain'] })
    expect(explain.spec.execution.mode).toBe('subagent')
    expect(explain.spec.evidence.current).toEqual({ items: [], withheld: 0 })
    expect(explain.spec.instructions.join(' ')).toContain('use it instead of running evidence.list')
    expect(explain.submit).toBe(`${JSON.stringify(join(clone, 'bin', 'reviewkit'))} submit ${r.id} explain --attempt ${explain.attempt} --host claude`)
    // `began` precedes the spec, where `reviewkit usage` reads it.
    expect(work(r.id).stdout.indexOf('"began"')).toBeLessThan(200)
    expect(stageOf(r.id, 'plan')).toMatchObject({ state: 'running' })
    const plan = JSON.parse(run('status', r.id, '--json').stdout)
    expect(plan.runs[0].activity).toBe('analyzing')

    // Nothing else is ready: work says what it waits for and begins nothing. The audit is still to
    // come, so it says to start the revert check, until a check holds the workspace's lock.
    const ws = join(repo, '.review', 'pr-7', 'runs', r.id.split('-')[1])
    const revertCommand = `${JSON.stringify(join(clone, 'bin', 'reviewkit'))} revert-check ${r.id} > ${JSON.stringify(join(ws, 'revert-check.log'))} 2>&1`
    expect(json(work(r.id))).toEqual({ run: r.id, status: 'running', ready: [], running: ['plan', 'explain'], message: 'wait for plan, explain', revertCheck: { command: revertCommand } })
    mkdirSync(join(ws, 'revert-check.lock'))
    writeFileSync(join(ws, 'revert-check.lock', '1'), JSON.stringify({ pid: process.pid }))
    expect(json(work(r.id))).toEqual({ run: r.id, status: 'running', ready: [], running: ['plan', 'explain'], message: 'wait for plan, explain' })
    writeFileSync(join(ws, 'revert-check.lock', '1.released'), '')
    write(r.id, 'revert-check.json', JSON.stringify({ base: r.base, head: r.head, applicable: false, reason: 'the PR changes no source files' }))
    expect(json(work(r.id))).not.toHaveProperty('revertCheck')
    rmSync(join(ws, 'revert-check.json'))
    expect(work(r.id, '--stage', 'audit').stderr).toContain('audit needs plan done or skipped first')

    // A failed check leaves the attempt open with a compact diagnostic.
    const { db, repoId } = openState()
    const attempt = (stage: string) => (db.prepare('SELECT attempt FROM stages WHERE run = ? AND stage = ?').get(getRun(db, repoId, r.id)!.key, stage) as { attempt: string }).attempt
    const planAttempt = attempt('plan')
    db.close()
    const missing = submit(r.id, 'plan', planAttempt, '--no-claim')
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain('plan has no plan.md')
    expect(missing.stderr).toContain(`plan is still running as attempt ${planAttempt}: fix it and submit again`)
    expect(stageOf(r.id, 'plan').state).toBe('running')
    write(r.id, 'plan.md')
    expect(submit(r.id, 'plan', 'not-the-attempt', '--no-claim').stderr).toContain(`attempt not-the-attempt is no longer plan's current attempt (${planAttempt})`)
    expect(json(submit(r.id, 'plan', planAttempt, '--no-claim'))).toEqual({ run: r.id, submitted: 'plan', status: 'available', ready: ['audit'], running: ['explain'], revertCheck: { command: revertCommand } })
    // A retry of a completed submission returns the same outcome and changes nothing.
    expect(json(submit(r.id, 'plan', planAttempt, '--no-claim'))).toMatchObject({ submitted: 'plan', repeated: true })

    // A failed and reclaimed stage refuses its earlier attempt.
    step('stage', 'fail', r.id, 'explain', '--attempt', explain.attempt, '--reason', 'worker crashed')
    const again = json(work(r.id, '--stage', 'explain'))
    expect(again.attempt).not.toBe(explain.attempt)
    write(r.id, 'explain.md', '## What the diff does\nSaves a task.\n')
    const stale = submit(r.id, 'explain', explain.attempt, '--host', 'claude')
    expect(stale.stderr).toContain(`attempt ${explain.attempt} is no longer explain's current attempt (${again.attempt}): another claim took the stage over`)
    expect(stale.stderr).not.toContain('fix it and submit again')
    expect(run('stage', 'fail', r.id, 'explain', '--attempt', explain.attempt).status).toBe(1)

    // Submitting claims the next stage in the same call.
    const audit = json(submit(r.id, 'explain', again.attempt, '--host', 'claude', '--model', 'claude-opus-4-7'))
    expect(audit).toMatchObject({ run: r.id, submitted: 'explain', status: 'claimed', began: 'audit', running: ['audit'] })
    expect(stageOf(r.id, 'explain')).toMatchObject({ state: 'done', model: 'claude-opus-4-7' })
    expect(submit(r.id, 'audit', audit.attempt).stderr).toContain('--host is required')
    expect(submit(r.id, 'audit', audit.attempt, '--no-claim', '--host', 'claude').stderr).toContain('takes no --host')
    expect(run('submit', r.id, 'audit').stderr).toContain('--attempt is required')
  })

  it('records --inline-reason only for a stage its spec routed to a subagent (#86)', () => {
    const deep = seed({ level: 'deep' })
    meta(deep)
    const explain = json(work(deep.id))
    expect(explain).toMatchObject({ began: 'explain' })
    expect(explain.spec.execution.mode).toBe('subagent')
    write(deep.id, 'explain.md', '## What the diff does\nSaves a task.\n')
    expect(submit(deep.id, 'explain', explain.attempt, '--no-claim', '--inline-reason', '').stderr).toContain('--inline-reason needs the reason')
    expect(json(submit(deep.id, 'explain', explain.attempt, '--no-claim', '--inline-reason', 'no agent tool'))).toMatchObject({ submitted: 'explain' })
    expect(stageOf(deep.id, 'explain')).toMatchObject({ state: 'done', inlineReason: 'no agent tool' })
    expect(run('status', deep.id).stdout).toContain('explain done (ran inline: no agent tool)')
    step('run', 'cancel', deep.id)

    // Standard's explain is inline by its spec, and is claimed before plan: nothing to explain.
    const standard = seed({ level: 'standard' })
    meta(standard)
    const inline = json(work(standard.id))
    expect(inline).toMatchObject({ began: 'explain' })
    expect(inline.spec.execution).toMatchObject({ mode: 'inline' })
    expect(inline.spec.paraphrase).toEqual({ blind: true })
    write(standard.id, 'explain.md', '## What the diff does\nSaves a task.\n')
    const refused = submit(standard.id, 'explain', inline.attempt, '--no-claim', '--inline-reason', 'no agent tool')
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain("explain's spec says inline")
    expect(stageOf(standard.id, 'explain').state).toBe('running')
    expect(submit(standard.id, 'plan', 'x', '--no-claim', '--inline-reason', 'why').stderr).toContain('--inline-reason is only for explain and nearby')
  })

  it('fences out other sessions from a run one owns, and a cancelled run claims nothing', () => {
    const r = seed({ coordinatorSession: owner })
    meta(r, 10)
    const as = <T,>(session: string, fn: () => T): T => {
      env.REVIEWKIT_SESSION = session
      try { return fn() } finally { delete env.REVIEWKIT_SESSION }
    }
    const plan = json(as(owner, () => work(r.id, '--stage', 'plan')))
    expect(plan).toMatchObject({ status: 'claimed', began: 'plan' })
    expect(json(as(successor, () => work(r.id)))).toMatchObject({ status: 'blocked', message: 'another coordinator owns this run' })
    write(r.id, 'plan.md')
    expect(as(successor, () => submit(r.id, 'plan', plan.attempt, '--no-claim')).stderr).toContain('another coordinator owns this run')
    expect(json(as(owner, () => submit(r.id, 'plan', plan.attempt, '--host', 'codex')))).toMatchObject({ submitted: 'plan', status: 'claimed' })

    // Cancelled: nothing more can be claimed, and the disposition says why.
    step('run', 'cancel', r.id)
    expect(json(as(owner, () => work(r.id)))).toMatchObject({ status: 'abandoned', disposition: 'cancelled' })
  })

  it('takes a trivial review to the end, finishing it on delivery with what it left undone (#158)', () => {
    const head = taskCommit(12)
    const r = seed({ base: head, head })
    meta(r, 10)
    intent(r.id)
    const plan = json(work(r.id, '--stage', 'plan'))
    write(r.id, 'plan.md', 'Trivial: a typo; nothing to plan')
    step('stage', 'skip', r.id, 'explain', 'audit', 'execute', 'nearby', 'handoff', '--reason', 'trivial')
    const report = json(submit(r.id, 'plan', plan.attempt, '--host', 'claude'))
    expect(report).toMatchObject({ submitted: 'plan', status: 'claimed', began: 'report' })
    expect(report.spec.verification).toBeDefined()
    // A pending hand-off line no longer holds the run for a session: it finishes, saying the hand-off wasn't done.
    write(r.id, 'report-prose.json', '{"trivial":"Trivial: a typo. Nothing to review.","header":"**Hand-off:** pending, 1 check for the reviewer"}')
    step('report', r.id)
    const finished = json(submit(r.id, 'report', report.attempt, '--host', 'claude'))
    expect(finished).toMatchObject({ submitted: 'report', status: 'finished', finishedOnDelivery: true, message: expect.stringContaining('(left undone: hand-off pending)') })
    expect(JSON.parse(run('status', r.id, '--json').stdout).runs[0].state).toBe('finished')
    expect(stageOf(r.id, 'finish')).toMatchObject({ state: 'done', reason: 'finished on delivery; left undone: hand-off pending' })
    expect(run('closeout', r.id).stdout).not.toContain('give your agent')
  })

  it('never hands out finish: work holds it, and refuses a claim of it by name (#158)', () => {
    const head = taskCommit(12)
    const r = seed({ base: head, head })
    meta(r, 10)
    intent(r.id)
    const plan = json(work(r.id, '--stage', 'plan'))
    write(r.id, 'plan.md', 'Trivial: a typo; nothing to plan')
    step('stage', 'skip', r.id, 'explain', 'audit', 'execute', 'nearby', '--reason', 'trivial')
    const report = json(submit(r.id, 'plan', plan.attempt, '--host', 'claude'))
    write(r.id, 'report-prose.json', '{"trivial":"Trivial: a typo. Nothing to review."}')
    step('report', r.id)
    // Submitted with the hand-off still to run: not delivered yet. Skipped by hand, settling nothing.
    json(submit(r.id, 'report', report.attempt, '--no-claim'))
    step('stage', 'skip', r.id, 'handoff', '--reason', 'trivial')
    expect(json(work(r.id))).toMatchObject({ status: 'held', ready: ['finish'], held: [{ stage: 'finish', reason: expect.stringContaining('finish is not a session') }] })
    expect(run('work', r.id, '--stage', 'finish', '--host', 'claude').stderr).toContain("finish is not a session's stage")
    expect(stageOf(r.id, 'finish').state).toBe('pending')
    expect(run('run', 'finish', r.id).stdout).toContain(`run ${r.id}: finished.`)
  })

  it('finishes a delivered run with an issue draft at once, and closeout says it waits for you (#158)', () => {
    const head = taskCommit(13)
    const r = seed({ base: head, head })
    meta(r, 10)
    intent(r.id)
    const plan = json(work(r.id, '--stage', 'plan'))
    write(r.id, 'plan.md', 'Trivial: a typo; nothing to plan')
    step('stage', 'skip', r.id, 'explain', 'audit', 'execute', 'nearby', 'handoff', '--reason', 'trivial')
    const report = json(submit(r.id, 'plan', plan.attempt, '--host', 'claude'))
    write(r.id, 'report-prose.json', '{"trivial":"Trivial: a typo. Nothing to review."}')
    mkdirSync(join(repo, r.workspace, 'issues'))
    write(r.id, 'issues/typo.md', 'Fix the typo\n\nA typo.\n')
    step('report', r.id)
    // The draft is the person's to file later: it doesn't keep the run open.
    expect(json(submit(r.id, 'report', report.attempt, '--host', 'claude'))).toMatchObject({ submitted: 'report', status: 'finished', finishedOnDelivery: true })
    const closeout = run('closeout', r.id).stdout
    expect(closeout).toContain(`Waiting for you: 1 issue draft. \`reviewkit issue ${r.id}\` does it; the run doesn't wait for them.`)
    expect(closeout.trimEnd().split('\n').at(-1)).toBe(`Discuss it in Claude or Codex: \`reviewkit guide run ${r.id}\` prints a prompt to paste.`)
    // A draft you don't want filed is declined: nothing is sent, and it's no longer a task.
    write(r.id, 'issues/other.md', 'Another typo\n\nA second one.\n')
    expect(run('closeout', r.id).stdout).toContain('Waiting for you: 2 issue drafts.')
    expect(run('issue', r.id, 'other.md', '--decline').stdout).toContain(`run ${r.id}: declined issues/other.md`)
    expect(run('issue', r.id).stdout).toMatch(/other\.md .*declined/)
    expect(run('closeout', r.id).stdout).toContain('Waiting for you: 1 issue draft.')
    const bare = run('issue', r.id, '--decline')
    expect(bare.status).toBe(2)
    expect(bare.stderr).toContain('--decline needs a draft')
    write(r.id, 'issues/typo.md', 'Fix the typo\n\nA typo.\nFiled: https://github.com/example/tasks/issues/1\n')
    expect(run('closeout', r.id).stdout).not.toContain('Waiting for you')
  })

  it('lets only one of two simultaneous claims begin a stage', async () => {
    const r = seed()
    meta(r, 10)
    const execute = promisify(execFile)
    const claimPlan = () => execute(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, 'work', r.id, '--host', 'codex', '--stage', 'plan'], { cwd: repo, env })
      .then(({ stdout }) => JSON.parse(stdout).attempt as string, (error: { stderr: string }) => error.stderr)
    const results = await Promise.all([claimPlan(), claimPlan()])
    const refused = results.filter((r) => r.includes('refused'))
    expect(refused).toEqual([expect.stringContaining('plan is already running')])
    const { db, repoId } = openState()
    const row = db.prepare('SELECT attempt FROM stages WHERE run = ? AND stage = ?').get(getRun(db, repoId, r.id)!.key, 'plan')
    db.close()
    expect(row).toEqual({ attempt: results.find((r) => !r.includes('refused')) })
  })

  it('lists work and submit in help and checks their arguments', () => {
    expect(helpText({ all: true })).toMatch(/work <run>.*\n\s+claim a ready stage/)
    expect(helpText({ all: true })).toMatch(/submit <run> <stage>.*\n\s+check a claimed stage's output, complete it, and claim the next/)
    const r = seed()
    expect(run('work', r.id).stderr).toContain('--host is required')
    expect(run('work', r.id, '--host', 'claude', '--stage', 'bogus').stderr).toContain('not a stage: bogus')
    expect(run('submit', r.id, 'bogus', '--attempt', 'a').status).toBe(2)
    expect(run('submit', r.id, 'plan', '--attempt', 'a', '--host', 'claude', '--model', 'unknown').stderr).toContain('--model requires a known model ID')
    expect(run('stage', 'begin', r.id, 'plan', '--attempt', 'a').stderr).toContain('--attempt is only for stage done and stage fail')
  })
})

describe('work and submit: recovery and retries', () => {
  const owner = '37bfc437-c05d-4f2c-9441-91b897c25f24'
  const other = '63ff0c60-e451-4b52-8346-ee966cec81ba'
  const meta = (r: { id: string; head: string; base: string }, diffBytes = 100_000) =>
    write(r.id, 'meta.json', JSON.stringify({ run: r.id, head: r.head, base: r.base, diffBytes }))
  const json = (result: ReturnType<typeof run>) => {
    expect(result.status, result.stderr).toBe(0)
    return JSON.parse(result.stdout)
  }
  const rows = (id: string) => {
    const { db, repoId } = openState()
    try {
      type Row = { stage: string; state: string; attempt: string | null; model: string | null }
      const all = db.prepare('SELECT stage, state, attempt, model FROM stages WHERE run = ?').all(getRun(db, repoId, id)!.key) as unknown as Row[]
      return Object.fromEntries(all.map((row) => [row.stage, row])) as Record<string, Row>
    } finally { db.close() }
  }

  it('answers a repeated submission with the claim the first one made, and begins nothing else', () => {
    const r = seed({ skip: { explain: 'test' } })
    meta(r)
    const plan = json(run('work', r.id, '--host', 'claude'))
    expect(plan.began).toBe('plan')
    write(r.id, 'plan.md')
    const first = json(run('submit', r.id, 'plan', '--attempt', plan.attempt, '--host', 'claude'))
    expect(first).toMatchObject({ submitted: 'plan', status: 'claimed', began: 'audit' })
    // The reply was lost; the coordinator submits again.
    const again = json(run('submit', r.id, 'plan', '--attempt', plan.attempt, '--host', 'claude'))
    expect(again).toMatchObject({ submitted: 'plan', repeated: true, resent: true, status: 'claimed', began: 'audit', attempt: first.attempt })
    expect(again.spec.stage).toBe('audit')
    expect(rows(r.id).audit).toMatchObject({ state: 'running', attempt: first.attempt })
    expect(Object.values(rows(r.id)).filter((row) => row.state === 'running')).toHaveLength(1)
    // Once that claim is submitted, a repeat only reports where the run stands.
    write(r.id, 'audit.md')
    json(run('submit', r.id, 'audit', '--attempt', first.attempt, '--no-claim'))
    expect(json(run('submit', r.id, 'plan', '--attempt', plan.attempt, '--host', 'claude'))).toMatchObject({ repeated: true, status: 'available', ready: ['execute'] })
    expect(rows(r.id).execute).toBeUndefined()
  })

  it('refuses a stage running without a known attempt, and says to cancel the run: nothing adopts it (#158)', () => {
    const r = seed()
    meta(r, 10)
    const begun = run('stage', 'begin', r.id, 'plan')
    const printed = /attempt ([0-9a-f-]{36})/.exec(begun.stdout)![1]
    expect(rows(r.id).plan.attempt).toBe(printed)
    // As migration 19 leaves a stage that was running during the upgrade.
    const { db, repoId } = openState()
    db.prepare("UPDATE stages SET attempt = NULL WHERE run = ? AND stage = 'plan'").run(getRun(db, repoId, r.id)!.key)
    db.close()
    write(r.id, 'plan.md')
    const refused = run('submit', r.id, 'plan', '--attempt', printed, '--no-claim')
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('plan is running without a recorded attempt')
    expect(refused.stderr).toContain(`reviewkit run cancel ${r.id}`)
    expect(run('work', r.id, '--host', 'claude', '--stage', 'plan', '--adopt').stderr).toContain("Unknown option '--adopt'")
  })

  it('tells a stale attempt that it lost the stage before asking for an output', () => {
    const r = seed()
    meta(r, 10)
    const first = json(run('work', r.id, '--host', 'claude', '--stage', 'plan'))
    step('stage', 'fail', r.id, 'plan', '--attempt', first.attempt, '--reason', 'stopped')
    const second = json(run('work', r.id, '--host', 'claude', '--stage', 'plan'))
    const stale = run('submit', r.id, 'plan', '--attempt', first.attempt, '--no-claim')
    expect(stale.stderr).toContain(`attempt ${first.attempt} is no longer plan's current attempt (${second.attempt})`)
    expect(stale.stderr).not.toContain('plan.md')
  })

  it("hands a claimed stage the ledger's full records", () => {
    const head = taskCommit(12)
    const r = seed({ base: head, head })
    meta(r, 10)
    const plan = json(run('work', r.id, '--host', 'claude', '--stage', 'plan'))
    const added = invoke(['evidence', 'add', r.id, '--json'], JSON.stringify({ kind: 'source', stage: 'plan', path: finding.path, startLine: 12, endLine: 12, supports: 'save is unguarded' }))
    expect(added.status, added.stderr).toBe(0)
    expect(invoke(['evidence', 'add', r.id, '--json'], JSON.stringify({ kind: 'unchecked', stage: 'plan', what: 'the migration', reason: 'blocked', required: true })).status).toBe(0)
    write(r.id, 'plan.md')
    const explain = json(run('submit', r.id, 'plan', '--attempt', plan.attempt, '--host', 'claude'))
    expect(explain.began).toBe('explain')
    const listed = JSON.parse(run('evidence', 'list', r.id, '--stage', 'explain', '--json').stdout)
    expect(explain.spec.evidence.current).toEqual({ items: listed.items, withheld: listed.withheld })
    expect(explain.spec.evidence.current.items).toEqual([
      expect.objectContaining({ evidenceId: 'E1', status: 'valid', record: expect.objectContaining({ excerpt: '  return  save(task)' }) }),
      expect.objectContaining({ evidenceId: 'E2', record: expect.objectContaining({ required: true }) }),
    ])
  })

  it('claims another ready stage when one cannot be built, and lists it as unavailable', () => {
    // A copy of the tool whose explain skill is missing.
    const tool = join(tmp, 'tool')
    mkdirSync(join(tool, 'dist'), { recursive: true })
    for (const file of ['reviewkit.mjs', 'reviewkit-core.mjs']) writeFileSync(join(tool, 'dist', file), readFileSync(join(dirname(bundle), file)))
    execFileSync('cp', ['-r', join(clone, 'skills'), tool])
    rmSync(join(tool, 'skills', 'review-explain'), { recursive: true })
    const broken = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(tool, 'dist', 'reviewkit.mjs'), ...args], { encoding: 'utf8', cwd: repo, env })
    const r = seed()
    meta(r)
    const plan = JSON.parse(broken('work', r.id, '--host', 'claude').stdout)
    expect(plan).toMatchObject({ status: 'claimed', began: 'plan', unavailable: [{ stage: 'explain', reason: expect.stringContaining('stage skill is missing') }] })
    const blocked = JSON.parse(broken('work', r.id, '--host', 'claude').stdout)
    expect(blocked).toMatchObject({ status: 'blocked', ready: ['explain'], running: ['plan'], unavailable: [{ stage: 'explain' }] })
    expect(broken('work', r.id, '--host', 'claude', '--stage', 'explain').stderr).toContain('stage skill is missing')
    write(r.id, 'plan.md')
    expect(JSON.parse(broken('submit', r.id, 'plan', '--attempt', plan.attempt, '--host', 'claude').stdout))
      .toMatchObject({ submitted: 'plan', status: 'claimed', began: 'audit', unavailable: [{ stage: 'explain' }] })
  })

  it('gives two simultaneous claims different stages', async () => {
    const r = seed()
    meta(r)
    const execute = promisify(execFile)
    const claimAny = () => execute(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, 'work', r.id, '--host', 'claude'], { cwd: repo, env })
      .then(({ stdout }) => JSON.parse(stdout).began as string)
    expect((await Promise.all([claimAny(), claimAny()])).sort()).toEqual(['explain', 'plan'])
  })
})

describe('work and submit: what a plain claim leaves alone', () => {
  const owner = '37bfc437-c05d-4f2c-9441-91b897c25f24'
  const successor = '63ff0c60-e451-4b52-8346-ee966cec81ba'
  const meta = (r: { id: string; head: string; base: string }, diffBytes = 10) =>
    write(r.id, 'meta.json', JSON.stringify({ run: r.id, head: r.head, base: r.base, diffBytes }))
  const json = (result: ReturnType<typeof run>) => {
    expect(result.status, result.stderr).toBe(0)
    return JSON.parse(result.stdout)
  }
  const stateOf = (id: string, stage: string) =>
    JSON.parse(run('status', id, '--json').stdout).runs[0].stages.find((s: { stage: string }) => s.stage === stage).state

  it('keeps a headless stage session to its own stage: work claims it, submit claims nothing after it (#91)', () => {
    const r = seed({ config: { driver: 'claude' } as never, skip: { nearby: 'off' } })
    meta(r)
    write(r.id, 'intent.md', '# PR #7\n')
    env.REVIEWKIT_HEADLESS_RUN = r.id
    env.REVIEWKIT_HEADLESS_STAGE = 'plan'
    try {
      // Explain would come first in a plain claim; this session runs plan.
      const other = run('work', r.id, '--host', 'claude', '--stage', 'explain')
      expect(other.status).toBe(1)
      expect(other.stderr).toContain('this headless session runs only plan')
      expect(run('stage', 'begin', r.id, 'explain').stderr).toContain('this headless session runs only plan')
      const plan = json(run('work', r.id, '--host', 'claude'))
      expect(plan).toMatchObject({ status: 'claimed', began: 'plan' })
      // A blind stage's claim names its closed test paths, config files included (#91).
      expect(plan.spec.closed.tests).toEqual(expect.arrayContaining([expect.stringContaining('vitest|jest')]))
      write(r.id, 'plan.md', 'Plan\n')
      const submitted = json(run('submit', r.id, 'plan', '--attempt', plan.attempt, '--host', 'claude'))
      expect(submitted).toMatchObject({ submitted: 'plan', status: 'available' })
      expect(submitted).not.toHaveProperty('began')
      expect(stateOf(r.id, 'explain')).toBe('pending')
    } finally {
      delete env.REVIEWKIT_HEADLESS_RUN
      delete env.REVIEWKIT_HEADLESS_STAGE
    }
  })

  it('runs Standard\'s explain and plan in one session: submit for explain claims plan, and nothing after it', () => {
    const r = seed({ config: { driver: 'claude' } as never, skip: { nearby: 'off' } })
    meta(r)
    write(r.id, 'intent.md', '# PR #7\n')
    env.REVIEWKIT_HEADLESS_RUN = r.id
    env.REVIEWKIT_HEADLESS_STAGE = 'explain,plan'
    try {
      const explain = json(run('work', r.id, '--host', 'codex'))
      expect(explain).toMatchObject({ status: 'claimed', began: 'explain' })
      // Explain comes first here, so nothing in the session has read the intent.
      expect(explain.spec.paraphrase).toEqual({ blind: true })
      write(r.id, 'explain.md', '## What the diff does\n\nSaves a task.\n')
      const chained = json(run('submit', r.id, 'explain', '--attempt', explain.attempt, '--host', 'codex'))
      expect(chained).toMatchObject({ submitted: 'explain', status: 'claimed', began: 'plan' })
      expect(run('stage', 'begin', r.id, 'audit').stderr).toContain('this headless session runs only explain and plan')
      write(r.id, 'plan.md', 'Plan\n')
      const submitted = json(run('submit', r.id, 'plan', '--attempt', chained.attempt, '--host', 'codex'))
      expect(submitted).toMatchObject({ submitted: 'plan' })
      expect(submitted).not.toHaveProperty('began')
      expect(stateOf(r.id, 'audit')).toBe('pending')
    } finally {
      delete env.REVIEWKIT_HEADLESS_RUN
      delete env.REVIEWKIT_HEADLESS_STAGE
    }
  })

  it('holds a failed stage until it is claimed by name, instead of retrying it in a loop', () => {
    const r = seed({ skip: { explain: 'test' } })
    meta(r)
    const plan = json(run('work', r.id, '--host', 'claude'))
    step('stage', 'fail', r.id, 'plan', '--attempt', plan.attempt, '--reason', 'gh auth expired')
    for (let i = 0; i < 2; i++) {
      expect(json(run('work', r.id, '--host', 'claude'))).toMatchObject({
        status: 'held', ready: ['plan'], running: [],
        held: [{ stage: 'plan', reason: 'failed: gh auth expired. Claim it by name once the blocker is resolved' }],
      })
    }
    expect(stateOf(r.id, 'plan')).toBe('failed')
    expect(json(run('work', r.id, '--host', 'claude', '--stage', 'plan'))).toMatchObject({ status: 'claimed', began: 'plan' })
  })

  it('reports a failed stage beside running work without claiming it', () => {
    const r = seed()
    meta(r)
    const plan = json(run('work', r.id, '--host', 'claude', '--stage', 'plan'))
    const explain = json(run('work', r.id, '--host', 'claude', '--stage', 'explain'))
    step('stage', 'fail', r.id, 'explain', '--attempt', explain.attempt, '--reason', 'worker crashed')
    write(r.id, 'plan.md')
    expect(json(run('submit', r.id, 'plan', '--attempt', plan.attempt, '--host', 'claude'))).toMatchObject({ status: 'claimed', began: 'audit', held: [{ stage: 'explain' }] })
    expect(stateOf(r.id, 'explain')).toBe('failed')
  })

  it("gives a repeated submission nothing once another coordinator has taken the run over", () => {
    const r = seed({ skip: { explain: 'test' }, coordinatorSession: owner })
    meta(r)
    env.REVIEWKIT_SESSION = owner
    const plan = json(run('work', r.id, '--host', 'claude'))
    write(r.id, 'plan.md')
    const audit = json(run('submit', r.id, 'plan', '--attempt', plan.attempt, '--host', 'claude'))
    expect(audit.began).toBe('audit')
    // A new launch takes the run over, under a new session (as `run drive --take-over` does).
    const { db, repoId } = openState()
    const key = getRun(db, repoId, r.id)!.key
    db.prepare('UPDATE runs SET coordinator_session = ? WHERE key = ?').run(successor, key)
    interruptStages(db, key, 'resumed by a new launch')
    db.close()
    env.REVIEWKIT_SESSION = successor
    const retaken = json(run('work', r.id, '--host', 'claude', '--stage', 'audit'))
    // The old coordinator, still holding the plan's attempt, repeats its submission.
    env.REVIEWKIT_SESSION = owner
    const stale = json(run('submit', r.id, 'plan', '--attempt', plan.attempt, '--host', 'claude'))
    delete env.REVIEWKIT_SESSION
    expect(stale).toMatchObject({ submitted: 'plan', repeated: true, status: 'blocked', message: 'another coordinator owns this run' })
    expect(stale).not.toHaveProperty('spec')
    expect(stale).not.toHaveProperty('attempt')
    expect(JSON.stringify(stale)).not.toContain(retaken.attempt)
  })
})

describe('standing', () => {
  const rows = (states: Partial<Record<string, string>>, reason?: string) =>
    (['plan', 'explain', 'audit', 'execute', 'nearby', 'report', 'handoff', 'finish'] as const).map((stage) => ({
      stage, state: (states[stage] ?? 'pending') as 'pending', reason: states[stage] === 'failed' ? reason ?? null : null,
      startedAt: null, endedAt: null, model: null, attempt: null, claimedBy: null, attemptBound: false,
    }))
  it('claims only pending stages other than finish, and says ready only when every ready stage must be named', async () => {
    const { standing } = await import('../../../scripts/review/work')
    expect(standing({ state: 'active' }, rows({}))).toMatchObject({ status: 'available', claimable: ['plan', 'explain'], held: [] })
    expect(standing({ state: 'active' }, rows({ plan: 'running', explain: 'failed' }, 'x'))).toMatchObject({ status: 'running', claimable: [], held: [{ stage: 'explain' }] })
    expect(standing({ state: 'active' }, rows({ plan: 'failed', explain: 'done' }, 'x'))).toMatchObject({ status: 'held', claimable: [] })
    const closing = rows({ plan: 'done', explain: 'done', audit: 'done', execute: 'done', nearby: 'done', report: 'done', handoff: 'done' })
    expect(standing({ state: 'active' }, closing)).toMatchObject({ status: 'held', ready: ['finish'], held: [{ stage: 'finish' }] })
    expect(standing({ state: 'finished' }, closing).status).toBe('finished')
  })
})

describe('work and submit: races, stale workers and setup', () => {
  const meta = (r: { id: string; head: string; base: string }, diffBytes = 10) =>
    write(r.id, 'meta.json', JSON.stringify({ run: r.id, head: r.head, base: r.base, diffBytes }))
  const json = (result: ReturnType<typeof run>) => {
    expect(result.status, result.stderr).toBe(0)
    return JSON.parse(result.stdout)
  }
  const states = (id: string) => Object.fromEntries(JSON.parse(run('status', id, '--json').stdout).runs[0].stages.map((s: { stage: string; state: string }) => [s.stage, s.state]))

  it('answers two simultaneous submissions of one attempt without refusing either or claiming twice', async () => {
    const r = seed({ skip: { explain: 'test' } })
    meta(r)
    const plan = json(run('work', r.id, '--host', 'claude'))
    write(r.id, 'plan.md')
    const execute = promisify(execFile)
    const submitPlan = () => execute(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, 'submit', r.id, 'plan', '--attempt', plan.attempt, '--host', 'claude'], { cwd: repo, env })
      .then(({ stdout }) => JSON.parse(stdout), (error: { stderr: string }) => ({ error: error.stderr }))
    const replies = await Promise.all([submitPlan(), submitPlan()])
    expect(replies.filter((reply) => 'error' in reply)).toEqual([])
    expect(replies.map((reply) => reply.submitted)).toEqual(['plan', 'plan'])
    expect(replies.filter((reply) => reply.repeated)).toHaveLength(1)
    expect(states(r.id)).toMatchObject({ plan: 'done', audit: 'running', execute: 'pending' })
  })

  it('requires the attempt to settle a stage claimed with work, but not one begun with stage begin', () => {
    const r = seed({ skip: { explain: 'test' } })
    meta(r)
    const plan = json(run('work', r.id, '--host', 'claude'))
    write(r.id, 'plan.md')
    // A stale worker that never knew the attempt can't fail or complete the live claim.
    const failed = run('stage', 'fail', r.id, 'plan', '--reason', 'stale')
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain(`plan was claimed with work as attempt ${plan.attempt}; pass --attempt to fail it`)
    expect(run('stage', 'done', r.id, 'plan').stderr).toContain('pass --attempt to submit it')
    expect(states(r.id).plan).toBe('running')
    step('stage', 'done', r.id, 'plan', '--attempt', plan.attempt)
    // The manual lifecycle still settles what it began.
    step('stage', 'begin', r.id, 'audit')
    write(r.id, 'audit.md')
    step('stage', 'done', r.id, 'audit')
  })

  it('reports a run that is still being set up as preparing, not interrupted', () => {
    const r = seed()
    const { db, repoId } = openState()
    db.prepare("UPDATE runs SET state = 'preparing' WHERE key = ?").run(getRun(db, repoId, r.id)!.key)
    db.close()
    expect(json(run('work', r.id, '--host', 'claude'))).toMatchObject({ status: 'preparing', message: expect.stringContaining('still being set up') })
  })

  it('refuses the done step, leaving the stage running, when its output cannot be read for hashing', () => {
    const r = seed()
    meta(r)
    const plan = json(run('work', r.id, '--host', 'claude', '--stage', 'plan'))
    // A directory where plan.md should be. Not empty: btrfs gives an empty directory size 0, which the
    // missing-or-empty check refuses first, so the hashing below would never be reached.
    mkdirSync(join(repo, r.workspace, 'plan.md'))
    writeFileSync(join(repo, r.workspace, 'plan.md', 'entry'), 'x')
    const refused = run('submit', r.id, 'plan', '--attempt', plan.attempt, '--no-claim')
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain("could not read plan's output to record it")
    expect(refused.stderr).not.toContain('    at ')
    expect(states(r.id).plan).toBe('running')
    rmSync(join(repo, r.workspace, 'plan.md'), { recursive: true })
    write(r.id, 'plan.md', 'the plan')
    json(run('submit', r.id, 'plan', '--attempt', plan.attempt, '--no-claim'))
    const { db, repoId } = openState()
    const hashed = db.prepare("SELECT sha256 FROM artifacts WHERE run = ? AND path = 'plan.md'").get(getRun(db, repoId, r.id)!.key)
    db.close()
    expect(hashed).toEqual({ sha256: createHash('sha256').update('the plan').digest('hex') })
  })
})
