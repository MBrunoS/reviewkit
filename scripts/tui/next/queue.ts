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
export type QueueKind = 'post' | 'issue' | 'whole'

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

/** How a comment lands on the PR: a comment, or a review that approves or asks for changes (post.ts's ReviewEvent). */
export type Verdict = 'comment' | 'approve' | 'request-changes'
export const VERDICTS: readonly Verdict[] = ['comment', 'approve', 'request-changes']

/**
 * What the Send step has set for the one comment a target's queued findings
 * become: its verdict, and the text you wrote in your editor in place of the
 * generated one. `keys` are the queued items the text was written for: when
 * the selection changes, the text no longer fits and is dropped (textOf).
 */
export interface Compose {
  event: Verdict
  text?: string
  keys?: string[]
}

export const NO_COMPOSE: Compose = { event: 'comment' }

/** The edited text, only while the selection it was written for is the one queued now. */
export function textOf(compose: Compose, entries: readonly QueueEntry[]): string | undefined {
  if (compose.text === undefined) return undefined
  const now = selectionKeys(entries)
  return compose.keys && compose.keys.length === now.length && compose.keys.every((key, i) => key === now[i]) ? compose.text : undefined
}

/** The queued items that make up the comment, in a fixed order: findings by key, and the whole report. */
export function selectionKeys(entries: readonly QueueEntry[]): string[] {
  return entries.filter((entry) => entry.kind !== 'issue').map((entry) => `${entry.kind}:${entry.key}`).sort()
}

export interface Queue {
  list(target: string): QueueEntry[]
  /** False when it could not be kept (the config folder can't be written): it then lasts only until the TUI quits. */
  add(target: string, entry: QueueEntry): boolean
  remove(target: string, kind: QueueKind, key: string): boolean
  clear(target: string): boolean
  /** The verdict and edited text of a target's comment. */
  compose(target: string): Compose
  /** Keep a target's compose settings (no argument: forget them). */
  setCompose(target: string, compose?: Compose): boolean
  /** The run a target's review was finished at without posting, when it was: a newer run reopens it. */
  closed(target: string): string | undefined
  setClosed(target: string, run?: string): boolean
  /** Whether the findings list stays open beside the card: the one thing about the screen that is remembered. */
  drawer(): boolean
  setDrawer(open: boolean): void
}

/** A queue that keeps nothing past the process (tests, and where the config folder can't be written). */
export function memoryQueue(seed: Record<string, QueueEntry[]> = {}, drawerOpen = false): Queue {
  const entries = new Map<string, QueueEntry[]>(Object.entries(seed))
  const composed = new Map<string, Compose>()
  const closed = new Map<string, string>()
  let drawer = drawerOpen
  return {
    list: (target) => [...(entries.get(target) ?? [])],
    add(target, entry) {
      const rest = (entries.get(target) ?? []).filter((e) => !(e.kind === entry.kind && e.key === entry.key))
      entries.set(target, [...rest, entry])
      return true
    },
    remove(target, kind, key) { entries.set(target, (entries.get(target) ?? []).filter((e) => !(e.kind === kind && e.key === key))); return true },
    clear(target) { entries.delete(target); composed.delete(target); closed.delete(target); return true },
    compose: (target) => composed.get(target) ?? NO_COMPOSE,
    setCompose(target, compose) { if (compose) composed.set(target, compose); else composed.delete(target); return true },
    closed: (target) => closed.get(target),
    setClosed(target, run) { if (run) closed.set(target, run); else closed.delete(target); return true },
    drawer: () => drawer,
    setDrawer(open) { drawer = open },
  }
}

interface Saved {
  queue?: Record<string, Record<string, unknown>>
  /** By repository, then target: the verdict and edited text of the comment. */
  compose?: Record<string, Record<string, unknown>>
  /** By repository, then target: the run a review was finished at without posting. */
  closed?: Record<string, Record<string, unknown>>
  drawer?: boolean
}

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
  return e.kind === 'whole' && e.key === 'whole'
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
  /** One target's compose settings or closed run, as the file may hold them (anyone can write it). */
  const composeOf = (saved: Saved, target: string): Compose => {
    const value = own(own(saved.compose, repo()), target) as Partial<Compose> | undefined
    if (!value || typeof value !== 'object' || !VERDICTS.includes(value.event as Verdict)) return NO_COMPOSE
    const keys = Array.isArray(value.keys) && value.keys.every((key) => typeof key === 'string') ? value.keys : undefined
    return { event: value.event as Verdict, ...(typeof value.text === 'string' && value.text.length < 70_000 ? { text: value.text } : {}), ...(keys ? { keys } : {}) }
  }
  const closedOf = (saved: Saved, target: string): string | undefined => {
    const value = own(own(saved.closed, repo()), target)
    return typeof value === 'string' && RUN_ID.test(value) ? value : undefined
  }
  /** Set or remove one target's value in a section of the file; in memory when the file can't be written. */
  const setMeta = (section: 'compose' | 'closed', target: string, value: Compose | string | undefined): boolean => {
    const { saved, damaged } = read(env)
    const all = { ...(saved[section] && typeof saved[section] === 'object' ? saved[section] : {}) }
    const mine = { ...(own(all, repo()) as object | undefined) } as Record<string, unknown>
    if (value === undefined) delete mine[target]; else mine[target] = value
    all[repo()] = mine
    try { write({ ...saved, [section]: all }, damaged, env); return true } catch { return false }
  }
  const memory = memoryQueue()
  /** Whether a compose/closed write failed once: from then on they are kept in memory, starting from what the file held. */
  let unwritable = false
  const fallBack = () => {
    if (unwritable) return
    unwritable = true
    const { saved } = read(env)
    const targets = new Set([...Object.keys(own(saved.compose, repo()) ?? {}), ...Object.keys(own(saved.closed, repo()) ?? {})])
    for (const target of targets) {
      const compose = composeOf(saved, target)
      if (compose !== NO_COMPOSE) memory.setCompose(target, compose)
      const run = closedOf(saved, target)
      if (run) memory.setClosed(target, run)
    }
  }
  return {
    list,
    compose: (target) => (unwritable ? memory.compose(target) : composeOf(read(env).saved, target)),
    setCompose(target, compose) {
      if (!unwritable && setMeta('compose', target, compose)) return true
      fallBack()
      memory.setCompose(target, compose)
      return false
    },
    closed: (target) => (unwritable ? memory.closed(target) : closedOf(read(env).saved, target)),
    setClosed(target, run) {
      if (!unwritable && setMeta('closed', target, run)) return true
      fallBack()
      memory.setClosed(target, run)
      return false
    },
    add: (target, entry) => change(target, (entries) => [...entries.filter((e) => !(e.kind === entry.kind && e.key === entry.key)), entry]),
    remove: (target, kind, entryKey) => change(target, (entries) => entries.filter((e) => !(e.kind === kind && e.key === entryKey))),
    clear: (target) => {
      if (!unwritable && !(setMeta('compose', target, undefined) && setMeta('closed', target, undefined))) fallBack()
      if (unwritable) { memory.setCompose(target); memory.setClosed(target) }
      return change(target, () => [])
    },
    drawer: () => fallback ? fallback.drawer() : read(env).saved.drawer === true,
    setDrawer(open) {
      if (fallback) return fallback.setDrawer(open)
      const { saved, damaged } = read(env)
      try { write({ ...saved, drawer: open }, damaged, env) } catch { /* not remembered */ }
    },
  }
}
