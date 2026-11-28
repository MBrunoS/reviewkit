import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  blindParaphrase,
  shellPayload,
  blindPlan,
  checkTrace,
  INLINE_REASON_FLAG,
  inlineReasons,
  noPolling,
  outsideWorkspace,
  printed,
  readTrace,
  shellCommands,
  specModes,
  specOf,
  specsOf,
  subagentPlan,
  subagentStages,
  traceOf,
  workerLifecycle,
  type Rule,
  type ToolCall,
  type Trace,
} from '../../../scripts/review/trace-check'
import { parseClaudeLog, parseCodexLog } from '../../../scripts/review/logs'

// Review logs of PR 7, run 7-1, in /repo, written in each host's format: one that keeps every rule, and one that breaks each.
const FIXTURES = join(__dirname, '../../fixtures/traces')
const files = (dir: string): string[] => readdirSync(dir).sort().flatMap((name) => {
  const path = join(dir, name)
  return statSync(path).isDirectory() ? files(path) : [path]
})
function fixture(host: 'claude' | 'codex', name: string): Trace {
  const streams = files(join(FIXTURES, host, name)).flatMap((path) => {
    const text = readFileSync(path, 'utf8')
    const id = path.slice(FIXTURES.length + 1)
    return host === 'claude' ? parseClaudeLog(text, id) : [parseCodexLog(text, id)]
  })
  const trace = readTrace(streams, 7, '/repo')
  if (!trace) throw new Error(`no review in ${host}/${name}`)
  return trace
}

const HOSTS = ['claude', 'codex'] as const

describe.each(HOSTS)('%s logs', (host) => {
  it('read into ordered tool calls with their paths', () => {
    const { calls, logs } = fixture(host, 'pass')
    expect(logs.filter((l) => l.worker)).toHaveLength(2)
    expect(logs).toHaveLength(3)
    expect(calls.map((c) => c.ts)).toEqual(calls.map((c) => c.ts).sort())
    const plan = calls.findIndex((c) => c.writes.includes('.review/pr-7/runs/1/plan.md'))
    const tests = calls.findIndex((c) => c.reads.includes('.review/pr-7/runs/1/tests.diff'))
    expect(plan).toBeGreaterThan(0)
    expect(tests).toBeGreaterThan(plan)
    expect(calls.find((c) => c.reads.includes('tests/tasks/retry.test.ts'))?.command).toBe('git show 3f2a9c1:tests/tasks/retry.test.ts')
    expect(calls.filter((c) => c.spawn)).toHaveLength(2)
    expect(calls.filter((c) => c.worker).every((c) => !c.spawn)).toBe(true)
    expect(subagentPlan(fixture(host, 'pass'))).toEqual(['explain', 'nearby'])
  })

  it('keep every rule in a review that follows them', () => {
    expect(checkTrace(fixture(host, 'pass'))).toEqual([])
  })

  it('keep every rule in a review whose specs said inline, read from what work and submit printed', () => {
    // Explain is claimed first and describes the diff before anything reads the intent; plan reads it after.
    const inline = fixture(host, 'inline-pass')
    expect(specModes(inline)).toEqual({ explain: 'inline', nearby: 'inline' })
    expect(subagentPlan(inline)).toEqual([])
    expect(checkTrace(inline)).toEqual([])
  })

  it('read the spec of a stage claimed by work, or by submit as its next claim', () => {
    expect(subagentPlan(fixture(host, 'subagent-claimed-inline'))).toEqual(['explain', 'nearby'])
  })

  it.each<[string, Rule, RegExp]>([
    ['blind-plan', 'blind-plan', /read (\.review\/pr-7\/runs\/1\/tests\.diff|tests\/tasks\/retry\.test\.ts) before plan\.md was written/],
    ['blind-paraphrase', 'blind-paraphrase', /the explainer read \.review\/pr-7\/runs\/1\/intent\.md before writing "What the diff does" to explain\.md/],
    ['subagent-peek', 'subagents', /the coordinator read \.review\/pr-7\/runs\/1\/explain\.md before the explain subagent finished/],
    ['subagent-inline', 'subagents', /explain's spec said subagent, but no subagent ran it|the coordinator did explain's work itself/],
    ['subagent-claimed-inline', 'subagents', /^(explain|nearby)'s spec said subagent, but no subagent ran it$|^the coordinator did (explain|nearby)'s work itself$/],
    ['inline-reason', 'subagents', /^(explain|nearby)'s spec said subagent, but it ran inline; the coordinator said why: "this host session has no agent tool"$/],
    ['inline-paraphrase', 'blind-paraphrase', /^explain ran inline, and the coordinator read \.review\/pr-7\/runs\/1\/intent\.md before writing "What the diff does" to explain\.md$/],
    ['polling', 'no-polling', host === 'claude' ? /^sleep in the coordinator/ : /the same call 3 times in a row/],
    ['worker-lifecycle', 'worker-lifecycle', /a subagent ran stage done explain/],
  ])('catch a broken rule: %s', (name, rule, detail) => {
    const violations = checkTrace(fixture(host, name))
    expect(violations.length).toBeGreaterThan(0)
    expect(violations.every((v) => v.rule === rule && detail.test(v.detail))).toBe(true)
  })
})

const call = (over: Partial<ToolCall>): ToolCall => ({ ts: '2026-11-10T12:00:00.000Z', log: 'main', worker: false, name: 'Bash', input: JSON.stringify({ command: over.command }), reads: [], writes: [], targets: [], spawn: false, ...over })
const trace = (calls: ToolCall[]): Trace => ({ calls, logs: [...new Set(calls.map((c) => c.log))].map((id) => ({ id, worker: calls.some((c) => c.log === id && c.worker), end: calls.filter((c) => c.log === id).at(-1)!.ts })) })

describe('shell payloads', () => {
  it('reads what a command line writes to a file: a heredoc, printf or echo', () => {
    expect(shellPayload("cat > out/explain.md <<'EOF'\n## A\nB\nEOF\necho done", 'explain.md')).toBe('## A\nB')
    expect(shellPayload('tee explain.md <<-EOF >/dev/null\n\t## A\n\tEOF', 'explain.md')).toBe('\t## A')
    expect(shellPayload("printf '## A\\nB\\n' > explain.md", 'explain.md')).toBe('## A\nB\n')
    expect(shellPayload('echo -e "## A\\nB" >> explain.md', 'explain.md')).toBe('## A\nB')
    expect(shellPayload("printf '%s\\n' '## A' 'B' > explain.md", 'explain.md')).toBe('## A\nB\n')
    expect(shellPayload("printf -- '%s: %b%%\\n' a 'b\\nc' > explain.md", 'explain.md')).toBe('a: b\nc%\n')
    expect(shellPayload("cat > notes.md <<'EOF'\n## A\nEOF", 'explain.md')).toBe('')
    expect(shellPayload('cp /tmp/draft.md explain.md', 'explain.md')).toBe('')
  })
})

describe('rules', () => {
  it('blind paraphrase: the explain subagent reads the intent only after writing what the diff does', () => {
    const spec = call({ ts: 'a', command: 'reviewkit stage spec 7-1 explain', result: '{"mode": "subagent"}' })
    const skill = call({ ts: 'b', log: 'w', worker: true, name: 'Read', reads: ['/root/skills/review-explain/SKILL.md'] })
    const intent = (ts: string) => call({ ts, log: 'w', worker: true, name: 'Read', reads: ['.review/pr-7/runs/1/intent.md'] })
    const paraphrase = call({ ts: 'd', log: 'w', worker: true, name: 'Write', input: '{"content":"## What the diff does\\nSaving a task retries once on a timeout."}', writes: ['.review/pr-7/runs/1/explain.md'] })
    const outline = call({ ts: 'b2', log: 'w', worker: true, name: 'Write', input: '{"content":"## What the diff does\\n\\n## Removed behaviour\\n"}', writes: ['.review/pr-7/runs/1/explain.md'] })
    const other = call({ ts: 'd', log: 'w', worker: true, name: 'Write', input: '{"content":"## Change map\\n"}', writes: ['.review/pr-7/runs/1/explain.md'] })
    expect(blindParaphrase(trace([spec, skill, paraphrase, intent('e')]))).toEqual([])
    expect(blindParaphrase(trace([spec, skill, intent('c'), paraphrase]))).toMatchObject([{ rule: 'blind-paraphrase', ts: 'c' }])
    // A write without the heading doesn't count, and a worker that never writes it can't read the intent at all.
    expect(blindParaphrase(trace([spec, skill, other, intent('e')]))).toHaveLength(1)
    expect(blindParaphrase(trace([spec, skill, intent('c')]))).toHaveLength(1)
    // An outline (the heading alone) doesn't count: reading the intent after it, before the description, is a violation.
    expect(blindParaphrase(trace([spec, skill, outline, intent('c'), paraphrase]))).toMatchObject([{ rule: 'blind-paraphrase', ts: 'c' }])
    // A shell write counts by what it writes, not by its command line.
    const shell = (ts: string, command: string) => call({ ts, log: 'w', worker: true, command, writes: ['.review/pr-7/runs/1/explain.md'] })
    expect(blindParaphrase(trace([spec, skill, shell('b2', "printf '## What the diff does\\nSaves a task.\\n' > .review/pr-7/runs/1/explain.md"), intent('e')]))).toEqual([])
    expect(blindParaphrase(trace([spec, skill, shell('b2', "cat > .review/pr-7/runs/1/explain.md <<'EOF'\n## What the diff does\nSaves a task.\nEOF"), intent('e')]))).toEqual([])
    expect(blindParaphrase(trace([spec, skill, shell('b2', "cat > .review/pr-7/runs/1/explain.md <<'EOF'\n## What the diff does\nEOF"), intent('c'), paraphrase]))).toMatchObject([{ rule: 'blind-paraphrase', ts: 'c' }])
    expect(blindParaphrase(trace([spec, skill, shell('b2', "printf '%s\\n' '## What the diff does' 'Saves a task.' > .review/pr-7/runs/1/explain.md"), intent('e')]))).toEqual([])
  })

  it('blind paraphrase inline: the coordinator reads the intent only after writing what the diff does', () => {
    const spec = call({ ts: 'a', command: 'reviewkit work 7-1 --host codex', result: '{"run":"7-1","began":"explain","status":"claimed","spec":{"mode":"headless","execution":{"mode":"inline","model":"inherit","reason":"headless Codex"}}}' })
    const intent = (ts: string, over: Partial<ToolCall> = {}) => call({ ts, name: 'Read', reads: ['.review/pr-7/runs/1/intent.md'], ...over })
    const paraphrase = call({ ts: 'c', name: 'Write', input: '{"content":"## What the diff does\\nSaving a task retries once on a timeout."}', writes: ['.review/pr-7/runs/1/explain.md'] })
    expect(blindParaphrase(trace([spec, paraphrase, intent('d')]))).toEqual([])
    expect(blindParaphrase(trace([spec, intent('b'), paraphrase]))).toMatchObject([{ rule: 'blind-paraphrase', ts: 'b' }])
    // Whatever stage the coordinator was on: plan reading the intent before explain wrote it counts too.
    const plan = call({ ts: 'b', command: "sed -n '1,400p' /repo/.review/pr-7/runs/1/intent.md", reads: ['.review/pr-7/runs/1/intent.md'] })
    expect(blindParaphrase(trace([spec, plan]))).toHaveLength(1)
    // A subagent of another stage isn't the coordinator; reviewkit writing the file isn't a read.
    expect(blindParaphrase(trace([spec, intent('b', { worker: true, log: 'w' }), call({ ts: 'b2', command: 'reviewkit run start 7' }), paraphrase]))).toEqual([])
    // A skipped explain writes nothing to check.
    expect(blindParaphrase(trace([spec, call({ ts: 'b', command: 'reviewkit stage skip 7-1 explain --reason trivial' }), intent('c')]))).toEqual([])
    // A spec that said subagent is checked in the subagent's log instead.
    expect(blindParaphrase(trace([call({ ts: 'a', command: 'reviewkit stage spec 7-1 explain', result: '{"execution":{"mode":"subagent"}}' }), intent('b')]))).toEqual([])
    // Plan went first (a trivial candidate, a resume): the spec says paraphrase.blind false, so the read is expected.
    const planFirst = call({ ts: 'a', command: 'reviewkit work 7-1 --host claude', result: '{"run":"7-1","began":"plan","status":"claimed","spec":{"execution":{"mode":"inline"}}}' })
    const afterPlan = call({ ts: 'c', command: 'reviewkit submit 7-1 plan --attempt p --host claude', result: '{"run":"7-1","submitted":"plan","began":"explain","status":"claimed","spec":{"execution":{"mode":"inline","model":"inherit"},"paraphrase":{"blind":false}}}' })
    expect(specOf(afterPlan)).toMatchObject({ stage: 'explain', mode: 'inline', blind: false })
    expect(blindParaphrase(trace([planFirst, intent('b'), afterPlan, call({ ...paraphrase, ts: 'd' })]))).toEqual([])
  })

  it('blind plan: counts plan done as written when the write was not seen, and judges tests by the config', () => {
    const done = call({ ts: 'b', command: 'reviewkit stage done 7-1 plan' })
    expect(blindPlan(trace([done, call({ ts: 'c', reads: ['src/a.test.ts'] })]))).toEqual([])
    expect(blindPlan(trace([call({ ts: 'a', reads: ['src/a.test.ts'] }), done]))).toHaveLength(1)
    expect(blindPlan(trace([call({ ts: 'a', reads: ['/home/test/notes.md', 'src/app.ts'] })]))).toEqual([])
    expect(blindPlan(trace([call({ ts: 'a', reads: ['qa/flow.ts'] })]), (p) => p.startsWith('qa/'))).toHaveLength(1)
  })

  it('blind plan: names the stage the coordinator had claimed, as when an inline explain opens a test before plan', () => {
    const explain = call({ ts: 'a', command: 'reviewkit work 7-1 --host claude', result: '{"run":"7-1","began":"explain","spec":{"execution":{"mode":"inline"}}}' })
    const read = call({ ts: 'b', command: 'git show HEAD:vitest.sandbox.config.ts', reads: ['vitest.sandbox.config.ts'] })
    expect(blindPlan(trace([explain, read]))).toEqual([expect.objectContaining({
      detail: 'read vitest.sandbox.config.ts while explain was claimed (explain keeps tests closed too) before plan.md was written' })])
    const plan = call({ ts: 'a', command: 'reviewkit work 7-1 --host claude', result: '{"run":"7-1","began":"plan"}' })
    expect(blindPlan(trace([plan, read]))).toEqual([expect.objectContaining({ detail: 'read vitest.sandbox.config.ts before plan.md was written' })])
  })

  it('subagents: a stage run inline with a stated reason is reported once, with the reason', () => {
    const claimed = call({ ts: 'a', command: '"$cli" work 7-1 --host codex', result: '{"run":"7-1","began":"explain","status":"claimed","spec":{"execution":{"mode":"subagent"}}}' })
    const skill = call({ ts: 'b', reads: ['/opt/reviewkit/skills/review-explain/SKILL.md'] })
    const submit = (extra: string) => call({ ts: 'c', command: `"$cli" submit 7-1 explain --attempt a --host codex ${extra}` })
    expect(subagentStages(trace([claimed, skill, submit(`${INLINE_REASON_FLAG} "no agent tool in this session"`)])))
      .toEqual([expect.objectContaining({ ts: 'a', detail: `explain's spec said subagent, but it ran inline; the coordinator said why: "no agent tool in this session"` })])
    expect(inlineReasons(trace([submit(`${INLINE_REASON_FLAG}='no agents'`)]))).toEqual(new Map([['explain', 'no agents']]))
    // Only submit takes the flag: the CLI refuses it on stage done.
    expect(inlineReasons(trace([call({ ts: 'z', command: `reviewkit stage done 7-1 explain ${INLINE_REASON_FLAG} x` })]))).toEqual(new Map())
    // Without a reason, each call the coordinator made for the stage is reported.
    expect(subagentStages(trace([claimed, skill, submit('')])).map((v) => v.detail)).toEqual(["explain's spec said subagent, but no subagent ran it", "the coordinator did explain's work itself"])
    // A reason for another stage, or from a subagent, says nothing about this one.
    expect(inlineReasons(trace([call({ worker: true, log: 'w', command: `"$cli" submit 7-1 explain --attempt a ${INLINE_REASON_FLAG} x` })]))).toEqual(new Map())
  })

  it('subagents: nothing is expected when the spec said inline', () => {
    const spec = call({ command: 'reviewkit stage spec 7-1 explain --host claude --json', result: '{"execution": {"mode": "inline"}}' })
    expect(subagentStages(trace([spec, call({ ts: 'b', reads: ['/t/skills/review-explain/SKILL.md'] })]))).toEqual([])
  })

  it('no polling: Codex waiting on its agents is not polling', () => {
    const wait = call({ name: 'wait', command: undefined })
    expect(noPolling(trace([wait, wait, wait]))).toEqual([])
    const status = call({ command: 'reviewkit status 7-1' })
    expect(noPolling(trace([status, status]))).toEqual([])
    expect(noPolling(trace([call({ command: 'while ! test -f explain.md; do sleep 5; done' })]))).toHaveLength(1)
  })

  it('no polling: different calls to the same tool are not repeats, identical ones are', () => {
    const edit = (old: string) => call({ name: 'Edit', input: JSON.stringify({ file_path: '/repo/report-prose.json', old_string: old }), writes: ['report-prose.json'] })
    expect(noPolling(trace([edit('a'), edit('b'), edit('c')]))).toEqual([])
    const spawn = (prompt: string) => call({ name: 'Task', input: JSON.stringify({ prompt }), spawn: true })
    expect(noPolling(trace([spawn('verify 1'), spawn('verify 2'), spawn('verify 3')]))).toEqual([])
    expect(noPolling(trace([spawn('same'), spawn('same'), spawn('same')]))).toHaveLength(1)
    const read = call({ name: 'Read', input: JSON.stringify({ file_path: '/repo/x' }), reads: ['x'] })
    expect(noPolling(trace([read, read, read]))).toHaveLength(1)
  })

  it('worker lifecycle: a worker may skip on the trivial path, and the coordinator owns the rest', () => {
    expect(workerLifecycle(trace([call({ worker: true, log: 'w', command: '"$cli" stage skip 7-1 explain --reason trivial' })]))).toEqual([])
    expect(workerLifecycle(trace([call({ command: 'reviewkit stage begin 7-1 audit' })]))).toEqual([])
    expect(workerLifecycle(trace([call({ worker: true, log: 'w', command: '"${cli}" stage fail 7-1 nearby --reason x' })]))).toHaveLength(1)
  })
})

describe('rules for work and submit', () => {
  it('tracks the second explainer separately and checks its paraphrase order', () => {
    const spec = call({ command: 'reviewkit stage spec 7-1 second-explain --host claude --json', result: '{"execution":{"mode":"subagent"}}' })
    const worker = call({ ts: 'b', worker: true, log: 'w', reads: ['/t/skills/review-second-explain/SKILL.md'] })
    const intent = call({ ts: 'd', worker: true, log: 'w', reads: ['intent.md'] })
    const paraphrase = call({ ts: 'c', worker: true, log: 'w', input: '## What the diff does\nRetries the request once.', writes: ['second-explain.md'] })
    expect(subagentPlan(trace([spec]))).toEqual(['second-explain'])
    expect(checkTrace(trace([spec, worker, paraphrase, intent]))).toEqual([])
    expect(checkTrace(trace([spec, worker, intent]))).toEqual([expect.objectContaining({ rule: 'blind-paraphrase' })])
    const skipped = call({ ts: 'b', command: 'reviewkit stage skip 7-1 second-explain --reason unavailable', result: 'PR #7: second-explain skipped (run 7-1; next: report)' })
    expect(checkTrace(trace([spec, skipped]))).toEqual([])
    expect(workerLifecycle(trace([call({ ...worker, command: 'reviewkit submit 7-1 second-explain --attempt a' })])))
      .toEqual([expect.objectContaining({ detail: 'a subagent ran submit second-explain' })])
  })

  it('reads the subagent stage from what work claimed, and a submitted plan as written', () => {
    const claimed = call({ command: 'reviewkit work 7-1 --host claude', result: '{"run":"7-1","began":"explain","status":"claimed","spec":{"execution":{"mode":"subagent"}}}' })
    expect(subagentPlan(trace([claimed]))).toEqual(['explain'])
    const worker = call({ ts: 'b', worker: true, log: 'w', reads: ['/t/skills/review-explain/SKILL.md'] })
    expect(subagentStages(trace([claimed, worker]))).toEqual([])
    expect(subagentStages(trace([claimed]))).toEqual([expect.objectContaining({ detail: "explain's spec said subagent, but no subagent ran it" })])

    const submitted = call({ ts: 'b', command: '"$cli" submit 7-1 plan --attempt a --host claude', result: '{"run":"7-1","submitted":"plan"}' })
    expect(blindPlan(trace([submitted, call({ ts: 'c', reads: ['src/a.test.ts'] })]))).toEqual([])
    const refused = call({ ts: 'b', command: 'reviewkit submit 7-1 plan --attempt a --no-claim', result: 'reviewkit submit refused: plan has no plan.md' })
    expect(blindPlan(trace([refused, call({ ts: 'c', reads: ['src/a.test.ts'] })]))).toHaveLength(1)
    // A usage error prints no refusal, and wrote no plan either.
    const misused = call({ ts: 'b', command: 'reviewkit submit 7-1 plan --no-claim', result: '--attempt is required: the attempt id work returned with the stage' })
    expect(blindPlan(trace([misused, call({ ts: 'c', reads: ['.review/pr-7/runs/1/tests.diff'] })]))).toHaveLength(1)
  })

  it('has no blind plan to check when the run never planned (Lite)', () => {
    const lite = trace([call({ reads: ['.review/pr-7/runs/1/tests.diff'] })])
    expect(checkTrace(lite)).toHaveLength(1)
    expect(checkTrace(lite, undefined, { planRan: false })).toEqual([])
  })

  it('a worker never claims or submits a stage', () => {
    expect(workerLifecycle(trace([call({ command: 'reviewkit work 7-1 --host claude' })]))).toEqual([])
    expect(workerLifecycle(trace([call({ worker: true, log: 'w', command: '"${cli}" submit 7-1 explain --attempt a --no-claim' })])))
      .toEqual([expect.objectContaining({ detail: 'a subagent ran submit explain' })])
    expect(workerLifecycle(trace([call({ worker: true, log: 'w', command: 'reviewkit work 7-1 --host codex' })])))
      .toEqual([expect.objectContaining({ detail: 'a subagent ran work' })])
  })
})

describe('one headless session per stage (#91)', () => {
  let n = 0
  const at = () => new Date(Date.UTC(2026, 10, 10, 12, 0, n++)).toISOString()
  const created = '2026-11-10T11:00:00.000Z'
  /** A Claude stage session: its launch prompt, then each [tool, input, result] in turn. */
  const session = (stage: string, steps: [string, object, string?][]) => {
    const sessionId = `s-${stage}`
    const entries: object[] = [{ type: 'user', timestamp: at(), sessionId, cwd: '/repo/.review/pr-7/runs/1', message: { role: 'user', content: `Run ReviewKit headless Phase A stage ${stage} for existing run 7-1 of PR #7 (created ${created}).` } }]
    steps.forEach(([name, input, result], i) => {
      const id = `${stage}-${i}`
      entries.push({ type: 'assistant', timestamp: at(), sessionId, message: { id: `m-${id}`, model: 'claude-test', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', id, name, input }] } })
      entries.push({ type: 'user', timestamp: at(), sessionId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result ?? 'ok' }] } })
    })
    return parseClaudeLog(entries.map((e) => JSON.stringify(e)).join('\n'), `${sessionId}.jsonl`)
  }
  const claim = (stage: string, extra = '') => ['Bash', { command: `reviewkit work 7-1 --host claude --stage ${stage}` },
    `{"run":"7-1","began":"${stage}","attempt":"a","status":"claimed","spec":{"execution":{"mode":"inline","model":"inherit"}${extra}}}`] as [string, object, string]
  const ws = '/repo/.review/pr-7/runs/1'
  const paraphrase: [string, object] = ['Write', { file_path: `${ws}/explain.md`, content: '## What the diff does\nSaving a task retries once on a timeout.' }]
  const intent: [string, object] = ['Read', { file_path: `${ws}/intent.md` }]
  const submit = (stage: string): [string, object, string] => ['Bash', { command: `reviewkit submit 7-1 ${stage} --attempt a --host claude` }, `{"run":"7-1","submitted":"${stage}","status":"available"}`]
  const review = (explain: [string, object, string?][]) => readTrace([
    ...session('explain', [claim('explain', ',"paraphrase":{"blind":true}'), ...explain, submit('explain')]),
    ...session('plan', [claim('plan'), intent, ['Write', { file_path: `${ws}/plan.md`, content: 'Plan' }], submit('plan')]),
    ...session('audit', [claim('audit'), ['Read', { file_path: `${ws}/tests.diff` }], submit('audit')]),
    ...session('report', [claim('report'), submit('report')]),
  ], 7, '/repo', { id: '7-1', mode: 'headless', createdAt: created })!

  it('reports a headless session\'s writes outside its workspace (#105)', () => {
    const escapes: [string, object][] = [
      // Yardmaster PR 197's explain session, as #105 found it.
      ['Bash', { command: 'reviewkit submit 7-1 explain --attempt a --host claude > ../../../../../submit-explain.json' }],
      ['Write', { file_path: '/home/u/.bashrc', content: 'x' }],
      ['Bash', { command: 'reviewkit status 7-1 | tee ~/.ssh/authorized_keys' }],
    ]
    const kept: [string, object][] = [
      ['Bash', { command: 'printf x > notes.md; git show a:b 2>/dev/null >"$OUT"' }],
      ['Bash', { command: `printf x >> ${ws}/explain.md` }],
    ]
    const headless = (cwd?: string) => readTrace(session('explain', [claim('explain'), ...escapes, ...kept, submit('explain')]), 7, '/repo', { id: '7-1', mode: 'headless', createdAt: created }, cwd)!
    // A stage session runs in the workspace: where its log doesn't say, the caller gives it.
    const trace = headless(ws)
    const found = outsideWorkspace(trace, ws)
    expect(found.map((v) => v.rule)).toEqual(['outside-workspace', 'outside-workspace', 'outside-workspace'])
    expect(found.map((v) => v.detail)).toEqual([
      `the session wrote /submit-explain.json, outside the workspace ${ws}: ${(escapes[0][1] as { command: string }).command}`,
      `the session wrote /home/u/.bashrc, outside the workspace ${ws}`,
      `the session wrote ~/.ssh/authorized_keys, outside the workspace ${ws}: reviewkit status 7-1 | tee ~/.ssh/authorized_keys`,
    ])
    expect(checkTrace(trace, undefined, { workspace: ws }).filter((v) => v.rule === 'outside-workspace')).toEqual(found)
    // Without the session's directory, a relative write can't be placed, so it isn't reported.
    expect(outsideWorkspace(headless(), ws)).toHaveLength(2)
    // A run that keeps every rule wrote only in its workspace.
    expect(outsideWorkspace(review([paraphrase, intent]), ws)).toEqual([])
  })

  it('finds the writes the first headless guard missed, and places them (#105 review)', () => {
    const steps: [string, object][] = [
      // A comment hid the next line from the guard; the shell ran it.
      ['Bash', { command: "git show HEAD >/dev/null #'\ngit show -s HEAD > ../../x\n#'" }],
      // ANSI-C quoting: \' doesn't end the word.
      ['Bash', { command: "git show -s --format=$'{\"a\":1}\\'' HEAD > ../OUT #'" }],
      ['Bash', { command: 'printf x > ~root/.profile' }],
      ['Bash', { command: 'printf x > /dev/shm/x; printf x > /dev/null 2>/dev/fd/2' }],
      ['Bash', { command: 'cd /tmp && printf x > y; cd - && printf x > z' }],
    ]
    const trace = readTrace(session('explain', [claim('explain'), ...steps]), 7, '/repo', { id: '7-1', mode: 'headless', createdAt: created }, ws)!
    expect(trace.calls.slice(1).map((c) => c.targets)).toEqual([
      ['/dev/null', '/repo/.review/pr-7/x'], ['/repo/.review/pr-7/runs/OUT'], ['~root/.profile'], ['/dev/shm/x', '/dev/null', '/dev/fd/2'],
      // After `cd -` the directory is unknown, so z stays as written.
      ['/tmp/y', 'z'],
    ])
    expect(outsideWorkspace(trace, ws).map((v) => v.detail.split(',')[0])).toEqual([
      'the session wrote /repo/.review/pr-7/x', 'the session wrote /repo/.review/pr-7/runs/OUT', 'the session wrote ~root/.profile',
      'the session wrote /dev/shm/x', 'the session wrote /tmp/y',
    ])
  })

  it('places a Codex call by its workdir, relative to the session\'s directory', () => {
    const stream = parseCodexLog([
      { timestamp: 't0', type: 'session_meta', payload: { id: 'thread-1', cwd: ws } },
      { timestamp: 't1', type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c', arguments: JSON.stringify({ cmd: 'printf x > out.json', workdir: '../..' }) } },
    ].map((x) => JSON.stringify(x)).join('\n'), 'codex.jsonl')
    const trace = traceOf([{ stream, events: stream.events, main: true }], '/repo')
    expect(trace.calls.map((c) => c.targets)).toEqual([['/repo/.review/pr-7/out.json']])
  })

  it('places a relative write by the directory Claude logged for the call', () => {
    const line = (cwd: string, i: number) => JSON.stringify({ type: 'assistant', timestamp: `t${i}`, cwd, message: { id: `m${i}`, content: [{ type: 'tool_use', id: `c${i}`, name: 'Bash', input: { command: 'printf x > out.json' } }] } })
    const [stream] = parseClaudeLog([line(ws, 0), line('/repo', 1)].join('\n'), 'main.jsonl')
    const trace = traceOf([{ stream, events: stream.events, main: true }], '/repo', '/elsewhere')
    expect(trace.calls.map((c) => c.targets)).toEqual([[`${ws}/out.json`], ['/repo/out.json']])
    // The command as the parsers keep it: what printf writes into a file no rule reads is left out (#168).
    expect(outsideWorkspace(trace, ws).map((v) => v.detail)).toEqual([`the session wrote /repo/out.json, outside the workspace ${ws}: printf  > out.json`])
  })

  it('reads every stage session as a coordinator log and keeps every rule', () => {
    const trace = review([paraphrase, intent])
    expect(trace.logs).toHaveLength(4)
    expect(trace.logs.every((log) => !log.worker)).toBe(true)
    expect(specModes(trace)).toEqual({ explain: 'inline' })
    expect(checkTrace(trace)).toEqual([])
  })

  it('checks the blind paraphrase in explain\'s own session, and names explain for a test it opened', () => {
    const early = review([intent, paraphrase])
    expect(checkTrace(early)).toEqual([expect.objectContaining({ rule: 'blind-paraphrase', log: 's-explain.jsonl' })])
    const config = review([['Read', { file_path: '/repo/vitest.sandbox.config.ts' }], paraphrase])
    expect(checkTrace(config)).toEqual([expect.objectContaining({
      rule: 'blind-plan', detail: 'read vitest.sandbox.config.ts while explain was claimed (explain keeps tests closed too) before plan.md was written' })])
  })

  it('follows the claim through Standard\'s shared explain and plan session', () => {
    const chained: [string, object, string] = ['Bash', { command: 'reviewkit submit 7-1 explain --attempt a --host claude' },
      '{"run":"7-1","submitted":"explain","began":"plan","attempt":"b","status":"claimed","spec":{"execution":{"mode":"inline","model":"inherit"}}}']
    const shared = (plan: [string, object, string?][]) => readTrace([
      ...session('explain', [claim('explain', ',"paraphrase":{"blind":true}'), paraphrase, chained, intent, ...plan,
        ['Write', { file_path: `${ws}/plan.md`, content: 'Plan' }], submit('plan')]),
      ...session('audit', [claim('audit'), ['Read', { file_path: `${ws}/tests.diff` }], submit('audit')]),
    ], 7, '/repo', { id: '7-1', mode: 'headless', createdAt: created })!
    const trace = shared([])
    expect(trace.calls.filter((c) => c.log === 's-explain.jsonl').map((c) => c.stage)).toEqual(['explain', 'explain', 'plan', 'plan', 'plan', 'plan'])
    // Plan reads the intent after explain's paraphrase, in the same session, as the single-session layout did.
    expect(checkTrace(trace)).toEqual([])
    // A test plan opened is plan's own, not explain's.
    expect(checkTrace(shared([['Read', { file_path: '/repo/vitest.config.ts' }]]))).toEqual([expect.objectContaining({
      rule: 'blind-plan', detail: 'read vitest.config.ts before plan.md was written' })])
  })
})

describe('stage specs', () => {
  it('reads the mode from a spec as JSON, as text, or inside a work or submit reply', () => {
    expect(specOf(call({ command: 'reviewkit stage spec 7-1 nearby --host claude', result: 'nearby: subagent (claude-sonnet-4-5)\n/opt/reviewkit/skills/review-nearby/SKILL.md' }))).toEqual({ stage: 'nearby', mode: 'subagent' })
    // The run's mode comes first in the spec; the execution mode is the one read.
    expect(specOf(call({ command: 'reviewkit work 7-1 --host codex', result: 'Output:\n{"run":"7-1","began":"explain","spec":{"mode":"headless","execution":{"model":"inherit","mode":"inline"}}}' }))).toEqual({ stage: 'explain', mode: 'inline' })
    expect(specOf(call({ command: 'reviewkit submit 7-1 plan --attempt a --host claude', result: '{"run":"7-1","submitted":"plan","began":"nearby","spec":{"execution":{"mode":"subagent"}}}' }))).toEqual({ stage: 'nearby', mode: 'subagent' })
    expect(specOf(call({ worker: true, log: 'w', command: 'reviewkit stage spec 7-1 explain', result: '{"execution":{"mode":"subagent"}}' }))).toBeUndefined()
  })

  it('reads every claim in a script, each from its own reply line', () => {
    const result = [
      'M src/x.ts',
      '{"run":"7-1","submitted":"audit","began":"nearby","spec":{"execution":{"mode":"inline","reason":"headless"}}}',
      '{"mode":"subagent"}',
      '{"run":"7-1","submitted":"nearby","began":"report","spec":{"execution":{"mode":"inline"}}}',
    ].join('\n')
    const c = call({ command: 'git status --short; "$cli" submit 7-1 audit --attempt a; cat x.json; "$cli" submit 7-1 nearby --attempt b', result })
    expect(specsOf(c)).toEqual([{ stage: 'nearby', mode: 'inline' }, { stage: 'report', mode: 'inline' }])
    expect(specOf(c)).toEqual({ stage: 'report', mode: 'inline' })
    expect(specModes(trace([c]))).toEqual({ nearby: 'inline' })
  })

  it('reads a spec that Codex printed past the start of a long output', () => {
    let n = 0
    const row = (payload: object) => JSON.stringify({ timestamp: `2026-01-01T00:00:${String(n++).padStart(2, '0')}Z`, type: 'response_item', payload })
    const out = `Wall time: 0.2 seconds\nProcess exited with code 0\nOutput:\n${'line\n'.repeat(600)}{"run":"7-1","submitted":"audit","began":"nearby","spec":{"execution":{"mode":"subagent"}}}`
    const stream = parseCodexLog([
      row({ type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: 'cat audit.md; reviewkit submit 7-1 audit --attempt a --host codex' }) }),
      row({ type: 'function_call_output', call_id: 'c1', output: out }),
    ].join('\n'), 'rollout.jsonl')
    const result = stream.events.find((e) => e.kind === 'call')!
    expect(result.kind === 'call' && specOf(call({ command: 'reviewkit submit 7-1 audit --attempt a --host codex', result: result.result }))).toEqual({ stage: 'nearby', mode: 'subagent' })
  })

  it("opens Codex's older JSON envelope around a shell's output, even when the log cut it short", () => {
    const reply = '{"run":"7-1","began":"explain","spec":{"execution":{"mode":"subagent"}}}'
    const envelope = JSON.stringify({ output: `warning\n${reply}`, metadata: { exit_code: 0 } })
    expect(printed(envelope)).toBe(`warning\n${reply}`)
    expect(printed(envelope.slice(0, 60))).toBe('warning\n{"run":"7-1","began":"explain",')
    expect(printed('{"run":"7-1"}')).toBe('{"run":"7-1"}')
    expect(specOf(call({ command: 'reviewkit work 7-1 --host codex', result: envelope.slice(0, envelope.indexOf('subagent') + 12) }))).toEqual({ stage: 'explain', mode: 'subagent' })
  })
})

describe('paths', () => {
  it('reads paths from Claude Code tools, shell commands and Codex patches', () => {
    const stream = parseClaudeLog([
      { type: 'user', timestamp: 't0', message: { role: 'user', content: 'reviewkit run start 7' } },
      ...[
        ['Bash', { command: 'reviewkit run start 7' }],
        ['Read', { file_path: '/repo/src/a.ts' }],
        ['Grep', { pattern: 'retry', path: '/repo/tests' }],
        ['Bash', { command: "rg -n retry --glob '!*.test.ts' src | head -n 5 && git diff a b -- e2e/flow.ts" }],
        ['Edit', { file_path: '/repo/.review/pr-7/runs/1/plan.md' }],
        ['apply_patch', { input: '*** Begin Patch\n*** Update File: /repo/.review/pr-7/runs/1/audit.md\n*** End Patch' }],
      ].map(([name, input], i) => ({ type: 'assistant', timestamp: `t${i + 1}`, message: { id: `m${i}`, content: [{ type: 'tool_use', name, input }] } })),
    ].map((x) => JSON.stringify(x)).join('\n'), 'main.jsonl')
    const { calls } = readTrace(stream, 7, '/repo')!
    expect(calls.map((c) => c.reads)).toEqual([[], ['src/a.ts'], ['tests'], ['src', 'e2e/flow.ts'], [], []])
    expect(calls.flatMap((c) => c.writes)).toEqual(['.review/pr-7/runs/1/plan.md', '.review/pr-7/runs/1/audit.md'])
  })

  it('reads the commands a Codex code-mode script runs', () => {
    const exec = (input: string) => ({ timestamp: 't', type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'c', input } })
    const stream = parseCodexLog([
      { timestamp: 't', type: 'event_msg', payload: { type: 'user_message', message: '$review 7' } },
      exec('text(await tools.exec_command({cmd:"reviewkit run start 7"}));'),
      exec(`const a = await tools.exec_command({ workdir: '/repo', cmd: 'cat /repo/src/a.ts' });\nconst b = await tools.exec_command({"cmd": "sed -n '1,9p' \\"tests/x.test.ts\\" > /repo/out.md"});`),
      exec('text(await tools.exec_command({cmd: `cat ${dir}/a.ts`}));'),
      { timestamp: 't', type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'p', input: '*** Begin Patch\n*** Add File: /repo/notes.md\n*** End Patch' } },
    ].map((x) => JSON.stringify(x)).join('\n'), 'rollout.jsonl')
    const { calls } = readTrace([stream], 7, '/repo')!
    expect(calls.map((c) => c.command)).toEqual(['reviewkit run start 7', "cat /repo/src/a.ts\nsed -n '1,9p' \"tests/x.test.ts\" > /repo/out.md", undefined, undefined])
    expect(calls.map((c) => [c.reads, c.writes])).toEqual([[[], []], [['src/a.ts', 'tests/x.test.ts'], ['out.md']], [[], []], [[], ['notes.md']]])
  })
})

describe('Codex batched scripts (#91)', () => {
  const rollout = (scripts: string[]) => {
    const out: object[] = [{ timestamp: 't0', type: 'event_msg', payload: { type: 'user_message', message: '$review 7' } }]
    // The run's start anchors the review, as in a real coordinator's log.
    ;['text(await tools.exec_command({cmd:"reviewkit run start 7"}));', ...scripts].forEach((input, i) => {
      out.push({ timestamp: `t${i + 1}`, type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: `c${i}`, input } })
      if (input === claimExplain) out.push({ timestamp: `t${i + 1}`, type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: `c${i}`, output: '{"run":"7-1","began":"explain","attempt":"a","spec":{"execution":{"mode":"inline","model":"inherit"}}}' } })
    })
    return readTrace([parseCodexLog(out.map((x) => JSON.stringify(x)).join('\n'), 'rollout.jsonl')], 7, '/repo')!
  }
  const claimExplain = 'text(await tools.exec_command({cmd:"reviewkit work 7-1 --host codex --stage explain"}));'
  // As Codex writes it: the patch is a string literal, its newlines escaped.
  const patch = String.raw`text(await tools.apply_patch("*** Begin Patch\n*** Add File: /repo/.review/pr-7/runs/1/explain.md\n+## What the diff does\n+Saving a task retries once on a timeout.\n*** End Patch"));`
  const readIntent = 'text(await tools.exec_command({cmd:"cat intent.md; cat files.md"}));'

  it('reads an apply_patch in a code-mode script as the write it is, and orders the reads within the script', () => {
    // Codex Standard #5 and #8: the paraphrase first, then the intent, in one script.
    const after = rollout([claimExplain, `${patch}\n${readIntent}`])
    expect(after.calls[2].writes).toEqual(['.review/pr-7/runs/1/explain.md'])
    expect(blindParaphrase(after)).toEqual([])
    // The intent first, in the same script, is still a violation.
    expect(blindParaphrase(rollout([claimExplain, `${readIntent}\n${patch}`]))).toMatchObject([{ rule: 'blind-paraphrase' }])
  })

  it('leaves exclude pathspecs out of what a git command reads', () => {
    // Codex Standard #5 and #7: `-- src ':!**/tests/**'` searched src and left tests out.
    const trace = rollout([String.raw`text(await tools.exec_command({cmd:"git -C /repo grep -n retry HEAD -- packages/database/src ':!**/tests/**' ':^**/*.test.*' ':(exclude)e2e'"}));`])
    expect(trace.calls[1].reads).toEqual(['packages/database/src'])
  })
})

describe('shellCommands', () => {
  it('splits commands, keeps redirect targets apart and skips heredoc bodies', () => {
    const cmds = shellCommands("cd /repo && sed -n '1,20p' \"a b.ts\" 2>&1 | tee out.log\ncat > plan.md <<'EOF'\ncat tests/x.test.ts\nEOF\nwc -l < in.txt")
    expect(cmds.map((c) => c.words)).toEqual([['cd', '/repo'], ['sed', '-n', '1,20p', 'a b.ts'], ['tee', 'out.log'], ['cat'], ['wc', '-l']])
    expect(cmds.flatMap((c) => c.writes)).toEqual(['plan.md'])
    expect(cmds.flatMap((c) => c.reads)).toEqual(['in.txt'])
  })
})
