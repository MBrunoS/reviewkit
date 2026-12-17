/**
 * Settings and doctor in the walkthrough (`s` in the inbox). The same
 * settings as the old screen, edited in place, a tab each (Stages, Budget,
 * Models, General), then what a review here runs with them (In force) and the
 * doctor. Changed rows are marked; ctrl-s (or `w`) saves them all through
 * `reviewkit settings set --json`'s own code, which refuses what the CLI refuses.
 * The doctor runs in a child process the first time its tab opens, and
 * again on `r`.
 */
import { useEffect, useRef, useState } from 'react'
import { Box, Text, useInput } from 'ink'
import { render as doctorText } from '../../review/doctor'
import { copiedMessage } from '../clipboard'
import { safeText, truncate, wrap } from '../model'
import type { DoctorResult, SettingsInForce, SetupSource, UserSettings } from '../setup'
import { cycle, fields, parse, patchOf, SECTIONS, shown, valueAt, type Field, type Value } from '../settings-form'
import { edited } from '../components/input'
import { Viewport, type Row } from '../components/Viewport'
import { doctorRows, settingsRows } from '../screens/Settings'
import { C, MUTED, PLAIN, TONE } from '../theme'
import { columnOf } from './frame'
import { Hit } from './mouse'

const TABS = [...SECTIONS, 'In force', 'Doctor'] as const
const READ_ONLY = ['In force', 'Doctor'] as const

const FIELDS = fields()

type Doctor = { state: 'idle' } | { state: 'running' } | { state: 'done'; result: DoctorResult } | { state: 'failed'; error: string }

const DESCRIPTION: Record<string, string> = {
  Stages: 'Optional stages on top of the level. space switches one.',
  Budget: 'Token budgets per level, and what a headless review does once one is spent.',
  Models: 'The model each part of a review runs on, per agent.',
  General: 'Subagents, the Lite verdict, and how long finished runs are kept.',
  'In force': 'Your settings, and what they mean in this repository.',
  Doctor: 'Is this machine and repository ready for a review.',
}

export function Settings({ setup, width, height, active, tab: firstTab, onBack, onNote, onClearNote, onTyping, onHints, onHelp, onQuit, copy }: {
  /** Already passed through safeSetup. */
  setup: SetupSource
  width: number
  height: number
  active: boolean
  /** The tab to open on (the doctor, from the gear menu). */
  tab?: 'Doctor'
  onBack: () => void
  onNote: (text: string, tone?: 'good' | 'bad' | 'warn') => void
  /** Tells the screen when a value is being typed, so its hints and the mouse follow. */
  onTyping: (typing: boolean) => void
  /** Takes back a note shown earlier: each key clears it, as it always did. */
  onClearNote: () => void
  /** The hints for the bottom row, which follow the tab and whether a value is being typed. */
  onHints: (hints: string[]) => void
  onHelp: () => void
  onQuit: () => void
  copy: (text: string, name: string) => { program?: string; file?: string }
}) {
  const editable = Boolean(setup.user && setup.save)
  const tabs: readonly string[] = editable ? TABS : READ_ONLY
  const [tab, setTab] = useState(() => Math.max(0, tabs.indexOf(firstTab ?? '')))
  const [tops, setTops] = useState(() => tabs.map(() => 0))
  const [cursors, setCursors] = useState(() => tabs.map(() => 0))
  const readInForce = (): { value?: SettingsInForce; error?: string } => {
    try { return { value: setup.settings() } } catch (error) { return { error: safeText((error as Error).message) } }
  }
  const [settings, setSettings] = useState(readInForce)
  const readUser = (): { value?: UserSettings; error?: string } => {
    if (!setup.user) return {}
    try { return { value: setup.user() } } catch (error) { return { error: safeText((error as Error).message) } }
  }
  const [user, setUser] = useState(readUser)
  /** Your changes, not saved yet: path → value. */
  const [edits, setEdits] = useState<Map<string, Value>>(() => new Map())
  /** A number or a name being typed. `fresh`: the old value is shown, and the first key typed replaces it. */
  const [typing, setTyping] = useState<{ field: Field; text: string; error?: string; fresh?: boolean }>()
  const [leaving, setLeaving] = useState(false)
  const [doctor, setDoctor] = useState<Doctor>({ state: 'idle' })
  const running = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => running.current?.abort(), [])
  useEffect(() => { onTyping(Boolean(typing)) }, [Boolean(typing)])
  useEffect(() => () => onTyping(false), [])

  const tabName = tabs[tab]!
  const check = () => {
    running.current?.abort()
    const abort = new AbortController()
    running.current = abort
    setDoctor({ state: 'running' })
    setup.doctor(abort.signal).then(
      (result) => { if (!abort.signal.aborted) setDoctor({ state: 'done', result }) },
      (error: unknown) => { if (!abort.signal.aborted) setDoctor({ state: 'failed', error: safeText((error as Error).message) }) },
    )
  }
  // The doctor runs the first time its tab opens: it reaches GitHub, so not before it's asked for.
  useEffect(() => {
    if (tabName === 'Doctor' && doctor.state === 'idle') check()
  }, [tab])

  const column = columnOf(width)
  const inner = column.width
  // Every tab by name takes (number, label, two spaces) each; narrower than that, only the open one keeps its name.
  const crowded = tabs.reduce((sum, label, i) => sum + `${i + 1} ${label}`.length + 2, 0) > inner
  const isForm = (SECTIONS as readonly string[]).includes(tabName)
  const hasEdits = edits.size > 0
  useEffect(() => {
    onHints(typing ? ['⏎ ok', 'esc cancel']
      : isForm ? ['esc back', '↑↓ choose', 'space change', ...(editable ? ['ctrl-s save'] : []), 'tab next tab', 'c copy', '? keys']
        : tabName === 'Doctor' ? ['esc back', 'r run again', 'tab next tab', 'c copy', '? keys']
          : ['esc back', '↑↓ scroll', 'tab next tab', 'c copy', '? keys'])
  }, [Boolean(typing), isForm, tabName, editable, hasEdits])
  // The body: a title, a tab row, its description and a gap, the list, and (on a form) a gap and three rows for what the selected setting does.
  const aboutRows = isForm ? 3 : 0
  const listHeight = Math.max(1, height - 4 - (isForm ? aboutRows + 1 : 0))

  const formFields = FIELDS.filter((field) => field.section === tabName)
  const cursor = Math.min(cursors[tab]!, Math.max(0, formFields.length - 1))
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
  const errorRows = (text: string): Row[] => wrap(text, inner - 2).map((line, i) => ({ key: `err:${i}`, node: <Text color={TONE.bad}>{line}</Text> }))
  const rows: Row[] = (() => {
    if (isForm) {
      if (user.error) return errorRows(`Can't read the settings: ${user.error}`)
      return formFields.map((field, i) => {
        const value = valueOf(field)
        const here = i === cursor
        const filled = here && active && !typing
        const editingThis = typing?.field.path === field.path
        const text = field.kind === 'bool'
          ? <Text color={filled ? undefined : value ? TONE.good : MUTED}>{value ? '● on ' : '○ off'}</Text>
          : field.kind === 'enum'
            ? <Text color={filled ? undefined : C.accent}>‹ {shown(field, value)} ›</Text>
            : editingThis
              ? <Text inverse={typing.fresh}>{typing.text}{typing.fresh ? '' : <Text inverse> </Text>}</Text>
              : <Text color={filled ? undefined : value === null || value === undefined ? MUTED : undefined} underline={here}>{shown(field, value)}</Text>
        return {
          key: field.path,
          bg: filled && !PLAIN ? C.selectedBg : undefined,
          fg: filled ? C.selectedFg : undefined,
          node: (
            <Text>
              <Text color={here && !filled ? C.accent : undefined}>{here ? '› ' : '  '}</Text>
              {truncate(field.label, labelWidth - 2).padEnd(labelWidth)}
              {text}
              {changed(field) ? <Text color={filled ? undefined : TONE.warn}> •</Text> : null}
            </Text>
          ),
        }
      })
    }
    if (tabName === 'In force') return settings.value ? settingsRows(settings.value, inner) : errorRows(`Can't read the settings: ${settings.error}`)
    return doctor.state === 'done' ? doctorRows(doctor.result, inner)
      : doctor.state === 'failed' ? errorRows(doctor.error)
        : wrap('Running reviewkit doctor: Node, git, the GitHub origin, gh and its login, the agent CLIs, your settings and this repository\'s setup. `gh auth status` asks GitHub, so it can take a few seconds.', inner - 2)
          .map((line, i) => ({ key: `run:${i}`, node: <Text color={C.accent}>{line}</Text> }))
  })()
  const last = Math.max(0, rows.length - listHeight)
  const top = Math.min(tops[tab]!, last)
  const scrollTo = (next: number) => setTops((all) => all.map((t, i) => (i === tab ? Math.max(0, Math.min(next, last)) : t)))
  const moveTo = (next: number) => setCursors((all) => all.map((c, i) => (i === tab ? Math.max(0, Math.min(next, formFields.length - 1)) : c)))
  const switchTo = (next: number) => { setTab((next + tabs.length) % tabs.length); setLeaving(false) }

  const save = () => {
    if (!edits.size) return onNote('Nothing to save.')
    try {
      setup.save!(patchOf(edits))
      const n = edits.size
      setEdits(new Map())
      setUser(readUser())
      setSettings(readInForce())
      onNote(`Saved ${n} change${n === 1 ? '' : 's'} to ${settings.value?.settingsFile ?? 'your settings'}.`, 'good')
    } catch (error) {
      onNote(`refused: ${safeText((error as Error).message)}`, 'bad')
    }
  }

  const copied = (what: string, text: string, name: string) => onNote(safeText(copiedMessage(what, copy(text, name))), 'good')
  /** A setting as `settings set` takes it: `stages.verifyFindings = true`, an unsaved change marked. */
  const settingLine = (field: Field) => `${field.path} = ${JSON.stringify(valueOf(field) ?? null)}${changed(field) ? '  (not saved)' : ''}`
  /** `c`: the selected setting; on In force and Doctor, which have no rows to select, what `reviewkit settings` or `doctor` prints. */
  const copyOne = () => {
    if (isForm) {
      if (selected && user.value) return copied(selected.path, `${settingLine(selected)}\n`, `reviewkit-${selected.path}.txt`)
      return onNote('Nothing to copy here: the settings can\'t be read.', 'warn')
    }
    if (tabName === 'Doctor') {
      if (doctor.state !== 'done') return onNote('Nothing to copy yet: the doctor hasn\'t finished.', 'warn')
      return copied('the doctor\'s report', `${doctorText(doctor.result.checks)}\n`, 'reviewkit-doctor.txt')
    }
    if (!settings.value) return onNote('Nothing to copy here: the settings can\'t be read.', 'warn')
    copied('the settings in force', `${JSON.stringify(settings.value, null, 2)}\n`, 'reviewkit-in-force.txt')
  }

  /** Before leaving the screen: with changes unsaved, the first time only warns. */
  const leave = () => {
    if (!edits.size || leaving) return onBack()
    setLeaving(true)
    onNote(`${edits.size} unsaved: ctrl-s saves them, esc again leaves without them.`, 'warn')
  }

  /** The selected field: a switch flips, a choice moves on, a number or a name opens for typing. */
  const change = () => {
    if (!selected || !user.value) return
    if (selected.kind === 'bool' || selected.kind === 'enum') return setValue(selected, cycle(selected, valueOf(selected)))
    const value = valueOf(selected)
    setTyping({ field: selected, text: value === null || value === undefined ? '' : String(value), fresh: true })
  }

  useInput((input, key) => {
    onClearNote()
    const plain = !key.ctrl && !key.meta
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
    if ((key.ctrl && input === 's') || (input === 'w' && plain && isForm)) return save()
    if (key.escape) return leave()
    if (input === '?' && plain) return onHelp()
    if (input === 'q' && plain) {
      if (edits.size && !leaving) { setLeaving(true); return onNote(`${edits.size} unsaved: ctrl-s saves them, q again quits without them.`, 'warn') }
      return onQuit()
    }
    setLeaving(false)
    if (input === 'r' && plain && tabName === 'Doctor' && doctor.state !== 'running') return check()
    if (input === 'c' && plain) return copyOne()
    if (key.tab && key.shift) return switchTo(tab - 1)
    if (key.tab || (input === 'l' && plain) || key.rightArrow) return switchTo(tab + 1)
    if ((input === 'h' && plain) || key.leftArrow) return switchTo(tab - 1)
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
    if (key.pageDown || (key.ctrl && input === 'd')) return scrollTo(top + Math.max(1, Math.floor(listHeight / 2)))
    if (key.pageUp || (key.ctrl && input === 'u')) return scrollTo(top - Math.max(1, Math.floor(listHeight / 2)))
    if (input === 'g' || key.home) return scrollTo(0)
    if (input === 'G' || key.end) return scrollTo(last)
  }, { isActive: active })

  const status = tabName === 'Doctor'
    ? doctor.state === 'running' ? 'checking…' : doctor.state === 'done' ? (doctor.result.ready ? '✓ ready' : '✗ not ready') : ''
    : edits.size ? `${edits.size} unsaved` : editable ? 'saved' : 'read-only'

  // What the selected field does, and whether a review here runs it.
  const stageKey = selected?.path.startsWith('stages.') ? selected.path.slice(7) : undefined
  const inForce = stageKey && settings.value ? (settings.value as unknown as Record<string, { run: boolean; reason?: string }>)[stageKey] : undefined
  const about: string[] = selected ? [
    ...wrap(selected.help, Math.max(10, inner - 1)),
    ...(inForce ? wrap(changed(selected) ? 'Changed: ctrl-s saves it, u undoes it.' : inForce.run ? 'Runs in a review here.' : `Off here: ${inForce.reason ?? 'off'}.`, Math.max(10, inner - 1)) : []),
  ] : []

  return (
    <Box flexDirection="column" paddingLeft={column.left} width={width}>
      <Box width={inner} justifyContent="space-between">
        <Text bold>Settings</Text>
        <Text color={edits.size && tabName !== 'Doctor' ? TONE.warn : MUTED}>{status}</Text>
      </Box>
      <Box width={inner} height={1} flexShrink={0}>
        {tabs.map((label, i) => (
          <Box key={label} marginRight={2} flexShrink={0}>
            <Hit keys={String(i + 1)}>
              <Text bold={i === tab} color={i === tab ? C.accent : MUTED} underline={i === tab}>{i === tab || !crowded ? `${i + 1} ${label}` : String(i + 1)}</Text>
            </Hit>
          </Box>
        ))}
      </Box>
      <Text color={MUTED} wrap="truncate-end">{DESCRIPTION[tabName]}</Text>
      <Text> </Text>
      <Viewport rows={rows} focus={isForm ? [cursor, cursor] : [top, Math.min(rows.length - 1, top + listHeight - 1)]} height={listHeight} width={inner} />
      {isForm ? (
        <Box flexDirection="column" marginTop={1} height={aboutRows} flexShrink={0}>
          {typing
            ? <Text wrap="truncate-end"><Text bold>{typing.field.label}:</Text> {typing.text}<Text inverse> </Text>{typing.error ? <Text color={TONE.bad}>  {typing.error}</Text> : <Text color={MUTED}>  enter ok · esc cancel</Text>}</Text>
            : about.slice(0, aboutRows).map((line, i) => <Text key={i} color={MUTED} wrap="truncate-end">{line}</Text>)}
        </Box>
      ) : null}
    </Box>
  )
}
