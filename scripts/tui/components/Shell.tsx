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
import { truncate, type Tone } from '../model'
import { C, GLYPH, MUTED, NAV_ICON, TONE } from '../theme'
import { keysFit } from './Help'
import { Chip } from './Pane'
import { Palette, type Command } from './Palette'

export type NavId = keyof typeof NAV_ICON

export interface NavEntry {
  id: NavId
  label: string
  /** Why it can't open now; undefined when it can. */
  reason?: string
  /** A run is going: the entry carries a live dot. */
  live?: boolean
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
}

const NONE: ShellState = {
  nav: [],
  go: () => {},
  navFocused: false,
  setNavFocused: () => {},
  paletteOpen: false,
  setPaletteOpen: () => {},
}

export const ShellContext = createContext<ShellState>(NONE)

/** What a screen needs from the shell: whether its keys are live, and how to hand focus to the sidebar. */
export function useShell() {
  const shell = useContext(ShellContext)
  return {
    active: !shell.navFocused && !shell.paletteOpen,
    focusNav: () => { if (shell.nav.length) shell.setNavFocused(true) },
    hasNav: shell.nav.length > 0,
  }
}

/** The sidebar's width at a terminal width: labels from 120 columns, icons only from 80, none below. */
export function navWidth(width: number, hasNav = true): number {
  if (!hasNav) return 0
  return width >= 120 ? 20 : width >= 80 ? 5 : 0
}

/** The body's size inside the shell: the width beside the sidebar, the rows between the header and the status bar. */
export function shellBody(width: number, height: number, hasNav = true): { width: number; height: number } {
  return { width: width - navWidth(width, hasNav), height: Math.max(1, height - 2) }
}

export interface Toast { text: string; tone?: Tone }

export function Shell({ width, height, crumb, headerRight, headerRightWidth = 0, sub, mode, keys, hide, statusLeft, statusRight, toast, commands = [], typing, children }: {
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
  children: ReactNode
}) {
  const shell = useContext(ShellContext)
  const { exit } = useApp()
  const hasNav = shell.nav.length > 0
  const side = navWidth(width, hasNav)
  const body = shellBody(width, height, hasNav)
  const rows = navRows(shell.nav, sub)
  const [cursor, setCursor] = useState(() => Math.max(0, rows.findIndex((row) => row.kind === 'nav' && row.entry.id === shell.current)))
  const at = Math.min(cursor, rows.length - 1)

  const destinations: Command[] = shell.nav.filter((entry) => entry.id !== shell.current).map((entry) => ({
    id: `go:${entry.id}`,
    label: `Go to ${entry.label.toLowerCase()}`,
    reason: entry.reason,
    run: () => shell.go(entry.id),
  }))
  const subCommands: Command[] = sub ? sub.entries.map((entry, i) => ({ id: `sub:${i}`, label: `${sub.heading.toLowerCase()}: ${entry.label}`, key: String(i + 1), run: () => sub.pick(i) })) : []

  useInput((input, key) => {
    if (shell.paletteOpen) return
    if ((key.ctrl && input === 'p') || (input === ':' && !key.ctrl)) return shell.setPaletteOpen(true)
    if (!shell.navFocused) return
    if (input === 'q') return exit()
    if (input === 'j' || key.downArrow) return setCursor(Math.min(at + 1, rows.length - 1))
    if (input === 'k' || key.upArrow) return setCursor(Math.max(at - 1, 0))
    if (input === 'g' || key.home) return setCursor(0)
    if (input === 'G' || key.end) return setCursor(rows.length - 1)
    if (key.tab || key.escape || input === 'l' || key.rightArrow) return shell.setNavFocused(false)
    if (key.return || input === ' ') {
      const row = rows[at]
      if (!row) return
      if (row.kind === 'nav') {
        if (row.entry.reason) return
        shell.setNavFocused(false)
        return row.entry.id === shell.current ? undefined : shell.go(row.entry.id)
      }
      if (row.kind === 'sub') { shell.setNavFocused(false); return sub?.pick(row.index) }
    }
  }, { isActive: !typing })

  const left = `${shell.repo ? `${shell.repo}` : ''}${crumb ? `${shell.repo ? '  ›  ' : ''}${crumb}` : ''}`
  const brand = `${GLYPH.brand} reviewkit`
  const room = Math.max(0, width - brand.length - 2 - headerRightWidth - 1)

  const status = (() => {
    if (shell.paletteOpen) return <Text><Text color={C.accent}>↑/↓</Text><Text color={MUTED}> move · </Text><Text color={C.accent}>enter</Text><Text color={MUTED}> run · </Text><Text color={C.accent}>esc</Text><Text color={MUTED}> close</Text></Text>
    if (shell.navFocused) return <Text><Text color={C.accent}>j/k</Text><Text color={MUTED}> move · </Text><Text color={C.accent}>enter</Text><Text color={MUTED}> open · </Text><Text color={C.accent}>tab</Text><Text color={MUTED}> back to the screen · </Text><Text color={C.accent}>q</Text><Text color={MUTED}> quit</Text></Text>
    if (statusLeft) return statusLeft
    if (toast) return <Text color={toast.tone ? TONE[toast.tone] : undefined} bold>{toast.tone === 'good' ? '✓ ' : toast.tone === 'bad' ? '✗ ' : ''}{toast.text}</Text>
    // Without a sidebar (a narrow terminal) tab has nothing to move to.
    const fitted = keysFit(keys, width - mode.length - 3 - (statusRight ? statusRight.length + 1 : 0), hasNav ? hide : [...(hide ?? []), 'tab'])
    return (
      <Text>
        {fitted.map((entry, i) => {
          const space = entry.indexOf(' ')
          const k = space < 0 ? entry : entry.slice(0, space)
          const does = space < 0 ? '' : entry.slice(space)
          return <Text key={entry}>{i ? <Text color={MUTED}> · </Text> : null}<Text color={C.accent}>{k}</Text><Text color={MUTED}>{does}</Text></Text>
        })}
      </Text>
    )
  })()

  return (
    <Box flexDirection="column" width={width} height={height}>
      <Box height={1} width={width} flexShrink={0} justifyContent="space-between">
        <Text wrap="truncate-end"><Text color={C.brand} bold>{brand}</Text>{room > 2 && left ? <Text color={MUTED}>{'  '}{truncate(left, room)}</Text> : null}</Text>
        {headerRight ?? null}
      </Box>
      <Box height={body.height} width={width} flexShrink={0} flexDirection="row">
        {side ? <Sidebar rows={rows} width={side} height={body.height} cursor={shell.navFocused ? at : -1} current={shell.current} sub={sub} /> : null}
        <Box width={body.width} height={body.height} flexDirection="column" overflow="hidden">
          {shell.paletteOpen
            ? <Palette commands={[...commands, ...subCommands, ...destinations]} width={body.width} height={body.height} onClose={() => shell.setPaletteOpen(false)} />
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

function Sidebar({ rows, width, height, cursor, current, sub }: { rows: NavRow[]; width: number; height: number; cursor: number; current?: NavId; sub?: SubNav }) {
  const inner = width - 1
  const icons = width < 10
  const shown = icons ? rows.filter((row) => row.kind !== 'heading') : rows
  return (
    <Box width={width} height={height} flexShrink={0} flexDirection="column" borderStyle="single" borderTop={false} borderBottom={false} borderLeft={false} borderColor={C.border}>
      {!icons ? <Text color={MUTED}>{' NAVIGATE'.padEnd(inner)}</Text> : null}
      {shown.map((row, i) => {
        const index = rows.indexOf(row)
        const selected = index === cursor
        if (row.kind === 'heading') return <Text key={`h:${row.text}`} color={MUTED}>{`\n ${row.text}`.padEnd(inner)}</Text>
        const here = row.kind === 'nav' ? row.entry.id === current : row.index === sub?.active
        const disabled = row.kind === 'nav' && Boolean(row.entry.reason)
        const mark = here ? '▌' : ' '
        const text = row.kind === 'nav'
          ? (icons ? ` ${NAV_ICON[row.entry.id]}` : ` ${NAV_ICON[row.entry.id]} ${row.entry.label}`)
          : (icons ? ` ${row.index + 1}` : `   ${row.label}${row.count !== undefined ? ` ${row.count}` : ''}`)
        const live = row.kind === 'nav' && row.entry.live && !icons ? ' ●' : ''
        return (
          <Box key={row.kind === 'nav' ? row.entry.id : `s:${row.index}`} width={inner} height={1} backgroundColor={selected ? C.selectedBg : undefined}>
            <Text wrap="truncate-end">
              <Text color={selected ? C.selectedFg : C.accent}>{mark}</Text>
              <Text color={selected ? C.selectedFg : disabled ? MUTED : here ? C.accent : undefined} bold={here || selected} dimColor={disabled && !selected}>{truncate(text, inner - 1 - live.length)}</Text>
              {live ? <Text color={selected ? C.selectedFg : C.info}>{live}</Text> : null}
            </Text>
          </Box>
        )
      }).filter((_, i) => i < height)}
    </Box>
  )
}
