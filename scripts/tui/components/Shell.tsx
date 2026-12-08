/**
 * The frame every screen draws in: the header, the sidebar, the screen's body
 * and the status bar, plus the command palette over the body. App says where
 * the sidebar can go (ShellContext); each screen gives its own body, its
 * sub-entries in the sidebar (the report's tabs), its commands and its keys.
 *
 * Focus: `tab` moves from the sidebar into the screen, and a screen hands it
 * back (`focusNav`) from its last pane. While the sidebar or the palette has
 * the keys, the screen's own useInput is off (`useShell().active`).
 */
import { createContext, useContext, useState, type ReactNode } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { copyText, type Copied } from '../clipboard'
import { truncate, type Tone } from '../model'
import { C, GLYPH, MUTED, NAV_ICON, PLAIN, TONE } from '../theme'
import { keysFit } from './Help'
import { Chip, HalfRow } from './Pane'
import { Palette, type Command } from './Palette'

export type NavId = keyof typeof NAV_ICON

export interface NavEntry {
  id: NavId
  label: string
  /** Why it can't open now; undefined when it can. */
  reason?: string
  /** A run is going: the entry carries a live dot. */
  live?: boolean
  /** How many are going, said by the live dot when more than one. */
  liveCount?: number
  /** Opening it again while on it does something: what, as the palette says it (the next review still going). */
  again?: string
}

/** A screen's own entries under the destinations: the report's tabs, settings' two. */
export interface SubNav {
  heading: string
  entries: { label: string; count?: number }[]
  active: number
  pick: (index: number) => void
}

export interface ShellState {
  nav: NavEntry[]
  current?: NavId
  go: (id: NavId) => void
  navFocused: boolean
  setNavFocused: (focused: boolean) => void
  paletteOpen: boolean
  setPaletteOpen: (open: boolean) => void
  /** "poolproof · main": where the TUI runs. */
  repo?: string
  /** The clipboard every screen's `c` and `C` copy to (clipboard.ts); tests give their own. */
  copy: (text: string, name: string) => Copied
  /**
   * ctrl-n: start a new review from any screen. `run` is undefined, with
   * `reason`, where no review can start; the whole thing is undefined where
   * ctrl-n isn't a key (the start wizard itself).
   */
  newReview?: { run?: () => void; reason?: string }
  /**
   * `u`: the Usage screen, from any screen where `u` isn't already a key.
   * Undefined on Usage itself, the start wizard and settings (where `u` undoes
   * a change).
   */
  usage?: () => void
}

const NONE: ShellState = {
  nav: [],
  go: () => {},
  navFocused: false,
  setNavFocused: () => {},
  paletteOpen: false,
  setPaletteOpen: () => {},
  copy: copyText,
}

export const ShellContext = createContext<ShellState>(NONE)

/** What a screen needs from the shell: whether its keys are live, and how to hand focus to the sidebar. */
export function useShell() {
  const shell = useContext(ShellContext)
  return {
    active: !shell.navFocused && !shell.paletteOpen,
    focusNav: () => { if (shell.nav.length) shell.setNavFocused(true) },
    hasNav: shell.nav.length > 0,
    copy: shell.copy,
    /** ctrl-n can start a review here: `?` lists it only then. */
    canNewReview: Boolean(shell.newReview?.run),
  }
}

/**
 * The sidebar's width at a terminal width: roomy labels from 128 columns, labels
 * from 120, icons only from 80, none below. Each keeps the report's body at 100
 * columns or more where it has labels, so its details pane stays.
 */
export function navWidth(width: number, hasNav = true): number {
  if (!hasNav) return 0
  return width >= 128 ? 26 : width >= 120 ? 20 : width >= 80 ? 5 : 0
}

/** The body's size inside the shell: the width beside the sidebar, the rows between the header and the status bar. */
export function shellBody(width: number, height: number, hasNav = true): { width: number; height: number } {
  return { width: width - navWidth(width, hasNav), height: Math.max(1, height - 2) }
}

/** The palette's entry for `u`, where the sidebar doesn't already list Usage (below 80 columns). */
export const OPEN_USAGE = 'Go to usage'

/** The palette's entry for ctrl-n, and the label Home's and history's own entries share, so it is listed once. */
export const NEW_REVIEW = 'Start a new review'

/** How many of a screen's keys the status bar shows, before `? help` and `q quit`. */
const STATUS_KEYS = 4

export interface Toast { text: string; tone?: Tone }

export function Shell({ width, height, crumb, headerRight, headerRightWidth = 0, sub, mode, keys, hide, statusLeft, statusRight, toast, commands = [], typing, bare, onLeave, children }: {
  width: number
  height: number
  /** Where you are: "report › range e56fc91..4d1e39b · deep". */
  crumb?: string
  headerRight?: ReactNode
  /** The columns headerRight takes, so the left side is cut to fit. */
  headerRightWidth?: number
  sub?: SubNav
  /** The status bar's chip: BROWSE, FILTER, LIVE, … */
  mode: string
  /** The status bar's keys, most useful first (Help.HELP). */
  keys: readonly string[]
  hide?: readonly string[]
  /** In place of the keys: a prompt or a filter being typed. */
  statusLeft?: ReactNode
  statusRight?: string
  toast?: Toast
  /** The screen's actions, for the palette. */
  commands?: Command[]
  /** A prompt has the keys: `:` and ctrl-p are text, not the palette. */
  typing?: boolean
  /** No sidebar: Home, which is itself the way to every screen. */
  bare?: boolean
  /** Asked before the sidebar or the palette opens another screen: false keeps this one (settings with changes unsaved). */
  onLeave?: () => boolean
  children: ReactNode
}) {
  const shell = useContext(ShellContext)
  const { exit } = useApp()
  const hasNav = shell.nav.length > 0 && !bare
  const side = navWidth(width, hasNav)
  const body = shellBody(width, height, hasNav)
  const rows = navRows(shell.nav, sub)
  const [cursor, setCursor] = useState(() => Math.max(0, rows.findIndex((row) => row.kind === 'nav' && row.entry.id === shell.current)))
  const at = Math.min(cursor, rows.length - 1)

  const destinations: Command[] = shell.nav.filter((entry) => entry.id !== shell.current || entry.again).map((entry) => ({
    id: `go:${entry.id}`,
    label: entry.id === shell.current ? entry.again! : `Go to ${entry.label.toLowerCase()}`,
    reason: entry.reason,
    run: () => { if (!onLeave || onLeave()) shell.go(entry.id) },
  }))
  const subCommands: Command[] = sub ? sub.entries.map((entry, i) => ({ id: `sub:${i}`, label: `${sub.heading.toLowerCase()}: ${entry.label}`, key: String(i + 1), run: () => sub.pick(i) })) : []
  // ctrl-n, through the same leave check as the sidebar: settings with changes unsaved asks first.
  const newReview = () => { if (shell.newReview?.run && (!onLeave || onLeave())) shell.newReview.run() }
  // Where the screen offers a new review itself (Home, history), its own entry says it.
  const newCommand: Command[] = shell.newReview && !commands.some((command) => command.label === NEW_REVIEW)
    ? [{ id: 'new-review', label: NEW_REVIEW, key: 'ctrl-n', reason: shell.newReview.run ? undefined : shell.newReview.reason, run: newReview }]
    : []
  // `u`, through the same leave check; the sidebar's own entry says it where there is a sidebar.
  const usage = () => { if (shell.usage && (!onLeave || onLeave())) shell.usage() }
  const usageCommand: Command[] = shell.usage && !shell.nav.some((entry) => entry.id === 'usage')
    ? [{ id: 'usage', label: OPEN_USAGE, key: 'u', run: usage }]
    : []

  useInput((input, key) => {
    if (shell.paletteOpen) return
    if ((key.ctrl && input === 'p') || (input === ':' && !key.ctrl)) return shell.setPaletteOpen(true)
    if (key.ctrl && input === 'n') return newReview()
    if (input === 'u' && !key.ctrl && !key.meta && shell.usage) return usage()
    if (!shell.navFocused) return
    if (input === 'q') return exit()
    if (input === 'j' || key.downArrow) return setCursor(Math.min(at + 1, rows.length - 1))
    if (input === 'k' || key.upArrow) return setCursor(Math.max(at - 1, 0))
    if (input === 'g' || key.home) return setCursor(0)
    if (input === 'G' || key.end) return setCursor(rows.length - 1)
    if (key.escape || input === 'l' || key.rightArrow) return shell.setNavFocused(false)
    if (key.return || input === ' ') {
      const row = rows[at]
      if (!row) return
      if (row.kind === 'nav') {
        if (row.entry.reason) return
        if (row.entry.id !== shell.current && onLeave && !onLeave()) return
        shell.setNavFocused(false)
        return row.entry.id === shell.current && !row.entry.again ? undefined : shell.go(row.entry.id)
      }
      if (row.kind === 'sub') { shell.setNavFocused(false); return sub?.pick(row.index) }
    }
  }, { isActive: !typing })

  const labels = side >= 10
  const left = `${shell.repo ? `${shell.repo}` : ''}${crumb ? `${shell.repo ? '  ›  ' : ''}${crumb}` : ''}`
  const brand = `${GLYPH.brand} reviewkit`
  const room = Math.max(0, width - brand.length - 2 - headerRightWidth - 1)

  const status = (() => {
    if (shell.paletteOpen) return <Text><Text color={C.accent}>↑/↓</Text><Text color={MUTED}> move</Text><Text color={C.border}> · </Text><Text color={C.accent}>enter</Text><Text color={MUTED}> run</Text><Text color={C.border}> · </Text><Text color={C.accent}>esc</Text><Text color={MUTED}> close</Text></Text>
    if (shell.navFocused && toast) return <Text color={toast.tone ? TONE[toast.tone] : undefined} bold>{toast.tone === 'bad' ? '✗ ' : ''}{toast.text}</Text>
    if (shell.navFocused) return <Text><Text color={C.accent}>↑/↓</Text><Text color={MUTED}> move</Text><Text color={C.border}> · </Text><Text color={C.accent}>enter</Text><Text color={MUTED}> open</Text><Text color={C.border}> · </Text><Text color={C.accent}>esc</Text><Text color={MUTED}> back to the screen</Text><Text color={C.border}> · </Text><Text color={C.accent}>q</Text><Text color={MUTED}> quit</Text></Text>
    if (statusLeft) return statusLeft
    if (toast) return <Text color={toast.tone ? TONE[toast.tone] : undefined} bold>{toast.tone === 'good' ? '✓ ' : toast.tone === 'bad' ? '✗ ' : ''}{toast.text}</Text>
    // Without a sidebar (a narrow terminal) tab has nothing to move to.
    // The few keys used most here; ? lists the rest.
    const gone = hasNav ? hide ?? [] : [...(hide ?? []), 'tab']
    // With a sidebar, esc with nothing left to undo goes to it.
    const said = hasNav ? keys.map((entry) => (entry === 'esc back' ? 'esc sidebar' : entry)) : keys
    const fitted = keysFit(said.filter((entry) => !gone.includes(entry.split(' ')[0])).slice(0, STATUS_KEYS), width - mode.length - 3 - (statusRight ? statusRight.length + 1 : 0), hasNav ? hide : [...(hide ?? []), 'tab'])
    // While a field has the keys, ? and q are text: only the field's own keys are listed.
    if (typing) fitted.splice(0, fitted.length, ...fitted.filter((entry) => entry !== '? help' && entry !== 'q quit'))
    return (
      <Text>
        {fitted.map((entry, i) => {
          const space = entry.indexOf(' ')
          const k = space < 0 ? entry : entry.slice(0, space)
          const does = space < 0 ? '' : entry.slice(space)
          return <Text key={entry}>{i ? <Text color={C.border}> · </Text> : null}<Text color={C.accent}>{k}</Text><Text color={MUTED}>{does}</Text></Text>
        })}
      </Text>
    )
  })()

  return (
    <Box flexDirection="column" width={width} height={height}>
      {labels ? (
        // The brand heads the sidebar; over the body, where you are: the screen in bold, then its subject.
        <Box height={1} width={width} flexShrink={0} flexDirection="row">
          <Box width={side} flexShrink={0}><Text color={C.brand} bold>{`  ${brand}`}</Text></Box>
          <Box width={body.width} flexShrink={0} justifyContent="space-between" paddingLeft={2}>
            <Text wrap="truncate-end">{title(crumb ?? '', Math.max(0, body.width - 3 - headerRightWidth))}</Text>
            {headerRight ?? null}
          </Box>
        </Box>
      ) : (
        <Box height={1} width={width} flexShrink={0} justifyContent="space-between">
          <Text wrap="truncate-end"><Text color={C.brand} bold>{brand}</Text>{room > 2 && left ? <Text color={MUTED}>{'  '}{truncate(left, room)}</Text> : null}</Text>
          {headerRight ?? null}
        </Box>
      )}
      <Box height={body.height} width={width} flexShrink={0} flexDirection="row">
        {side ? <Sidebar rows={rows} width={side} height={body.height} cursor={shell.navFocused ? at : -1} current={shell.current} sub={sub} repo={shell.repo} /> : null}
        <Box width={body.width} height={body.height} flexDirection="column" overflow="hidden">
          {shell.paletteOpen
            ? <Palette commands={[...commands, ...newCommand, ...subCommands, ...destinations, ...usageCommand]} width={body.width} height={body.height} onClose={() => shell.setPaletteOpen(false)} />
            : children}
        </Box>
      </Box>
      <Box height={1} width={width} flexShrink={0} justifyContent="space-between">
        <Text wrap="truncate-end"><Chip>{shell.navFocused ? 'NAV' : shell.paletteOpen ? 'COMMANDS' : mode}</Chip> {status}</Text>
        {statusRight && !statusLeft && !toast && !shell.paletteOpen && !shell.navFocused ? <Text color={MUTED}> {statusRight}</Text> : null}
      </Box>
    </Box>
  )
}

type NavRow =
  | { kind: 'heading'; text: string }
  | { kind: 'nav'; entry: NavEntry }
  | { kind: 'sub'; index: number; label: string; count?: number }

function navRows(nav: NavEntry[], sub?: SubNav): NavRow[] {
  return [
    ...nav.map((entry): NavRow => ({ kind: 'nav', entry })),
    ...(sub ? [{ kind: 'heading', text: sub.heading.toUpperCase() } as NavRow, ...sub.entries.map((entry, index): NavRow => ({ kind: 'sub', index, label: entry.label, count: entry.count }))] : []),
  ]
}

/** "report  ›  PR #7 · deep": the screen in bold, the rest muted. */
function title(crumb: string, room: number): ReactNode {
  const text = truncate(crumb, room)
  const cut = text.indexOf('  ›  ')
  const screen = cut < 0 ? text : text.slice(0, cut)
  const rest = cut < 0 ? '' : text.slice(cut + 5)
  return <Text><Text bold>{screen.charAt(0).toUpperCase() + screen.slice(1)}</Text>{rest ? <Text color={MUTED}>{'   '}{rest}</Text> : null}</Text>
}

/**
 * The screens, then the open screen's own entries under a heading. The screen
 * you are on is a pill: the soft fill, the accent and a `▌`, so it reads without
 * colour too; with the sidebar focused the cursor is the selected row's fill.
 * Where the rows fit, a blank row sets the screens apart, and the repository
 * sits at the bottom.
 */
function Sidebar({ rows, width, height, cursor, current, sub, repo }: { rows: NavRow[]; width: number; height: number; cursor: number; current?: NavId; sub?: SubNav; repo?: string }) {
  const inner = width - 1
  const icons = width < 10
  const shown = icons ? rows.filter((row) => row.kind !== 'heading') : rows
  const navCount = shown.filter((row) => row.kind === 'nav').length
  const spaced = !icons && height >= shown.length + navCount + 4
  const pad = icons ? 0 : 1
  // First the rows, each with its fill; then the blank rows between them, which a fill reaches halfway into.
  type Line = { key: string; fill?: string; node?: ReactNode }
  const items: Line[] = []
  if (!icons) items.push({ key: 'top' })
  for (const row of shown) {
    const index = rows.indexOf(row)
    const selected = index === cursor
    if (row.kind === 'heading') {
      items.push({ key: `h:${row.text}` })
      items.push({ key: `h2:${row.text}`, node: <Text color={MUTED}>{`   ${row.text}`.padEnd(inner)}</Text> })
      continue
    }
    const here = row.kind === 'nav' ? row.entry.id === current : row.index === sub?.active
    const disabled = row.kind === 'nav' && Boolean(row.entry.reason)
    const text = row.kind === 'nav'
      ? (icons ? NAV_ICON[row.entry.id] : `${NAV_ICON[row.entry.id]}  ${row.entry.label}`)
      : (icons ? String(row.index + 1) : `   ${row.label}`)
    const count = !icons && row.kind === 'sub' && row.count !== undefined ? String(row.count) : ''
    const live = row.kind === 'nav' && row.entry.live && !icons ? `●${(row.entry.liveCount ?? 0) > 1 ? ` ${row.entry.liveCount}` : ''}` : ''
    const fill = selected ? C.selectedBg : here && !icons ? C.pillBg : undefined
    const fg = selected ? C.selectedFg : disabled ? MUTED : here ? C.accent : undefined
    const room = inner - pad - 2 - 1
    const end = count || live
    items.push({
      key: row.kind === 'nav' ? row.entry.id : `s:${row.index}`,
      fill: PLAIN ? undefined : fill,
      node: (
        <Box width={inner - pad} height={1} backgroundColor={fill} justifyContent="space-between">
          <Text wrap="truncate-end">
            <Text color={selected ? C.selectedFg : C.accent}>{here ? '▌' : ' '}</Text>
            <Text color={fg} bold={here || selected} dimColor={disabled && !selected}>{` ${truncate(text, room - end.length)}`}</Text>
          </Text>
          {end ? <Text color={selected ? C.selectedFg : live ? C.info : MUTED}>{`${end} `}</Text> : null}
        </Box>
      ),
    })
    if (spaced && row.kind === 'nav') items.push({ key: `gap:${row.entry.id}` })
  }
  const lines: ReactNode[] = items.map((item, i) => (
    <Box key={item.key} width={inner} height={1} paddingLeft={pad} flexShrink={0}>
      {item.node ?? <HalfRow width={inner - pad} above={items[i - 1]?.node ? items[i - 1].fill : undefined} below={items[i + 1]?.node ? items[i + 1].fill : undefined} />}
    </Box>
  ))
  // "poolproof · main": the repository, then its branch under it.
  const [name, branch] = repo ? [repo.split(' · ')[0], repo.split(' · ').slice(1).join(' · ')] : []
  const foot = repo && !icons ? (branch ? 3 : 2) : 0
  const room = Math.max(0, height - foot)
  return (
    <Box width={width} height={height} flexShrink={0} flexDirection="column" justifyContent="space-between" borderStyle="single" borderTop={false} borderBottom={false} borderLeft={false} borderColor={C.border}>
      <Box flexDirection="column" height={Math.min(lines.length, room)} overflow="hidden">{lines.slice(0, room)}</Box>
      {foot && height >= lines.length + foot ? (
        <Box flexDirection="column" flexShrink={0}>
          <Text color={MUTED} wrap="truncate-end">{`   ${truncate(name ?? '', inner - 3)}`}</Text>
          {branch ? <Text color={MUTED} wrap="truncate-end">{`   ⎇ ${truncate(branch, inner - 5)}`}</Text> : null}
          <Text> </Text>
        </Box>
      ) : null}
    </Box>
  )
}
