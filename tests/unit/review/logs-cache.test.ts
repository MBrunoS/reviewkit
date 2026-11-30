// Host logs read once (#151): streamed line by line, the parser's state cached
// per file next to the state database, and only appended bytes parsed again.
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeLines, codexLines } from '../../../scripts/dev/bench-logs'
import { ensureRepo, openDb } from '../../../scripts/review/db'
import { LOG_CHUNK, logCacheDir, logCacheFiles, logReads, MAX_SEGMENTS, PARSER_SOURCES, parserCode, pruneLogCache, readLog, removeLogCache, type LogCache } from '../../../scripts/review/log-cache'
import { ClaudeLog, CodexLog, logCache, parseClaudeLog, parseCodexLog, readLogs, type LogStream } from '../../../scripts/review/logs'
import { stageMarker, summarize } from '../../../scripts/review/attribution'
import { keptCommand, keptInput } from '../../../scripts/review/log-reduce'
import { shellLine } from '../../../scripts/review/shell'
import { checkTrace, noPolling, outsideWorkspace, programOf, readTrace, shellCommands, specModes, subagentPlan, traceOf } from '../../../scripts/review/trace-check'
import { repoKey } from '../../../scripts/review/repo'
import { startRun } from '../../../scripts/review/run-lifecycle'
import { collectUsage, UNRECOGNISED_IN_LOGS, UNRECOGNISED_IN_REVIEW } from '../../../scripts/review/usage'

const FIXTURES = join(__dirname, '../../fixtures/traces')
/**
 * For each fixture log, a sha256 of its streams, serialised with sorted keys
 * (`canon`). Ids are paths relative to `tests/fixtures/traces/`. Taken first
 * at 0fc86d5, before the cache, and taken again on purpose at #168, when the
 * parsers began keeping only what attribution and trace-check read
 * (log-reduce.ts): prompts, file contents and most of the output left the
 * streams, so every digest changed. What the streams are for didn't:
 * `RESULTS` holds what `check trace` and the usage summary gave on each
 * fixture before #168, and they must still give it.
 */
const BEFORE: Record<string, string> = JSON.parse(readFileSync(join(__dirname, '../../fixtures/traces-streams.sha256.json'), 'utf8'))
/**
 * For each fixture review (`<host>/<name>`), a sha256 of what check trace and
 * the usage summary made of it at 811eb94, before #168 reduced the streams:
 * the violations, the outside-workspace ones for the run's workspace, the
 * spec modes and subagent stages, the logs, each call's paths, command and
 * stage (not its arguments, hash or output, whose shape #168 changed), and
 * `summarize` with and without a recorded run.
 */
const RESULTS: Record<string, string> = JSON.parse(readFileSync(join(__dirname, '../../fixtures/traces-results.sha256.json'), 'utf8'))

const canon = (x: unknown): string => JSON.stringify(x, (_key, v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v)
const digest = (x: unknown) => createHash('sha256').update(canon(x)).digest('hex')

const files = (dir: string): string[] => readdirSync(dir).sort().flatMap((name) => {
  const path = join(dir, name)
  return statSync(path).isDirectory() ? files(path) : [path]
})

const CLAUDE = { host: 'claude', fresh: (path: string) => new ClaudeLog(path), restore: ClaudeLog.restore }
const CODEX = { host: 'codex', fresh: (path: string) => new CodexLog(path), restore: CodexLog.restore }

let dir: string
let cache: string
let store: LogCache
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-logs-'))
  store = logCache({ REVIEWKIT_STATE_DB: join(dir, 'state.db') })!
  cache = store.dir
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** A log read through the cache, and the bytes that read parsed. */
function read(path: string, host: 'claude' | 'codex' = path.includes('rollout-') ? 'codex' : 'claude', cacheDir: LogCache | null = store) {
  const before = logReads.parsed
  const streams: LogStream[] = host === 'claude' ? readLog(path, CLAUDE, cacheDir).output() : [readLog(path, CODEX, cacheDir).output()]
  return { streams, parsed: logReads.parsed - before }
}
/** The same text parsed whole, as before the cache. */
const whole = (path: string, host: 'claude' | 'codex' = path.includes('rollout-') ? 'codex' : 'claude') => {
  const text = readFileSync(path, 'utf8')
  return host === 'claude' ? parseClaudeLog(text, path) : [parseCodexLog(text, path)]
}
const jsonl = (lines: unknown[]) => lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n'
const cacheFiles = () => readdirSync(cache).filter((name) => name.endsWith('.json')).map((name) => join(cache, name))
const segments = () => readdirSync(cache).filter((name) => name.endsWith('.seg')).sort()
/** Everything the cache holds, as text. */
const cached = () => readdirSync(cache).map((name) => readFileSync(join(cache, name), 'utf8')).join('\n')

describe('the fixture logs', () => {
  it('give check trace and the usage summary the same results as before the streams were reduced (#168)', () => {
    const reviews = files(FIXTURES).reduce((by, path) => {
      const name = path.slice(FIXTURES.length + 1).split('/').slice(0, 2).join('/')
      return by.set(name, [...(by.get(name) ?? []), path])
    }, new Map<string, string[]>())
    expect([...reviews.keys()].sort()).toEqual(Object.keys(RESULTS).sort())
    for (const [name, paths] of reviews) {
      const streams = paths.flatMap((path) => {
        const id = path.slice(FIXTURES.length + 1)
        return name.startsWith('claude/') ? parseClaudeLog(readFileSync(path, 'utf8'), id) : [parseCodexLog(readFileSync(path, 'utf8'), id)]
      })
      const trace = readTrace(streams, 7, '/repo')
      const results = {
        violations: trace && checkTrace(trace), workspace: trace && outsideWorkspace(trace, '/repo/.review/pr-7/runs/1'),
        modes: trace && specModes(trace), plan: trace && subagentPlan(trace), logs: trace?.logs,
        calls: trace?.calls.map(({ input: _input, hash: _hash, result: _result, ...call }) => call),
        usage: summarize(streams, 7), usageRun: summarize(streams, 7, '2026-11-10T12:00:00.500Z', { id: '7-1', mode: 'interactive' }),
      }
      expect(digest(JSON.parse(JSON.stringify(results))), name).toBe(RESULTS[name])
    }
  })

  it('parse the same with no cache, a warm cache and whole', () => {
    const paths = files(FIXTURES)
    expect(paths.length).toBe(Object.keys(BEFORE).length)
    for (const from of paths) {
      const id = from.slice(FIXTURES.length + 1)
      const path = join(dir, 'logs', id)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, readFileSync(from))
      const host = id.startsWith('claude/') ? 'claude' : 'codex'
      const cold = read(path, host)
      expect(cold.parsed).toBe(statSync(path).size)
      const warm = read(path, host)
      expect(warm.parsed).toBe(0)
      expect(warm.streams).toStrictEqual(cold.streams)
      expect(whole(path, host)).toStrictEqual(cold.streams)
      // Ids relative to the fixtures, as BEFORE was taken.
      const relative = JSON.parse(JSON.stringify(cold.streams).replaceAll(`${dir}/logs/`, ''))
      expect(digest(relative), id).toBe(BEFORE[id])
    }
  })
})

describe('appending', () => {
  /** Write `bytes` in the given pieces, reading after each; every read must equal a whole parse of what's there. */
  function appendInPieces(path: string, bytes: Buffer, cuts: number[], host: 'claude' | 'codex') {
    writeFileSync(path, '')
    let at = 0
    for (const cut of [...cuts, bytes.length]) {
      appendFileSync(path, bytes.subarray(at, cut))
      at = cut
      const { streams } = read(path, host)
      expect(streams).toStrictEqual(whole(path, host))
    }
  }

  it('gives the same streams in any split: mid-line and mid-character', () => {
    for (const host of ['claude', 'codex'] as const) {
      const text = (host === 'claude' ? claudeLines('/repo', 40, 3) : codexLines('/repo', 40, 3)).join('\n') + '\n'
      const bytes = Buffer.from(text)
      // Cut one byte into a multi-byte character, inside a line, and at random places.
      const wide = bytes.indexOf(Buffer.from('🎉'))
      expect(wide).toBeGreaterThan(0)
      const newline = bytes.indexOf(10)
      let seed = 5
      const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
      const cuts = [...new Set([1, newline - 3, newline + 1, wide + 1, wide + 3, ...Array.from({ length: 12 }, () => Math.floor(rand() * bytes.length))])]
        .filter((n) => n > 0 && n < bytes.length).sort((a, b) => a - b)
      appendInPieces(join(dir, host === 'claude' ? 'split.jsonl' : 'rollout-split.jsonl'), bytes, cuts, host)
    }
  })

  it('decodes a character that a read chunk splits, and lines longer than a chunk', () => {
    const path = join(dir, 'long.jsonl')
    const line = (text: string) => JSON.stringify({ type: 'user', sessionId: 's', timestamp: 't', message: { content: text } })
    // The emoji's first byte is the last of the first chunk.
    const opening = line('').length - 3
    // A prompt keeps the text before a `--finish` (log-reduce.ts), so each ends with one.
    const first = line(`${'x'.repeat(LOG_CHUNK - 1 - opening)}🎉 after --finish`)
    expect(Buffer.from(first).indexOf(Buffer.from('🎉'))).toBe(LOG_CHUNK - 1)
    writeFileSync(path, jsonl([first, line(`${'é'.repeat(LOG_CHUNK)} --finish`), line('end --finish')]))
    const { streams } = read(path)
    expect(streams).toStrictEqual(whole(path))
    expect(streams[0].events.map((e) => (e.kind === 'prompt' ? e.text.slice(0, -9).slice(-8) : ''))).toEqual(['🎉 after', 'é'.repeat(8), 'end'])
  })

  it('parses only the bytes appended since the last read, and an unfinished last line again until it ends', () => {
    const path = join(dir, 'm.jsonl')
    const lines = claudeLines('/repo', 30, 1)
    writeFileSync(path, jsonl(lines.slice(0, 40)))
    expect(read(path).parsed).toBe(statSync(path).size)
    const more = jsonl(lines.slice(40, 60))
    appendFileSync(path, more)
    expect(read(path).parsed).toBe(Buffer.byteLength(more))
    // A line still being written: read each time, but not saved.
    const half = lines[60].slice(0, 50)
    appendFileSync(path, half)
    expect(read(path).parsed).toBe(Buffer.byteLength(half))
    expect(read(path).parsed).toBe(Buffer.byteLength(half))
    appendFileSync(path, lines[60].slice(50) + '\n')
    const done = read(path)
    expect(done.parsed).toBe(Buffer.byteLength(lines[60]) + 1)
    expect(done.streams).toStrictEqual(whole(path))
    expect(read(path).parsed).toBe(0)
  })

  it('parses a complete last line that has no newline yet', () => {
    const path = join(dir, 'n.jsonl')
    const lines = claudeLines('/repo', 3, 2)
    writeFileSync(path, lines.join('\n'))
    expect(read(path).streams).toStrictEqual(whole(path))
    expect(read(path).streams).toStrictEqual(whole(path))
  })
})

describe('parser state across a save', () => {
  const entry = (over: Record<string, unknown>) => ({ cwd: '/repo', sessionId: 'S', timestamp: '2026-11-10T12:00:00.000Z', ...over })
  const reply = (id: string, output: number, content: unknown[] = []) =>
    entry({ type: 'assistant', uuid: `u-${output}`, message: { id, model: 'claude-opus-4-1', usage: { input_tokens: 10, output_tokens: output }, content } })

  it('Claude: a streamed reply whose usage a later line updates, and a tool result after the call', () => {
    const path = join(dir, 'c.jsonl')
    writeFileSync(path, jsonl([entry({ type: 'user', message: { content: '/review-pr 7' } }), reply('msg_1', 1)]))
    read(path)
    appendFileSync(path, jsonl([reply('msg_1', 50, [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'reviewkit run start 7' } }])]))
    read(path)
    appendFileSync(path, jsonl([entry({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '→ run 7-1, workspace .review/pr-7/runs/1' }] } })]))
    const { streams, parsed } = read(path)
    expect(parsed).toBeLessThan(300)
    expect(streams).toStrictEqual(whole(path))
    const events = streams[0].events
    expect(events.filter((e) => e.kind === 'usage')).toEqual([expect.objectContaining({ msg: 'msg_1', tokens: { input: 10, cacheWrite: 0, cacheRead: 0, output: 50 } })])
    expect(events.find((e) => e.kind === 'call')).toMatchObject({ msg: 'msg_1', result: '→ run 7-1, workspace .review/pr-7/runs/1' })
  })

  it('Claude: the session comes from the first line that names one, even after a save', () => {
    const path = join(dir, 'x', 'subagents', 'agent-1.jsonl')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, jsonl([{ type: 'user', timestamp: 't', message: { content: 'go' } }]))
    expect(read(path).streams[0].session).toBe(join(dir, 'x.jsonl'))
    appendFileSync(path, jsonl([entry({ type: 'user', sessionId: 'later', message: { content: 'again' } }), entry({ type: 'user', sessionId: 'other', message: { content: 'x' } })]))
    const { streams } = read(path)
    expect(streams.map((s) => s.session)).toEqual(['later'])
    expect(streams).toStrictEqual(whole(path))
  })

  it('Codex: cumulative token counts and a shell polled after the save', () => {
    const path = join(dir, 'rollout-1.jsonl')
    const line = (type: string, payload: unknown) => ({ timestamp: '2026-11-10T12:00:00.000Z', type, payload })
    const count = (input: number) => line('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: input / 10 } } })
    writeFileSync(path, jsonl([
      line('session_meta', { id: 't1', cwd: '/repo' }), line('turn_context', { cwd: '/repo', model: 'gpt-5-codex' }),
      line('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"reviewkit run start 7"}', call_id: 'c1' }),
      line('response_item', { type: 'function_call_output', call_id: 'c1', output: 'Wall time: 1 seconds\nProcess running with session ID 5\nOutput:\nstarting' }),
      count(100),
    ]))
    read(path)
    appendFileSync(path, jsonl([
      line('response_item', { type: 'function_call', name: 'write_stdin', arguments: '{"session_id":5,"chars":""}', call_id: 'c2' }),
      line('response_item', { type: 'function_call_output', call_id: 'c2', output: 'Wall time: 1 seconds\nProcess exited with code 0\nOutput:\n→ run 7-1, workspace .review/pr-7/runs/1' }),
      count(100), count(250),
    ]))
    const [stream] = read(path).streams
    expect([stream]).toStrictEqual(whole(path))
    expect(stream).toMatchObject({ session: 't1', thread: 't1', cwd: '/repo' })
    expect(stream.events.filter((e) => e.kind === 'usage').map((e) => e.kind === 'usage' && e.tokens.input)).toEqual([100, 150])
    expect(stream.events.find((e) => e.kind === 'call')).toMatchObject({ result: 'starting\n→ run 7-1, workspace .review/pr-7/runs/1' })
  })
})

describe('a cache that no longer holds', () => {
  const log = (seed: number, turns = 20) => jsonl(claudeLines('/repo', turns, seed))

  it('is dropped when the log shrank', () => {
    const path = join(dir, 'a.jsonl')
    writeFileSync(path, log(1))
    read(path)
    truncateSync(path, 0)
    writeFileSync(path, log(2, 3))
    const again = read(path)
    expect(again.parsed).toBe(statSync(path).size)
    expect(again.streams).toStrictEqual(whole(path))
  })

  it('is dropped when the log was replaced by another file, or rewritten in place', () => {
    const path = join(dir, 'a.jsonl')
    const first = log(1)
    writeFileSync(path, first)
    read(path)
    // Another file, with the same start and more after it.
    writeFileSync(join(dir, 'next'), first + log(3))
    renameSync(join(dir, 'next'), path)
    expect(read(path).parsed).toBe(statSync(path).size)
    // The same file, its start rewritten.
    writeFileSync(path, log(4) + log(5))
    let again = read(path)
    expect(again.parsed).toBe(statSync(path).size)
    expect(again.streams).toStrictEqual(whole(path))
    // The same file and start, the bytes before the saved offset changed.
    const bytes = readFileSync(path)
    bytes[bytes.length - 20] = bytes[bytes.length - 20] === 0x61 ? 0x62 : 0x61
    writeFileSync(path, Buffer.concat([bytes, Buffer.from(log(6))]))
    again = read(path)
    expect(again.parsed).toBe(statSync(path).size)
    expect(again.streams).toStrictEqual(whole(path))
  })

  it('is dropped when the log was edited in place without growing', () => {
    const path = join(dir, 'a.jsonl')
    writeFileSync(path, log(1, 30))
    const before = read(path).streams
    const bytes = readFileSync(path)
    // A token count, between the two fingerprinted 4 KiB windows, the size unchanged.
    const middle = bytes.indexOf('"cache_read_input_tokens":4', bytes.length / 2) + '"cache_read_input_tokens":'.length
    expect(middle).toBeGreaterThan(8192)
    expect(middle).toBeLessThan(bytes.length - 8192)
    bytes.write('5', middle)
    writeFileSync(path, bytes)
    utimesSync(path, new Date(), new Date(Date.now() + 5000))
    const again = read(path)
    expect(again.parsed).toBe(bytes.length)
    expect(again.streams).toStrictEqual(whole(path))
    expect(again.streams).not.toStrictEqual(before)
  })

  it('is parsed again when unreadable, from another version, or its entry, a segment or a record is damaged', () => {
    const path = join(dir, 'a.jsonl')
    writeFileSync(path, log(1))
    const want = read(path).streams
    const [file] = cacheFiles()
    const entry = readFileSync(file, 'utf8')
    const saved = JSON.parse(entry)
    const [segment] = segments()
    const bytes = readFileSync(join(cache, segment))
    /** A segment whose entry was written after it, its size and hash matching: only its records can be wrong. */
    const sealed = (text: string) => {
      writeFileSync(join(cache, segment), text)
      return JSON.stringify({ ...saved, segments: [{ ...saved.segments[0], bytes: Buffer.byteLength(text), hash: createHash('sha256').update(text).digest('base64url') }] })
    }
    // Records are arrays (logs.ts), one a line, each followed by a comma: `[stream, event]`, `[-1, index, event]`; a usage event is `[1, ts, model, input, cacheWrite, cacheRead, output]`.
    const usage = '[1,"","m",1,0,0,0]'
    // Sealed as it was, the segment is trusted.
    writeFileSync(file, sealed(bytes.toString('utf8')))
    expect(read(path).parsed).toBe(0)
    const damaged: [string, () => string][] = [
      ['not JSON', () => '{"v":1,"host":"claude"'],
      ['null', () => 'null'],
      ['another build', () => JSON.stringify({ ...saved, code: 'another build' })],
      ['a bad size', () => JSON.stringify({ ...saved, size: 'x' })],
      ['an offset past the end', () => JSON.stringify({ ...saved, end: saved.end + 5 })],
      ['a state that is not one', () => JSON.stringify({ ...saved, state: 'nonsense' })],
      ['a segment cut short (torn)', () => (writeFileSync(join(cache, segment), bytes.subarray(0, -10)), entry)],
      ['a segment whose bytes changed', () => (writeFileSync(join(cache, segment), Buffer.from(bytes).fill(0x20, 10, 11)), entry)],
      ['a segment missing (merged away by another process)', () => (rmSync(join(cache, segment)), entry)],
      ['a segment the entry names wrongly', () => JSON.stringify({ ...saved, segments: [{ ...saved.segments[0], name: '../a.jsonl' }] })],
      ['a last record without its comma and newline', () => sealed(bytes.toString('utf8').slice(0, -2))],
      ['a record cut short', () => sealed(`${bytes.toString('utf8').slice(0, -12)},\n`)],
      ['an update to an event never made', () => sealed(`${bytes}[-1,99999,${usage}],\n`)],
      ['an update that changes an event’s kind', () => sealed(`${bytes}[-1,1,[0,"","x"]],\n`)],
      ['counts that are not numbers', () => sealed(`${bytes}[0,${usage.replace(',1,', ',"1",')}],\n`)],
      ['an event in a stream never made', () => sealed(`${bytes}[9,${usage}],\n`)],
      ['an event of no kind', () => sealed(`${bytes}[0,[7,""]],\n`)],
      ['a record that is not one', () => sealed(`${bytes}42,\n`)],
    ]
    for (const [what, damage] of damaged) {
      writeFileSync(file, damage())
      const again = read(path)
      expect(again.parsed, what).toBe(statSync(path).size)
      expect(again.streams, what).toStrictEqual(want)
      // A fresh save, of one segment; then the cache as it was, for the next case.
      expect(JSON.parse(readFileSync(file, 'utf8')).segments, what).toHaveLength(1)
      for (const name of segments()) rmSync(join(cache, name))
      writeFileSync(join(cache, segment), bytes)
      writeFileSync(file, entry)
      expect(read(path).parsed, what).toBe(0)
    }
  })

  it('is written by one build only: the code key changes with the parsing code', () => {
    const sources = (name: string, logs: string) => {
      const at = join(dir, name)
      mkdirSync(at)
      for (const file of PARSER_SOURCES) writeFileSync(join(at, file), file === 'logs.ts' ? logs : file)
      return join(at, 'log-cache.ts')
    }
    const a = parserCode('v', sources('a', 'one'))
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(parserCode('v', sources('b', 'one'))).toBe(a)
    expect(parserCode('v', sources('c', 'two'))).not.toBe(a)
    expect(parserCode('w', sources('d', 'one'))).not.toBe(a)
    // From a bundle, the bundle itself.
    writeFileSync(join(dir, 'reviewkit.mjs'), 'one')
    writeFileSync(join(dir, 'other.mjs'), 'two')
    expect(parserCode('v', join(dir, 'reviewkit.mjs'))).not.toBe(parserCode('v', join(dir, 'other.mjs')))
    expect(parserCode('v', join(dir, 'missing.mjs'))).toBeNull()
    // The sources this test runs from.
    expect(store.code).toMatch(/^[0-9a-f]{64}$/)
  })

  it('holds no prompt, written file or output beyond what a rule reads (#168)', () => {
    const path = join(dir, 'w.jsonl')
    const base = { sessionId: 'S', cwd: '/repo', timestamp: '2026-11-10T12:00:00.000Z' }
    let n = 0
    const use = (name: string, input: object) => ({ ...base, type: 'assistant', message: { id: `m${n}`, model: 'claude-opus-4-1',
      usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', id: `toolu_${n++}`, name, input }] } })
    const result = (output: string) => ({ ...base, type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `toolu_${n - 1}`, content: output }] } })
    const paraphrase = '## What the diff does\nSaving a task retries once.'
    writeFileSync(path, jsonl([
      // Only the text just before `--finish` is kept: what the finish pattern can match.
      { ...base, type: 'user', message: { content: `SECRET-PROMPT${' and more'.repeat(20)}, then /review-pr 7 --finish` } },
      use('Write', { file_path: '/repo/src/a.ts', content: 'SECRET-WRITE' }),
      use('Edit', { file_path: '/repo/src/a.ts', old_string: 'SECRET-OLD', new_string: 'SECRET-NEW' }),
      use('Write', { file_path: '/repo/.review/pr-7/runs/1/explain.md', content: paraphrase }),
      use('Bash', { command: "cat > notes.md <<'EOF'\nSECRET-HEREDOC\nEOF\ncat > explain.md <<'EOF'\n## What the diff does\nIt retries.\nEOF" }),
      use('Read', { file_path: '/repo/src/b.ts' }), result('SECRET-OUTPUT\n'.repeat(500)),
      use('Bash', { command: 'reviewkit run start 7' }), result('Standard review.\n→ run 7-1, workspace .review/pr-7/runs/1'),
      use('Task', { description: 'explain', prompt: 'SECRET-SPAWN context\nRun `reviewkit stage spec 7-1 explain` first.' }),
      use('apply_patch', { input: '*** Begin Patch\n*** Add File: /repo/src/c.ts\n+SECRET-PATCH\n*** End Patch' }),
    ]))
    const cold = read(path).streams
    expect(read(path).streams).toStrictEqual(cold)
    expect(cold).toStrictEqual(whole(path))
    const text = cached()
    expect(text).not.toMatch(/SECRET-/)
    // What the rules read is still there: the paraphrases, the finish prompt, the CLI's reply, the spawn prompt's command.
    for (const kept of [JSON.stringify(paraphrase).slice(1, -1), 'It retries.', '/review-pr 7 --finish', 'run 7-1, workspace', 'reviewkit stage spec 7-1 explain']) expect(text).toContain(kept)
    const calls = cold[0].events.filter((e) => e.kind === 'call')
    expect(calls.map((e) => e.kind === 'call' && e.hash !== undefined)).toEqual([true, true, false, true, false, false, true, true])
    expect(calls[0]).toMatchObject({ text: JSON.stringify({ file_path: '/repo/src/a.ts' }) })
  })

  it('tells calls apart by their hash once their contents are left out, so no-polling still counts repeats', () => {
    const path = join(dir, 'p.jsonl')
    const base = { sessionId: 'S', cwd: '/repo', timestamp: '2026-11-10T12:00:00.000Z' }
    const write = (i: number, content: string) => ({ ...base, type: 'assistant', message: { id: `m${i}`, model: 'claude-opus-4-1',
      usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', id: `toolu_${i}`, name: 'Write', input: { file_path: '/repo/a.md', content } }] } })
    const polls = (contents: string[]) => {
      writeFileSync(path, jsonl(contents.map((c, i) => write(i, c))))
      const [stream] = read(path).streams
      return noPolling(traceOf([{ stream, events: stream.events, main: true }], '/repo')).length
    }
    expect(polls(['a', 'b', 'c'])).toBe(0)
    expect(polls(['a', 'a', 'a'])).toBe(1)
  })

  it('never stops a read when it can’t be written', () => {
    const path = join(dir, 'a.jsonl')
    writeFileSync(path, log(1))
    writeFileSync(join(dir, 'blocked'), '')
    expect(read(path, 'claude', { ...store, dir: join(dir, 'blocked') }).streams).toStrictEqual(whole(path))
    expect(read(path, 'claude', { ...store, dir: join(dir, 'blocked', 'deeper') }).streams).toStrictEqual(whole(path))
  })

  it('is pruned after 31 days untouched, at most once a day: entries, their segments, and what no entry lists', () => {
    mkdirSync(cache, { recursive: true })
    const day = 24 * 60 * 60 * 1000
    const now = Date.now()
    const key = (c: string) => c.repeat(32)
    const entry = (c: string, ...listed: string[]) => {
      writeFileSync(join(cache, `${key(c)}.json`), JSON.stringify({ segments: listed.map((name) => ({ name, bytes: 1, hash: 'h' })) }))
      return join(cache, `${key(c)}.json`)
    }
    const segment = (c: string, id: string, ageDays: number) => {
      const p = join(cache, `${key(c)}.${id}.seg`)
      writeFileSync(p, '{}\n')
      utimesSync(p, new Date(now - ageDays * day), new Date(now - ageDays * day))
      return p
    }
    const ago = (p: string, days: number) => utimesSync(p, new Date(now - days * day), new Date(now - days * day))
    // An entry untouched for 32 days: it and its segments go, however recent they are.
    ago(entry('a', `${key('a')}.s1.seg`), 32)
    segment('a', 's1', 0)
    // A fresh entry keeps the segments it lists, however old: they are written once and never touched.
    entry('b', `${key('b')}.s1.seg`)
    segment('b', 's1', 40)
    // Unlisted segments: left by a crash or a lost race. After a day they go; younger, another process may be about to list one.
    segment('b', 's2', 2)
    segment('b', 's3', 0)
    segment('e', 's1', 2) // no entry at all
    const tmp = join(cache, `${key('c')}.json.123.k3x.tmp`)
    writeFileSync(tmp, '{}')
    ago(tmp, 2)
    // Not the cache's names: never touched, however old.
    const others = ['notes.txt', 'old.json', `${key('d')}.json.bak`, `${key('d')}.x.seg.bak`, `${key('d')}.X.seg`].map((n) => join(cache, n))
    for (const p of others) {
      writeFileSync(p, '{}')
      ago(p, 32)
    }
    pruneLogCache(cache, now)
    expect(readdirSync(cache).sort()).toEqual(['.pruned', `${key('b')}.json`, `${key('b')}.s1.seg`, `${key('b')}.s3.seg`, `${key('d')}.X.seg`, `${key('d')}.json.bak`, `${key('d')}.x.seg.bak`, 'notes.txt', 'old.json'])
    ago(entry('a'), 32)
    pruneLogCache(cache, now + day / 2)
    expect(readdirSync(cache)).toContain(`${key('a')}.json`)
    pruneLogCache(cache, now + 2 * day)
    expect(readdirSync(cache)).not.toContain(`${key('a')}.json`)
    expect(readdirSync(cache)).toContain('notes.txt')
  })

  it('is purged by its own names only: entries, segments, temporary files and the stamp', () => {
    const path = join(dir, 'a.jsonl')
    writeFileSync(path, log(1))
    read(path)
    appendFileSync(path, log(2, 2))
    read(path)
    writeFileSync(join(cache, `${'c'.repeat(32)}.json.123.k3x.tmp`), '{}')
    writeFileSync(join(cache, '.pruned'), '')
    writeFileSync(join(cache, 'notes.txt'), 'keep me')
    expect(segments()).toHaveLength(2)
    expect(logCacheFiles(cache)).toHaveLength(5)
    expect(removeLogCache(cache)).toEqual([])
    expect(readdirSync(cache)).toEqual(['notes.txt'])
  })
})

describe('segments', () => {
  const lines = claudeLines('/repo', 400, 7)
  const entryOf = () => JSON.parse(readFileSync(cacheFiles()[0], 'utf8')) as { segments: { name: string; bytes: number }[] }

  it('an append writes a segment of what it added and a small entry, leaving the rest as it was', () => {
    const path = join(dir, 'a.jsonl')
    writeFileSync(path, jsonl(lines.slice(0, 1000)))
    read(path)
    const [first] = segments()
    const was = statSync(join(cache, first))
    appendFileSync(path, jsonl(lines.slice(1000, 1012)))
    const { streams } = read(path)
    expect(streams).toStrictEqual(whole(path))
    const [, added] = segments().includes(first) ? [first, segments().find((s) => s !== first)!] : []
    expect(added).toBeDefined()
    expect(statSync(join(cache, first)).mtimeMs).toBe(was.mtimeMs)
    expect(statSync(join(cache, added!)).size).toBeLessThan(4096)
    expect(statSync(join(cache, added!)).size).toBeLessThan(was.size / 20)
    expect(statSync(cacheFiles()[0]).size).toBeLessThan(2048)
  })

  it('merges segments as they pile up, deletes the ones merged, and the streams stay whole', () => {
    const path = join(dir, 'a.jsonl')
    const lines = claudeLines('/repo', 60, 8)
    writeFileSync(path, jsonl(lines.slice(0, 20)))
    read(path)
    let at = 20
    for (let i = 0; at < lines.length; i++) {
      // Some appends end mid-line, as a host writing its log does.
      const next = Math.min(lines.length, at + 1 + (i % 4))
      appendFileSync(path, jsonl(lines.slice(at, next)) + (next < lines.length && i % 3 === 0 ? lines[next].slice(0, 40) : ''))
      if (next < lines.length && i % 3 === 0) {
        expect(read(path).streams).toStrictEqual(whole(path))
        appendFileSync(path, lines[next].slice(40) + '\n')
        at = next + 1
      } else at = next
      expect(read(path).streams).toStrictEqual(whole(path))
      // Only what the entry lists is on disk, and no more than a few segments.
      expect(segments()).toEqual(entryOf().segments.map((s) => s.name).sort())
      expect(segments().length).toBeLessThanOrEqual(Math.min(MAX_SEGMENTS, 10))
    }
    // A merge concatenates records, so the cache stays within twice the size a fresh one would be: the updates are what it adds.
    const total = entryOf().segments.reduce((n, s) => n + s.bytes, 0)
    writeFileSync(join(dir, 'b.jsonl'), readFileSync(path))
    read(join(dir, 'b.jsonl'))
    const fresh = readdirSync(cache).filter((n) => n.endsWith('.seg') && !entryOf().segments.some((s) => s.name === n))
      .reduce((n, name) => n + statSync(join(cache, name)).size, 0)
    expect(total).toBeLessThan(fresh * 2)
  })

  it('a torn append is caught: the log is parsed again', () => {
    const path = join(dir, 'a.jsonl')
    writeFileSync(path, jsonl(lines.slice(0, 200)))
    read(path)
    appendFileSync(path, jsonl(lines.slice(200, 210)))
    read(path)
    // The entry was renamed into place, but the segment it lists never reached the disk whole.
    const newest = entryOf().segments.at(-1)!.name
    truncateSync(join(cache, newest), 7)
    const again = read(path)
    expect(again.parsed).toBe(statSync(path).size)
    expect(again.streams).toStrictEqual(whole(path))
  })

  it('two processes measuring at once each leave an entry that holds; the loser’s segment is left unlisted and pruned', () => {
    const path = join(dir, 'a.jsonl')
    writeFileSync(path, jsonl(lines.slice(0, 200)))
    read(path)
    const [file] = cacheFiles()
    const before = readFileSync(file)
    // A reads first: it appends a segment and renames its entry.
    appendFileSync(path, jsonl(lines.slice(200, 210)))
    read(path)
    const a = readFileSync(file)
    // B had loaded the entry before A saved, and saves after it, on top of what it loaded.
    writeFileSync(file, before)
    appendFileSync(path, jsonl(lines.slice(210, 220)))
    read(path)
    const b = readFileSync(file)
    expect(segments()).toHaveLength(3)
    // Whichever rename came last, the entry is whole, and a read gives what the log says.
    for (const last of [a, b]) {
      writeFileSync(file, last)
      expect(read(path).streams).toStrictEqual(whole(path))
    }
    // Then the segment the entry doesn't list goes, after a day.
    pruneLogCache(cache, Date.now() + 2 * 24 * 60 * 60 * 1000)
    expect(segments()).toEqual(entryOf().segments.map((s) => s.name).sort())
    expect(read(path).parsed).toBe(0)
  })
})

describe('a repository’s logs', () => {
  const saved = { ...process.env }
  let repo: string
  beforeEach(() => {
    repo = join(dir, 'repo')
    mkdirSync(repo)
    Object.assign(process.env, { REVIEWKIT_STATE_DB: join(dir, 'state.db'), CLAUDE_CONFIG_DIR: join(dir, 'claude'), CODEX_HOME: join(dir, 'codex') })
  })
  afterEach(() => {
    for (const key of ['REVIEWKIT_STATE_DB', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
  const claudeLog = () => join(dir, 'claude', 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'), 'main.jsonl')
  const codexLog = () => join(dir, 'codex', 'sessions', '2026', '11', '10', 'rollout-1.jsonl')

  it('are cached next to the state database', () => {
    expect(logCacheDir({ REVIEWKIT_STATE_DB: '/x/state.db' })).toBe('/x/log-cache')
    expect(logCacheDir({ REVIEWKIT_DATA_DIR: '/data' })).toBe('/data/log-cache')
    // A headless agent gets the database's absolute path, so it caches in the same place.
    expect(logCacheDir({ REVIEWKIT_STATE_DB: join(logCacheDir({ REVIEWKIT_DATA_DIR: '/data' }), '..', 'state.db') })).toBe('/data/log-cache')
    mkdirSync(dirname(claudeLog()), { recursive: true })
    writeFileSync(claudeLog(), jsonl(claudeLines(repo, 3, 1)))
    readLogs(repo)
    expect(readdirSync(join(dir, 'log-cache')).filter((n) => n.endsWith('.json'))).toHaveLength(1)
  })

  it('count the lines no accessor recognises, and only those, and report them as a collection gap', () => {
    mkdirSync(dirname(claudeLog()), { recursive: true })
    mkdirSync(dirname(codexLog()), { recursive: true })
    const base = { cwd: repo, sessionId: 'S', timestamp: '2026-11-10T12:00:00.000Z' }
    writeFileSync(claudeLog(), jsonl([
      { ...base, type: 'user', message: { content: '/review-pr 7' } },
      // ignored, but known
      { type: 'summary', summary: 'x', leafUuid: 'u' }, { type: 'file-history-snapshot', messageId: 'm', snapshot: {} }, { ...base, type: 'system', content: 'x' }, '',
      // not recognised
      'not json', '42', { ...base, message: { content: 'no type' } }, { ...base, type: 'assistant' },
      { ...base, type: 'assistant', message: { id: 'm1', model: 'claude-opus-4-1', usage: { tokens_in: 5 }, content: [] } },
    ]) + '{"type":"assis')
    const line = (type: string, payload: unknown) => ({ timestamp: '2026-11-10T12:00:00.000Z', type, payload })
    writeFileSync(codexLog(), jsonl([
      line('session_meta', { id: 't1', cwd: repo }), line('turn_context', { cwd: repo, model: 'gpt-5-codex' }),
      line('response_item', { type: 'reasoning', encrypted_content: 'x' }), line('event_msg', { type: 'agent_message', message: 'x' }),
      line('event_msg', { type: 'token_count', info: null }), line('compacted', { message: 'x' }),
      // not recognised
      line('event_msg', { type: 'token_count', info: { total_token_usage: { in: 5 } } }), line('response_item', 'text'), { type: 'event_msg' },
    ]))
    const { unrecognised, streams } = readLogs(repo)
    expect(unrecognised).toBe(5 + 3)
    // The reply with usage it can't read still counts as a reply.
    expect(streams[0].events.filter((e) => e.kind === 'usage')).toHaveLength(1)
    // The same, warm.
    expect(readLogs(repo).unrecognised).toBe(8)
  })

  it("count a subagent log of the review that gave nothing, every line unrecognised, and fall back to every log's count for one tied to nothing", () => {
    mkdirSync(dirname(claudeLog()), { recursive: true })
    writeFileSync(claudeLog(), jsonl(claudeLines(repo, 30, 1)))
    // The review's session is main.jsonl's: its subagent's log, in a format we don't read.
    const agent = join(dirname(claudeLog()), 'main', 'subagents', 'agent-a.jsonl')
    mkdirSync(dirname(agent), { recursive: true })
    writeFileSync(agent, jsonl(Array.from({ length: 5 }, (_, i) => ({ type: 'assistant', cwd: repo, uuid: `x${i}`, timestamp: '2026-11-10T12:00:00.000Z' }))))
    const db = openDb(process.env.REVIEWKIT_STATE_DB!)
    const started = startRun(db, { repo: ensureRepo(db, repoKey(repo)), pr: 7, root: repo, base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, previous: null, skip: {} })
    if (!('started' in started)) throw new Error('expected a new run')
    expect(readLogs(repo).unrecognised).toBe(5)
    let c = collectUsage(db, started.started)
    expect(c.summary).not.toBeNull()
    expect(c.gaps).toContain(UNRECOGNISED_IN_REVIEW)
    expect(c.gaps).not.toContain(UNRECOGNISED_IN_LOGS)
    expect(c.unrecognisedLines).toBe(5)
    // The same lines in a log of another session, by its sessionId: tied to nothing of the review's.
    rmSync(agent)
    const stray = join(dirname(claudeLog()), 'stray.jsonl')
    writeFileSync(stray, jsonl(Array.from({ length: 2 }, () => ({ type: 'assistant', cwd: repo, sessionId: 'elsewhere' }))))
    c = collectUsage(db, started.started)
    expect(c.gaps).toContain(UNRECOGNISED_IN_LOGS)
    expect(c.gaps).not.toContain(UNRECOGNISED_IN_REVIEW)
    expect(c.unrecognisedLines).toBe(2)
    db.close()
  })

  it("report unrecognised lines in the review's own logs, else in all of them, in a gap with no number in it", () => {
    mkdirSync(dirname(claudeLog()), { recursive: true })
    const review = claudeLines(repo, 30, 1)
    const other = join(dirname(claudeLog()), 'other.jsonl')
    const base = { cwd: repo, sessionId: 'unrelated', timestamp: '2026-11-10T13:00:00.000Z' }
    writeFileSync(other, jsonl([{ ...base, type: 'user', message: { content: 'hi' } }, 'junk', 'junk', 'junk',
      { ...base, type: 'assistant', message: { id: 'o1', model: 'claude-opus-4-1', usage: { input_tokens: 40, output_tokens: 1 }, content: [] } }]))
    writeFileSync(claudeLog(), jsonl([...review.slice(0, 10), 'not json', ...review.slice(10)]))
    const db = openDb(process.env.REVIEWKIT_STATE_DB!)
    const started = startRun(db, { repo: ensureRepo(db, repoKey(repo)), pr: 7, root: repo, base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, previous: null, skip: {} })
    if (!('started' in started)) throw new Error('expected a new run')
    const run = started.started
    const gaps = (c: ReturnType<typeof collectUsage>) => c.gaps.filter((g) => g === UNRECOGNISED_IN_REVIEW || g === UNRECOGNISED_IN_LOGS)
    let c = collectUsage(db, run)
    expect(c.summary).not.toBeNull()
    expect(gaps(c)).toEqual([UNRECOGNISED_IN_REVIEW])
    expect(c.unrecognisedLines).toBe(1)
    // Only the unrelated session's lines: no gap for this review.
    writeFileSync(claudeLog(), jsonl(review))
    c = collectUsage(db, run)
    expect(gaps(c)).toEqual([])
    expect(c.unrecognisedLines).toBeUndefined()
    // No review in the logs: then every log's count, which may be why.
    rmSync(claudeLog())
    c = collectUsage(db, run)
    expect(c.summary).toBeNull()
    expect(gaps(c)).toEqual([UNRECOGNISED_IN_LOGS])
    expect(c.unrecognisedLines).toBe(3)
    db.close()
  })

  it('a second measurement of a run parses only what was appended', () => {
    mkdirSync(dirname(claudeLog()), { recursive: true })
    mkdirSync(dirname(codexLog()), { recursive: true })
    const claude = claudeLines(repo, 60, 1)
    const codex = codexLines(repo, 60, 1)
    writeFileSync(claudeLog(), jsonl(claude.slice(0, 100)))
    writeFileSync(codexLog(), jsonl(codex.slice(0, 100)))
    const db = openDb(process.env.REVIEWKIT_STATE_DB!)
    const started = startRun(db, { repo: ensureRepo(db, repoKey(repo)), pr: 7, root: repo, base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, previous: null, skip: {} })
    if (!('started' in started)) throw new Error('expected a new run')
    const run = started.started
    let before = logReads.parsed
    const first = collectUsage(db, run)
    expect(logReads.parsed - before).toBe(statSync(claudeLog()).size + statSync(codexLog()).size)
    expect(first.summary?.rows.length).toBeGreaterThan(0)
    const more = [jsonl(claude.slice(100)), jsonl(codex.slice(100))]
    appendFileSync(claudeLog(), more[0])
    appendFileSync(codexLog(), more[1])
    before = logReads.parsed
    const second = collectUsage(db, run)
    expect(logReads.parsed - before).toBe(Buffer.byteLength(more[0]) + Buffer.byteLength(more[1]))
    // The same counts a read with no cache gives.
    rmSync(logCacheDir(), { recursive: true })
    expect(collectUsage(db, run).summary).toEqual(second.summary)
    expect(second.summary!.total.tokens.cacheRead).toBeGreaterThan(first.summary!.total.tokens.cacheRead)
    db.close()
  })
})

describe('what a call keeps (#168 review)', () => {
  let n = 0
  const row = (type: string, payload: unknown) => ({ timestamp: `2026-11-10T12:00:${String(n++).padStart(2, '0')}.000Z`, type, payload })
  const exec = (id: string, cmd: string, output: string) => [
    row('response_item', { type: 'function_call', name: 'exec_command', call_id: id, arguments: JSON.stringify({ cmd }) }),
    row('response_item', { type: 'function_call_output', call_id: id, output: `Wall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n${output}` }),
    row('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 100 * n, cached_input_tokens: 0, output_tokens: n } } }),
  ]
  const claim = '{"run":"7-1","began":"explain","attempt":"a","status":"claimed","spec":{"execution":{"mode":"subagent","model":"inherit"}}}'
  /** A Codex review that starts, then claims explain through `cmd`: the claim must still move the review to explain. */
  const claimedThrough = (cmd: string) => {
    n = 0
    const path = join(dir, `rollout-${Math.random().toString(36).slice(2)}.jsonl`)
    writeFileSync(path, jsonl([
      row('session_meta', { id: 't1', cwd: '/repo' }), row('turn_context', { cwd: '/repo', model: 'gpt-5-codex' }),
      row('event_msg', { type: 'user_message', message: '$review-pr 7' }),
      ...exec('c0', 'reviewkit run start 7', '→ run 7-1, workspace .review/pr-7/runs/1'),
      ...exec('c1', cmd, claim),
    ]))
    const { streams } = read(path, 'codex')
    expect(streams).toStrictEqual(whole(path, 'codex'))
    return streams
  }

  it.each([
    ['a script a heredoc writes, run after', "cat > /tmp/go.sh <<'EOF'\nreviewkit work 7-1 --host codex\nEOF\nbash /tmp/go.sh"],
    ['a heredoc a wrapped shell runs', "timeout 600 bash <<'EOF' > /tmp/out.log\nreviewkit work 7-1 --host codex\nEOF"],
    ['a shift in arithmetic, not a heredoc', 'echo $((1<<2)) > /tmp/n.txt\nreviewkit work 7-1 --host codex'],
  ])('keeps a CLI command in %s, so attribution and check trace still see the claim', (_what, cmd) => {
    const streams = claimedThrough(cmd)
    expect(summarize(streams, 7)!.rows.map((r) => r.stage)).toContain('explain')
    expect(specModes(readTrace(streams, 7, '/repo')!)).toEqual({ explain: 'subagent' })
  })

  it('reads a shift in arithmetic as no heredoc, and still the commands substituted in it', () => {
    const shift = shellCommands('echo $((1 << 2)) > n.txt\nreviewkit work 7-1')
    expect(shift.some((c) => c.heredocs)).toBe(false)
    expect(shift.flatMap((c) => c.writes)).toEqual(['n.txt'])
    expect(shift.at(-1)!.words).toEqual(['reviewkit', 'work', '7-1'])
    // A read inside `$(…)` in arithmetic is still a read: blind-paraphrase sees it.
    expect(shellCommands('n=$(( $(wc -l < .review/pr-7/runs/1/intent.md) + 1 ))').flatMap((c) => c.reads)).toEqual(['.review/pr-7/runs/1/intent.md'])
    // A `$((` never closed changes nothing: the heredoc is one, as before.
    expect(shellCommands('echo $((1 <<EOF\nx\nEOF').flatMap((c) => c.heredocs ?? [])).toEqual(['x'])
  })

  it('runs past timeout, nohup and xargs, and their options, to the program', () => {
    expect([
      'timeout -k 5 600 bash -c x', 'nohup bash x', 'xargs -n 1 rm', 'timeout 10 nohup sleep 5',
      'timeout --signal KILL 60 cat x', 'timeout --kill-after 5 60 cat x', 'timeout --signal=KILL 60 cat x', 'xargs --max-args 1 cat', 'xargs --max-args=1 cat', 'xargs -- cat',
    ].map((line) => programOf(shellCommands(line)[0].words).program))
      .toEqual(['bash', 'bash', 'rm', 'sleep', 'cat', 'cat', 'cat', 'cat', 'cat', 'cat'])
  })

  it('reduces a script in any argv shape, as a command line', () => {
    const script = "cat > notes.md <<EOF\nSECRET\nEOF\n"
    for (const command of [['timeout', '600', 'bash', '-lc', script], ['env', 'bash', '-lc', script], ['bash', '-e', '-c', script], ['ksh', '-c', script]]) {
      const kept = JSON.stringify(keptInput('shell', { command }))
      expect(kept, command.join(' ')).not.toContain('SECRET')
      expect(kept).toContain('cat > notes.md <<EOF')
    }
    // ksh's script is read as a command line, as bash's is.
    expect(shellCommands(shellLine({ command: ['ksh', '-c', 'cat a.md'] })!)[0].words).toEqual(['cat', 'a.md'])
  })

  it('keeps an echo or printf into a file when its arguments, together, are a CLI command', () => {
    const line = 'echo reviewkit stage begin 7-1 explain >> /tmp/go.sh && bash /tmp/go.sh'
    expect(keptCommand(line)).toBe(line)
    expect(stageMarker(JSON.stringify({ command: keptCommand(line) }), 7)).toBe('explain')
    expect(keptCommand("printf '%s' SECRET >> /tmp/go.sh")).toBe('printf   >> /tmp/go.sh')
  })

  it('keeps nothing of arguments it fails to reduce, rather than failing the log', () => {
    const broken = new Proxy({}, { get: () => { throw new Error('unreadable') } })
    expect(keptInput('Bash', broken)).toEqual({})
  })

  it('follows heredocs that shells run only so deep, and a log nested past it still parses', () => {
    const depth = 3000
    let cmd = 'echo SECRET > notes.md\nreviewkit work 7-1'
    for (let i = depth; i > 0; i--) cmd = `bash <<'E${i}'\n${cmd}\nE${i}`
    expect(() => keptCommand(cmd)).not.toThrow()
    const path = join(dir, 'deep.jsonl')
    const base = { sessionId: 'S', cwd: '/repo', timestamp: '2026-11-10T12:00:00.000Z' }
    writeFileSync(path, jsonl([
      { ...base, type: 'assistant', message: { id: 'm0', model: 'claude-opus-4-1', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', id: 't0', name: 'Bash', input: { command: cmd } }] } },
      { ...base, type: 'user', message: { content: 'after --finish' } },
    ]))
    const { streams } = read(path)
    expect(streams).toStrictEqual(whole(path))
    expect(streams[0].events.map((e) => e.kind)).toEqual(['usage', 'call', 'prompt'])
    expect(cached()).not.toContain('SECRET')
    expect(cached()).toContain('reviewkit work 7-1')
  })

  it('keeps no written content from a Codex shell patch, a spawn message, printf or echo into a file, or a heredoc fed to another program', () => {
    n = 0
    const path = join(dir, 'rollout-secret.jsonl')
    const patch = '*** Begin Patch\n*** Add File: /repo/src/a.ts\n+SECRET-PATCH\n*** End Patch'
    const call = (id: string, name: string, args: unknown) => row('response_item', { type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) })
    writeFileSync(path, jsonl([
      row('session_meta', { id: 't1', cwd: '/repo' }),
      call('c1', 'shell', { command: ['apply_patch', patch] }),
      call('c2', 'shell', { command: ['bash', '-lc', `apply_patch <<'EOF'\n${patch}\nEOF`] }),
      call('c3', 'spawn_agent', { message: 'SECRET-SPAWN context\nRun `reviewkit stage spec 7-1 explain` first.' }),
      call('c4', 'exec_command', { cmd: "printf '%s\\n' 'SECRET-PRINTF' > notes.md; echo SECRET-ECHO >> log.txt" }),
      call('c5', 'exec_command', { cmd: "cat <<'EOF' | tee notes.md\nSECRET-TEE\nEOF" }),
      call('c6', 'exec_command', { cmd: "python3 - <<'EOF'\nopen('f', 'w').write('SECRET-PYTHON')\nEOF" }),
      call('c7', 'exec_command', { cmd: "printf '## What the diff does\\nIt retries.\\n' > .review/pr-7/runs/1/explain.md" }),
    ]))
    const [stream] = read(path, 'codex').streams
    expect([stream]).toStrictEqual(whole(path, 'codex'))
    expect(cached()).not.toMatch(/SECRET-/)
    // What the rules read is kept: the patch's files, the spawn's command, where each write goes, and the paraphrase.
    for (const e of stream.events.slice(0, 2)) expect(e.kind === 'call' && e.text).toContain('*** Add File: /repo/src/a.ts')
    const { calls } = traceOf([{ stream, events: stream.events, main: true }], '/repo')
    expect(calls.slice(3).map((c) => c.writes)).toEqual([['notes.md', 'log.txt'], ['notes.md'], [], ['.review/pr-7/runs/1/explain.md']])
    expect(cached()).toContain('reviewkit stage spec 7-1 explain')
    expect(calls[6].command).toContain('It retries.')
  })

  it('keeps the start of the output of calls that run the CLI, the older review/context.ts included, and not of a shell reading "$f"', () => {
    n = 0
    const path = join(dir, 'rollout-out.jsonl')
    const long = `PR #7 has no commits since the last completed review (abc).\n${'x'.repeat(2500)}`
    writeFileSync(path, jsonl([
      row('session_meta', { id: 't1', cwd: '/repo' }),
      ...exec('c1', 'cat "$f"', 'SECRET-FILE\n'.repeat(300)),
      ...exec('c2', 'node review/context.ts 7 --since-last', long),
      ...exec('c3', '"$cli" work 7-1 --host codex', `${'y'.repeat(2500)}\n${claim}`),
    ]))
    const [stream] = read(path, 'codex').streams
    const results = stream.events.flatMap((e) => (e.kind === 'call' ? [e.result ?? ''] : []))
    expect(results[0]).toBe('')
    expect(results[1]).toMatch(/^PR #7 has no commits since the last completed review \(abc\)\.\nx+$/)
    expect(results[1]).toHaveLength(2000)
    expect(results[2]).toBe(`${'y'.repeat(2000)}\n${claim}`)
    // A legacy start that built nothing starts no review.
    expect(summarize([stream], 7)).toBeNull()
  })
})
