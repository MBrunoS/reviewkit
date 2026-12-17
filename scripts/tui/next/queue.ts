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
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { repoKey } from '../../review/repo'
import { configDir } from '../../review/settings'

export type QueueKind = 'post' | 'issue'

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
  add(target: string, entry: QueueEntry): void
  remove(target: string, kind: QueueKind, key: string): void
  clear(target: string): void
  /** Whether the findings list stays open beside the card: the one thing about the screen that is remembered. */
  drawer(): boolean
  setDrawer(open: boolean): void
}

/** A queue that keeps nothing past the process (tests, and where the config folder can't be written). */
export function memoryQueue(): Queue {
  const entries = new Map<string, QueueEntry[]>()
  let drawer = false
  return {
    list: (target) => [...(entries.get(target) ?? [])],
    add(target, entry) {
      const rest = (entries.get(target) ?? []).filter((e) => !(e.kind === entry.kind && e.key === entry.key))
      entries.set(target, [...rest, entry])
    },
    remove(target, kind, key) { entries.set(target, (entries.get(target) ?? []).filter((e) => !(e.kind === kind && e.key === key))) },
    clear(target) { entries.delete(target) },
    drawer: () => drawer,
    setDrawer(open) { drawer = open },
  }
}

interface Saved { queue?: Record<string, Record<string, QueueEntry[]>>; drawer?: boolean }

export const queuePath = (env: NodeJS.ProcessEnv = process.env): string => join(configDir(env), 'tui-queue.json')

function read(env: NodeJS.ProcessEnv): Saved {
  try {
    const parsed = JSON.parse(readFileSync(queuePath(env), 'utf8')) as Saved
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function write(saved: Saved, env: NodeJS.ProcessEnv): void {
  const path = queuePath(env)
  mkdirSync(configDir(env), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(saved, null, 2) + '\n')
  renameSync(temporary, path)
}

const valid = (entry: unknown): entry is QueueEntry => {
  const e = entry as Partial<QueueEntry> | null
  return Boolean(e) && (e?.kind === 'post' || e?.kind === 'issue') && typeof e.key === 'string' && typeof e.run === 'string' && typeof e.title === 'string'
}

/** The queue of the repository at `root`, read and written in the config folder each time, so two TUIs agree. */
export function fileQueue(root: string, env: NodeJS.ProcessEnv = process.env): Queue {
  let key: string | undefined
  const repo = () => (key ??= repoKey(root))
  const update = (change: (mine: Record<string, QueueEntry[]>) => void) => {
    const saved = read(env)
    const queue = saved.queue ?? {}
    const mine = { ...(queue[repo()] ?? {}) }
    change(mine)
    try { write({ ...saved, queue: { ...queue, [repo()]: mine } }, env) } catch { /* the config folder can't be written: the choice is lost with the TUI */ }
  }
  const list = (target: string) => (read(env).queue?.[repo()]?.[target] ?? []).filter(valid)
  return {
    list,
    add: (target, entry) => update((mine) => {
      mine[target] = [...list(target).filter((e) => !(e.kind === entry.kind && e.key === entry.key)), entry]
    }),
    remove: (target, kind, entryKey) => update((mine) => { mine[target] = list(target).filter((e) => !(e.kind === kind && e.key === entryKey)) }),
    clear: (target) => update((mine) => { delete mine[target] }),
    drawer: () => read(env).drawer === true,
    setDrawer(open) { try { write({ ...read(env), drawer: open }, env) } catch { /* not remembered */ } },
  }
}
