/**
 * Settings and doctor (#124). The settings are edited in place, a tab per
 * part (stages, budget, models, general): changed rows are marked, and ctrl-s
 * (or w) saves them all through `reviewkit settings set --json`'s own code,
 * which refuses what the CLI refuses. "In force" is what `reviewkit settings`
 * prints, each optional stage with why it's off here. Doctor runs in a child
 * process (setup.ts) the first time its tab opens, and again on `R`. `c`
 * copies the selected setting (`C` the tab); on In force and Doctor, both copy
 * what `reviewkit settings` and `reviewkit doctor` print.
 */
import { useEffect, useRef, useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { render as doctorText, type CheckStatus } from '../../review/doctor'
import { copiedMessage } from '../clipboard'
import { labelOf, safeText, truncate, wrap } from '../model'
import type { DoctorResult, SettingsInForce, SetupSource, UserSettings } from '../setup'
import { cycle, fields, parse, patchOf, SECTIONS, shown, valueAt, type Field, type Value } from '../settings-form'
import { edited } from '../components/input'
import { ACCENT, C, MUTED, TONE, TONE_GLYPH } from '../theme'
import { HELP, KeyHelp } from '../components/Help'
import { Badge, Pane, PANE_X, PANE_Y } from '../components/Pane'
import { Shell, shellBody, useShell } from '../components/Shell'
import { Viewport, type Row } from '../components/Viewport'

/** The tabs where the settings can be saved; a source that can't save has only In force and Doctor. */
export const SETTINGS_TABS = [...SECTIONS, 'In force', 'Doctor'] as const
export const READ_ONLY_TABS = ['In force', 'Doctor'] as const

/**
 * What the reviewer can do from here, by the command it stands for. Only
 * commands a person types (`audience: 'user'` in cli.ts) may appear; a test
 * checks it.
 */
export const SETTINGS_ACTIONS = [
  { key: 'ctrl-s', command: 'settings', does: 'save your changes, as settings set --json does' },
  { key: 'R', command: 'doctor', does: 'run the doctor again' },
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

type Doctor = { state: 'idle' } | { state: 'running' } | { state: 'done'; result: DoctorResult } | { state: 'failed'; error: string }

const FIELDS = fields()

/** The body's rows from which what a setting does gets a pane under the list. */
const ABOUT_FROM = 22

export function Settings({ setup, width, height, onBack, onPick }: {
  /** Already passed through safeSetup. */
  setup: SetupSource
  width: number
  height: number
  onBack: () => void
  onPick: () => void
}) {
  const { exit } = useApp()
  const { active, focusNav, hasNav, copy } = useShell()
  const editable = Boolean(setup.user && setup.save)
  const tabs: readonly string[] = editable ? SETTINGS_TABS : READ_ONLY_TABS
  const [tab, setTab] = useState(0)
  const [help, setHelp] = useState(false)
  const [tops, setTops] = useState(() => tabs.map(() => 0))
  const [cursors, setCursors] = useState(() => tabs.map(() => 0))
  const readInForce = () => {
    try {
      return { value: setup.settings() }
    } catch (error) {
      return { error: (error as Error).message }
    }
  }
  const [settings, setSettings] = useState(readInForce)
  const readUser = (): { value?: UserSettings; error?: string } => {
    if (!setup.user) return {}
    try {
      return { value: setup.user() }
    } catch (error) {
      return { error: (error as Error).message }
    }
  }
  const [user, setUser] = useState(readUser)
  /** Your changes, not saved yet: path → value. */
  const [edits, setEdits] = useState<Map<string, Value>>(() => new Map())
  /** A number or a name being typed. `fresh`: the old value is shown, and the first key typed replaces it. */
  const [typing, setTyping] = useState<{ field: Field; text: string; error?: string; fresh?: boolean }>()
  const [toast, setToast] = useState<{ text: string; tone?: 'good' | 'bad' | 'warn' }>()
  const [leaving, setLeaving] = useState(false)
  const [doctor, setDoctor] = useState<Doctor>({ state: 'idle' })
  const running = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => running.current?.abort(), [])

  const tabName = tabs[tab]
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
    if (tabName === 'Doctor' && doctor.state === 'idle') check()
  }, [tab])

  const body = shellBody(width, height, hasNav)
  const isForm = (SECTIONS as readonly string[]).includes(tabName)
  // Tall enough, what the selected setting does is a pane of its own under the list; shorter, three rows in it.
  const split = isForm && body.height >= ABOUT_FROM
  const aboutHeight = split ? Math.max(6, Math.min(9, Math.floor(body.height * 0.3))) : 0
  const listHeight = body.height - aboutHeight
  const inner = body.width - PANE_X
  // A short terminal gives the description's two rows to the list.
  const compact = body.height < 20
  const bodyHeight = Math.max(1, listHeight - PANE_Y - (compact ? 0 : 2) - (isForm && !split ? 3 : 0))

  const formFields = FIELDS.filter((field) => field.section === tabName)
  const cursor = Math.min(cursors[tab], Math.max(0, formFields.length - 1))
  const selected = isForm ? formFields[cursor] : undefined
  const valueOf = (field: Field): Value | undefined => (edits.has(field.path) ? edits.get(field.path) : user.value && valueAt(user.value, field.path))
  const changed = (field: Field) => edits.has(field.path)
  const setValue = (field: Field, value: Value) => setEdits((all) => {
    const next = new Map(all)
    if (user.value && valueAt(user.value, field.path) === value) next.delete(field.path)
    else next.set(field.path, value)
    return next
  })

  const labelWidth = Math.min(28, Math.max(...FIELDS.map((f) => f.label.length)) + 3)
  const rows: Row[] = (() => {
    if (isForm) {
      if (user.error) return wrap(`Can't read the settings: ${user.error}`, inner - 2).map((line, i) => ({ key: `err:${i}`, node: <Text color={TONE.bad}>{line}</Text> }))
      return formFields.map((field, i) => {
        const value = valueOf(field)
        const here = i === cursor
        const filled = here && active && !typing
        const editingThis = typing?.field.path === field.path
        const text = field.kind === 'bool'
          ? <Text color={filled ? undefined : value ? TONE.good : MUTED}>{value ? '● on ' : '○ off'}</Text>
          : field.kind === 'enum'
            ? <Text color={filled ? undefined : ACCENT}>‹ {shown(field, value)} ›</Text>
            : editingThis
              ? <Text inverse={typing.fresh}>{typing.text}{typing.fresh ? '' : <Text inverse> </Text>}</Text>
              : <Text color={filled ? undefined : value === null || value === undefined ? MUTED : undefined} underline={here}>{shown(field, value)}</Text>
        return {
          key: field.path,
          bg: filled ? C.selectedBg : undefined,
          fg: filled ? C.selectedFg : undefined,
          node: (
            <Text>
              <Text color={here && !filled ? ACCENT : undefined}>{here ? '› ' : '  '}</Text>
              {truncate(field.label, labelWidth - 2).padEnd(labelWidth)}
              {text}
              {changed(field) ? <Text color={filled ? undefined : TONE.warn}> •</Text> : null}
            </Text>
          ),
        }
      })
    }
    if (tabName === 'In force' || tabName === 'Settings') {
      return settings.value ? settingsRows(settings.value, inner) : wrap(`Can't read the settings: ${settings.error}`, inner - 2).map((line, i) => ({ key: `err:${i}`, node: <Text color={TONE.bad}>{line}</Text> }))
    }
    return doctor.state === 'done' ? doctorRows(doctor.result, inner)
      : doctor.state === 'failed' ? wrap(doctor.error, inner - 2).map((line, i) => ({ key: `err:${i}`, node: <Text color={TONE.bad}>{line}</Text> }))
        : wrap('Running reviewkit doctor: Node, git, the GitHub origin, gh and its login, the agent CLIs, your settings and this repository\'s setup. `gh auth status` asks GitHub, so it can take a few seconds.', inner - 2)
          .map((line, i) => ({ key: `run:${i}`, node: <Text color={ACCENT}>{line}</Text> }))
  })()
  const last = Math.max(0, rows.length - bodyHeight)
  const top = Math.min(tops[tab], last)
  const scrollTo = (next: number) => setTops((all) => all.map((t, i) => (i === tab ? Math.max(0, Math.min(next, last)) : t)))
  const moveTo = (next: number) => setCursors((all) => all.map((c, i) => (i === tab ? Math.max(0, Math.min(next, formFields.length - 1)) : c)))
  const switchTo = (next: number) => { setTab((next + tabs.length) % tabs.length); setLeaving(false) }

  const save = () => {
    if (!edits.size) return setToast({ text: 'nothing to save' })
    try {
      setup.save!(patchOf(edits))
      const n = edits.size
      setEdits(new Map())
      setUser(readUser())
      setSettings(readInForce())
      setToast({ text: `saved ${n} change${n === 1 ? '' : 's'} to ${settings.value?.settingsFile ?? 'your settings'}`, tone: 'good' })
    } catch (error) {
      setToast({ text: `refused: ${(error as Error).message}`, tone: 'bad' })
    }
  }

  const copied = (what: string, text: string, name: string) => setToast({ text: safeText(copiedMessage(what, copy(text, name))), tone: 'good' })
  /** A setting as `settings set` takes it: `stages.verifyFindings = true`, an unsaved change marked. */
  const settingLine = (field: Field) => `${field.path} = ${JSON.stringify(valueOf(field) ?? null)}${changed(field) ? '  (not saved)' : ''}`
  /** The tab's text: what `reviewkit settings` or `reviewkit doctor` prints, or each setting of a form tab. */
  const tabText = (): string | undefined => {
    if (isForm) return user.value ? `${formFields.map(settingLine).join('\n')}\n` : undefined
    if (tabName === 'Doctor') return doctor.state === 'done' ? `${doctorText(doctor.result.checks)}\n` : undefined
    return settings.value ? `${JSON.stringify(settings.value, null, 2)}\n` : undefined
  }
  /** `c`: the selected setting; on In force and Doctor, which have no rows to select, the whole tab. */
  const copyOne = () => {
    if (isForm && selected && user.value) return copied(selected.path, `${settingLine(selected)}\n`, `reviewkit-${selected.path}.txt`)
    if (isForm) return setToast({ text: 'Nothing to copy here: the settings can\'t be read.' })
    copyAll()
  }
  /** `C`: the whole tab. */
  const copyAll = () => {
    const text = tabText()
    if (!text) return setToast({ text: tabName === 'Doctor' ? 'Nothing to copy yet: the doctor hasn\'t finished.' : 'Nothing to copy here: the settings can\'t be read.' })
    const slug = tabName.toLowerCase().replace(/[^a-z]+/g, '-')
    copied(isForm ? `the ${tabName.toLowerCase()} settings` : tabName === 'Doctor' ? 'the doctor\'s report' : 'the settings in force', text, `reviewkit-${slug}.txt`)
  }

  /** Before leaving the screen: with changes unsaved, the first time only warns. */
  const leave = (): boolean => {
    if (!edits.size || leaving) return true
    setLeaving(true)
    setToast({ text: `${edits.size} unsaved: ctrl-s saves them; leave again to drop them`, tone: 'warn' })
    return false
  }

  /** The selected field: a switch flips, a choice moves on, a number or a name opens for typing. */
  const change = () => {
    if (!selected || !user.value) return
    if (selected.kind === 'bool' || selected.kind === 'enum') return setValue(selected, cycle(selected, valueOf(selected)))
    const value = valueOf(selected)
    setTyping({ field: selected, text: value === null || value === undefined ? '' : String(value), fresh: true })
  }

  useInput((input, key) => {
    if (help) return
    // ctrl-n is the shell's: it asks `leave` first, and this screen mustn't clear what that set.
    if (key.ctrl && input === 'n' && !typing) return
    setToast(undefined)
    if (typing) {
      if (key.escape) return setTyping(undefined)
      if (key.return) {
        const parsed = parse(typing.field, typing.text)
        if ('problem' in parsed) return setTyping({ ...typing, error: parsed.problem })
        setValue(typing.field, parsed.value)
        return setTyping(undefined)
      }
      if (key.ctrl && input === 'u') return setTyping({ ...typing, text: '', fresh: false, error: undefined })
      const next = edited(typing.fresh ? '' : typing.text, input, key)
      if (next !== undefined) setTyping({ ...typing, text: next, fresh: false, error: undefined })
      return
    }
    if ((key.ctrl && input === 's') || (input === 'w' && isForm)) return save()
    // r and q confirm leaving without the changes the second time: ctrl-r and ctrl-q, which arrive as r and q with ctrl, don't.
    const plain = !key.ctrl && !key.meta
    if (input === 'r' && plain) return leave() && onPick()
    if (input === 'q' && plain) {
      if (edits.size && !leaving) { setLeaving(true); return setToast({ text: `${edits.size} unsaved: ctrl-s saves them, q again quits without them`, tone: 'warn' }) }
      return exit()
    }
    if (input === '?') return setHelp(true)
    if (key.escape) {
      // With a sidebar esc only moves to it: the screen, and its changes, stay.
      if (hasNav) return focusNav()
      if (edits.size && !leaving) { setLeaving(true); return setToast({ text: `${edits.size} unsaved: ctrl-s saves them, esc again leaves without them`, tone: 'warn' }) }
      return onBack()
    }
    setLeaving(false)
    if (input === 'R' && tabName === 'Doctor' && doctor.state !== 'running') return check()
    if (input === 'c') return copyOne()
    if (input === 'C') return copyAll()
    if (key.tab && key.shift) return switchTo(tab - 1)
    if (key.tab || input === 'l' || key.rightArrow) return switchTo(tab + 1)
    if (input === 'h' || key.leftArrow) return switchTo(tab - 1)
    if (/^[1-9]$/.test(input) && Number(input) <= tabs.length) return switchTo(Number(input) - 1)
    if (isForm) {
      if (input === 'j' || key.downArrow) return moveTo(cursor + 1)
      if (input === 'k' || key.upArrow) return moveTo(cursor - 1)
      if (input === 'g' || key.home) return moveTo(0)
      if (input === 'G' || key.end) return moveTo(formFields.length - 1)
      if (key.return || input === ' ') return change()
      if (input === 'u' && selected) return setEdits((all) => { const next = new Map(all); next.delete(selected.path); return next })
      return
    }
    if (input === 'j' || key.downArrow) return scrollTo(top + 1)
    if (input === 'k' || key.upArrow) return scrollTo(top - 1)
    if (key.pageDown || (key.ctrl && input === 'd')) return scrollTo(top + Math.max(1, Math.floor(bodyHeight / 2)))
    if (key.pageUp || (key.ctrl && input === 'u')) return scrollTo(top - Math.max(1, Math.floor(bodyHeight / 2)))
    if (input === 'g' || key.home) return scrollTo(0)
    if (input === 'G' || key.end) return scrollTo(last)
  }, { isActive: active })

  if (help) return <KeyHelp screen="settings" width={width} height={height} hide={tabName === 'Doctor' ? [] : ['R']} onLeave={leave} onClose={() => setHelp(false)} />

  const right = tabName === 'Doctor'
    ? doctor.state === 'running' ? 'checking…' : doctor.state === 'done' ? (doctor.result.ready ? 'ready' : 'not ready') : ''
    : edits.size ? `${edits.size} unsaved` : editable ? 'saved' : 'read-only'
  const ready = doctor.state === 'done' ? doctor.result.ready : undefined
  const badge = tabName === 'Doctor' ? (ready === undefined ? undefined : ready ? 'good' : 'bad') : edits.size ? 'warn' : undefined

  // What the selected field does, and whether a review here runs it.
  const stageKey = selected?.path.startsWith('stages.') ? selected.path.slice(7) : undefined
  const inForce = stageKey && settings.value ? (settings.value as unknown as Record<string, { run: boolean; reason?: string }>)[stageKey] : undefined
  const about: Row[] = selected ? [
    ...wrap(selected.help, Math.max(10, inner - 1)).map((line, i) => ({ key: `help:${i}`, node: <Text>{line}</Text> })),
    ...(inForce ? [{ key: 'gap', node: <Text> </Text> }, ...wrap(changed(selected) ? 'Changed: ctrl-s saves it, u undoes it.' : inForce.run ? 'Runs in a review here.' : `Off here: ${inForce.reason ?? 'off'}.`, Math.max(10, inner - 1)).map((line, i) => ({ key: `force:${i}`, node: <Text color={changed(selected) ? TONE.warn : inForce.run ? TONE.good : MUTED}>{line}</Text> }))] : []),
    ...(split && settings.value ? [{ key: 'gap2', node: <Text> </Text> }, { key: 'saves', node: <Text color={MUTED} wrap="truncate-end">{`Saves to ${settings.value.settingsFile}`}</Text> }] : []),
  ] : []

  const statusLeft = typing
    ? <Text><Text bold>{typing.field.label}:</Text> {typing.text}<Text inverse> </Text>{typing.error ? <Text color={TONE.bad}>  {typing.error}</Text> : <Text color={MUTED}>  enter ok · esc cancel</Text>}</Text>
    : undefined
  const description: Record<string, string> = {
    Stages: 'Optional stages on top of the level. space switches one.',
    Budget: 'Token budgets per level, and what a headless review does once one is spent.',
    Models: 'The model each part of a review runs on, per agent.',
    General: 'Subagents, the Lite verdict, and how long finished runs are kept.',
    'In force': 'Your settings, and what they mean in this repository',
    Settings: 'Your settings, and what they mean in this repository',
    Doctor: 'Is this machine and repository ready for a review',
  }

  return (
    <Shell
      width={width}
      height={height}
      crumb="settings"
      headerRight={right ? (badge === undefined ? <Text color={MUTED}>{right}</Text> : <Badge tone={badge as 'good' | 'bad' | 'warn'}>{badge === 'good' ? '✓ ' : badge === 'bad' ? '✗ ' : ''}{right}</Badge>) : undefined}
      headerRightWidth={right.length + (badge === undefined ? 0 : 4)}
      mode={typing ? 'TYPE' : doctor.state === 'running' && tabName === 'Doctor' ? 'CHECKING' : isForm ? 'EDIT' : 'READ-ONLY'}
      keys={isForm ? HELP.settingsEdit : HELP.settings}
      hide={tabName === 'Doctor' ? [] : ['R']}
      statusLeft={statusLeft}
      toast={toast}
      typing={Boolean(typing)}
      onLeave={leave}
      commands={[
        { id: 'save', label: 'Save the settings', key: 'ctrl-s', ...(edits.size ? {} : { reason: 'nothing changed' }), run: save },
        { id: 'doctor', label: 'Run the doctor again', key: 'R', ...(doctor.state === 'running' ? { reason: 'already running' } : {}), run: () => { switchTo(tabs.length - 1); check() } },
        ...(isForm ? [{ id: 'copy-setting', label: 'Copy this setting', key: 'c', ...(selected && user.value ? {} : { reason: 'nothing selected' }), run: copyOne }] : []),
        { id: 'copy-tab', label: isForm ? `Copy the ${tabName.toLowerCase()} settings` : tabName === 'Doctor' ? 'Copy the doctor\'s report' : 'Copy the settings in force', key: 'C', ...(tabText() ? {} : { reason: tabName === 'Doctor' ? 'the doctor hasn\'t finished' : 'the settings can\'t be read' }), run: copyAll },
      ]}
    >
      <Box flexDirection="column" width={body.width} height={body.height}>
        <Pane tabs={tabs.map((label) => ({ label }))} active={tab} width={body.width} height={listHeight} focused={active}>
          {compact ? null : <Text color={MUTED} wrap="truncate-end">{description[tabName]}</Text>}
          {compact ? null : <Text> </Text>}
          <Viewport rows={rows} focus={isForm ? [cursor, cursor] : [top, Math.min(rows.length - 1, top + bodyHeight - 1)]} height={bodyHeight} width={inner} />
          {isForm && !split ? <Viewport rows={about.slice(0, 3)} focus={[0, 0]} height={3} width={inner} /> : null}
        </Pane>
        {split ? (
          <Pane title={selected?.label ?? 'About'} width={body.width} height={aboutHeight}>
            <Viewport rows={about} focus={[0, 0]} height={aboutHeight - PANE_Y} width={inner} />
          </Pane>
        ) : null}
      </Box>
    </Shell>
  )
}
