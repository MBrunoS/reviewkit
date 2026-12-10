// The TUI reads again when another process changes the database (#158): an agent's or a shell's
// decision shows on the open review, and in history, without a key, with where it came from.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { actionOrigin } from '../../../scripts/review/actions'
import { openRepoDb } from '../../../scripts/review/db'
import { recordDecision, reopenFindings } from '../../../scripts/review/lifecycle'
import { getRun } from '../../../scripts/review/run-records'
import { App } from '../../../scripts/tui/app'
import { openSource } from '../../../scripts/tui/source'
import { codeReview, withoutSummary } from './fixtures'
import { makeRepo, seedRun } from './seed'

let dir: string
let root: string
const saved = process.env.REVIEWKIT_STATE_DB
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-refresh-'))
  root = makeRepo(join(dir, 'repo'))
  process.env.REVIEWKIT_STATE_DB = join(dir, 'state.db')
})
afterEach(() => {
  if (saved === undefined) delete process.env.REVIEWKIT_STATE_DB
  else process.env.REVIEWKIT_STATE_DB = saved
  rmSync(dir, { recursive: true, force: true })
})

const BLOCKER = '22222222-1111-4111-8111-222222222222'
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

/** Another process's connection: what an agent's `reviewkit finding …` does. */
function elsewhere(change: (db: ReturnType<typeof openRepoDb>['db'], run: NonNullable<ReturnType<typeof getRun>>) => void, id: string) {
  const { db, repo } = openRepoDb(root)
  try {
    change(db, getRun(db, repo, id)!)
  } finally {
    db.close()
  }
}

describe('the review, read again when the database changes', () => {
  it('shows a decision another process recorded, and its undo, without a key', async () => {
    const run = seedRun(process.env.REVIEWKIT_STATE_DB!, root, withoutSummary(codeReview()))
    const source = openSource(root)
    const app = render(<App source={source} initial={{ pr: run.pr }} size={{ columns: 100, rows: 30 }} pollMs={20} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    try {
      await settle()
      expect(frame()).not.toContain('[dismissed')
      elsewhere((db, r) => recordDecision(db, r, [BLOCKER], 'dismissed', 'ADR 4', 'decided', actionOrigin({ CODEX_THREAD_ID: 't' })), run.id)
      for (let i = 0; i < 20 && !frame().includes('[dismissed'); i++) await settle()
      expect(frame()).toContain('[dismissed: decided]')
      expect(frame()).toMatch(/Decision dismissed: decided \(ADR 4\) · via Codex · \w{3} \d+ \d\d:\d\d/)
      elsewhere((db, r) => reopenFindings(db, r, [BLOCKER], { origin: 'cli' }), run.id)
      for (let i = 0; i < 20 && frame().includes('[dismissed'); i++) await settle()
      expect(frame()).not.toContain('[dismissed')
    } finally {
      app.unmount()
      source.close()
    }
  })

  it('shows a change made while another screen was open, on the way back', async () => {
    const run = seedRun(process.env.REVIEWKIT_STATE_DB!, root, withoutSummary(codeReview()))
    const source = openSource(root)
    const app = render(<App source={source} initial={{ pr: run.pr }} size={{ columns: 60, rows: 30 }} pollMs={20} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    try {
      await settle()
      // Under 80 columns there's no sidebar, so esc goes back to the review.
      app.stdin.write('u')
      for (let i = 0; i < 20 && !frame().includes('usage'); i++) await settle()
      expect(frame()).toContain('usage')
      elsewhere((db, r) => recordDecision(db, r, [BLOCKER], 'dismissed', 'ADR 4', 'decided', { origin: 'cli' }), run.id)
      // Long enough for several ticks while unwatched: none of them may take the change in.
      for (let i = 0; i < 5; i++) await settle()
      app.stdin.write('\u001B')
      for (let i = 0; i < 20 && !frame().includes('[dism'); i++) await settle()
      expect(frame()).not.toContain('reviewkit  usage')
      // Cut to the width: `[dism…`.
      expect(frame()).toContain('[dism')
    } finally {
      app.unmount()
      source.close()
    }
  })

  it('reads nothing again while nothing changed', async () => {
    seedRun(process.env.REVIEWKIT_STATE_DB!, root, withoutSummary(codeReview()))
    const source = openSource(root)
    const targets = vi.spyOn(source, 'targets')
    const app = render(<App source={source} initial={{ pr: 7 }} size={{ columns: 100, rows: 30 }} pollMs={20} />)
    try {
      await settle()
      const reads = targets.mock.calls.length
      for (let i = 0; i < 5; i++) await settle()
      expect(targets.mock.calls.length).toBe(reads)
    } finally {
      app.unmount()
      source.close()
    }
  })
})
