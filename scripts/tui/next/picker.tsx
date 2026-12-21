/**
 * "Go to a finding": `/` from anywhere in a review. Type to filter, ↑/↓ to
 * choose, enter to open it in the Findings step, esc to close. Under the list
 * it shows where the chosen finding is and what it says.
 */
import { useState } from 'react'
import { Box, Text, useInput } from 'ink'
import { mergedTitle, truncate, wrap, type MergedLike } from '../model'
import { Badge } from '../components/Pane'
import { editLine, lineOf, type Line } from '../components/input'
import { Caret } from '../components/Caret'
import { C, MUTED, PLAIN, riskTone } from '../theme'
import { locationOf, locationText } from '../../review/finding-text'
import { columnOf } from './frame'
import { Hit } from './mouse'
import { fateMark, matching, sectionOf } from './model'

export function Picker({ findings, width, height, onPick, onClose }: {
  /** Every finding in walk order: `onPick` gets its index in this list. */
  findings: MergedLike[]
  width: number
  height: number
  onPick: (index: number) => void
  onClose: () => void
}) {
  const [line, setLine] = useState<Line>(lineOf())
  const text = line.text
  const [cursor, setCursor] = useState(0)
  const hits = matching(findings, text)
  const at = Math.min(cursor, Math.max(0, hits.length - 1))
  const column = columnOf(width)
  const inner = column.width - 4
  // The box: input row, a blank, the results, a blank, the preview (location and two lines of What).
  const previewRows = height >= 18 ? 4 : 0
  const listRows = Math.max(1, height - 2 - 3 - previewRows - (previewRows ? 1 : 0))
  const first = Math.max(0, Math.min(at - Math.floor(listRows / 2), Math.max(0, hits.length - listRows)))
  const chosen = hits[at]
  const rows = Math.min(listRows, Math.max(1, hits.length))

  useInput((input, key) => {
    if (key.escape) return onClose()
    if (key.return) return chosen ? onPick(findings.indexOf(chosen)) : undefined
    if (key.downArrow || (key.ctrl && input === 'n')) return setCursor(Math.min(at + 1, hits.length - 1))
    if (key.upArrow || (key.ctrl && input === 'p')) return setCursor(Math.max(at - 1, 0))
    const next = editLine(line, input, key)
    if (next) { setLine(next); if (next.text !== text) setCursor(0) }
  })

  const where = chosen?.detail ? locationText(locationOf(chosen.detail)) : ''
  return (
    <Box paddingLeft={column.left} width={width}>
      <Box borderStyle="round" borderColor={C.borderFocus} width={column.width} height={Math.min(Math.max(5, height - 1), 2 + 2 + rows + (previewRows && chosen ? previewRows : 0))} paddingX={1} flexDirection="column" overflow="hidden">
        <Box justifyContent="space-between" width={inner}>
          <Text wrap="truncate-end"><Text bold>Go to a finding</Text><Text color={C.accent}>{'  › '}</Text><Caret line={line} width={inner - 36} /></Text>
          <Text color={MUTED}>{`${hits.length} of ${findings.length}`}</Text>
        </Box>
        <Text> </Text>
        {hits.length === 0 ? <Text color={MUTED}>{`Nothing matches "${text}".`}</Text> : null}
        {hits.slice(first, first + listRows).map((finding, i) => {
          const selected = first + i === at
          const risk = finding.detail?.risk
          return (
            <Box key={`${finding.track}:${finding.lastRaised.id}`} width={inner} flexShrink={0}>
              <Hit fill onClick={() => onPick(findings.indexOf(finding))}>
              <Text wrap="truncate-end" backgroundColor={selected && !PLAIN ? C.selectedBg : undefined} color={selected ? C.selectedFg : undefined} bold={selected}>
                {selected ? '› ' : '  '}
                {risk ? <Badge tone={riskTone(risk)}>{risk}</Badge> : null}
                {` ${fateMark(finding) ? `${fateMark(finding)} ` : ''}${truncate(mergedTitle(finding), Math.max(8, inner - 12))}`}
                <Text color={selected ? C.selectedMuted : MUTED}>{`  ${sectionOf(finding)}`}</Text>
              </Text>
              </Hit>
            </Box>
          )
        })}
        {previewRows && chosen ? (
          <Box flexDirection="column" marginTop={1} flexShrink={0}>
            <Text color={C.accent} underline wrap="truncate-end">{where || sectionOf(chosen)}</Text>
            {wrap(chosen.detail?.what ?? chosen.rule, inner).slice(0, previewRows - 1).map((line, i) => <Text key={i} color={MUTED}>{line}</Text>)}
          </Box>
        ) : null}
      </Box>
    </Box>
  )
}
