/** What each tab of the report browser lists: findings, the reading guide, and the QA hand-off. */
import { Text } from 'ink'
import {
  disputed, guideEntries, lineOf, handoff, howTested, locationOf, locationText, SECTIONS, titleOf, GROUPS,
  type Mark, type Review, type ReviewFinding,
} from '../model'
import { CHECK_GLYPH, GLYPH, MUTED, OUTCOME_GLYPH, riskColor, TONE } from '../theme'
import type { Detail, Section } from './List'

const markText = (mark: Mark | undefined): string =>
  !mark ? '' : mark.decision === 'filed' ? 'filed' : `dismissed${mark.kind ? `: ${mark.kind}` : ''}`

function findingDetails(finding: ReviewFinding, mark: Mark | undefined): Detail[] {
  const at = locationOf(finding)
  const quote = 'quote' in finding && finding.quote ? `  "${finding.quote}"` : ''
  const verification = 'verification' in finding ? finding.verification : undefined
  return [
    ...(at ? [{ label: 'Where', text: `${locationText(at)}${quote}` }] : []),
    { label: 'Evidence', text: `(${finding.evidence.kind}) ${finding.evidence.text}` },
    ...(finding.what ? [{ label: 'Check', text: finding.what }] : []),
    ...(finding.reason ? [{ label: 'Why', text: finding.reason }] : []),
    ...(finding.fix ? [{ label: 'Fix', text: finding.fix, color: TONE.good }] : []),
    ...(verification ? [{ label: 'Verified', text: `${verification.outcome}${verification.reason ? `: ${verification.reason}` : ''}` }] : []),
    ...(mark ? [{ label: 'Decision', text: `${markText(mark)}${mark.reason ? ` (${mark.reason})` : ''}` }] : []),
  ]
}

export function findingSections(review: Review, marks: ReadonlyMap<string, Mark>, width: number): Section[] {
  const wide = width >= 80
  return SECTIONS.map((section) => ({
    heading: section.name,
    items: review.findings
      .filter((f) => (section.categories as readonly string[]).includes(f.category))
      .map((finding) => {
        const mark = marks.get(finding.findingId)
        const at = locationOf(finding)
        const label = section.name === 'Also noted' ? `${finding.category}: ${titleOf(finding)}` : titleOf(finding)
        return {
          id: finding.findingId,
          location: at,
          search: [titleOf(finding), finding.rule, finding.category, at?.path, finding.evidence.text, finding.fix],
          head: (selected: boolean) => (
            <Text>
              <Text color={riskColor(finding.risk)}>{mark ? (mark.decision === 'filed' ? GLYPH.filed : GLYPH.dismissed) : GLYPH.finding} {finding.risk} </Text>
              <Text bold={selected} strikethrough={mark?.decision === 'dismissed'}>{label}</Text>
              {disputed(finding) ? <Text color={MUTED}> (disputed)</Text> : null}
              {mark ? <Text color={MUTED}> [{markText(mark)}]</Text> : null}
              {wide && at ? <Text color={MUTED}>  {locationText(at)}</Text> : null}
            </Text>
          ),
          details: () => findingDetails(finding, mark),
        }
      }),
  }))
}

export function guideSections(review: Review): Section[] {
  const entries = guideEntries(review)
  return GROUPS.map((group) => {
    const inGroup = entries.filter((entry) => entry.group === group)
    return {
      heading: `${group} (${inGroup.length})`,
      items: inGroup.map((entry) => ({
        id: `${group}:${entry.path}`,
        location: { path: entry.path, line: lineOf(entry.line) },
        search: [entry.path, ...entry.evidence, entry.why],
        head: (selected: boolean) => (
          <Text>
            <Text bold={selected}>{entry.path}:{lineOf(entry.line)}</Text>
            <Text color={MUTED}>  +{entry.changed}{entry.removed ? ' removed' : ''}  </Text>
            {entry.evidence.join('; ')}
          </Text>
        ),
        details: (): Detail[] => [
          ...entry.evidence.map((text, i) => ({ label: i === 0 ? 'Evidence' : '', text })),
          ...(entry.why ? [{ label: 'Why', text: entry.why }] : []),
          { label: 'Changed', text: `${entry.changed} line${entry.changed === 1 ? '' : 's'} (${entry.kind}${entry.at === 'base' ? ', at the base' : ''})` },
        ],
      })),
    }
  })
}

export function handoffSections(review: Review): Section[] {
  const { cases, checks } = handoff(review)
  const checkGlyph = (status: string | undefined) => CHECK_GLYPH[(status ?? 'pending') as keyof typeof CHECK_GLYPH] ?? ' '
  return [
    {
      heading: `Cases (${cases.length})`,
      items: cases.map(({ item, outcome, word }) => ({
        id: `case:${item.id}`,
        search: [item.id, item.title, item.scenario, item.evidence, word],
        head: (selected: boolean) => (
          <Text>
            <Text color={outcome === 'failed' ? TONE.bad : outcome === 'worked' ? TONE.good : MUTED}>{OUTCOME_GLYPH[outcome]} </Text>
            <Text color={riskColor(item.risk)}>{item.risk} </Text>
            <Text bold={selected}>{item.title}</Text>
            <Text color={MUTED}>  {word}</Text>
          </Text>
        ),
        details: (): Detail[] => [
          { label: 'Scenario', text: item.scenario },
          { label: 'How', text: howTested(item) },
          ...(item.evidence ? [{ label: 'Happened', text: item.evidence }] : []),
        ],
      })),
    },
    {
      heading: `Check by hand (${checks.length})`,
      items: checks.map((check) => ({
        id: `check:${check.id}`,
        search: [check.id, check.title, check.expected, ...check.steps, check.result?.notes],
        head: (selected: boolean) => (
          <Text>
            [<Text color={check.result?.status === 'fail' ? TONE.bad : check.result?.status === 'pass' ? TONE.good : undefined}>{checkGlyph(check.result?.status)}</Text>]
            {' '}<Text color={riskColor(check.risk)}>{check.risk} </Text>
            <Text bold={selected}>{check.id} {check.title}</Text>
            <Text color={MUTED}>  {check.result?.status ?? 'pending'}</Text>
          </Text>
        ),
        details: (): Detail[] => [
          { label: 'Start', text: `${check.startingState} (${check.kind})` },
          ...check.steps.map((step, i) => ({ label: i === 0 ? 'Steps' : '', text: `${i + 1}. ${step}` })),
          { label: 'Expected', text: check.expected },
          ...('notApplicable' in check.breakCondition
            ? [{ label: 'Break it', text: `n/a: ${check.breakCondition.notApplicable}` }]
            : [{ label: 'Break it', text: `${check.breakCondition.steps.join('; ')} → ${check.breakCondition.expected}` }]),
          ...(check.result?.notes ? [{ label: 'Result', text: `${check.result.status}: ${check.result.notes}${check.result.checkedBy ? ` (${check.result.checkedBy})` : ''}` }] : []),
        ],
      })),
    },
  ]
}
