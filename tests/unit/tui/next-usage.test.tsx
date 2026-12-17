// Usage in the walkthrough: `u` in the inbox or the ⚙ menu, its seven tabs over a real database, and what a click and the keys do.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { NextApp, type Size } from '../../../scripts/tui/next/app'
import { memoryQueue } from '../../../scripts/tui/next/queue'
import { USAGE_READING, USAGE_TABS } from '../../../scripts/tui/usage-views'
import { openSource, type ReviewSource } from '../../../scripts/tui/source'
import { codeReview, fixtureSource, withoutSummary } from './fixtures'
import { useEnv } from './git-seed'
import { makeRepo, seedRun } from './seed'

const KEY = { escape: '\u001B', right: '\u001B[C', tab: '\t' }
const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))

let dir: string
let root: string
let restore: () => void
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rk-next-usage-'))
  root = makeRepo(join(dir, 'repo'))
  restore = useEnv({ REVIEWKIT_STATE_DB: join(dir, 'state.db'), REVIEWKIT_CONFIG_DIR: join(dir, 'config') })
  seedRun(join(dir, 'state.db'), root, withoutSummary(codeReview()))
})
afterEach(() => {
  restore()
  rmSync(dir, { recursive: true, force: true })
})

function open(size: Size, { source, copied = [] }: { source?: ReviewSource; copied?: string[] } = {}) {
  const from = source ?? openSource(root)
  const tree = <NextApp source={from} size={size} queue={memoryQueue()} copy={(text) => { copied.push(text); return { program: 'xclip' } }} />
  const app = render(tree)
  Object.defineProperty(Object.getPrototypeOf(app.stdout), 'columns', { get: () => size.columns, configurable: true })
  app.rerender(tree)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      app.stdin.write(key)
      await settle()
      // A tab from the stats export reads it after its first frame.
      for (let tries = 0; frame().includes(USAGE_READING) && tries < 100; tries++) await settle(20)
    }
    return frame()
  }
  return { app, frame, press, close: () => { app.unmount(); from.close() } }
}

describe('usage in the walkthrough', () => {
  it('opens on u from the inbox, shows tokens, runs and findings, and esc goes back', async () => {
    const { frame, press, close } = open({ columns: 100, rows: 30 })
    await settle()
    const tokens = await press('u')
    expect(tokens).toContain('Usage')
    expect(tokens).toMatch(/1 Tokens/)
    for (const label of USAGE_TABS) expect(tokens).toContain(label)
    const runs = await press(KEY.right)
    expect(runs).toMatch(/Every run\s+1/)
    expect(runs).toMatch(/Finished\s+1/)
    const findings = await press('3')
    expect(findings).toContain('Resolved overlaps filed and dismissed')
    await press(KEY.escape)
    expect(frame()).toContain('PR #7')
    expect(frame()).not.toContain('Every run')
    close()
  })

  it('reads the stats export only when one of its tabs shows, and shows its tabs', async () => {
    const { frame, press, close } = open({ columns: 100, rows: 30 })
    await settle()
    await press('u')
    for (const key of ['4', '5', '6', '7']) {
      const text = await press(key)
      expect(text).toContain(`${key} ${USAGE_TABS[Number(key) - 1]}`)
      expect(text).not.toContain(USAGE_READING)
    }
    expect(frame()).toContain('Lite')
    close()
  })

  it('opens from the ⚙ menu, copies the selected row and the whole tab, and keeps its hints', async () => {
    const copied: string[] = []
    const { frame, press, close } = open({ columns: 100, rows: 30 }, { copied })
    await settle()
    const menu = await press(',', 'j')
    expect(menu).toContain('› Usage')
    await press('\r')
    expect(frame()).not.toContain('Settings and tools')
    expect(frame()).toContain('esc back')
    await press('c')
    expect(copied[0]).toContain('Tokens: no finished run has a usage record')
    await press('t')
    expect(copied[1]).toContain('Usage · Tokens')
    close()
  })

  it('says usage can\'t be read where the source has none', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    const { frame, press, close } = open({ columns: 100, rows: 30 }, { source })
    await settle()
    expect(await press('u')).toContain('Usage can\'t be read here.')
    expect(frame()).toContain('PR #7')
    close()
  })

  it('fits 60×20 and 40×14, with every tab still reachable', async () => {
    for (const size of [{ columns: 60, rows: 20 }, { columns: 40, rows: 14 }]) {
      const { frame, press, close } = open(size)
      await settle()
      for (const keys of [['u'], [KEY.right], ['3'], ['6']]) {
        const text = await press(...keys)
        const lines = text.split('\n')
        expect(lines.length).toBeLessThanOrEqual(size.rows)
        for (const line of lines) expect(line.length).toBeLessThanOrEqual(size.columns)
      }
      // The strip names the open tab (the last key chose the sixth).
      expect(frame()).toContain(USAGE_TABS[5]!)
      close()
    }
  })

  it('keeps the screen across the keys help, and the header buttons answer', async () => {
    const { frame, press, close } = open({ columns: 100, rows: 30 })
    await settle()
    await press('u', '3')
    expect(await press('?')).toContain('Keys')
    expect(await press(KEY.escape)).toContain('3 Findings')
    expect(frame()).toContain('Usage')
    close()
  })
})
