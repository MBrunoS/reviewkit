// Editing the settings in the TUI: switches, choices and numbers, marked until saved, then saved through
// `reviewkit settings set --json`'s own code, which refuses what the CLI refuses.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { loadSettings, settingsInForce, type SettingsPatch } from '../../../scripts/review/settings'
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


/** The form row of `label`: the label, then the space before its value. */
const row = (frame: string, label: string) => frame.split('\n').find((line) => line.includes(`${label}   `)) ?? ''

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
