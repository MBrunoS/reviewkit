// Settings and doctor in the walkthrough: `s` in the inbox, switches, choices and numbers marked until saved, then
// saved through `reviewkit settings set --json`'s own code, which refuses what the CLI refuses; the doctor tab.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { loadSettings, settingsInForce, type SettingsPatch } from '../../../scripts/review/settings'
import { NextApp } from '../../../scripts/tui/next/app'
import { memoryQueue } from '../../../scripts/tui/next/queue'
import { openSetup, type DoctorResult, type SetupSource } from '../../../scripts/tui/setup'
import { codeReview, fixtureSource } from './fixtures'
import { useEnv } from './git-seed'

const KEY = { enter: '\r', escape: '\u001B', ctrlS: '\u0013', tab: '\t', left: '\u001B[D' }
const settle = () => new Promise((resolve) => setTimeout(resolve, 40))
const size = { columns: 100, rows: 30 }

const DOCTOR: DoctorResult = {
  ready: false,
  checks: [
    { name: 'node', status: 'ok', detail: 'Node 22' },
    { name: 'gh', status: 'warn', detail: 'gh is not logged in', fix: 'run gh auth login' },
  ],
}

let dir: string
let restore: () => void
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rk-next-settings-'))
  restore = useEnv({ REVIEWKIT_CONFIG_DIR: join(dir, 'config') })
})
afterEach(() => {
  restore()
  rmSync(dir, { recursive: true, force: true })
})

function open(setup?: SetupSource, copied: string[] = []) {
  const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
  const tree = <NextApp source={source} {...(setup ? { setup } : {})} size={size} queue={memoryQueue()} copy={(text) => { copied.push(text); return { program: 'xclip' } }} />
  const app = render(tree)
  Object.defineProperty(Object.getPrototypeOf(app.stdout), 'columns', { get: () => size.columns, configurable: true })
  app.rerender(tree)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  const press = async (...keys: string[]) => { for (const key of keys) { app.stdin.write(key); await settle() } return frame() }
  return { app, frame, press }
}

/** The form row of `label`: the label, then the space before its value. */
const row = (frame: string, label: string) => frame.split('\n').find((line) => line.includes(`${label}   `)) ?? ''

describe('settings in the walkthrough', () => {
  it('opens from the inbox with s, switches a stage, types a budget, and saves both to the settings file', async () => {
    const { app, press } = open(openSetup(dir))
    await settle()
    const stages = await press('s')
    expect(stages).toContain('1 Stages')
    expect(stages).toContain('Optional stages on top of the level')
    expect(row(stages, 'Nearby')).toContain('● on')
    // Down to revert check, and off.
    let now = await press('j', 'j', ' ')
    expect(row(now, 'Revert check')).toContain('○ off')
    expect(row(now, 'Revert check')).toContain('•')
    expect(now).toContain('1 unsaved')
    // Budget: the Lite token budget, typed as 150k.
    await press('2', KEY.enter)
    for (const key of ['1', '5', '0', 'k']) now = await press(key)
    now = await press(KEY.enter)
    expect(row(now, 'Tokens · Lite')).toContain('150,000')
    expect(now).toContain('2 unsaved')
    // A number that isn't one is refused where it is typed.
    await press('j', KEY.enter)
    for (const key of ['l', 'o', 't', 's']) await press(key)
    expect(await press(KEY.enter)).toContain('a whole number')
    await press(KEY.escape)
    const saved = await press(KEY.ctrlS)
    expect(saved).toContain('Saved 2 changes')
    expect(saved).not.toContain('unsaved')
    const file = loadSettings()
    expect(file.stages.revertCheck).toBe(false)
    expect(file.budget.tokens.lite).toBe(150_000)
    expect(file.stages.nearby).toBe(true)
    expect(JSON.parse(readFileSync(join(dir, 'config', 'settings.json'), 'utf8')).stages.revertCheck).toBe(false)
    app.unmount()
  })

  it('replaces the value on a first character, but a cursor key keeps it and edits in place', async () => {
    const { app, press } = open(openSetup(dir))
    await settle()
    await press('s', '2', KEY.enter)
    for (const key of ['1', '5', '0', 'k']) await press(key)
    await press(KEY.enter)
    // Open again: the value is selected, so a left arrow keeps it and moves the cursor into it.
    await press(KEY.enter)
    await press(KEY.left, KEY.left)
    const now = await press('9')
    expect(now).toContain('1500900')
    // alt-b (a word move) keeps a selected value too; it doesn't wipe it.
    await press(KEY.enter, KEY.escape)
    await press(KEY.enter)
    expect(await press('\u001Bb')).toContain('1500900')
    app.unmount()
  })

  it('undoes a change with u, and asks before leaving with changes unsaved', async () => {
    const { app, frame, press } = open(openSetup(dir))
    await settle()
    await press('s', ' ')
    expect(await press('u')).not.toContain('unsaved')
    await press(' ')
    expect(await press(KEY.escape)).toContain('1 unsaved: ctrl-s saves them, esc again leaves without them.')
    expect(frame()).toContain('Settings')
    await press(KEY.escape)
    await settle()
    expect(frame()).toContain('PR #7')
    expect(frame()).not.toContain('1 Stages')
    expect(loadSettings().stages.nearby).toBe(true)
    app.unmount()
  })

  it('shows a refusal from the settings code, and saves nothing', async () => {
    const save = vi.fn((patch: SettingsPatch) => { throw new Error(`refused ${JSON.stringify(patch)}`) })
    const setup: SetupSource = { settings: () => settingsInForce(process.env, null), user: () => loadSettings(), save, doctor: async () => ({ ready: true, checks: [] }) }
    const { app, press } = open(setup)
    await settle()
    await press('s', ' ')
    expect(await press('w')).toContain('refused: refused {"stages":{"nearby":false}}')
    expect(await press('w')).toContain('1 unsaved')
    app.unmount()
  })

  it('shows what a review here runs, and runs the doctor the first time its tab opens', async () => {
    const doctor = vi.fn(async () => DOCTOR)
    const setup: SetupSource = { settings: () => settingsInForce(process.env, null), user: () => loadSettings(), save: () => {}, doctor }
    const { app, press } = open(setup)
    await settle()
    await press('s')
    const inForce = await press('5')
    expect(inForce).toContain('Optional stages: what a review here runs')
    expect(doctor).not.toHaveBeenCalled()
    const checked = await press('6')
    await settle()
    expect(doctor).toHaveBeenCalledTimes(1)
    expect(checked).toContain('6 Doctor')
    const after = await press('r')
    await settle()
    expect(doctor).toHaveBeenCalledTimes(2)
    expect(after).toContain('gh is not logged in')
    expect(after).toContain('run gh auth login')
    app.unmount()
  })

  it('copies the selected setting, and the doctor\'s report', async () => {
    const copied: string[] = []
    const setup: SetupSource = { settings: () => settingsInForce(process.env, null), user: () => loadSettings(), save: () => {}, doctor: async () => DOCTOR }
    const { app, frame, press } = open(setup, copied)
    await settle()
    await press('s', 'c')
    expect(copied[0]).toMatch(/^stages\.nearby = true\n$/)
    expect(frame()).toContain('copied stages.nearby')
    await press('6')
    await settle()
    await press('c')
    expect(copied[1]).toContain('gh is not logged in')
    app.unmount()
  })

  it('has only In force and Doctor where settings can\'t be saved', async () => {
    const setup: SetupSource = { settings: () => settingsInForce(process.env, null), doctor: async () => DOCTOR }
    const { app, press } = open(setup)
    await settle()
    const text = await press('s')
    expect(text).toContain('1 In force')
    expect(text).toContain('2 Doctor')
    expect(text).not.toContain('Stages')
    app.unmount()
  })

  it('says so when nothing can read settings', async () => {
    const { app, press } = open(undefined)
    await settle()
    expect(await press('s')).toContain('Settings can\'t be read here.')
    app.unmount()
  })

  it('keeps what you changed across the keys help, and q asks before quitting with changes', async () => {
    const { app, frame, press } = open(openSetup(dir))
    await settle()
    await press('s', ' ')
    expect(await press('?')).toContain('Keys')
    expect(await press(KEY.escape)).toContain('1 unsaved')
    expect(await press('q')).toContain('1 unsaved: ctrl-s saves them, q again quits without them.')
    expect(frame()).toContain('1 Stages')
    app.unmount()
  })

  it('keeps typing out of the way: esc while typing cancels the value, not the screen', async () => {
    const { app, frame, press } = open(openSetup(dir))
    await settle()
    await press('s', '2', KEY.enter)
    expect(frame()).toContain('enter ok')
    await press(KEY.escape)
    expect(frame()).toContain('Budget')
    expect(frame()).not.toContain('enter ok')
    app.unmount()
  })

  it('takes a note back on the next key, and shows hints that fit the tab', async () => {
    const { app, frame, press } = open(openSetup(dir))
    await settle()
    await press('s')
    expect(frame()).toContain('esc back')
    expect(frame()).toContain('ctrl-s save')
    await press(' ', KEY.escape)
    expect(frame()).toContain('1 unsaved: ctrl-s saves them, esc again')
    await press('j')
    expect(frame()).not.toContain('esc again leaves')
    await press('6')
    expect(frame()).toContain('r run again')
    await press('5')
    expect(frame()).not.toContain('ctrl-s save')
    app.unmount()
  })

  it('shows an error when the settings can\'t be read, and a failed doctor, as plain text', async () => {
    const setup: SetupSource = {
      settings: () => { throw new Error('no settings\u001B[31m here') },
      user: () => { throw new Error('bad file') },
      save: () => {},
      doctor: async () => { throw new Error('doctor failed\u001B[2J') },
    }
    const { app, frame, press } = open(setup)
    await settle()
    expect(await press('s')).toContain("Can't read the settings: bad file")
    expect(await press('5')).toContain("Can't read the settings: no settings")
    expect(frame()).not.toContain('\u001B')
    await press('6')
    await settle()
    expect(frame()).toContain('doctor failed')
    expect(frame()).not.toContain('\u001B')
    app.unmount()
  })

  it('fits 60×20 with the form and with a number being typed', async () => {
    const small = { columns: 60, rows: 20 }
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    const tree = <NextApp source={source} setup={openSetup(dir)} size={small} queue={memoryQueue()} />
    const app = render(tree)
    Object.defineProperty(Object.getPrototypeOf(app.stdout), 'columns', { get: () => small.columns, configurable: true })
    app.rerender(tree)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    const press = async (...keys: string[]) => { for (const key of keys) { app.stdin.write(key); await settle() } return frame() }
    await settle()
    for (const keys of [['s'], ['2', KEY.enter], [KEY.escape]]) {
      const text = await press(...keys)
      if (keys[0] === 's') {
        // Every tab is still there to reach, by its number, with the open one named.
        for (const mark of ['1 Stages', '2', '3', '4', '5', '6']) expect(text).toContain(mark)
        expect(text).toContain('Reads the code around the change')
      }
      const lines = text.split('\n')
      expect(lines.length).toBeLessThanOrEqual(small.rows)
      for (const line of lines) expect(line.length).toBeLessThanOrEqual(small.columns)
    }
    app.unmount()
  })
})
