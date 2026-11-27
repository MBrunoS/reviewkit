// Host logs read once (#151): streamed line by line, the parser's state cached
// per file next to the state database, and only appended bytes parsed again.
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeLines, codexLines } from '../../../scripts/dev/bench-logs'
import { ensureRepo, openDb } from '../../../scripts/review/db'
import { LOG_CHUNK, logCacheDir, logReads, parserCode, pruneLogCache, readLog, type LogCache } from '../../../scripts/review/log-cache'
import { ClaudeLog, CodexLog, logCache, parseClaudeLog, parseCodexLog, readLogs, type LogStream } from '../../../scripts/review/logs'
import { repoKey } from '../../../scripts/review/repo'
import { startRun } from '../../../scripts/review/run-lifecycle'
import { collectUsage, UNRECOGNISED_IN_LOGS, UNRECOGNISED_IN_REVIEW } from '../../../scripts/review/usage'

const FIXTURES = join(__dirname, '../../fixtures/traces')
/**
 * For each fixture log, a sha256 of its streams as parsed before the cache:
 * by `parseClaudeLog` / `parseCodexLog` at 0fc86d5, which read the whole file
 * into a line array, serialised with sorted keys (`canon`). Ids are paths
 * relative to `tests/fixtures/traces/`.
 */
const BEFORE: Record<string, string> = JSON.parse(readFileSync(join(__dirname, '../../fixtures/traces-streams.sha256.json'), 'utf8'))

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

describe('the fixture logs', () => {
  it('parse the same with no cache, a warm cache and whole, as they parsed before the cache', () => {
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
    const first = line(`${'x'.repeat(LOG_CHUNK - 1 - opening)}🎉 after`)
    expect(Buffer.from(first).indexOf(Buffer.from('🎉'))).toBe(LOG_CHUNK - 1)
    writeFileSync(path, jsonl([first, line('é'.repeat(LOG_CHUNK)), line('end')]))
    const { streams } = read(path)
    expect(streams).toStrictEqual(whole(path))
    expect(streams[0].events.map((e) => (e.kind === 'prompt' ? e.text.slice(-8) : ''))).toEqual(['🎉 after', 'é'.repeat(8), 'end'])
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

  it('is parsed again when unreadable, from another version, or its state is damaged', () => {
    const path = join(dir, 'a.jsonl')
    writeFileSync(path, log(1))
    const want = read(path).streams
    const [file] = cacheFiles()
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    const damaged = [
      '{"v":1,"host":"claude"',
      'null',
      JSON.stringify({ ...saved, code: 'another build' }),
      JSON.stringify({ ...saved, size: 'x' }),
      JSON.stringify({ ...saved, end: saved.end + 5 }),
      JSON.stringify({ ...saved, state: { ...saved.state, usage: [['msg_0', 0, 9999]] } }),
      JSON.stringify({ ...saved, state: { ...saved.state, streams: [{ id: 'x', events: [{ kind: 'usage', ts: '', model: 'm', tokens: { input: '1' } }] }] } }),
      JSON.stringify({ ...saved, state: 'nonsense' }),
    ]
    for (const text of damaged) {
      writeFileSync(file, text)
      const again = read(path)
      expect(again.parsed, text.slice(0, 60)).toBe(statSync(path).size)
      expect(again.streams).toStrictEqual(want)
    }
  })

  it('is written by one build only: the code key changes with the parsing code', () => {
    const sources = (name: string, logs: string) => {
      const at = join(dir, name)
      mkdirSync(at)
      writeFileSync(join(at, 'logs.ts'), logs)
      writeFileSync(join(at, 'log-cache.ts'), 'cache')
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

  it('keeps a call’s input once, not again as its text', () => {
    const path = join(dir, 'w.jsonl')
    const content = 'x'.repeat(200_000)
    writeFileSync(path, jsonl([{ type: 'assistant', sessionId: 'S', timestamp: 't', message: { id: 'm', model: 'claude-opus-4-1',
      usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', id: 'toolu_1', name: 'Write', input: { file_path: '/repo/a', content } }] } }]))
    const cold = read(path).streams
    const [file] = cacheFiles()
    expect(statSync(file).size).toBeLessThan(content.length * 1.2)
    expect(read(path).streams).toStrictEqual(cold)
    expect(cold[0].events.find((e) => e.kind === 'call')).toMatchObject({ text: JSON.stringify({ file_path: '/repo/a', content }) })
  })

  it('never stops a read when it can’t be written', () => {
    const path = join(dir, 'a.jsonl')
    writeFileSync(path, log(1))
    writeFileSync(join(dir, 'blocked'), '')
    expect(read(path, 'claude', { ...store, dir: join(dir, 'blocked') }).streams).toStrictEqual(whole(path))
    expect(read(path, 'claude', { ...store, dir: join(dir, 'blocked', 'deeper') }).streams).toStrictEqual(whole(path))
  })

  it('is pruned after 31 days untouched, at most once a day', () => {
    mkdirSync(cache, { recursive: true })
    const day = 24 * 60 * 60 * 1000
    const now = Date.now()
    const name = (c: string) => `${c.repeat(32)}.json`
    const old = join(cache, name('a'))
    const fresh = join(cache, name('b'))
    const tmp = join(cache, `${name('c')}.123.k3x.tmp`)
    // Not the cache's names: never touched, however old.
    const others = ['notes.txt', 'old.json', `${name('d')}.bak`].map((n) => join(cache, n))
    for (const p of [old, fresh, tmp, ...others]) writeFileSync(p, '{}')
    for (const p of [old, ...others]) utimesSync(p, new Date(now - 32 * day), new Date(now - 32 * day))
    utimesSync(tmp, new Date(now - 2 * day), new Date(now - 2 * day))
    pruneLogCache(cache, now)
    expect(readdirSync(cache).sort()).toEqual(['.pruned', name('b'), `${name('d')}.bak`, 'notes.txt', 'old.json'])
    writeFileSync(old, '{}')
    utimesSync(old, new Date(now - 32 * day), new Date(now - 32 * day))
    pruneLogCache(cache, now + day / 2)
    expect(readdirSync(cache)).toContain(name('a'))
    pruneLogCache(cache, now + 2 * day)
    expect(readdirSync(cache)).not.toContain(name('a'))
    expect(readdirSync(cache)).toContain('notes.txt')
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
