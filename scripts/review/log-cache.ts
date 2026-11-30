/**
 * Reading a host's session log once (#151). The hosts only append to their
 * logs, and the cache relies on that: each file is read line by line in
 * chunks, and what the parser made of it up to its last complete line is saved
 * in the data folder. The next read restores that and parses only the bytes
 * appended since; nothing reads a whole log into memory.
 *
 *   - Where: `log-cache/` beside the state database (repo.ts `dbPath`), so a
 *     test's database gets its own. Per log, named after a hash of its host and
 *     path (`<hash>`): an entry, `<hash>.json`, and the segments it lists,
 *     `<hash>.<id>.seg`.
 *   - What: the parser's records (logs.ts: the events it made, as reduced by
 *     log-reduce.ts, and later changes to them) in segments, one JSON record a
 *     line, each followed by a comma, each segment written once and never
 *     changed. The entry holds the rest,
 *     small and rewritten at each save: the code that parsed the log (a hash of
 *     the bundle, or of the parser's sources when run from them, so another
 *     version of ReviewKit never reads it), the log's device, inode, size and
 *     mtime when saved, the offset just past its last complete line,
 *     fingerprints (hashes) of the 4 KiB at its start and of the 4 KiB before
 *     that offset, the parser's state there (offsets, counts, running shells),
 *     and each segment's name, size and hash (#168).
 *   - A save after an append writes one new segment with the records since the
 *     last, then the entry: kilobytes, not the whole state. Segments are
 *     merged when the newest grow to half of the one before (so there are
 *     only a few, and each record is rewritten a few times at most), or when
 *     there are more than `MAX_SEGMENTS`.
 *   - Discarded, and the log parsed from its start, when the file is shorter
 *     than when saved, is another file (inode), has the same size but another
 *     mtime (edited in place), or its bytes at either fingerprint changed;
 *     and when the entry can't be read, was written by other code, lists a
 *     segment that is missing or whose size or hash differ (a torn write), or
 *     its records don't restore. An edit in place that also grows the file, and
 *     leaves both fingerprints alone, isn't caught: the hosts don't do that.
 *   - A trailing line without its newline (still being written) is parsed into
 *     the answer, after the state is saved, so the next read parses it again.
 *   - Two processes measuring at once: a segment gets a name no other process
 *     uses and is complete before the entry that lists it is renamed into
 *     place, so each entry on disk describes segments that were whole when it
 *     was written; the last rename wins, and the other's new segment is left
 *     unlisted. A segment one process merged away while another still lists it
 *     is missing for that one's readers: they parse the log again. Failing to
 *     write only costs the next read the time.
 *   - Pruned at most once a day: an entry untouched for 31 days and its
 *     segments, a segment no entry lists (a crash, a lost race) and temporary
 *     files, each after a day.
 */
import { createHash } from 'node:crypto'
import {
  closeSync, existsSync, fstatSync, lstatSync, mkdirSync, rmdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dbPath } from './repo'

/** Part of the code key below; it changes anyway whenever the code does. */
export const LOG_CACHE_VERSION = 3

/** The sources hashed into the code key when ReviewKit runs from them (tsx, vitest), not from the bundle. */
export const PARSER_SOURCES = ['logs.ts', 'log-reduce.ts', 'shell.ts', 'log-cache.ts']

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

/** A host log's parser: fed one decoded line at a time, saved as records and a small state, all plain JSON data. */
export interface LineParser {
  /** One line, without its newline. `partial`: the file's last line, with no newline yet. */
  text(line: string, partial?: boolean): void
  /**
   * The records of what changed since the last save or restore (`whole`:
   * since the start), to append to the cache, and the state to keep beside
   * them, as it stands now. Marks everything saved.
   */
  save(whole: boolean): { state: unknown; records: unknown[] }
}

export interface LogFormat<P extends LineParser> {
  host: string
  fresh(path: string): P
  /** A parser resumed from a saved state and every record saved before it, in order. Throws when they aren't what this version saves. */
  restore(path: string, state: unknown, records: unknown[]): P
}

/** Bytes of host logs read and parsed by this process, for tests and the benchmark. */
export const logReads = { parsed: 0 }

/** How much of a log one read takes. */
export const LOG_CHUNK = 1 << 20
const PRINT = 4096
const DAY = 24 * 60 * 60 * 1000
/** More segments than this are merged into one, whatever their sizes. */
export const MAX_SEGMENTS = 16

/** Beside the state database: `<data folder>/log-cache/`, or next to `REVIEWKIT_STATE_DB` (headless agents get it absolute). */
export function logCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(dirname(dbPath(env)), 'log-cache')
}

/** The names the cache writes, and the only ones it ever deletes: an entry, a segment, an entry's temporary file, the prune stamp. */
const ENTRY_NAME = /^([0-9a-f]{32})\.json$/
const SEGMENT_NAME = /^([0-9a-f]{32})\.[0-9a-z]+\.seg$/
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
  return names.filter((name) => ENTRY_NAME.test(name) || SEGMENT_NAME.test(name) || TEMP_NAME.test(name) || name === STAMP)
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

interface Segment {
  name: string
  bytes: number
  hash: string
}

interface Entry {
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
  /** In the order their records were written. */
  segments: Segment[]
  state: unknown
}

/** A log's key: its entry is `<key>.json`, its segments `<key>.<id>.seg`. */
const keyOf = (host: string, path: string) => createHash('sha256').update(`${host}\u0000${path}`).digest('hex').slice(0, 32)

const digest = (data: Buffer) => createHash('sha256').update(data).digest('base64url')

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

interface Stat { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint }

/** The segments an entry lists, by names this log's segments can have: what a fresh save replaces. Nothing when it doesn't parse. */
function listed(raw: unknown, key: string): Segment[] {
  const segments = typeof raw === 'object' && raw !== null ? (raw as Partial<Entry>).segments : undefined
  if (!Array.isArray(segments)) return []
  return segments.filter((s): s is Segment => typeof s === 'object' && s !== null && typeof s.name === 'string' &&
    SEGMENT_NAME.exec(s.name)?.[1] === key && Number.isSafeInteger(s.bytes) && s.bytes > 0 && typeof s.hash === 'string')
}

/** A saved entry that still describes the file's first `end` bytes, with its segments' bytes and records. */
interface Loaded { entry: Entry; data: Buffer[]; records: unknown[] }

/**
 * The entry for this log, if it is this code's and still describes the file
 * (`loaded`), and the segments it lists either way (`old`), which a fresh
 * save supersedes.
 */
function loadCache(dir: string, key: string, code: string, host: string, path: string, fd: number, st: Stat): { loaded?: Loaded; old: Segment[] } {
  let c: Partial<Entry>
  try {
    c = JSON.parse(readFileSync(join(dir, `${key}.json`), 'utf8'))
  } catch {
    return { old: [] }
  }
  const old = listed(c, key)
  if (!c || typeof c !== 'object' || c.code !== code || c.host !== host || c.path !== path) return { old }
  if (c.dev !== String(st.dev) || c.ino !== String(st.ino)) return { old }
  // Shorter than it was: rewritten. The same size, another mtime: edited in place.
  if (typeof c.size !== 'string' || !/^\d+$/.test(c.size) || st.size < BigInt(c.size)) return { old }
  if (st.size === BigInt(c.size) && c.mtime !== String(st.mtimeNs)) return { old }
  if (typeof c.end !== 'number' || !Number.isSafeInteger(c.end) || c.end <= 0 || BigInt(c.end) > st.size) return { old }
  if (!Array.isArray(c.segments) || old.length !== c.segments.length) return { old }
  if (c.head !== headPrint(fd, c.end) || c.last !== lastPrint(fd, c.end)) return { old }
  const data: Buffer[] = []
  for (const s of old) {
    let bytes: Buffer
    try {
      bytes = readFileSync(join(dir, s.name))
    } catch {
      return { old } // merged away by another process, or deleted
    }
    // Torn: cut short, or not the bytes the entry was written after.
    if (bytes.length !== s.bytes || bytes[bytes.length - 2] !== 44 || bytes[bytes.length - 1] !== 10 || digest(bytes) !== s.hash) return { old }
    data.push(bytes)
  }
  let records: unknown[]
  try {
    // One record a line, each followed by a comma: together, the elements of one array. ASCII (`ascii`).
    const text = Buffer.concat(data).toString('latin1')
    records = text ? JSON.parse(`[${text.slice(0, -2)}]`) : []
  } catch {
    return { old }
  }
  return { loaded: { entry: c as Entry, data, records }, old }
}

/**
 * JSON text with every character past ASCII escaped (`\u00e9`): the same
 * JSON, which decodes to a one-byte string that parses about a third faster.
 */
const ascii = (json: string) => json.replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

/** A new segment: a name no other process writes, created, never overwritten. Throws when it can't be written whole. */
function writeSegment(dir: string, key: string, data: Buffer): Segment {
  const name = `${key}.${Date.now().toString(36)}${process.pid.toString(36)}${Math.random().toString(36).slice(2, 8)}.seg`
  // Created here or not at all: a name another process took is left alone (EEXIST throws before anything is ours).
  const fd = openSync(join(dir, name), 'wx', 0o600)
  try {
    writeFileSync(fd, data)
  } catch (e) {
    closeSync(fd)
    try { unlinkSync(join(dir, name)) } catch { /* already gone */ }
    throw e
  }
  closeSync(fd)
  return { name, bytes: data.length, hash: digest(data) }
}

/**
 * How many of the last segments to merge: those that, newest first, are at
 * least half of the ones after them together, so sizes grow geometrically
 * from the newest back; all of them past `MAX_SEGMENTS`.
 */
function toMerge(sizes: number[]): number {
  if (sizes.length > MAX_SEGMENTS) return sizes.length
  let n = 1
  let after = sizes.at(-1) ?? 0
  while (n < sizes.length && sizes[sizes.length - 1 - n] <= 2 * after) after += sizes[sizes.length - 1 - n++]
  return n
}

/**
 * Save what the parser made since `base` (all of it when there is none): a
 * segment of its new records, merged with the last ones if they've grown
 * close, then the entry, atomically. Segments no longer listed are deleted
 * after. Failing to write leaves the cache as it was.
 */
function saveCache(dir: string, key: string, header: Omit<Entry, 'segments' | 'state'>, p: LineParser, base: Loaded | undefined, old: Segment[]): void {
  const { state, records } = p.save(!base)
  const segments = base ? [...base.entry.segments] : []
  const data = base ? [...base.data] : []
  let written: string | undefined
  const tmp = join(dir, `${key}.json.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`)
  try {
    // It holds commands and paths from the logs: readable by the user only, as the logs are.
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (records.length) {
      const bytes = Buffer.from(ascii(records.map((r) => `${JSON.stringify(r)},\n`).join('')), 'latin1')
      // The new records alone, or merged with the last segments into one.
      const n = toMerge([...segments.map((s) => s.bytes), bytes.length])
      const segment = writeSegment(dir, key, n > 1 ? Buffer.concat([...data.slice(1 - n), bytes]) : bytes)
      written = segment.name
      segments.splice(segments.length + 1 - n, n - 1, segment)
    }
    const entry: Entry = { ...header, segments, state }
    writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 })
    renameSync(tmp, join(dir, `${key}.json`))
  } catch {
    // A read-only or full data folder: the next read parses the log again.
    for (const name of [written, basename(tmp)]) if (name) try { unlinkSync(join(dir, name)) } catch { /* never written */ }
    return
  }
  const kept = new Set(segments.map((s) => s.name))
  for (const s of [...old, ...(base?.entry.segments ?? [])]) {
    if (!kept.has(s.name)) try { unlinkSync(join(dir, s.name)) } catch { /* already gone */ }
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
    const dir = cache === null ? null : resolve(cache.dir)
    const key = keyOf(format.host, path)
    const { loaded, old } = dir === null || cache === null ? { old: [] } : loadCache(dir, key, cache.code, format.host, path, fd, st)
    let parser: P | undefined
    if (loaded) {
      try {
        parser = format.restore(path, loaded.entry.state, loaded.records)
      } catch {
        parser = undefined
      }
    }
    const base = parser ? loaded : undefined
    const from = base ? base.entry.end : 0
    const p = parser ?? format.fresh(path)
    const { end, tail } = scanLines(fd, from, (line) => p.text(line))
    if (dir !== null && cache !== null && end > 0 && (!base || end > from)) {
      saveCache(dir, key, {
        code: cache.code, host: format.host, path, dev: String(st.dev), ino: String(st.ino), size: String(st.size), mtime: String(st.mtimeNs),
        end, head: headPrint(fd, end), last: lastPrint(fd, end),
      }, p, base, old)
    }
    if (tail.length) p.text(tail.toString('utf8'), true)
    return p
  } finally {
    closeSync(fd)
  }
}

/**
 * At most once a day: delete entries untouched for 31 days and their
 * segments, and, after a day, segments no entry lists (left by a crash or by
 * the process that lost a race) and temporary files.
 */
export function pruneLogCache(dir: string, now = Date.now()): void {
  const stamp = join(dir, STAMP)
  try {
    if (statSync(stamp).mtimeMs > now - DAY) return
  } catch {
    // never pruned, or no cache yet
  }
  const age = (p: string) => {
    try { return now - statSync(p).mtimeMs } catch { return -1 }
  }
  const remove = (p: string) => {
    try { unlinkSync(p) } catch { /* removed by another process */ }
  }
  const files = logCacheFiles(dir)
  const inUse = new Set<string>()
  const expired = new Set<string>()
  for (const p of files) {
    const key = ENTRY_NAME.exec(basename(p))?.[1]
    if (key === undefined) continue
    if (age(p) > 31 * DAY) {
      remove(p)
      expired.add(key)
      continue
    }
    try {
      for (const s of listed(JSON.parse(readFileSync(p, 'utf8')), key)) inUse.add(s.name)
    } catch {
      // unreadable: its segments are no one's
    }
  }
  for (const p of files) {
    const name = basename(p)
    const segment = SEGMENT_NAME.exec(name)
    if (segment && expired.has(segment[1])) remove(p)
    else if ((segment && !inUse.has(name)) || TEMP_NAME.test(name)) {
      if (age(p) > DAY) remove(p)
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
