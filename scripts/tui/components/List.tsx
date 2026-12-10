import type { ReactNode } from 'react'
import { Text } from 'ink'
import { matches, truncate, wrap } from '../model'
import { ACCENT, C, GLYPH, MUTED } from '../theme'
import type { Row } from './Viewport'

/** A labelled paragraph of an expanded item: "Evidence (proof) Reproduced: …". */
export interface Detail {
  label: string
  text: string
  color?: string
  /** Kept to one line, cut with an ellipsis when it doesn't fit (a finding's evidence); `c` still copies it whole. */
  oneLine?: boolean
  /** Drawn muted, label and text: a note, not part of what the row says. */
  muted?: boolean
}

/** A row the cursor can rest on, and what it expands to. */
export interface Item {
  id: string
  /** What `/` matches against. */
  search: (string | undefined)[]
  /** The row, after the cursor column. `filled`: it is drawn on the selected row's fill, so it takes the row's colour, not its own. */
  head: (filled: boolean) => ReactNode
  details: () => Detail[]
  /** The row as plain text, for `c`: what its head draws. */
  title: string
  /** Where `e` opens the editor. */
  location?: { path: string; line: number }
  /** Prose the row shows whole, wrapped over as many rows as it needs, instead of `head` on one row (a summary bullet). */
  prose?: string
}

export interface Section {
  heading: string
  /** The heading's colour: a section's severity. */
  color?: string
  items: Item[]
}

export interface Layout {
  rows: Row[]
  /** The items the cursor moves over, in order. */
  items: Item[]
  /** Each item's first and last row, so the viewport can keep the selection on screen. */
  ranges: [number, number][]
}

const INDENT = 4

/** One row as Markdown, what `c` copies: its title, then each detail under its label (a detail without one continues the last). */
export function itemMarkdown(item: Pick<Item, 'title' | 'details'>): string {
  return [`- **${item.title}**`, ...item.details().map((d) => (d.label ? `  - ${d.label}: ${d.text}` : `    ${d.text}`))].join('\n')
}

/** A whole tab as Markdown, what `C` copies: a heading, then each section's rows. */
export function sectionsMarkdown(heading: string, sections: Section[]): string {
  const out = [`## ${heading}`]
  for (const section of sections) {
    if (!section.items.length) continue
    out.push('', `### ${section.heading}`, '', ...section.items.map(itemMarkdown))
  }
  if (out.length === 1) out.push('', 'Nothing here.')
  return `${out.join('\n')}\n`
}

/** Wrap a detail under its label: the label on the first line, the text continuing under itself. */
export function detailRows(key: string, details: Detail[], width: number, indent = INDENT): Row[] {
  const labelWidth = Math.min(Math.max(0, ...details.map((d) => d.label.length)) + 1, 14)
  const textWidth = Math.max(10, width - indent - labelWidth)
  return details.flatMap((detail, d) => (detail.oneLine ? [truncate(detail.text.replace(/\s+/g, ' ').trim(), textWidth)] : wrap(detail.text, textWidth)).map((line, i) => ({
    key: `${key}:${d}:${i}`,
    node: (
      <Text color={detail.muted ? MUTED : undefined}>
        {' '.repeat(indent)}
        <Text bold={!detail.muted} color={detail.muted ? MUTED : detail.color ?? (indent ? undefined : MUTED)}>{(i === 0 ? detail.label : '').padEnd(labelWidth)}</Text>
        {line}
      </Text>
    ),
  })))
}

/**
 * The rows of a tab: each section's heading, then its items, filtered by
 * `filter`; the selected item shows a cursor, and its details when expanded.
 */
export function layout(sections: Section[], { cursor, expanded, width, filter, selectedBg = C.selectedBg, foldable = true }: { cursor: number; expanded: boolean; width: number; filter: string; selectedBg?: string; /** Rows expand in place: each carries its fold mark (▸/▾). Without, the details are elsewhere. */ foldable?: boolean }): Layout {
  const rows: Row[] = []
  const items: Item[] = []
  const ranges: [number, number][] = []
  for (const section of sections) {
    const shown = section.items.filter((item) => matches(filter, ...item.search))
    if (!shown.length) continue
    if (rows.length) rows.push({ key: `gap:${section.heading}`, node: <Text> </Text> })
    rows.push({ key: `h:${section.heading}`, node: <Text bold color={section.color}>{GLYPH.finding} {section.heading} <Text color={MUTED}>{shown.length}</Text></Text> })
    for (const [n, item] of shown.entries()) {
      const index = items.length
      const selected = index === cursor
      // The first item of a section brings its heading on screen with it.
      const start = n === 0 ? rows.length - 1 : rows.length
      const filled = selected && Boolean(selectedBg)
      if (item.prose !== undefined) {
        // Hanging indent: the cursor and fold columns, then a bullet, then the text under itself. A row with nothing to unfold has no fold mark.
        const folds = foldable && item.details().length > 0
        const lead = 2 + (foldable ? 2 : 0)
        const lines = wrap(item.prose, Math.max(1, width - lead - 2))
        for (const [i, line] of lines.entries()) {
          rows.push({
            key: i ? `i:${item.id}:${i}` : `i:${item.id}`,
            bg: filled ? selectedBg : undefined,
            fg: filled ? C.selectedFg : undefined,
            node: (
              <Text>
                {i === 0
                  ? <><Text color={selected && !filled ? ACCENT : undefined} bold={selected}>{selected ? `${GLYPH.cursor} ` : '  '}</Text>{foldable ? <Text color={filled ? undefined : MUTED}>{folds ? (selected && expanded ? GLYPH.open : GLYPH.closed) : ' '} </Text> : null}</>
                  : ' '.repeat(lead)}
                <Text color={filled ? undefined : MUTED}>{i === 0 ? '• ' : '  '}</Text>{line}
              </Text>
            ),
          })
        }
        if (selected && expanded) rows.push(...detailRows(item.id, item.details(), width))
        items.push(item)
        ranges.push([start, rows.length - 1])
        continue
      }
      rows.push({
        key: `i:${item.id}`,
        bg: filled ? selectedBg : undefined,
        fg: filled ? C.selectedFg : undefined,
        node: (
          <Text>
            <Text color={selected && !filled ? ACCENT : undefined} bold={selected}>{selected ? `${GLYPH.cursor} ` : '  '}</Text>
            {foldable ? <Text color={filled ? undefined : MUTED}>{selected && expanded ? GLYPH.open : GLYPH.closed} </Text> : null}
            {item.head(filled)}
          </Text>
        ),
      })
      if (selected && expanded) rows.push(...detailRows(item.id, item.details(), width))
      items.push(item)
      ranges.push([start, rows.length - 1])
    }
  }
  return { rows, items, ranges }
}
