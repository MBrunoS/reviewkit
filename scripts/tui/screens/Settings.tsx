/**
 * Settings and doctor (#124), read-only: what `reviewkit settings` prints,
 * each optional stage with why it's off here, and what `reviewkit doctor`
 * finds. Doctor runs in a child process (setup.ts) the first time its tab
 * opens, and again on `c`. Changing a setting stays with `reviewkit settings set --json`.
 */
import { useEffect, useRef, useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { render as doctorText, type CheckStatus } from '../../review/doctor'
import { wrap } from '../model'
import type { DoctorResult, SettingsInForce, SetupSource } from '../setup'
import { ACCENT, MUTED, TONE, TONE_GLYPH } from '../theme'
import { HELP, KeyHelp } from '../components/Help'
import { Badge, Pane, PANE_X, PANE_Y } from '../components/Pane'
import { Shell, shellBody, useShell } from '../components/Shell'
import { Viewport, type Row } from '../components/Viewport'

export const SETTINGS_TABS = ['Settings', 'Doctor'] as const

/**
 * What the reviewer can do from here, by the command it stands for. Only
 * commands a person types (`audience: 'user'` in cli.ts) may appear; a test
 * checks it. Nothing here writes.
 */
export const SETTINGS_ACTIONS = [
  { key: 'c', command: 'doctor', does: 'run the doctor again' },
  { key: 'r', command: 'status', does: 'history: pick a run' },
] as const

const DOCTOR_GLYPH: Record<CheckStatus, string> = { ok: TONE_GLYPH.good, warn: TONE_GLYPH.warn, fail: TONE_GLYPH.bad, note: '·' }
const DOCTOR_COLOUR: Record<CheckStatus, string> = { ok: TONE.good, warn: TONE.warn, fail: TONE.bad, note: MUTED }

/** The optional stages, in `reviewkit settings` order, as the keys a settings patch takes. */
const STAGE_KEYS = [
  'nearby', 'verifyFindings', 'revertCheck', 'mutation', 'secondExplain', 'higherLimits', 'fullCallChains', 'mediumRiskVariants',
  'strongVerifier', 'securityLens', 'dataLens', 'migrationsLens', 'execute', 'handoff',
] as const

const number = (n: number) => n.toLocaleString('en-US')
const pairs = (entries: [string, unknown][]) => entries.map(([key, value]) => `${key} ${typeof value === 'number' ? number(value) : value === null ? 'cleared' : String(value)}`).join(' · ')

/** A label and its text, wrapped under itself; the first row carries the label. */
function labelled(rows: Row[], key: string, label: string, text: string, width: number, { labelWidth = 16, color }: { labelWidth?: number; color?: string } = {}) {
  for (const [i, line] of wrap(text, Math.max(10, width - labelWidth - 2)).entries()) {
    rows.push({ key: `${key}:${i}`, node: <Text>{'  '}<Text bold>{(i === 0 ? label : '').padEnd(labelWidth)}</Text><Text color={color}>{line}</Text></Text> })
  }
}

const heading = (rows: Row[], key: string, text: string) => rows.push({ key: `h:${key}`, node: <Text bold color={ACCENT}>{text}</Text> })
const gap = (rows: Row[], key: string) => rows.push({ key: `gap:${key}`, node: <Text> </Text> })

export function settingsRows(settings: SettingsInForce, width: number): Row[] {
  const rows: Row[] = []
  labelled(rows, 'file', 'File', settings.settingsFile, width, { labelWidth: 10 })
  gap(rows, 'file')
  heading(rows, 'stages', 'Optional stages: what a review here runs')
  const stageWidth = Math.max(...STAGE_KEYS.map((k) => k.length)) + 2
  for (const name of STAGE_KEYS) {
    const stage = settings[name]
    // Why a stage is off, wrapped under itself: the reason is the point of the row.
    for (const [i, line] of wrap(stage.run ? 'runs' : `off: ${stage.reason ?? 'off'}`, Math.max(10, width - stageWidth - 6)).entries()) {
      rows.push({
        key: `stage:${name}:${i}`,
        node: (
          <Text>
            {'  '}<Text color={stage.run ? TONE.good : MUTED}>{i > 0 ? ' ' : stage.run ? TONE_GLYPH.good : '·'}</Text>{' '}
            <Text>{(i === 0 ? name : '').padEnd(stageWidth)}</Text>
            <Text color={MUTED}>{line}</Text>
          </Text>
        ),
      })
    }
  }
  rows.push({ key: 'stage:subagents', node: <Text>{'  '}<Text color={settings.subagents ? TONE.good : MUTED}>{settings.subagents ? TONE_GLYPH.good : '·'}</Text>{' '}{'subagents'.padEnd(stageWidth)}<Text color={MUTED}>{settings.subagents ? 'on: model-specific subagents may run' : 'off'}</Text></Text> })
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
  for (const [i, line] of wrap('Read-only here. Change them with `reviewkit settings set --json`, the review skill\'s settings, or by editing the file (docs/configuration.md).', width - 2).entries()) {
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
            <Text bold={i === 0}>{(i === 0 ? check.name : '').padEnd(nameWidth)}</Text>{line}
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

type Doctor = { state: 'idle' } | { state: 'running' } | { state: 'done'; result: DoctorResult } | { state: 'failed'; error: string }

export function Settings({ setup, width, height, onBack, onPick }: {
  /** Already passed through safeSetup. */
  setup: SetupSource
  width: number
  height: number
  onBack: () => void
  onPick: () => void
}) {
  const { exit } = useApp()
  const { active, focusNav, hasNav } = useShell()
  const [tab, setTab] = useState(0)
  const [help, setHelp] = useState(false)
  const [tops, setTops] = useState([0, 0])
  const [settings] = useState(() => {
    try {
      return { value: setup.settings() }
    } catch (error) {
      return { error: (error as Error).message }
    }
  })
  const [doctor, setDoctor] = useState<Doctor>({ state: 'idle' })
  const running = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => running.current?.abort(), [])

  const check = () => {
    running.current?.abort()
    const abort = new AbortController()
    running.current = abort
    setDoctor({ state: 'running' })
    setup.doctor(abort.signal).then(
      (result) => { if (!abort.signal.aborted) setDoctor({ state: 'done', result }) },
      (error: unknown) => { if (!abort.signal.aborted) setDoctor({ state: 'failed', error: (error as Error).message }) },
    )
  }
  // The doctor runs the first time its tab opens: it reaches GitHub, so not before it's asked for.
  useEffect(() => {
    if (SETTINGS_TABS[tab] === 'Doctor' && doctor.state === 'idle') check()
  }, [tab])

  const body = shellBody(width, height, hasNav)
  const inner = body.width - PANE_X
  // A short terminal gives the description's two rows to the list.
  const compact = body.height < 20
  const bodyHeight = Math.max(1, body.height - PANE_Y - (compact ? 0 : 2))
  const rows: Row[] = SETTINGS_TABS[tab] === 'Settings'
    ? settings.value ? settingsRows(settings.value, inner) : wrap(`Can't read the settings: ${settings.error}`, inner - 2).map((line, i) => ({ key: `err:${i}`, node: <Text color={TONE.bad}>{line}</Text> }))
    : doctor.state === 'done' ? doctorRows(doctor.result, inner)
      : doctor.state === 'failed' ? wrap(doctor.error, inner - 2).map((line, i) => ({ key: `err:${i}`, node: <Text color={TONE.bad}>{line}</Text> }))
        : wrap('Running reviewkit doctor: Node, git, the GitHub origin, gh and its login, the agent CLIs, your settings and this repository\'s setup. `gh auth status` asks GitHub, so it can take a few seconds.', inner - 2)
          .map((line, i) => ({ key: `run:${i}`, node: <Text color={ACCENT}>{line}</Text> }))
  const last = Math.max(0, rows.length - bodyHeight)
  const top = Math.min(tops[tab], last)
  const scrollTo = (next: number) => setTops((all) => all.map((t, i) => (i === tab ? Math.max(0, Math.min(next, last)) : t)))

  useInput((input, key) => {
    if (help) return
    if (input === 'q') return exit()
    if (input === '?') return setHelp(true)
    if (key.escape) return onBack()
    if (input === 'r') return onPick()
    if (input === 'c' && SETTINGS_TABS[tab] === 'Doctor' && doctor.state !== 'running') return check()
    const switchTo = (next: number) => setTab((next + SETTINGS_TABS.length) % SETTINGS_TABS.length)
    if (key.tab && hasNav) return focusNav()
    if (key.tab && key.shift) return switchTo(tab - 1)
    if (key.tab || input === 'l' || key.rightArrow) return switchTo(tab + 1)
    if (input === 'h' || key.leftArrow) return switchTo(tab - 1)
    if (input === '1' || input === '2') return switchTo(Number(input) - 1)
    if (input === 'j' || key.downArrow) return scrollTo(top + 1)
    if (input === 'k' || key.upArrow) return scrollTo(top - 1)
    if (key.pageDown || (key.ctrl && input === 'd')) return scrollTo(top + Math.max(1, Math.floor(bodyHeight / 2)))
    if (key.pageUp || (key.ctrl && input === 'u')) return scrollTo(top - Math.max(1, Math.floor(bodyHeight / 2)))
    if (input === 'g' || key.home) return scrollTo(0)
    if (input === 'G' || key.end) return scrollTo(last)
  }, { isActive: active })

  if (help) return <KeyHelp screen="settings" width={width} height={height} hide={SETTINGS_TABS[tab] === 'Doctor' ? [] : ['c']} onClose={() => setHelp(false)} />

  const right = SETTINGS_TABS[tab] === 'Doctor'
    ? doctor.state === 'running' ? 'checking…' : doctor.state === 'done' ? (doctor.result.ready ? 'ready' : 'not ready') : ''
    : 'read-only'
  const switchTo = (next: number) => setTab((next + SETTINGS_TABS.length) % SETTINGS_TABS.length)
  const ready = doctor.state === 'done' ? doctor.result.ready : undefined
  return (
    <Shell
      width={width}
      height={height}
      crumb={`settings  ›  ${SETTINGS_TABS[tab].toLowerCase()}`}
      headerRight={right ? (ready === undefined ? <Text color={MUTED}>{right}</Text> : <Badge tone={ready ? 'good' : 'bad'}>{ready ? '✓' : '✗'} {right}</Badge>) : undefined}
      headerRightWidth={right.length + (ready === undefined ? 0 : 4)}
      sub={{ heading: 'Settings', entries: SETTINGS_TABS.map((label) => ({ label })), active: tab, pick: switchTo }}
      mode={doctor.state === 'running' && SETTINGS_TABS[tab] === 'Doctor' ? 'CHECKING' : 'READ-ONLY'}
      keys={HELP.settings}
      hide={SETTINGS_TABS[tab] === 'Doctor' ? [] : ['c']}
      commands={[
        { id: 'settings', label: 'Show the settings', key: '1', run: () => switchTo(0) },
        { id: 'doctor', label: 'Run the doctor again', key: 'c', ...(doctor.state === 'running' ? { reason: 'already running' } : {}), run: () => { switchTo(1); check() } },
      ]}
    >
      <Pane title={SETTINGS_TABS[tab] === 'Settings' ? 'reviewkit settings' : 'reviewkit doctor'} width={body.width} height={body.height} focused={active}>
        {compact ? null : <Text color={MUTED} wrap="truncate-end">{SETTINGS_TABS[tab] === 'Settings' ? 'Your settings, and what they mean in this repository' : 'Is this machine and repository ready for a review'}</Text>}
        {compact ? null : <Text> </Text>}
        <Viewport rows={rows} focus={[top, Math.min(rows.length - 1, top + bodyHeight - 1)]} height={bodyHeight} width={inner} />
      </Pane>
    </Shell>
  )
}
