// Editing the settings in the TUI: switches, choices and numbers, marked until saved, then saved through
// `reviewkit settings set --json`'s own code, which refuses what the CLI refuses.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { loadSettings, settingsInForce, type SettingsPatch } from '../../../scripts/review/settings'
import { App } from '../../../scripts/tui/app'
import { fields, parse, patchOf } from '../../../scripts/tui/settings-form'
import { openSetup, type SetupSource } from '../../../scripts/tui/setup'
import { codeReview, fixtureSource } from './fixtures'
import { useEnv } from './git-seed'

const KEY = { enter: '\r', escape: '\u001B', ctrlS: '\u0013' }
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))
const size = { columns: 100, rows: 30 }

let dir: string
let restore: () => void
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rk-settings-'))
  restore = useEnv({ REVIEWKIT_CONFIG_DIR: join(dir, 'config') })
})
afterEach(() => {
  restore()
  rmSync(dir, { recursive: true, force: true })
})

function open(setup: SetupSource) {
  const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
  const app = render(<App source={source} setup={setup} initial={{ pr: 7 }} size={size} />)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  const press = async (...keys: string[]) => { for (const key of keys) { app.stdin.write(key); await settle() } return frame() }
  return { app, frame, press }
}

/** The form row of `label`: the label, then the space before its value. */
const row = (frame: string, label: string) => frame.split('\n').find((line) => line.includes(`${label}   `)) ?? ''

describe('editing the settings', () => {
  it('switches a stage, types a budget, marks both until saved, and saves them to the settings file', async () => {
    const { app, press } = open(openSetup(dir))
    await settle()
    const stages = await press('s')
    expect(stages).toMatch(/Stages {3}Budget {3}Models/)
    expect(row(stages, 'Nearby')).toContain('● on')
    // Down to revert check, and off.
    let now = await press('j', 'j', ' ')
    expect(row(now, 'Revert check')).toContain('○ off')
    expect(row(now, 'Revert check')).toContain('•')
    expect(now).toContain('1 unsaved')
    // Budget: the Lite token budget, typed as 150k.
    await press('2', KEY.enter)
    now = await press('\u0015')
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
    expect(saved).toContain('saved 2 changes')
    expect(saved).not.toContain('unsaved')
    const file = loadSettings()
    expect(file.stages.revertCheck).toBe(false)
    expect(file.budget.tokens.lite).toBe(150_000)
    // The rest of the file is what it was: the defaults.
    expect(file.stages.nearby).toBe(true)
    expect(JSON.parse(readFileSync(join(dir, 'config', 'settings.json'), 'utf8')).stages.revertCheck).toBe(false)
    app.unmount()
  })

  it('undoes a change with u, and asks before leaving with changes unsaved', async () => {
    const { app, press } = open(openSetup(dir))
    await settle()
    await press('s', ' ')
    expect(await press('u')).not.toContain('unsaved')
    await press(' ')
    // Leaving (r: history) asks once first; the second time leaves without them.
    expect(await press('r')).toContain('1 unsaved: ctrl-s saves them; leave again to drop them')
    // ctrl-r is not r again: the changes stay, and the next r asks again.
    expect(await press('\u0012')).not.toContain('last active first')
    expect(await press('r')).toContain('1 unsaved: ctrl-s saves them; leave again to drop them')
    expect(await press('r')).toContain('last active first')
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
})

describe('the settings form', () => {
  it('reads numbers as the screen shows them, and empty as no budget', () => {
    const lite = fields().find((f) => f.path === 'budget.tokens.lite')!
    expect(parse(lite, '200,000')).toEqual({ value: 200_000 })
    expect(parse(lite, '1.5m')).toEqual({ value: 1_500_000 })
    expect(parse(lite, '')).toEqual({ value: null })
    expect(parse(lite, '-3')).toHaveProperty('problem')
  })

  it('turns edits into the patch settings set --json takes', () => {
    expect(patchOf(new Map<string, boolean | number | null>([['stages.nearby', false], ['budget.tokens.deep', null], ['models.claude.verify', 'sonnet' as never]]))).toEqual({
      stages: { nearby: false }, budget: { tokens: { deep: null } }, models: { claude: { verify: 'sonnet' } },
    })
  })
})
