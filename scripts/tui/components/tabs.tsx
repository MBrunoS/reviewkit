/** What each tab of the report browser lists: findings, the reading guide, and the QA hand-off. */
import { Text } from 'ink'
import {
  disputed, guideEntries, layoutOf, lineOf, handoff, howTested, locationOf, locationText, SECTIONS, titleOf, GROUPS,
  type Mark, type Review, type ReviewFinding,
} from '../model'
import { findingLines, mergedTitle, rangeText, raisedText, resolvedText, runDate, runSeq, runState, stillThereText, waitsForYou, type MergedLike } from '../model'
import { C, CHECK_GLYPH, GLYPH, MUTED, OUTCOME_GLYPH, riskTone, STAGE_GLYPH, TONE, TONE_GLYPH } from '../theme'
import { runLevelText } from '../history'
import type { RunActivity, RunSummary } from '../source'
import { Badge } from './Pane'
import type { Detail, Section } from './List'

export const markText = (mark: Mark | undefined): string =>
  !mark ? '' : mark.decision === 'filed' ? 'filed' : `dismissed${mark.kind ? `: ${mark.kind}` : ''}`

/** The Decision row of a finding's details: the decision, its reason, then who recorded it and when. */
const decisionText = (mark: Mark): string =>
  `${markText(mark)}${mark.reason ? ` (${mark.reason})` : ''}${mark.by ? ` · via ${mark.by.via} · ${runDate(mark.by.at)}` : ''}`

/**
 * A finding's details in reading order (findingLines): What, Why, Where, Fix,
 * then Evidence on one line, cut with an ellipsis when it doesn't fit (`c`
 * copies it whole); then how it was verified and your decision.
 */
function findingDetails(finding: ReviewFinding, mark: Mark | undefined): Detail[] {
  const verification = 'verification' in finding ? finding.verification : undefined
  return [
    ...findingLines(finding).map(({ label, text }): Detail => (
      label === 'Fix' ? { label, text, color: TONE.good } : label === 'Evidence' ? { label, text, oneLine: true } : { label, text })),
    ...(verification ? [{ label: 'Verified', text: `${verification.outcome}${verification.reason ? `: ${verification.reason}` : ''}` }] : []),
    ...(mark ? [{ label: 'Decision', text: decisionText(mark) }] : []),
  ]
}

export function findingSections(review: Review, marks: ReadonlyMap<string, Mark>, width: number): Section[] {
  const wide = width >= 80
  const colors: Record<string, string> = { Blockers: TONE.bad, 'Should fix': TONE.warn, 'Also noted': C.info }
  return SECTIONS.map((section) => ({
    heading: section.name,
    color: colors[section.name],
    items: review.findings
      .filter((f) => (section.categories as readonly string[]).includes(f.category))
      .map((finding) => {
        const mark = marks.get(finding.findingId)
        const at = locationOf(finding)
        const label = section.name === 'Also noted' ? `${finding.category}: ${titleOf(finding)}` : titleOf(finding)
        return {
          id: finding.findingId,
          title: titleOf(finding),
          location: at,
          search: [titleOf(finding), finding.rule, finding.category, at?.path, finding.evidence.text, finding.fix],
          head: (selected: boolean) => (
            <Text>
              <Badge tone={riskTone(finding.risk)}>{finding.risk}</Badge>{' '}
              {mark ? <Text color={selected ? undefined : mark.decision === 'filed' ? TONE.good : MUTED}>{mark.decision === 'filed' ? GLYPH.filed : GLYPH.dismissed} </Text> : null}
              <Text bold={selected} strikethrough={mark?.decision === 'dismissed'}>{label}</Text>
              {disputed(finding) ? <Text color={selected ? undefined : MUTED}> (disputed)</Text> : null}
              {mark ? <Text color={selected ? undefined : MUTED}> [{markText(mark)}]</Text> : null}
              {wide && at ? <Text color={selected ? undefined : MUTED}>  {locationText(at)}</Text> : null}
            </Text>
          ),
          details: () => findingDetails(finding, mark),
        }
      }),
  }))
}

/** Where a change is in the code: `path:line` or `path:start-end`, and a note when it is at the base, not the head. */
const changeWhere = (point: NonNullable<Review['changes']>[number]['locations'][number]): string =>
  `${point.path}:${point.startLine}${point.endLine === point.startLine ? '' : `-${point.endLine}`}${point.revision === 'base' ? ' (at the base)' : ''}`

/**
 * The review's summary: what the PR does (a QA review: what the change should
 * do), each bullet whole, then how it's built: each change, with where it is
 * and what explains it in its details.
 */
export function summarySections(review: Review): Section[] {
  const label = review.presentation?.changesLabel ?? 'Explained by'
  return [
    {
      heading: layoutOf(review) === 'cases' ? 'What the change should do' : 'What this PR does',
      items: (review.summary ?? []).map((text, i) => ({
        id: `summary:${i}`,
        title: text,
        prose: text,
        search: [text],
        head: () => <Text>{text}</Text>,
        details: (): Detail[] => [],
      })),
    },
    {
      heading: 'How it\'s built',
      items: (review.changes ?? []).map((change, i) => {
        const first = change.locations.find((point) => point.revision === 'head')
        return {
          id: `change:${i}`,
          title: change.change,
          prose: change.change,
          ...(first ? { location: { path: first.path, line: first.startLine } } : {}),
          search: [change.change, change.explainedBy, ...change.locations.map((point) => point.path)],
          head: () => <Text>{change.change}</Text>,
          details: (): Detail[] => [
            ...change.locations.map((point, n): Detail => ({ label: n === 0 ? 'Where' : '', text: changeWhere(point) })),
            ...(change.explainedBy ? [{ label, text: change.explainedBy }] : []),
          ],
        }
      }),
    },
  ]
}

export function guideSections(review: Review): Section[] {
  const entries = guideEntries(review)
  return GROUPS.map((group) => {
    const inGroup = entries.filter((entry) => entry.group === group)
    return {
      heading: group,
      color: group === GROUPS[0] ? TONE.warn : group === GROUPS[1] ? C.accent : MUTED,
      items: inGroup.map((entry) => ({
        id: `${group}:${entry.path}`,
        title: `${entry.path}:${lineOf(entry.line)}`,
        location: { path: entry.path, line: lineOf(entry.line) },
        search: [entry.path, ...entry.evidence, entry.why],
        head: (selected: boolean) => (
          <Text>
            <Text bold={selected}>{entry.path}:{lineOf(entry.line)}</Text>
            <Text color={selected ? undefined : MUTED}>  +{entry.changed}{entry.removed ? ' removed' : ''}  </Text>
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

export function handoffSections(review: Review, environment?: string): Section[] {
  const { cases, checks } = handoff(review)
  // What H prepared, as the checklist records it: one row, with each line of it under the selected row.
  const prepared = environment?.split('\n').slice(1).map((line) => line.trim()).filter(Boolean) ?? []
  const checkGlyph = (status: string | undefined) => CHECK_GLYPH[(status ?? 'pending') as keyof typeof CHECK_GLYPH] ?? ' '
  return [
    ...(prepared.length ? [{
      heading: 'Prepared environment',
      items: [{
        id: 'environment',
        title: 'Prepared environment',
        search: prepared,
        head: (selected: boolean) => <Text bold={selected}>{prepared.find((line) => !line.startsWith('_')) ?? 'Prepared environment'}</Text>,
        details: (): Detail[] => prepared.map((text, i) => ({ label: i === 0 ? 'App' : '', text })),
      }],
    }] : []),
    {
      heading: 'Cases',
      items: cases.map(({ item, outcome, word }) => ({
        id: `case:${item.id}`,
        title: `${item.title} (${item.risk}, ${word})`,
        search: [item.id, item.title, item.scenario, item.evidence, word],
        head: (selected: boolean) => (
          <Text>
            <Text color={selected ? undefined : outcome === 'failed' ? TONE.bad : outcome === 'worked' ? TONE.good : MUTED}>{OUTCOME_GLYPH[outcome]} </Text>
            <Badge tone={riskTone(item.risk)}>{item.risk}</Badge>{' '}
            <Text bold={selected}>{item.title}</Text>
            <Text color={selected ? undefined : MUTED}>  {word}</Text>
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
      heading: 'Check by hand',
      items: checks.map((check) => ({
        id: `check:${check.id}`,
        title: `${check.id} ${check.title} (${check.risk}, ${check.result?.status ?? 'pending'})`,
        search: [check.id, check.title, check.expected, ...check.steps, check.result?.notes],
        head: (selected: boolean) => (
          <Text>
            [<Text color={selected ? undefined : check.result?.status === 'fail' ? TONE.bad : check.result?.status === 'pass' ? TONE.good : undefined}>{checkGlyph(check.result?.status)}</Text>]
            {' '}<Badge tone={riskTone(check.risk)}>{check.risk}</Badge>{' '}
            <Text bold={selected}>{check.id} {check.title}</Text>
            <Text color={selected ? undefined : MUTED}>  {check.result?.status ?? 'pending'}</Text>
          </Text>
        ),
        details: (): Detail[] => [
          { label: 'Start', text: `${check.startingState} (${check.kind})` },
          ...check.steps.map((step, i) => ({ label: i === 0 ? 'Steps' : '', text: `${i + 1}. ${step}` })),
          { label: 'Expected', text: check.expected },
          ...('notApplicable' in check.breakCondition
            ? [{ label: 'Break it', text: `n/a: ${check.breakCondition.notApplicable}` }]
            : [{ label: 'Break it', text: `${check.breakCondition.steps.join('; ')} → ${check.breakCondition.expected}` }]),
          ...(check.result?.notes || check.result?.checkedBy
            ? [{ label: 'Result', text: `${check.result.status}${check.result.notes ? `: ${check.result.notes}` : ''}${check.result.checkedBy ? ` (${check.result.checkedBy})` : ''}` }] : []),
        ],
      })),
    },
  ]
}

/** A merged finding's decision, as a mark: the reviewer's latest decision on it, on whichever run it was recorded. */
export const mergedMark = (finding: MergedLike): Mark | undefined =>
  finding.decision && (finding.decision.status === 'filed' || finding.decision.status === 'dismissed')
    ? {
      decision: finding.decision.status, ...(finding.decision.dismissalKind ? { kind: finding.decision.dismissalKind } : {}),
      ...(finding.decision.reason ? { reason: finding.decision.reason } : {}), ...(finding.decision.by ? { by: finding.decision.by } : {}),
    }
    : undefined

/**
 * A merged finding's row id: unique even for a finding resolved and then
 * raised again, which is listed twice (once per run that last raised it), and
 * the same across reloads, so the cursor follows the finding, not its place.
 */
export const mergedId = (finding: MergedLike): string => `${finding.track}:${finding.lastRaised.id}:${finding.findingId}`

/** What a merged finding says in full: its details from the run that last raised it (or its snapshot), then where it came from and where it stands. */
export function mergedDetails(finding: MergedLike): Detail[] {
  const mark = mergedMark(finding)
  const where = rangeText(finding)
  const own: Detail[] = finding.detail ? findingDetails(finding.detail, mark) : [
    ...(where ? [{ label: 'Where', text: where }] : []),
    ...(finding.evidence ? [{ label: 'Evidence', text: finding.evidence, oneLine: true }] : []),
    { label: 'Rule', text: finding.rule },
    ...(mark ? [{ label: 'Decision', text: decisionText(mark) }] : []),
  ]
  const still = finding.status === 'resolved' ? undefined : stillThereText(finding)
  return [
    ...own,
    ...(finding.status === 'resolved' ? [{ label: 'Resolved', text: resolvedText(finding), color: TONE.good }] : []),
    // Only when an earlier run raised it and a later one still has it: muted, and never copied.
    ...(still ? [{ label: '', text: still, muted: true }] : []),
  ]
}

/**
 * The Findings tab of a target's review: every finding of its runs once,
 * by category, each saying which run raised it (once more than one run
 * did); the ones a newer run
 * resolved in a Resolved section at the end, dimmed and struck through.
 */
export function mergedSections(findings: MergedLike[], width: number, { sources = true }: { /** Say on each row which run raised it: off when one run raised them all. */ sources?: boolean } = {}): Section[] {
  const wide = width >= 80
  const colors: Record<string, string> = { Blockers: TONE.bad, 'Should fix': TONE.warn, 'Also noted': C.info }
  const indexed = findings.map((finding, index) => ({ finding, index }))
  const item = ({ finding, index }: { finding: MergedLike; index: number }, also: boolean) => {
    const mark = mergedMark(finding)
    const resolved = finding.status === 'resolved'
    const detail = finding.detail
    const at = detail ? locationOf(detail) : finding.path ? { path: finding.path, line: lineOf(finding.startLine) } : undefined
    const title = mergedTitle(finding)
    const label = also && detail ? `${detail.category}: ${title}` : title
    const source = resolved ? resolvedText(finding) : raisedText(finding)
    return {
      id: mergedId(finding),
      title,
      location: at,
      search: [title, finding.rule, detail?.category, at?.path, detail?.evidence.text ?? finding.evidence, detail?.fix, source, finding.status],
      head: (selected: boolean) => (
        <Text dimColor={resolved && !selected}>
          {detail ? <><Badge tone={resolved ? 'neutral' : riskTone(detail.risk)}>{detail.risk}</Badge>{' '}</> : null}
          {resolved ? <Text color={selected ? undefined : TONE.good}>{TONE_GLYPH.good} </Text> : null}
          {mark && !resolved ? <Text color={selected ? undefined : mark.decision === 'filed' ? TONE.good : MUTED}>{mark.decision === 'filed' ? GLYPH.filed : GLYPH.dismissed} </Text> : null}
          <Text bold={selected} strikethrough={resolved || mark?.decision === 'dismissed'}>{label}</Text>
          {detail && disputed(detail) ? <Text color={selected ? undefined : MUTED}> (disputed)</Text> : null}
          {mark && !resolved ? <Text color={selected ? undefined : MUTED}> [{markText(mark)}]</Text> : null}
          {sources || resolved ? <Text color={selected ? undefined : MUTED}>  {source}</Text> : null}
          {wide && at ? <Text color={selected ? undefined : MUTED}>  {locationText(at)}</Text> : null}
        </Text>
      ),
      details: () => mergedDetails(finding),
    }
  }
  const open = indexed.filter(({ finding }) => finding.status !== 'resolved')
  return [
    ...SECTIONS.map((section) => ({
      heading: section.name,
      color: colors[section.name],
      items: open.filter(({ finding }) => finding.detail && (section.categories as readonly string[]).includes(finding.detail.category)).map((one) => item(one, section.name === 'Also noted')),
    })),
    // A finding whose run's review.json can't be read: its snapshot, without a category.
    { heading: 'Other', color: MUTED, items: open.filter(({ finding }) => !finding.detail).map((one) => item(one, false)) },
    { heading: 'Resolved', color: MUTED, items: indexed.filter(({ finding }) => finding.status === 'resolved').map((one) => item(one, false)) },
  ]
}

/** The Runs tab: a target's runs, newest first, the one whose stages are open marked. */
export function runSections(runs: RunSummary[], stagesOf: string | undefined): Section[] {
  return [{
    heading: 'Runs',
    items: [...runs].reverse().map((run) => {
      const state = runState(run)
      const findings = run.codeFindings && run.state === 'finished' ? `${run.findings} finding${run.findings === 1 ? '' : 's'}` : ''
      return {
        id: run.id,
        title: `run ${run.id} · ${runLevelText(run)} · ${state} · ${run.head.slice(0, 7)}`,
        search: [run.id, runLevelText(run), state, run.head],
        head: (selected: boolean) => (
          <Text>
            <Text bold={selected}>{`run ${runSeq(run.id)}`.padEnd(8)}</Text>
            <Text color={selected ? undefined : MUTED}>{runLevelText(run).padEnd(13)}</Text>
            <Text color={selected ? undefined : run.state === 'finished' ? undefined : (run.state === 'active' || run.state === 'preparing') && !waitsForYou(run) ? C.info : TONE.warn}>{`${(run.state === 'active' || run.state === 'preparing') && !waitsForYou(run) ? `${STAGE_GLYPH.running} ` : ''}${state}`.padEnd(17)}</Text>
            <Text color={selected ? undefined : MUTED}>{run.head.slice(0, 7).padEnd(9)}{findings.padEnd(12)}{runDate(run.finishedAt ?? run.createdAt)}</Text>
            {run.id === stagesOf ? <Text color={selected ? undefined : C.accent}>  · stages</Text> : null}
          </Text>
        ),
        details: (): Detail[] => [
          { label: 'Run', text: run.id },
          { label: 'Level', text: runLevelText(run) },
          { label: 'State', text: state },
          { label: 'Head', text: run.head },
          ...('incremental' in run ? [{ label: 'Reviewed', text: (run as RunSummary & { incremental: boolean }).incremental ? 'the commits since the last review' : 'the whole change' }] : []),
          { label: 'Started', text: runDate(run.createdAt) },
          ...(run.finishedAt ? [{ label: 'Finished', text: runDate(run.finishedAt) }] : []),
          ...(findings ? [{ label: 'Findings', text: findings }] : []),
          // What was done to it after its report, newest first, and where from (#158).
          ...[...('activity' in run ? (run as RunSummary & { activity?: RunActivity[] }).activity ?? [] : [])].reverse()
            .map((one, i) => ({ label: i ? '' : 'Activity', text: `${one.text} · via ${one.via} · ${runDate(one.at)}` })),
          { label: '', text: 'enter shows its stages' },
        ],
      }
    }),
  }]
}

