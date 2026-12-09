/**
 * Tell the person a review they were watching finished: the terminal bell,
 * and a desktop notification where the terminal shows one. Written to the
 * terminal the TUI draws on, as the clipboard's OSC 52 is (clipboard.ts).
 *
 * OSC 9 (`ESC ] 9 ; text BEL`) is the desktop notification of iTerm2,
 * Ghostty, WezTerm, kitty and others. foot reads OSC 777 (`ESC ] 777 ; notify ;
 * title ; text BEL`) instead, and so do some VTE terminals (GNOME Terminal
 * where its VTE carries the notification patch, as Fedora's does) and urxvt
 * with its notify extension. Only one of them is written, so a terminal that
 * reads both shows one notification; one that reads neither ignores it and
 * still rings the bell. Inside tmux the notification needs
 * `set -g allow-passthrough on` (tmux 3.3 and later); the bell doesn't. The
 * Linux console parses no OSC, so it gets the bell alone. Nothing is written
 * when stdout isn't a terminal.
 */

export interface NotifyDeps {
  write: (sequence: string) => void
  isTTY: boolean
  env: Record<string, string | undefined>
}

const realDeps = (): NotifyDeps => ({
  write: (sequence) => { process.stdout.write(sequence) },
  isTTY: Boolean(process.stdout.isTTY),
  env: process.env,
})

/** The longest notification text written, in characters: a desktop notification shows a line or two. */
const MAX_TEXT = 200

/**
 * `text` safe inside an OSC sequence: no control characters (C0, DEL, C1), so
 * it can't end the sequence or start another; cut between characters, never
 * inside one.
 */
export function notificationText(text: string): string {
  const plain = Array.from(text.replace(/[\u0000-\u001F\u007F-\u009F]+/g, ' ').replace(/\s+/g, ' ').trim())
  return plain.length > MAX_TEXT ? `${plain.slice(0, MAX_TEXT - 1).join('')}…` : plain.join('')
}

/** Whether the terminal reads OSC 777 rather than OSC 9 for a desktop notification. */
const reads777 = (env: Record<string, string | undefined>): boolean =>
  Boolean(env.VTE_VERSION) || /^(?:foot|rxvt)/.test(env.TERM ?? '')

/** The bell, then the desktop notification for `text` (wrapped for tmux's passthrough inside tmux); the bell alone on the Linux console. */
export function notifySequence(text: string, env: Record<string, string | undefined> = process.env): string {
  if (env.TERM === 'linux' && !env.TMUX) return '\u0007'
  const body = notificationText(text)
  const osc = reads777(env)
    // In OSC 777 a `;` separates the title from the text: none in either.
    ? `\u001B]777;notify;ReviewKit;${body.replace(/;/g, ',')}\u0007`
    : `\u001B]9;${body}\u0007`
  return `\u0007${env.TMUX ? `\u001BPtmux;${osc.replace(/\u001B/g, '\u001B\u001B')}\u001B\\` : osc}`
}

/** Ring the bell and show `text` as a desktop notification, unless stdout isn't a terminal. */
export function notify(text: string, deps: NotifyDeps = realDeps()): void {
  if (!deps.isTTY || deps.env.TERM === 'dumb') return
  deps.write(notifySequence(text, deps.env))
}

/** `ReviewKit: review of PR #12 finished`: what the notification says. */
export const finishedText = (subject: string): string => `ReviewKit: review of ${subject} finished`
