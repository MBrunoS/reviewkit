/**
 * What a person did to a run after its report, and where it came from (#158):
 * filing, dismissing and reopening a finding, a manual check's result, a
 * comment posted on the PR and an issue filed from a draft. Each
 * is a row of `run_actions`, kept with the run, so the TUI and `finding
 * status` can say "dismissed via Codex" whichever terminal or agent did it.
 *
 * Where an action came from is a label, not authentication: it reads the
 * environment of the process that records it (`actionOrigin`). The TUI passes
 * `tui` itself, and sets `REVIEWKIT_ORIGIN=tui` for the commands it runs.
 *
 * Loaded by the TUI too: it must not import cli.ts.
 */
import { allRows, type Db } from './db'
import type { Run } from './run-records'
import type { Host } from './settings'

export const ORIGINS = ['tui', 'cli', 'agent'] as const
export type Origin = (typeof ORIGINS)[number]

/** Where an action came from: the TUI, a person's shell, or an agent's session, and which host and session when known. */
export interface ActionOrigin {
  origin: Origin
  host?: Host
  session?: string
}

export const ACTION_KINDS = ['file', 'dismiss', 'reopen', 'manual', 'post', 'issue'] as const
export type ActionKind = (typeof ACTION_KINDS)[number]

export interface RunAction extends ActionOrigin {
  id: number
  /** The run's id (`42-3`). */
  run: string
  kind: ActionKind
  /** The finding or check it acted on. */
  subject: string | null
  detail: Record<string, unknown>
  at: string
}

/**
 * The environment variables each host sets in its agent's shell. Claude Code
 * sets `CLAUDECODE=1`; Codex sets `CODEX_SANDBOX` (or, with network off,
 * `CODEX_SANDBOX_NETWORK_DISABLED`) and `CODEX_THREAD_ID` in its shell tool's
 * commands. docs/the-report.md ("What happens to a finding") mentions them; keep both in step.
 */
const HOST_ENV: Record<Host, readonly string[]> = {
  claude: ['CLAUDECODE'],
  codex: ['CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_THREAD_ID'],
}

/**
 * Where an action recorded by this process comes from, in this order: the
 * TUI's children (`REVIEWKIT_ORIGIN=tui`); a headless run
 * (`REVIEWKIT_HEADLESS_RUN`) or a host's agent shell (HOST_ENV); else a
 * person's shell. `REVIEWKIT_SESSION` is kept as the session either way, but
 * alone doesn't make an agent: a person may set it in their own shell.
 */
export function actionOrigin(env: NodeJS.ProcessEnv = process.env): ActionOrigin {
  if (env.REVIEWKIT_ORIGIN === 'tui') return { origin: 'tui' }
  const set = (name: string) => env[name] !== undefined && env[name] !== '' && env[name] !== '0'
  const host = (Object.keys(HOST_ENV) as Host[]).find((h) => HOST_ENV[h].some(set))
  const session = env.REVIEWKIT_SESSION?.trim() || undefined
  // A session id alone isn't an agent: a person may set one in their own shell.
  if (set('REVIEWKIT_HEADLESS_RUN') || host) {
    return { origin: 'agent', ...(host ? { host } : {}), ...(session ? { session } : {}) }
  }
  return { origin: 'cli', ...(session ? { session } : {}) }
}

/** Record one action on `run`, and return its id. Call it inside the transaction that makes the change, so neither is kept without the other. */
export function recordAction(db: Db, run: Pick<Run, 'key'>, kind: ActionKind, subject: string | null, detail: object, who: ActionOrigin): number {
  const result = db.prepare('INSERT INTO run_actions (run, kind, subject, detail, origin, host, session, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(run.key, kind, subject, JSON.stringify(detail), who.origin, who.host ?? null, who.session ?? null, new Date().toISOString())
  return Number(result.lastInsertRowid)
}

/** Replace an action's detail: a post or issue claimed before it was sent gets its URL once GitHub answers (post.ts). */
export function updateActionDetail(db: Db, id: number, detail: object): void {
  db.prepare('UPDATE run_actions SET detail = ? WHERE id = ?').run(JSON.stringify(detail), id)
}

/** Delete an action: a post or issue claimed before it was sent, when sending it failed. */
export function deleteAction(db: Db, id: number): void {
  db.prepare('DELETE FROM run_actions WHERE id = ?').run(id)
}

/** The action of `kind`, in any run, whose detail carries this confirmation token (post.ts), if one does. */
export function actionWithToken(db: Db, kind: 'post' | 'issue', token: string): RunAction | undefined {
  const row = db.prepare(`
    SELECT a.*, r.id AS run_id FROM run_actions a JOIN runs r ON r.key = a.run
    WHERE a.kind = ? AND json_extract(a.detail, '$.token') = ? ORDER BY a.id LIMIT 1
  `).get(kind, token) as ActionRow | undefined
  return row && toAction(row)
}

/** The URLs of the posts and issues of `kind` that went through, in any run: what a lost answer's search must not mistake for the send it looks for. */
export function sentUrls(db: Db, kind: 'post' | 'issue'): Set<string> {
  const rows = db.prepare("SELECT json_extract(detail, '$.url') AS url FROM run_actions WHERE kind = ? AND json_extract(detail, '$.status') = 'sent'").all(kind) as { url: string | null }[]
  return new Set(rows.flatMap((row) => (typeof row.url === 'string' ? [row.url] : [])))
}

interface ActionRow {
  id: number
  run_id: string
  kind: ActionKind
  subject: string | null
  detail: string
  origin: Origin
  host: Host | null
  session: string | null
  at: string
}

const toAction = (row: ActionRow): RunAction => ({
  id: row.id, run: row.run_id, kind: row.kind, subject: row.subject, detail: JSON.parse(row.detail) as Record<string, unknown>,
  origin: row.origin, ...(row.host ? { host: row.host } : {}), ...(row.session ? { session: row.session } : {}), at: row.at,
})

/** A run's actions, oldest first, of the given kinds (all of them by default). */
export function actionsOf(db: Db, run: Pick<Run, 'key'>, kinds: readonly ActionKind[] = ACTION_KINDS): RunAction[] {
  return allRows<ActionRow>(db.prepare(`
    SELECT a.*, r.id AS run_id FROM run_actions a JOIN runs r ON r.key = a.run
    WHERE a.run = ? AND a.kind IN (${kinds.map(() => '?').join(', ')}) ORDER BY a.id
  `), run.key, ...kinds).map(toAction)
}

/** The latest action of `kinds` on each subject of a run, by subject. */
export function latestBySubject(db: Db, run: Pick<Run, 'key'>, kinds: readonly ActionKind[]): Map<string, RunAction> {
  const latest = new Map<string, RunAction>()
  for (const action of actionsOf(db, run, kinds)) if (action.subject !== null) latest.set(action.subject, action)
  return latest
}

/** Where an action came from, in words: "the TUI", "the CLI", "Claude Code", "Codex" or "an agent". */
export function originText(who: Pick<ActionOrigin, 'origin' | 'host'>): string {
  if (who.origin === 'tui') return 'the TUI'
  if (who.origin === 'cli') return 'the CLI'
  return who.host === 'claude' ? 'Claude Code' : who.host === 'codex' ? 'Codex' : 'an agent'
}

/** One action in words, without its origin: "dismissed F2 (decided)", "reopened F2", "M1: pass", "posted the report (<url>)". */
export function actionText(action: Pick<RunAction, 'kind' | 'subject' | 'detail'>): string {
  const subject = action.subject ?? ''
  const detail = action.detail
  if (action.kind === 'file') return `filed ${subject}${typeof detail.reason === 'string' ? ` (${detail.reason})` : ''}`
  if (action.kind === 'dismiss') return `dismissed ${subject}${typeof detail.dismissalKind === 'string' ? ` (${detail.dismissalKind})` : ''}`
  if (action.kind === 'reopen') return `reopened ${subject}`
  if (action.kind === 'post' || action.kind === 'issue') {
    const ids = Array.isArray(detail.findingIds) ? (detail.findingIds as string[]) : []
    const what = action.kind === 'issue' ? `filed issue draft ${subject}` : ids.length ? `posted ${ids.join(', ')}` : 'posted the report'
    const where = typeof detail.url === 'string' ? ` (${detail.url})` : detail.status === 'pending' ? ' (sending, or interrupted: check GitHub)' : ''
    return `${what}${where}`
  }
  return `${subject}: ${String(detail.status)}${typeof detail.note === 'string' && detail.note ? ` (${detail.note})` : ''}`
}

/**
 * The markers a preview's exact text is shown between, carrying its token
 * (#158). The token is a hash of the text, so the text can't hold its own end
 * marker: a review can't fake where the text ends and hide what follows.
 */
export const beginMarker = (token: string) => `----- begin ${token} -----`
export const endMarker = (token: string) => `----- end ${token} -----`
