import { useState } from 'react'
import { Box, Text, useInput } from 'ink'
import { C, MUTED } from '../theme'
import { Pane, PANE_X, PANE_Y } from './Pane'
import { Shell, shellBody, useShell } from './Shell'
import { Viewport, type Row } from './Viewport'

/** The screens, as `?` names them. */
export type HelpScreen = 'home' | 'history' | 'report' | 'progress' | 'start' | 'settings' | 'usage'

export const SCREEN_NAMES: Record<HelpScreen, string> = {
  home: 'Home',
  history: 'History',
  report: 'Review',
  progress: 'Review: stages',
  start: 'Start a review',
  settings: 'Settings and doctor',
  usage: 'Usage',
}

/**
 * The footer's reminder of the keys, per screen and tab, most useful first.
 * `keysLine` adds `? help · q quit`, which every footer keeps, and drops from
 * the end what doesn't fit the width.
 */
export const HELP = {
  home: ['↑/↓ move', 'enter open', '1-5 jump', 'ctrl-p commands', 'n new review', 's settings'],
  // What you do with a finding first, in plain words: dismiss, copy, file its issue, post (poolproof, Dec 2026). The status bar shows four keys.
  findings: ['d dismiss', 'c copy', 'f file issue', 'p post', '↑/↓ move', 'enter details', '←/→ tabs', 'C copy all', 'e editor', '/ filter', 'ctrl-p commands', 'r history', 's settings', 'esc back'],
  other: ['↑/↓ move', 'enter details', '←/→ tabs', 'e editor', 'c copy', 'C copy all', '/ filter', 'ctrl-p commands', 'r history', 's settings', 'esc back'],
  runs: ['↑/↓ move', 'enter stages', '←/→ tabs', 'c copy', 'R run it', 'x cancel', 'F finish', 'C copy all', '/ filter', 'r history', 'esc back'],
  picker: ['↑/↓ move', 'enter open', 'n new review', 's settings', '/ filter', 'esc back', 'R run it', 'c copy', 'C copy all', 'x cancel', 'F finish'],
  progress: ['↑/↓ move', '←/→ tabs', 'R run it', 'c copy', 'x cancel', 'F finish', 'r history', 's settings', 'esc back', 'C copy all', 'updates every second'],
  progressDone: ['↑/↓ move', '←/→ tabs', 'r history', 's settings', 'esc back', 'c copy', 'C copy all'],
  usage: ['↑/↓ move', '←/→ tabs', 'c copy', 'C copy all', 'r history', 's settings', 'esc back'],
  settings: ['↑/↓ scroll', '←/→ switch', 'c copy', 'R check again', 'r history', 'esc back'],
  settingsEdit: ['↑/↓ move', 'space change', 'enter edit', 'ctrl-s save', 'c copy', 'u undo', '←/→ switch', 'esc back'],
  // esc back before the step's own keys, so a narrow footer keeps it with `? help · q quit`.
  start: ['↑/↓ move', 'enter choose', 'esc back', 'x remove', 'c copy command', 'v whole command'],
  startWhich: ['↑/↓ move', 'enter choose', 'esc back', 'space mark a range end', '/ filter', 'c copy command'],
  startCommand: ['v or esc back', '↑/↓ scroll', 'c copy'],
  startDone: ['enter follow its progress', '↑/↓ scroll', 'c copy'],
  startFailed: ['enter or esc back to the options', '↑/↓ scroll'],
} as const satisfies Record<string, readonly string[]>

const ALWAYS = ['? help', 'q quit']

/**
 * A footer's keys at `width`: `keys` without the ones in `hide` (by key: `s`, `n`,
 * `esc`, …), then `? help · q quit`; what doesn't fit goes, from the end of `keys`.
 */
export function keysLine(keys: readonly string[], width: number, hide: readonly string[] = []): string {
  return keysFit(keys, width, hide).join(' · ')
}

/** keysLine's entries, before they are joined: the status bar draws each key in the accent. */
export function keysFit(keys: readonly string[], width: number, hide: readonly string[] = []): string[] {
  const shown = keys.filter((entry) => !hide.includes(entry.split(' ')[0]))
  const line = () => [...shown, ...ALWAYS].join(' · ')
  while (shown.length && line().length > width) shown.pop()
  return [...shown, ...ALWAYS]
}

interface Key {
  keys: string
  does: string
  on: readonly HelpScreen[]
}

const ALL: readonly HelpScreen[] = ['home', 'history', 'report', 'progress', 'start', 'settings', 'usage']

/** Every key, and the screens it works on. The keys that work everywhere come last. */
export const KEYS: readonly Key[] = [
  { keys: '↑ / ↓, j / k', does: 'move', on: ['home', 'history', 'report', 'start'] },
  { keys: 'enter, space', does: 'open the selected entry; 1-5 open the first five', on: ['home'] },
  { keys: '↑ / ↓, j / k', does: 'scroll', on: ['settings'] },
  { keys: '↑ / ↓, j / k', does: 'select a stage: its state, times, model and why, in the pane under the stages', on: ['progress'] },
  { keys: 'g / G, PgUp / PgDn', does: 'first, last, half a page', on: ['report', 'settings'] },
  { keys: 'enter, space', does: 'open the review: its summary, else the stages of the run still going', on: ['history'] },
  { keys: 'enter, space', does: 'the selected row\'s details: into the pane under the list to scroll it, or in place when short', on: ['report'] },
  { keys: '← / →, h / l', does: 'switch tabs: the review\'s findings and report, Runs, and Stages; 1-9 and [ / ] too', on: ['progress'] },
  { keys: 'enter, space', does: 'choose', on: ['start'] },
  { keys: '← / →, h / l', does: 'switch tabs: Summary, Findings, the reading guide, the hand-off, Runs and Stages; 1-9 and [ / ] too', on: ['report'] },
  { keys: 'enter, space', does: 'on Runs: show the selected run\'s stages', on: ['report'] },
  { keys: 'c', does: 'copy the selected row as Markdown: a finding, a summary point, a file of the reading guide, a case or a check', on: ['report'] },
  { keys: 'C', does: 'copy the whole tab as Markdown: every finding, the summary, the whole reading guide, the hand-off', on: ['report'] },
  { keys: 'c', does: 'copy the selected stage: its state, times, tokens, model and why', on: ['progress'] },
  { keys: 'C', does: 'copy every stage, with where the run is and its tokens', on: ['progress'] },
  { keys: 'c', does: 'copy the selected review: what it reviewed, where it stands, and its runs', on: ['history'] },
  { keys: 'C', does: 'copy the list of reviews, as filtered', on: ['history'] },
  { keys: '← / →, 1-6', does: 'switch tabs: stages, budget, models, general, in force, doctor (h / l too; tab when there is no sidebar)', on: ['settings'] },
  { keys: 'space, enter', does: 'switch a setting on or off, pick the next choice, or type a number or a name', on: ['settings'] },
  { keys: 'ctrl-s, w', does: 'save every change, as reviewkit settings set --json does', on: ['settings'] },
  { keys: 'u', does: 'undo the change to the selected setting', on: ['settings'] },
  { keys: '/', does: 'filter the rows; enter keeps it, esc clears it', on: ['history', 'report'] },
  { keys: 'e', does: 'open path:line in $VISUAL or $EDITOR', on: ['report'] },
  { keys: 'd', does: 'finding dismiss: contradicted, decided or not worth it', on: ['report'] },
  { keys: 'U', does: 'finding reopen: undo your decision on it, so it is open again; asks first', on: ['report'] },
  { keys: 'm', does: 'manual: on Manual checks or Hand-off, record the selected check\'s result (pass, fail or skip) and a note', on: ['report'] },
  { keys: 'p / P', does: 'post: the selected finding, or the newest finished review, on the PR; shows exactly what it sends, and y sends that', on: ['report'] },
  { keys: 'f', does: 'file issue: file the issue draft the selected finding links to; shows exactly what it files, and y files that. Filed it yourself? ctrl-p, Mark as filed elsewhere', on: ['report'] },
  { keys: 'a', does: 'copy the prompt that hands the review to your agent: paste it into Claude or Codex (reviewkit guide run)', on: ['report'] },
  { keys: 'A', does: 'open Claude Code or Codex here with that prompt; the review is back when it exits', on: ['report'] },
  { keys: 'x', does: 'run cancel: cancel the run still going (on Runs, the selected one), keeping its work; asks first', on: ['history', 'report', 'progress'] },
  { keys: 'F', does: 'run finish: finish a delivered run that needs nothing more from you; asks first, and says why when it can\'t', on: ['history', 'report', 'progress'] },
  { keys: 'R', does: 'run drive: run the review with your own Claude Code or Codex, when nothing runs it, it was interrupted, or it waits for its estimate (this confirms it); asks first, and it goes on if you quit', on: ['history', 'report', 'progress'] },
  { keys: 'H', does: 'prepare to test: get the app running with test data for a delivered review (its own worktree, test logins, seeded starting states); Hand-off then shows how to reach each check. It stays up until you press H again to stop it; asks first', on: ['history', 'report', 'progress'] },
  { keys: 'n', does: 'start a new review', on: ['home', 'history'] },
  { keys: 'ctrl-n', does: 'start a new review, from any screen', on: ['home', 'history', 'report', 'progress', 'settings'] },
  { keys: 'u', does: 'usage: tokens, runs, findings, yield and more, over every review here', on: ['home', 'history', 'report', 'progress'] },
  { keys: 'enter', does: 'on Start the review: set it up and run it with your agent; it goes on if you quit, and its Stages follow it', on: ['start'] },
  { keys: 'c', does: 'copy the run start command, once there is one: run it in a terminal, then the run drive it prints', on: ['start'] },
  { keys: 'v', does: 'show the whole command; v or esc goes back', on: ['start'] },
  { keys: 'x', does: 'remove the last exclude', on: ['start'] },
  { keys: 'space', does: 'in the commits: mark one end of a range; enter on the other takes the range', on: ['start'] },
  { keys: '/', does: 'in the PRs and commits: filter the list', on: ['start'] },
  { keys: '↑ / ↓, j / k', does: 'select a row', on: ['usage'] },
  { keys: '← / →, h / l', does: 'switch tabs; 1-7 and [ / ] too', on: ['usage'] },
  { keys: 'g / G', does: 'first, last', on: ['usage'] },
  { keys: 'c', does: 'copy the selected row, with what it counts', on: ['usage'] },
  { keys: 'C', does: 'copy the whole tab', on: ['usage'] },
  { keys: 'r', does: 'history: every run here, finished or still going', on: ['usage'] },
  { keys: 's', does: 'settings and doctor, read-only', on: ['usage'] },
  { keys: 'ctrl-n', does: 'start a new review, from any screen', on: ['usage'] },
  { keys: 'esc', does: 'the sidebar (without one, back to the screen you came from)', on: ['usage'] },
  { keys: 'esc (sidebar)', does: 'in the sidebar: back to the screen; enter opens the selected one', on: ['usage'] },
  { keys: 'c', does: 'copy the selected setting as path = value; on in force and doctor, what the tab shows', on: ['settings'] },
  { keys: 'C', does: 'copy every setting on the tab; on in force, what reviewkit settings prints; on doctor, what reviewkit doctor prints', on: ['settings'] },
  { keys: 'R', does: 'run the doctor again', on: ['settings'] },
  { keys: 'r', does: 'history: every review here, finished or still going', on: ['home', 'report', 'progress', 'settings'] },
  { keys: 's', does: 'settings and doctor, read-only', on: ['home', 'history', 'report', 'progress'] },
  { keys: 'esc', does: 'clear the filter, else the sidebar (without one, back to the screen you came from)', on: ['history'] },
  { keys: 'esc', does: 'clear the filter, else back to the list, else fold the row, else the sidebar (without one, back)', on: ['report'] },
  { keys: 'esc', does: 'the sidebar (without one, back to the screen you came from)', on: ['progress'] },
  { keys: 'esc', does: 'back a step; from the first, history', on: ['start'] },
  { keys: 'esc', does: 'the sidebar (without one, back to the screen you opened it from); with changes unsaved, asks once first', on: ['settings'] },
  { keys: 'ctrl-p, :', does: 'the command palette: type to filter, enter runs, esc closes', on: ALL },
  { keys: 'tab', does: 'move between the list and the details pane under it', on: ['report'] },
  { keys: 'esc (sidebar)', does: 'in the sidebar: back to the screen; enter opens the selected one', on: ['history', 'report', 'progress', 'settings'] },
  { keys: '?', does: 'this help; esc or ? closes it', on: ALL },
  { keys: 'q, Ctrl-C', does: 'quit; a review goes on without it', on: ALL },
]

/** The keys of one screen, but those in `hide`, then the CLI commands behind it. */
export function helpRows(width: number, screen: HelpScreen, hide: readonly string[] = []): Row[] {
  const keys = KEYS.filter((key) => key.on.includes(screen) && !hide.includes(key.keys))
  const keyWidth = Math.max(...keys.map(({ keys: k }) => k.length)) + 2
  const cli: Partial<Record<HelpScreen, [string, string]>> = {
    report: ['  The same from a shell: reviewkit finding file|dismiss|reopen <run> <id>, reviewkit manual <run>, reviewkit post|issue <run>, reviewkit run drive|handoff|cancel|finish <run>', '  Shell: reviewkit finding, post, issue, run drive|handoff|cancel|finish'],
    history: ['  The same list from a shell: reviewkit status', '  Shell: reviewkit status'],
    progress: ['  The same from a shell: reviewkit status <run>, reviewkit run drive|handoff|cancel|finish <run>', '  Shell: reviewkit status, run drive|handoff|cancel|finish'],
    settings: ['  The same from a shell: reviewkit settings, reviewkit doctor', '  Shell: reviewkit settings, doctor'],
    usage: ['  More from a shell: reviewkit status --verbose, and every number in --json or --csv', '  Shell: reviewkit status --verbose'],
  }
  const shell = cli[screen]
  return [
    { key: 'title', node: <Text bold>{`Keys: ${SCREEN_NAMES[screen]}`}</Text> },
    ...keys.map(({ keys: k, does }) => ({ key: `k:${k}:${does}`, node: <Text><Text bold color={C.accent}>{`  ${k}`.padEnd(keyWidth + 2)}</Text>{does}</Text> })),
    ...(shell ? [{ key: 'blank', node: <Text> </Text> }, { key: 'cli', node: <Text color={MUTED}>{width >= 70 ? shell[0] : shell[1]}</Text> }] : []),
  ]
}

/**
 * `?` on any screen: its keys, full screen, scrolled with j/k. esc, ?, q or
 * enter closes it; the screen underneath keeps its state.
 */
export function KeyHelp({ screen, width, height, onClose, hide, onLeave }: {
  screen: HelpScreen
  width: number
  height: number
  onClose: () => void
  /** Keys that don't work here now (`s` without settings, `n` where no review can start). */
  hide?: readonly string[]
  /** The screen's own check before another screen opens from here (ctrl-n, the palette): settings with changes unsaved. */
  onLeave?: () => boolean
}) {
  const { active, hasNav, canNewReview } = useShell()
  const [top, setTop] = useState(0)
  const body = shellBody(width, height, hasNav)
  const paneWidth = Math.min(body.width, 96)
  // Without a sidebar (a narrow terminal) tab has nothing to move to.
  const gone = [...(hide ?? []), ...(hasNav ? [] : ['esc (sidebar)']), ...(canNewReview ? [] : ['ctrl-n'])]
  const rows = helpRows(paneWidth - PANE_X, screen, gone).slice(1)
  const bodyHeight = Math.max(1, body.height - PANE_Y)
  const last = Math.max(0, rows.length - bodyHeight)
  const at = Math.min(top, last)
  useInput((input, key) => {
    if (key.escape || input === '?' || input === 'q' || key.return) return onClose()
    if (input === 'j' || key.downArrow) return setTop(Math.min(at + 1, last))
    if (input === 'k' || key.upArrow) return setTop(Math.max(0, at - 1))
  }, { isActive: active })
  return (
    <Shell width={width} height={height} crumb={`${SCREEN_NAMES[screen].toLowerCase()}  ›  keys`} mode="HELP" keys={[...(last ? ['↑/↓ scroll'] : []), 'esc close']} onLeave={onLeave}>
      <Box width={body.width} height={body.height} justifyContent="center">
        <Pane title={`Keys: ${SCREEN_NAMES[screen]}`} width={paneWidth} height={body.height} focused>
          <Viewport rows={rows} focus={[at, Math.min(rows.length - 1, at + bodyHeight - 1)]} height={bodyHeight} width={paneWidth - PANE_X} />
        </Pane>
      </Box>
    </Shell>
  )
}
