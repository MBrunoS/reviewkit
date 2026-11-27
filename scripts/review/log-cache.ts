/**
 * Reading a host's session log once (#151). The hosts only append to their
 * logs, and the cache relies on that: each file is read line by line in
 * chunks, and the parser's state after its last complete line is saved in the
 * data folder. The next read restores that state and parses only the bytes
 * appended since; nothing reads a whole log into memory.
 *
 *   - Where: `log-cache/` beside the state database (repo.ts `dbPath`), so a
 *     test's database gets its own. One JSON file per log, named after a hash
 *     of its host and path.
 *   - What: the code that parsed it (a hash of the bundle, or of logs.ts and
 *     this file when run from the sources, so another version of ReviewKit
 *     never reads it), the log's device, inode, size and mtime when saved, the
 *     offset just past its last complete line, fingerprints (hashes) of the
 *     4 KiB at its start and of the 4 KiB before that offset, and the
 *     parser's state there (logs.ts).
 *   - Discarded, and the log parsed from its start, when the file is shorter
 *     than when saved, is another file (inode), has the same size but another
 *     mtime (edited in place), or its bytes at either fingerprint changed;
 *     and when the cache file can't be read, was written by other code, or its
 *     state doesn't restore. An edit in place that also grows the file, and
 *     leaves both fingerprints alone, isn't caught: the hosts don't do that.
 *   - A trailing line without its newline (still being written) is parsed into
 *     the answer, after the state is saved, so the next read parses it again.
 *   - Written atomically (a temporary file, then a rename), so two processes
 *     measuring at once each leave a whole file. Failing to write one only
 *     costs the next read the time. Files untouched for 31 days are deleted,
 *     at most once a day.
 */
import { createHash } from 'node:crypto'
import {
  closeSync, existsSync, fstatSync, lstatSync, mkdirSync, rmdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dbPath } from './repo'

/** Part of the code key below; it changes anyway whenever the code does. */
export const LOG_CACHE_VERSION = 2

/** The sources hashed into the code key when ReviewKit runs from them (tsx, vitest), not from the bundle. */
const PARSER_SOURCES = ['logs.ts', 'log-cache.ts']

const codeKeys = new Map<string, string | null>()

/**
 * What a cache file must have been written by: a hash of the code that parses
 * the logs, and of `values` (constants from other modules the parsers use).
 * From the bundle it is the whole bundle, so any other build, older or newer,
 * parses afresh rather than trusting a state its parsers might not have made.
 * `null` when the code can't be read: then nothing is cached.
 */
export function parserCode(values: string, self = fileURLToPath(import.meta.url)): string | null {
  const known = codeKeys.get(`${self}\u0000${values}`)
  if (known !== undefined) return known
  let key: string | null
  try {
    const files = self.endsWith('.ts') ? PARSER_SOURCES.map((name) => join(dirname(self), name)) : [self]
    const hash = createHash('sha256').update(`${LOG_CACHE_VERSION}\u0000${values}`)
    for (const file of files) hash.update(readFileSync(file))
    key = hash.digest('hex')
  } catch {
    key = null
  }
  codeKeys.set(`${self}\u0000${values}`, key)
  return key
}

/** A host log's parser: fed one decoded line at a time, its state saved as JSON. */
export interface LineParser {
  /** One line, without its newline. `partial`: the file's last line, with no newline yet. */
  text(line: string, partial?: boolean): void
  /** The state after the lines fed so far, as plain JSON data. */
  save(): unknown
}

export interface LogFormat<P extends LineParser> {
  host: string
  fresh(path: string): P
  /** A parser resumed from a saved state. Throws when the state isn't one this version saves. */
  restore(path: string, state: unknown): P
}

/** Bytes of host logs read and parsed by this process, for tests and the benchmark. */
export const logReads = { parsed: 0 }

/** How much of a log one read takes. */
export const LOG_CHUNK = 1 << 20
const PRINT = 4096
const DAY = 24 * 60 * 60 * 1000

/** Beside the state database: `<data folder>/log-cache/`, or next to `REVIEWKIT_STATE_DB` (headless agents get it absolute). */
export function logCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(dirname(dbPath(env)), 'log-cache')
}

/** The names the cache writes, and the only ones it ever deletes: a cache file, its temporary file, the prune stamp. */
const CACHE_NAME = /^[0-9a-f]{32}\.json$/
const TEMP_NAME = /^[0-9a-f]{32}\.json\.\d+\.[0-9a-z]*\.tmp$/
const STAMP = '.pruned'

/** The files in `dir` the log cache wrote, as absolute paths: regular files with its names only. Anything else in the folder isn't the cache's. */
export function logCacheFiles(dir: string): string[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names.filter((name) => CACHE_NAME.test(name) || TEMP_NAME.test(name) || name === STAMP)
    .map((name) => join(resolve(dir), name))
    .filter((path) => {
      try { return lstatSync(path).isFile() } catch { return false }
    })
}

/**
 * Delete the log cache: its own files, then the folder if that left it empty.
 * Never recursive, so a folder that happens to share the name keeps whatever
 * else is in it. Returns what it couldn't delete.
 */
export function removeLogCache(dir: string): string[] {
  const failed: string[] = []
  for (const file of logCacheFiles(dir)) {
    try { unlinkSync(file) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') failed.push(file) }
  }
  try { rmdirSync(dir) } catch { /* gone, or holds files that aren't the cache's */ }
  return failed
}

interface CacheFile {
  code: string
  host: string
  path: string
  dev: string
  ino: string
  /** The file's size and mtime (ns) when saved. */
  size: string
  mtime: string
  end: number
  head: string
  last: string
  state: unknown
}

const cacheFile = (dir: string, host: string, path: string) =>
  join(resolve(dir), `${createHash('sha256').update(`${host}\u0000${path}`).digest('hex').slice(0, 32)}.json`)

function hashRange(fd: number, from: number, to: number): string {
  const buf = Buffer.alloc(to - from)
  let got = 0
  while (got < buf.length) {
    const n = readSync(fd, buf, got, buf.length - got, from + got)
    if (!n) break
    got += n
  }
  return createHash('sha256').update(buf.subarray(0, got)).digest('hex')
}

const headPrint = (fd: number, end: number) => hashRange(fd, 0, Math.min(end, PRINT))
const lastPrint = (fd: number, end: number) => hashRange(fd, Math.max(0, end - PRINT), end)

/** The saved state for this log, if it still describes the file's first `end` bytes. */
function loadCache(file: string, code: string, host: string, path: string, fd: number, st: Stat): CacheFile | undefined {
  let c: Partial<CacheFile>
  try {
    c = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
  if (!c || typeof c !== 'object' || c.code !== code || c.host !== host || c.path !== path) return undefined
  if (c.dev !== String(st.dev) || c.ino !== String(st.ino)) return undefined
  // Shorter than it was: rewritten. The same size, another mtime: edited in place.
  if (typeof c.size !== 'string' || !/^\d+$/.test(c.size) || st.size < BigInt(c.size)) return undefined
  if (st.size === BigInt(c.size) && c.mtime !== String(st.mtimeNs)) return undefined
  if (typeof c.end !== 'number' || !Number.isSafeInteger(c.end) || c.end <= 0 || BigInt(c.end) > st.size) return undefined
  if (c.head !== headPrint(fd, c.end) || c.last !== lastPrint(fd, c.end)) return undefined
  return c as CacheFile
}

interface Stat { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint }

function saveCache(file: string, entry: CacheFile): void {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    // It holds prompts and commands from the logs: readable by the user only, as the logs are.
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 })
    renameSync(tmp, file)
  } catch {
    // A read-only or full data folder: the next read parses the log again.
    try { unlinkSync(tmp) } catch { /* never written */ }
  }
}

/**
 * Feed each complete line from `from` to the end of the file to `onLine`.
 * Lines are split at the newline byte and decoded one by one, so a character
 * split across two chunks is decoded whole. Returns the offset just past the
 * last newline, and the bytes after it.
 */
function scanLines(fd: number, from: number, onLine: (line: string) => void): { end: number; tail: Buffer } {
  const buf = Buffer.allocUnsafe(LOG_CHUNK)
  let pending: Buffer[] = []
  let pos = from
  let end = from
  for (;;) {
    const n = readSync(fd, buf, 0, LOG_CHUNK, pos)
    if (!n) break
    logReads.parsed += n
    const chunk = buf.subarray(0, n)
    let start = 0
    for (let nl = chunk.indexOf(10); nl >= 0; nl = chunk.indexOf(10, start)) {
      if (pending.length) {
        onLine(Buffer.concat([...pending, chunk.subarray(start, nl)]).toString('utf8'))
        pending = []
      } else onLine(chunk.toString('utf8', start, nl))
      start = nl + 1
      end = pos + start
    }
    if (start < n) pending.push(Buffer.from(chunk.subarray(start)))
    pos += n
  }
  return { end, tail: Buffer.concat(pending) }
}

/**
 * One log, parsed: resumed from its cache where that still holds, its new
 * complete lines parsed and the cache saved, then its unfinished last line, if
 * any, parsed into the answer only. Errors reading the log itself are thrown.
 */
export interface LogCache {
  dir: string
  /** `parserCode()`: what a cache file must have been written by. */
  code: string
}

export function readLog<P extends LineParser>(path: string, format: LogFormat<P>, cache: LogCache | null): P {
  const fd = openSync(path, 'r')
  try {
    const st = fstatSync(fd, { bigint: true })
    const file = cache === null ? null : cacheFile(cache.dir, format.host, path)
    const cached = file === null || cache === null ? undefined : loadCache(file, cache.code, format.host, path, fd, st)
    let parser: P | undefined
    if (cached) {
      try {
        parser = format.restore(path, cached.state)
      } catch {
        parser = undefined
      }
    }
    const from = parser ? cached!.end : 0
    const resumed = parser !== undefined
    const p = parser ?? format.fresh(path)
    const { end, tail } = scanLines(fd, from, (line) => p.text(line))
    if (file !== null && cache !== null && end > 0 && (!resumed || end > from)) {
      saveCache(file, {
        code: cache.code, host: format.host, path, dev: String(st.dev), ino: String(st.ino), size: String(st.size), mtime: String(st.mtimeNs),
        end, head: headPrint(fd, end), last: lastPrint(fd, end), state: p.save(),
      })
    }
    if (tail.length) p.text(tail.toString('utf8'), true)
    return p
  } finally {
    closeSync(fd)
  }
}

/** Delete cache files untouched for 31 days, and temporary files left by a crash, at most once a day. */
export function pruneLogCache(dir: string, now = Date.now()): void {
  const stamp = join(dir, STAMP)
  try {
    if (statSync(stamp).mtimeMs > now - DAY) return
  } catch {
    // never pruned, or no cache yet
  }
  for (const p of logCacheFiles(dir)) {
    const temp = TEMP_NAME.test(basename(p))
    if (basename(p) === STAMP) continue
    try {
      const age = now - statSync(p).mtimeMs
      if (age > 31 * DAY || (temp && age > DAY)) unlinkSync(p)
    } catch {
      // removed by another process
    }
  }
  if (!existsSync(dir)) return
  try {
    writeFileSync(stamp, '')
    utimesSync(stamp, new Date(now), new Date(now))
  } catch {
    // read-only: prune again next time
  }
}
