/**
 * What you chose to post or file while reading, kept until the Send step.
 * Nothing here is sent: an entry is only "this finding goes to GitHub when I
 * say so". The Send step previews each one's exact text and asks again.
 *
 * It lives in the config folder (`tui-queue.json` beside settings.json) for the
 * same reason the PR-code consent does (pr-code-consent.ts): an agent session
 * can write a run's workspace and the database, so it must not be able to add
 * to what the person is about to send. Entries are keyed by the repository
 * (repoKey) and the target (`pr-7`), so they survive quitting the TUI.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { repoKey } from '../../review/repo'
import { configDir } from '../../review/settings'

/** `post`: one finding as a PR comment; `issue`: one finding's issue draft; `review`: the whole review as a PR comment. */
export type QueueKind = 'post' | 'issue' | 'review'

export interface QueueEntry {
  kind: QueueKind
  /** The finding as the TUI names it (mergedId). */
  key: string
  /** The run it is posted or filed from. */
  run: string
  /** The finding's id on that run (a post). */
  findingId?: string
  /** The issue draft's file name (an issue). */
  draft?: string
  /** Its title, so the Send step can name it. */
  title: string
  at: string
}

export interface Queue {
  list(target: string): QueueEntry[]
  /** False when it could not be kept (the config folder can't be written): it then lasts only until the TUI quits. */
  add(target: string, entry: QueueEntry): boolean
  remove(target: string, kind: QueueKind, key: string): boolean
  clear(target: string): boolean
  /** Whether the findings list stays open beside the card: the one thing about the screen that is remembered. */
  drawer(): boolean
  setDrawer(open: boolean): void
}

/** A queue that keeps nothing past the process (tests, and where the config folder can't be written). */
export function memoryQueue(seed: Record<string, QueueEntry[]> = {}, drawerOpen = false): Queue {
  const entries = new Map<string, QueueEntry[]>(Object.entries(seed))
  let drawer = drawerOpen
  return {
    list: (target) => [...(entries.get(target) ?? [])],
    add(target, entry) {
      const rest = (entries.get(target) ?? []).filter((e) => !(e.kind === entry.kind && e.key === entry.key))
      entries.set(target, [...rest, entry])
      return true
    },
    remove(target, kind, key) { entries.set(target, (entries.get(target) ?? []).filter((e) => !(e.kind === kind && e.key === key))); return true },
    clear(target) { entries.delete(target); return true },
    drawer: () => drawer,
    setDrawer(open) { drawer = open },
  }
}

interface Saved { queue?: Record<string, Record<string, unknown>>; drawer?: boolean }

export const queuePath = (env: NodeJS.ProcessEnv = process.env): string => join(configDir(env), 'tui-queue.json')

/** A draft is a file name under issues/ (the same rule the report browser reads it by). */
const DRAFT_NAME = /^[A-Za-z0-9_][\w.-]*\.md$/
const RUN_ID = /^[\w.-]+$/

/** What the file says, or nothing when it is missing or is not a JSON object. `damaged` is true for a file that exists but can't be read as one. */
function read(env: NodeJS.ProcessEnv): { saved: Saved; damaged: boolean } {
  let text: string
  try { text = readFileSync(queuePath(env), 'utf8') } catch (error) {
    return { saved: {}, damaged: (error as NodeJS.ErrnoException).code !== 'ENOENT' }
  }
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { saved: parsed as Saved, damaged: false }
  } catch { /* damaged */ }
  return { saved: {}, damaged: true }
}

function write(saved: Saved, damaged: boolean, env: NodeJS.ProcessEnv): void {
  const path = queuePath(env)
  mkdirSync(configDir(env), { recursive: true })
  // A file that could not be read is kept aside, not overwritten: it may hold other repositories' queues.
  if (damaged) { try { renameSync(path, `${path}.damaged`) } catch { /* nothing to keep */ } }
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(saved, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temporary, path)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* not written */ }
    throw error
  }
}

const text = (value: unknown, pattern?: RegExp): value is string => typeof value === 'string' && value.length > 0 && value.length < 500 && (!pattern || pattern.test(value))

/** Entries as the file may hold them, anyone can write it: only well-formed ones, and an issue only with a real draft name. */
export function validEntry(entry: unknown): entry is QueueEntry {
  const e = entry as Partial<QueueEntry> | null
  if (!e || typeof e !== 'object') return false
  if (!text(e.key) || !text(e.run, RUN_ID) || typeof e.title !== 'string' || typeof e.at !== 'string') return false
  if (e.kind === 'issue') return text(e.draft, DRAFT_NAME)
  if (e.kind === 'post') return text(e.findingId)
  return e.kind === 'review' && e.key === 'review'
}

const own = (object: unknown, key: string): unknown =>
  object && typeof object === 'object' && Object.hasOwn(object, key) ? (object as Record<string, unknown>)[key] : undefined

/** The queue of the repository at `root`, read and written in the config folder each time, so two TUIs agree. */
export function fileQueue(root: string, env: NodeJS.ProcessEnv = process.env): Queue {
  let key: string | undefined
  let fallback: Queue | undefined
  const repo = () => (key ??= repoKey(root))
  const entriesOf = (saved: Saved, target: string): QueueEntry[] => {
    const list = own(own(saved.queue, repo()), target)
    return Array.isArray(list) ? list.filter(validEntry) : []
  }
  const list = (target: string) => fallback ? fallback.list(target) : entriesOf(read(env).saved, target)
  /** Change one target's entries and write them; on a write that fails, go on in memory and say so. */
  const change = (target: string, edit: (entries: QueueEntry[]) => QueueEntry[]): boolean => {
    if (fallback) { fallback.clear(target); for (const e of edit(fallback.list(target))) fallback.add(target, e); return false }
    const { saved, damaged } = read(env)
    const next = edit(entriesOf(saved, target))
    const queue = { ...(saved.queue && typeof saved.queue === 'object' ? saved.queue : {}) }
    const mine = { ...(own(queue, repo()) as object | undefined) } as Record<string, unknown>
    mine[target] = next
    queue[repo()] = mine
    try { write({ ...saved, queue }, damaged, env); return true } catch {
      const seed: Record<string, QueueEntry[]> = {}
      for (const name of Object.keys(mine)) seed[name] = entriesOf({ queue: { [repo()]: mine } }, name)
      fallback = memoryQueue(seed, saved.drawer === true)
      return false
    }
  }
  return {
    list,
    add: (target, entry) => change(target, (entries) => [...entries.filter((e) => !(e.kind === entry.kind && e.key === entry.key)), entry]),
    remove: (target, kind, entryKey) => change(target, (entries) => entries.filter((e) => !(e.kind === kind && e.key === entryKey))),
    clear: (target) => change(target, () => []),
    drawer: () => fallback ? fallback.drawer() : read(env).saved.drawer === true,
    setDrawer(open) {
      if (fallback) return fallback.setDrawer(open)
      const { saved, damaged } = read(env)
      try { write({ ...saved, drawer: open }, damaged, env) } catch { /* not remembered */ }
    },
  }
}
