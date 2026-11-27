/**
 * Reading a host's session log once (#151). Logs only grow, so each file is
 * read line by line in chunks, and the parser's state after its last complete
 * line is saved in the data folder. The next read restores that state and
 * parses only the bytes appended since; nothing reads a whole log into memory.
 *
 *   - Where: `$REVIEWKIT_STATE_DB.logs/` when the state database's path is
 *     overridden (the tests), else `log-cache/` in the data folder (repo.ts).
 *     One JSON file per log, named after a hash of its host and path.
 *   - What: the log's device and inode, the offset just past its last complete
 *     line, hashes of the 4 KiB at its start and of the 4 KiB before that
 *     offset, and the parser's state there (logs.ts).
 *   - Discarded, and the log parsed from its start, when the file is shorter
 *     than the offset, is another file (inode), or its bytes at either hashed
 *     place changed, and when the cache file can't be read, is from another
 *     cache version, or its state doesn't restore.
 *   - A trailing line without its newline (still being written) is parsed into
 *     the answer, after the state is saved, so the next read parses it again.
 *   - Written atomically (a temporary file, then a rename), so two processes
 *     measuring at once each leave a whole file. Failing to write one only
 *     costs the next read the time. Files untouched for 31 days are deleted,
 *     at most once a day.
 */
import { createHash } from 'node:crypto'
import {
  closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { dataDir } from './repo'

/** Bumped whenever the saved state's shape or the parsers' output changes, so older caches are parsed again. */
export const LOG_CACHE_VERSION = 1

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

export function logCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.REVIEWKIT_STATE_DB ? `${env.REVIEWKIT_STATE_DB}.logs` : join(dataDir(env), 'log-cache')
}

interface CacheFile {
  v: number
  host: string
  path: string
  dev: string
  ino: string
  end: number
  head: string
  last: string
  state: unknown
}

const cacheFile = (dir: string, host: string, path: string) =>
  join(dir, `${createHash('sha256').update(`${host}\u0000${path}`).digest('hex').slice(0, 32)}.json`)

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
function loadCache(file: string, host: string, path: string, fd: number, st: { dev: bigint; ino: bigint; size: bigint }): CacheFile | undefined {
  let c: Partial<CacheFile>
  try {
    c = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
  if (!c || typeof c !== 'object' || c.v !== LOG_CACHE_VERSION || c.host !== host || c.path !== path) return undefined
  if (c.dev !== String(st.dev) || c.ino !== String(st.ino)) return undefined
  if (typeof c.end !== 'number' || !Number.isSafeInteger(c.end) || c.end <= 0 || BigInt(c.end) > st.size) return undefined
  if (c.head !== headPrint(fd, c.end) || c.last !== lastPrint(fd, c.end)) return undefined
  return c as CacheFile
}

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
export function readLog<P extends LineParser>(path: string, format: LogFormat<P>, cacheDir: string | null): P {
  const fd = openSync(path, 'r')
  try {
    const st = fstatSync(fd, { bigint: true })
    const file = cacheDir === null ? null : cacheFile(cacheDir, format.host, path)
    const cached = file === null ? undefined : loadCache(file, format.host, path, fd, st)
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
    if (file !== null && end > 0 && (!resumed || end > from)) {
      saveCache(file, {
        v: LOG_CACHE_VERSION, host: format.host, path, dev: String(st.dev), ino: String(st.ino),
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
  const stamp = join(dir, '.pruned')
  try {
    if (statSync(stamp).mtimeMs > now - DAY) return
  } catch {
    // never pruned, or no cache yet
  }
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.endsWith('.json') && !name.endsWith('.tmp')) continue
    const p = join(dir, name)
    try {
      const age = now - statSync(p).mtimeMs
      if (age > 31 * DAY || (name.endsWith('.tmp') && age > DAY)) unlinkSync(p)
    } catch {
      // removed by another process
    }
  }
  try {
    writeFileSync(stamp, '')
    utimesSync(stamp, new Date(now), new Date(now))
  } catch {
    // read-only: prune again next time
  }
}
