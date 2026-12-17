/**
 * What the Settings and Doctor tabs list: `reviewkit settings`' "In force" rows
 * and `reviewkit doctor`'s, as rows of text that fit a width.
 */
import { Text } from 'ink'
import { render as doctorText, type CheckStatus } from '../../review/doctor'
import { labelOf, safeText, truncate, wrap } from '../model'
import type { DoctorResult, SettingsInForce } from '../setup'
import { ACCENT, MUTED, TONE, TONE_GLYPH } from '../theme'
import type { Row } from '../components/Viewport'

const DOCTOR_GLYPH: Record<CheckStatus, string> = { ok: TONE_GLYPH.good, warn: TONE_GLYPH.warn, fail: TONE_GLYPH.bad, note: '·' }
const DOCTOR_COLOUR: Record<CheckStatus, string> = { ok: TONE.good, warn: TONE.warn, fail: TONE.bad, note: MUTED }

/** The optional stages, in `reviewkit settings` order, as the keys a settings patch takes. */
const STAGE_KEYS = [
  'nearby', 'verifyFindings', 'revertCheck', 'execute', 'handoff',
] as const

const number = (n: number) => n.toLocaleString('en-US')
const pairs = (entries: [string, unknown][]) => entries.map(([key, value]) => `${key} ${typeof value === 'number' ? number(value) : value === null ? 'cleared' : String(value)}`).join(' · ')

/** A label and its text, wrapped under itself; the first row carries the label. */
function labelled(rows: Row[], key: string, label: string, text: string, width: number, { labelWidth = 16, color }: { labelWidth?: number; color?: string } = {}) {
  for (const [i, line] of wrap(text, Math.max(10, width - labelWidth - 2)).entries()) {
    rows.push({ key: `${key}:${i}`, node: <Text>{'  '}<Text bold>{(i === 0 ? labelOf(label) : '').padEnd(labelWidth)}</Text><Text color={color}>{line}</Text></Text> })
  }
}

const heading = (rows: Row[], key: string, text: string) => rows.push({ key: `h:${key}`, node: <Text bold color={ACCENT}>{text}</Text> })
const gap = (rows: Row[], key: string) => rows.push({ key: `gap:${key}`, node: <Text> </Text> })

export function settingsRows(settings: SettingsInForce, width: number): Row[] {
  const rows: Row[] = []
  labelled(rows, 'file', 'File', settings.settingsFile, width, { labelWidth: 10 })
  gap(rows, 'file')
  heading(rows, 'stages', 'Optional stages: what a review here runs')
  const stageWidth = Math.max(...STAGE_KEYS.map((k) => labelOf(k).length)) + 2
  for (const name of STAGE_KEYS) {
    const stage = settings[name]
    // Why a stage is off, wrapped under itself: the reason is the point of the row.
    for (const [i, line] of wrap(stage.run ? 'runs' : `off: ${stage.reason ?? 'off'}`, Math.max(10, width - stageWidth - 6)).entries()) {
      rows.push({
        key: `stage:${name}:${i}`,
        node: (
          <Text>
            {'  '}<Text color={stage.run ? TONE.good : MUTED}>{i > 0 ? ' ' : stage.run ? TONE_GLYPH.good : '·'}</Text>{' '}
            <Text>{(i === 0 ? labelOf(name) : '').padEnd(stageWidth)}</Text>
            <Text color={MUTED}>{line}</Text>
          </Text>
        ),
      })
    }
  }
  rows.push({ key: 'stage:subagents', node: <Text>{'  '}<Text color={settings.subagents ? TONE.good : MUTED}>{settings.subagents ? TONE_GLYPH.good : '·'}</Text>{' '}{'Subagents'.padEnd(stageWidth)}<Text color={MUTED}>{settings.subagents ? 'on: model-specific subagents may run' : 'off'}</Text></Text> })
  gap(rows, 'stages')
  heading(rows, 'models', 'Models')
  for (const [host, roles] of Object.entries(settings.models)) labelled(rows, `model:${host}`, host, pairs(Object.entries(roles)), width)
  gap(rows, 'models')
  heading(rows, 'budget', 'Budget')
  const tokens = Object.entries(settings.budget.tokens)
  labelled(rows, 'tokens', 'tokens', tokens.length ? `${pairs(tokens)}; other levels have none` : 'no token budget at any level', width)
  labelled(rows, 'headless', 'headless', `${settings.budget.headless} once a headless review's budget is spent`, width)
  const { limits } = settings.budget
  const shared = Object.entries(limits).filter(([, value]) => typeof value === 'number')
  labelled(rows, 'limits', 'limits', pairs(shared), width)
  for (const [level, own] of Object.entries(limits)) {
    if (typeof own === 'number') continue
    labelled(rows, `limits:${level}`, `  ${level}`, own === null ? 'its default overrides cleared' : pairs(Object.entries(own ?? {})), width)
  }
  gap(rows, 'budget')
  heading(rows, 'other', 'Retention and rates')
  const retention = Object.entries(settings.retention).filter(([, value]) => value !== undefined && value !== null)
  labelled(rows, 'retention', 'retention', retention.length ? pairs(retention) : 'keeps every finished review', width)
  labelled(rows, 'rates', 'rates', settings.rates ?? 'none: estimates show tokens only', width)
  gap(rows, 'other')
  for (const [i, line] of wrap('What a review here runs with these settings. Change them in the tabs before this one, or with `reviewkit settings set --json` (docs/configuration.md).', width - 2).entries()) {
    rows.push({ key: `change:${i}`, node: <Text color={MUTED}>{line}</Text> })
  }
  return rows
}

export function doctorRows(result: DoctorResult, width: number): Row[] {
  const rows: Row[] = []
  const nameWidth = Math.max(...result.checks.map((c) => c.name.length)) + 2
  const textWidth = Math.max(10, width - nameWidth - 4)
  for (const [n, check] of result.checks.entries()) {
    for (const [i, line] of wrap(check.detail, textWidth).entries()) {
      rows.push({
        key: `c:${n}:${i}`,
        node: (
          <Text>
            {'  '}<Text color={DOCTOR_COLOUR[check.status]}>{i === 0 ? DOCTOR_GLYPH[check.status] : ' '}</Text>{' '}
            <Text bold={i === 0}>{(i === 0 ? labelOf(check.name) : '').padEnd(nameWidth)}</Text>{line}
          </Text>
        ),
      })
    }
    if (check.fix && check.status !== 'ok') {
      for (const [i, line] of wrap(`→ ${check.fix}`, textWidth).entries()) rows.push({ key: `f:${n}:${i}`, node: <Text color={MUTED}>{' '.repeat(nameWidth + 4)}{line}</Text> })
    }
  }
  gap(rows, 'summary')
  // The summary `reviewkit doctor` ends on, word for word.
  const summary = doctorText(result.checks).split('\n').at(-1) ?? ''
  const fails = result.checks.some((c) => c.status === 'fail')
  const warns = result.checks.some((c) => c.status === 'warn')
  for (const [i, line] of wrap(summary, width - 4).entries()) {
    rows.push({ key: `s:${i}`, node: <Text bold color={fails ? TONE.bad : warns ? TONE.warn : TONE.good}>{i === 0 ? `${fails ? TONE_GLYPH.bad : warns ? TONE_GLYPH.warn : TONE_GLYPH.good} ` : '  '}{line}</Text> })
  }
  return rows
}
