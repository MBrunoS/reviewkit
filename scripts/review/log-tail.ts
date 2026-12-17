/**
 * The end of a log, as one line, for why something stopped: `run drive`'s
 * agent sessions (headless.ts) and the TUI's detached `run drive`
 * (scripts/tui/source.ts). Its own module, so the TUI bundle takes it
 * without the launcher and the CLI's command table.
 */
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { safeText } from './safe-text'

/** Claude's notice that the sign-in ends soon: printed at every start, never why a session stopped. */
const SIGN_IN_WARNING = /^Warning: this sign-in can end at any time/

/**
 * What a process printed last, from byte `from` of its log: its last lines,
 * one line of plain text, for a stopped run's reason. A host that hits its
 * plan's limit says so there. The text is the agent's, so it is cleaned.
 */
export function logTail(log: string, from = 0, max = 400): string | undefined {
  let text: string
  try { text = readFileSync(log).subarray(from).toString('utf8') } catch { return undefined }
  const lines = safeText(text).split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !SIGN_IN_WARNING.test(line)).slice(-3)
  const tail = lines.join(' / ')
  return tail ? (tail.length > max ? `…${tail.slice(-max)}` : tail) : undefined
}

/**
 * A log's last `count` lines, cleaned, blank ones left out: what the TUI's
 * hand-off panel shows while the app is prepared. Reads at most the last
 * `bytes` of the file, so a long log costs the same as a short one. Empty
 * when there is no log.
 */
export function logLines(log: string, count = 6, bytes = 16_384): string[] {
  let text: string
  try {
    const fd = openSync(log, 'r')
    try {
      const size = fstatSync(fd).size
      const tail = Buffer.alloc(Math.min(size, bytes))
      readSync(fd, tail, 0, tail.length, size - tail.length)
      text = tail.toString('utf8')
    } finally { closeSync(fd) }
  } catch { return [] }
  return safeText(text).split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim() && !SIGN_IN_WARNING.test(line.trim())).slice(-count)
}
