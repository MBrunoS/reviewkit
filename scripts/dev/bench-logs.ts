/**
 * Measure how long reading the host logs takes (#151): wall time and peak RSS
 * of the commands that measure a run's usage, on a large synthetic set of
 * Claude Code and Codex logs. Not part of the CLI bundle.
 *
 *   pnpm exec tsx scripts/dev/bench-logs.ts [--bundle dist/reviewkit.mjs ...] [--mb 400] [--append-mb 4] [--repeat 3] [--keep]
 *
 * Everything lives in a fresh temp folder (its own repository, state
 * database, CLAUDE_CONFIG_DIR, CODEX_HOME and HOME), deleted at the end unless
 * --keep. One run is seeded with a token budget. Each bundle is timed on
 * `next <run> --json` (a budget checkpoint), `status <run> --verbose` and
 * `status <run> --verbose --json` (what the TUI's progress screen runs every 15
 * s): with no log cache, with a warm cache and nothing appended, and after
 * --append-mb were appended across the logs. Pass several --bundle to compare
 * builds, e.g. the base commit's `dist/reviewkit.mjs` extracted with `git archive`.
 * The TUI wants its measurement within `TUI_MS` (#168): the last lines say
 * whether each bundle's warm one was.
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { ensureRepo, openDb } from '../review/db'
import { repoKey } from '../review/repo'
import { startRun } from '../review/run-lifecycle'

const SESSION = '5f0c2e9a-4b1d-4c3e-9a7f-2d8e6b1c0a93'

/** Deterministic noise, so two runs of the benchmark read the same bytes. */
function rng(seed: number) {
  let s = seed >>> 0
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32)
}

function filler(rand: () => number, bytes: number): string {
  const words = ['const', 'return', 'import', 'reviewkit', 'function', 'test', 'expect', 'value', 'é', 'naïve', '→', '日本', 'emoji 🎉']
  let out = ''
  while (out.length < bytes) out += (rand() < 0.08 ? '\n' : ' ') + words[Math.floor(rand() * words.length)]
  return out
}

/**
 * Lines shaped like Claude Code's: prompts, a streamed reply logged as two
 * lines sharing a message id (the second updating its usage), tool calls and
 * their results, sidechain entries, and lines the parser ignores.
 */
export function claudeLines(cwd: string, turns: number, seed: number, first = 0): string[] {
  const rand = rng(seed)
  const base = { cwd, sessionId: SESSION, version: '2.0.37', gitBranch: 'main', isSidechain: false }
  const ts = (i: number) => new Date(Date.UTC(2026, 10, 10, 12) + i * 1000).toISOString()
  const lines: string[] = []
  for (let t = first; t < first + turns; t++) {
    const side = rand() < 0.15 ? { isSidechain: true, agentId: `a${t % 3}` } : {}
    if (t === 0) {
      lines.push(JSON.stringify({ ...base, type: 'user', uuid: 'u-start', timestamp: ts(0), message: { role: 'user', content: '/review-pr 7' } }))
    } else if (rand() < 0.05) {
      lines.push(JSON.stringify({ ...base, type: 'user', uuid: `p${t}`, timestamp: ts(t), message: { role: 'user', content: [{ type: 'text', text: filler(rand, 300) }] } }))
    }
    if (rand() < 0.03) lines.push(JSON.stringify({ type: 'file-history-snapshot', messageId: `m${t}`, snapshot: { trackedFileBackups: {}, timestamp: ts(t) } }))
    const id = `msg_${t}`
    const usage = (out: number) => ({ input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 40_000 + t, output_tokens: out })
    const command = t === 0 ? 'reviewkit run start 7' : rand() < 0.5 ? `cat src/file-${t}.ts` : `rg -n "value" src | head -${t % 50}`
    lines.push(JSON.stringify({ ...base, ...side, type: 'assistant', uuid: `a${t}`, requestId: `req_${t}`, timestamp: ts(t),
      message: { id, role: 'assistant', model: 'claude-opus-4-1', usage: usage(1), content: [{ type: 'thinking', thinking: filler(rand, 1500 + rand() * 3000), signature: 'x'.repeat(400) }] } }))
    lines.push(JSON.stringify({ ...base, ...side, type: 'assistant', uuid: `b${t}`, requestId: `req_${t}`, timestamp: ts(t),
      message: { id, role: 'assistant', model: 'claude-opus-4-1', usage: usage(80 + (t % 200)), content: [{ type: 'tool_use', id: `toolu_${t}`, name: 'Bash', input: { command, description: 'look' } }] } }))
    const output = t === 0 ? 'Standard review: 412 changed source lines.\n→ run 7-1, workspace .review/pr-7/runs/1' : filler(rand, 1000 + rand() * 25_000)
    lines.push(JSON.stringify({ ...base, ...side, type: 'user', uuid: `r${t}`, timestamp: ts(t),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${t}`, content: output }] }, toolUseResult: { stdout: output, stderr: '' } }))
  }
  return lines
}

/**
 * Lines shaped like a Codex rollout: session_meta, turn contexts, reasoning,
 * exec_command calls with native output, write_stdin polls of a running
 * shell, cumulative token counts, and messages the parser ignores.
 */
export function codexLines(cwd: string, turns: number, seed: number, first = 0): string[] {
  const rand = rng(seed)
  const ts = (i: number) => new Date(Date.UTC(2026, 10, 10, 12) + i * 1000).toISOString()
  const line = (i: number, type: string, payload: unknown) => JSON.stringify({ timestamp: ts(i), type, payload })
  const lines: string[] = []
  if (first === 0) {
    lines.push(line(0, 'session_meta', { id: `019a7c2e-${seed}`, timestamp: ts(0), cwd, originator: 'codex_cli_rs', cli_version: '0.58.0', source: 'cli' }))
    lines.push(line(0, 'turn_context', { cwd, model: 'gpt-5-codex', approval_policy: 'on-request' }))
    lines.push(line(0, 'event_msg', { type: 'user_message', message: '$review-pr 7' }))
  }
  for (let t = first; t < first + turns; t++) {
    lines.push(line(t, 'response_item', { type: 'reasoning', summary: [], encrypted_content: 'gAAA'.repeat(500 + Math.floor(rand() * 500)) }))
    const poll = t % 7 === 6
    if (poll) {
      lines.push(line(t, 'response_item', { type: 'function_call', name: 'write_stdin', arguments: JSON.stringify({ session_id: 1000 + t - 1, chars: '' }), call_id: `call_${t}` }))
      lines.push(line(t, 'response_item', { type: 'function_call_output', call_id: `call_${t}`,
        output: `Wall time: 1.0 seconds\nProcess exited with code 0\nOutput:\n${filler(rand, 500)}\n→ run 7-1, workspace .review/pr-7/runs/1` }))
    } else {
      const running = t % 7 === 5
      lines.push(line(t, 'response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: `sed -n 1,200p src/file-${t}.ts`, workdir: cwd }), call_id: `call_${t}` }))
      lines.push(line(t, 'response_item', { type: 'function_call_output', call_id: `call_${t}`,
        output: `Wall time: 0.2 seconds\n${running ? `Process running with session ID ${1000 + t}` : 'Process exited with code 0'}\nOutput:\n${filler(rand, 1000 + rand() * 25_000)}` }))
    }
    lines.push(line(t, 'event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 4000 * (t + 1), cached_input_tokens: 3500 * (t + 1), output_tokens: 80 * (t + 1) } } }))
    if (rand() < 0.1) lines.push(line(t, 'event_msg', { type: 'agent_message', message: filler(rand, 400) }))
  }
  return lines
}

/** Write lines to `path` until it holds about `bytes`; returns the turns written. */
function writeLog(path: string, make: (first: number, turns: number) => string[], bytes: number): number {
  const fd = openSync(path, 'w')
  let size = 0
  let turns = 0
  try {
    while (size < bytes) {
      const text = make(turns, 50).join('\n') + '\n'
      writeSync(fd, text)
      size += Buffer.byteLength(text)
      turns += 50
    }
  } finally {
    closeSync(fd)
  }
  return turns
}

interface Sample { wall: number; rss: number }

function measure(bundle: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, preload: string, out: string): Sample {
  const started = process.hrtime.bigint()
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', pathToFileURL(preload).href, bundle, ...args],
    { cwd, env: { ...env, BENCH_RSS_OUT: out }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const wall = Number(process.hrtime.bigint() - started) / 1e6
  if (r.status !== 0 && !(args[0] === 'status' && r.status === 1)) throw new Error(`${args.join(' ')} exited ${r.status}: ${r.stderr}`)
  return { wall, rss: JSON.parse(readFileSync(out, 'utf8')).maxRSS / 1024 }
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

/** How long the TUI's measurement may take, warm, before the progress screen feels it. */
const TUI_MS = 300

function main() {
  const { values } = parseArgs({ options: {
    bundle: { type: 'string', multiple: true }, mb: { type: 'string', default: '400' }, 'append-mb': { type: 'string', default: '4' },
    repeat: { type: 'string', default: '3' }, keep: { type: 'boolean', default: false },
  } })
  const bundles = (values.bundle?.length ? values.bundle : ['dist/reviewkit.mjs']).map((b) => resolve(b))
  const totalMb = Number(values.mb)
  const appendMb = Number(values['append-mb'])
  const repeat = Number(values.repeat)
  const dir = mkdtempSync(join(resolve(tmpdir()), 'reviewkit-bench-'))
  try {
    const repo = join(dir, 'repo')
    mkdirSync(repo)
    spawnSync('git', ['init', '--quiet', repo])
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: join(dir, 'home'), TMPDIR: join(dir, 'tmp'), XDG_DATA_HOME: join(dir, 'home', 'data'),
      REVIEWKIT_STATE_DB: join(dir, 'state.db'), REVIEWKIT_CONFIG_DIR: join(dir, 'config'),
      CLAUDE_CONFIG_DIR: join(dir, 'claude'), CODEX_HOME: join(dir, 'codex'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    }
    for (const d of [env.HOME!, env.TMPDIR!]) mkdirSync(d, { recursive: true })
    const db = openDb(env.REVIEWKIT_STATE_DB!)
    const result = startRun(db, { repo: ensureRepo(db, repoKey(repo)), pr: 7, root: repo, base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, previous: null, skip: {} })
    db.close()
    if (!('started' in result)) throw new Error('expected a new run')
    const run = result.started
    mkdirSync(join(repo, run.workspace), { recursive: true })
    // The budget, set before there is any usage to refuse it by.
    const set = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundles[0], 'budget', run.id, '--continue', '50_000_000', '--json'], { cwd: repo, env, encoding: 'utf8' })
    if (set.status !== 0) throw new Error(`budget: ${set.stderr}`)

    // About 60% Claude Code, 40% Codex, in files of about 25 MB.
    const claudeDir = join(env.CLAUDE_CONFIG_DIR!, 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'))
    const codexDir = join(env.CODEX_HOME!, 'sessions', '2026', '11', '10')
    mkdirSync(join(claudeDir, SESSION, 'subagents'), { recursive: true })
    mkdirSync(codexDir, { recursive: true })
    const perFile = 25 * 1024 * 1024
    const files: { path: string; host: 'claude' | 'codex'; turns: number; seed: number }[] = []
    const count = Math.max(2, Math.round(totalMb * 1024 * 1024 / perFile))
    for (let i = 0; i < count; i++) {
      const host = i % 5 < 3 ? 'claude' : 'codex'
      const path = host === 'claude'
        ? i === 0 ? join(claudeDir, `${SESSION}.jsonl`) : i % 2 ? join(claudeDir, SESSION, 'subagents', `agent-${i}.jsonl`) : join(claudeDir, `session-${i}.jsonl`)
        : join(codexDir, `rollout-2026-11-10T12-00-00-${i}.jsonl`)
      const make = (first: number, turns: number) => (host === 'claude' ? claudeLines(repo, turns, i + 1, first) : codexLines(repo, turns, i + 1, first))
      files.push({ path, host, seed: i + 1, turns: writeLog(path, make, Math.min(perFile, totalMb * 1024 * 1024 / count)) })
    }
    const logBytes = files.reduce((n, f) => n + statSync(f.path).size, 0)
    const append = () => {
      for (const f of files) {
        const before = statSync(f.path).size
        let text = ''
        while (Buffer.byteLength(text) < appendMb * 1024 * 1024 / files.length) {
          text += (f.host === 'claude' ? claudeLines(repo, 5, f.seed, f.turns) : codexLines(repo, 5, f.seed, f.turns)).join('\n') + '\n'
          f.turns += 5
        }
        appendFileSync(f.path, text)
        if (statSync(f.path).size <= before) throw new Error('append failed')
      }
    }

    const preload = join(dir, 'rss.mjs')
    writeFileSync(preload, "import { writeFileSync } from 'node:fs'\nprocess.on('exit', () => writeFileSync(process.env.BENCH_RSS_OUT, JSON.stringify(process.resourceUsage())))\n")

    const commands: [string, string[]][] = [
      ['`next <run> --json` (budget checkpoint)', ['next', run.id, '--json']],
      ['`status <run> --verbose`', ['status', run.id, '--verbose']],
      ['`status <run> --verbose --json` (TUI)', ['status', run.id, '--verbose', '--json']],
    ]
    // Both bundles' caches: beside the state database (this build), or `<db>.logs` (the first cached build, 6906cc2).
    const caches = [join(dir, 'log-cache'), join(dir, 'state.db.logs')]
    const clearCache = () => caches.forEach((c) => rmSync(c, { recursive: true, force: true }))
    const rows: string[] = []
    const verdicts: string[] = []
    console.error(`${files.length} logs, ${(logBytes / 1024 / 1024).toFixed(0)} MB, in ${dir}`)
    for (const bundle of bundles) {
      for (const [label, args] of commands) {
        const out = join(dir, 'rss.json')
        const cold: Sample[] = []
        const warm: Sample[] = []
        const appended: Sample[] = []
        for (let i = 0; i < repeat; i++) {
          clearCache()
          cold.push(measure(bundle, args, repo, env, preload, out))
          warm.push(measure(bundle, args, repo, env, preload, out))
          append()
          appended.push(measure(bundle, args, repo, env, preload, out))
        }
        const cell = (s: Sample[]) => `${(median(s.map((x) => x.wall)) / 1000).toFixed(2)} s, ${median(s.map((x) => x.rss)).toFixed(0)} MB`
        const cacheBytes = caches.filter(existsSync).length ? Number(spawnSync('du', ['-sb', ...caches.filter(existsSync)], { encoding: 'utf8' }).stdout.split('\t')[0]) : 0
        rows.push(`| ${bundle.replace(process.cwd() + '/', '')} | ${label} | ${cell(cold)} | ${cell(warm)} | ${cell(appended)} | ${(cacheBytes / 1024 / 1024).toFixed(0)} MB |`)
        if (args.includes('--json') && args[0] === 'status') {
          const ms = median(warm.map((x) => x.wall))
          verdicts.push(`${bundle.replace(process.cwd() + '/', '')}: the TUI's measurement, warm, took ${ms.toFixed(0)} ms: ${ms < TUI_MS ? 'within' : 'over'} its ${TUI_MS} ms.`)
        }
        console.error(rows[rows.length - 1])
      }
    }
    const finalBytes = files.reduce((n, f) => n + statSync(f.path).size, 0)
    console.log(`Logs: ${files.length} files (${files.filter((f) => f.host === 'claude').length} Claude Code, ${files.filter((f) => f.host === 'codex').length} Codex), ` +
      `${(logBytes / 1024 / 1024).toFixed(0)} MB at the start, ${(finalBytes / 1024 / 1024).toFixed(0)} MB at the end; ${appendMb} MB appended before each "appended" sample. ` +
      `Medians of ${repeat}; wall time and peak RSS.\n`)
    console.log('| Bundle | Command | No cache | Warm cache, nothing appended | Warm cache, appended | Cache size |')
    console.log('| --- | --- | --- | --- | --- | --- |')
    rows.forEach((row) => console.log(row))
    console.log('')
    verdicts.forEach((line) => console.log(line))
  } finally {
    if (values.keep) console.error(`kept ${dir}`)
    else rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main()
