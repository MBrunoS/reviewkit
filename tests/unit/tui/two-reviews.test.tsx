// Two reviews at once (daily use, Dec 2026): a run finishing shows its own review, whatever was open before it,
// and the sidebar's Review reaches every review still going, not only the last one opened.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { openDb } from '../../../scripts/review/db'
import { saveReviewRecord, type Run } from '../../../scripts/review/run-records'
import { stageStep } from '../../../scripts/review/run-lifecycle'
import { App } from '../../../scripts/tui/app'
import { openSource } from '../../../scripts/tui/source'
import { codeReview, withoutSummary } from './fixtures'
import { makeRepo, seedActive, seedRun, step } from './seed'

let dir: string
let root: string
let dbFile: string
const saved = process.env.REVIEWKIT_STATE_DB
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-two-'))
  root = makeRepo(join(dir, 'repo'))
  dbFile = join(dir, 'state.db')
  process.env.REVIEWKIT_STATE_DB = dbFile
})
afterEach(() => {
  if (saved === undefined) delete process.env.REVIEWKIT_STATE_DB
  else process.env.REVIEWKIT_STATE_DB = saved
  rmSync(dir, { recursive: true, force: true })
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

/** What a driven run's stages do on the way to its report, from another process. */
function finishActive(run: Run) {
  const db = openDb(dbFile)
  try {
    for (const stage of ['plan', 'explain', 'audit'] as const) {
      stageStep(db, run.key, 'begin', stage)
      stageStep(db, run.key, 'done', stage)
    }
    for (const stage of ['execute', 'nearby'] as const) stageStep(db, run.key, 'skip', stage, 'off')
    stageStep(db, run.key, 'begin', 'report')
    stageStep(db, run.key, 'done', 'report')
    stageStep(db, run.key, 'skip', 'handoff', 'off')
    stageStep(db, run.key, 'begin', 'finish')
    const review = withoutSummary(codeReview())
    saveReviewRecord(db, run.key, { review: { ...review, reviewId: run.id, title: 'Rename routes', subject: { ...review.subject, pullRequest: run.pr } } })
    stageStep(db, run.key, 'done', 'finish')
  } finally {
    db.close()
  }
}

describe('two reviews at once', () => {
  it('shows the review of the run that finished, not the one open before it', async () => {
    seedRun(dbFile, root, withoutSummary(codeReview()), { pr: 7 })
    const going = seedActive(dbFile, root, { pr: 8 })
    const source = openSource(root)
    const app = render(<App source={source} initial={{ pr: 7 }} size={{ columns: 120, rows: 34 }} pollMs={20} measureMs={20} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    try {
      await settle()
      expect(frame()).toContain('PR #7')
      // History opens on the review being viewed; up to the one still going, listed first.
      app.stdin.write('r')
      for (let i = 0; i < 20 && !frame().includes('Still going'); i++) await settle()
      app.stdin.write('k')
      await settle()
      app.stdin.write('\r')
      for (let i = 0; i < 20 && !frame().includes('Stages'); i++) await settle()
      expect(frame()).toContain('PR #8')
      finishActive(going)
      for (let i = 0; i < 40 && !frame().includes('Rename routes'); i++) await settle()
      for (let i = 0; i < 5; i++) await settle()
      expect(frame()).toContain('PR #8 · standard · Rename routes')
      expect(frame()).not.toContain('Save tasks')
    } finally {
      app.unmount()
      source.close()
    }
  })

  it('shows the review of the run that finished after following it, reading a finished one, then following it again', async () => {
    seedRun(dbFile, root, withoutSummary(codeReview()), { pr: 7 })
    const going = seedActive(dbFile, root, { pr: 8 })
    const source = openSource(root)
    const app = render(<App source={source} initial={{ pr: 8, run: going.id }} size={{ columns: 120, rows: 34 }} pollMs={20} measureMs={20} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    const open = async (moves: string, until: string) => {
      app.stdin.write('r')
      for (let i = 0; i < 20 && !frame().includes('Still going'); i++) await settle()
      for (const move of moves) { app.stdin.write(move); await settle() }
      app.stdin.write('\r')
      for (let i = 0; i < 20 && !frame().includes(until); i++) await settle()
    }
    try {
      await settle()
      expect(frame()).toContain('Stages')
      // History opens on PR 8, being viewed: down to the finished PR 7.
      await open('j', 'Save tasks')
      expect(frame()).toContain('Findings')
      // History again, on PR 7: up to PR 8, still going.
      await open('k', 'Not started')
      expect(frame()).toContain('PR #8')
      finishActive(going)
      for (let i = 0; i < 40 && !frame().includes('Rename routes'); i++) await settle()
      for (let i = 0; i < 5; i++) await settle()
      expect(frame()).toContain('PR #8 · standard · Rename routes')
      expect(frame()).not.toContain('Save tasks')
    } finally {
      app.unmount()
      source.close()
    }
  })

  it('Review in the sidebar goes from one review still going to the next, and back', async () => {
    const first = seedActive(dbFile, root, { pr: 8 })
    const last = seedActive(dbFile, root, { pr: 9 })
    // Both working, as a driven run is once its plan begins.
    for (const run of [first, last]) step(dbFile, run, 'begin', 'plan')
    const source = openSource(root)
    // The review last started is the one open, as after the start wizard.
    const app = render(<App source={source} initial={{ pr: 9, run: last.id }} size={{ columns: 120, rows: 34 }} pollMs={20} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    const again = async (until: string) => {
      // esc focuses the sidebar on Review, the screen you are on; enter opens the next review still going.
      app.stdin.write('\u001B')
      await settle()
      app.stdin.write('\r')
      for (let i = 0; i < 20 && !frame().includes(until); i++) await settle()
    }
    try {
      await settle()
      expect(frame()).toMatch(/Review\s+PR #9/)
      // The sidebar says two reviews are going.
      expect(frame()).toMatch(/Review\s+● 2/)
      await again('PR #8')
      expect(frame()).toMatch(/Review\s+PR #8/)
      await again('PR #9')
      expect(frame()).toMatch(/Review\s+PR #9/)
      // The palette says where it goes.
      app.stdin.write(':')
      await settle()
      expect(frame()).toContain('Go to the next review still going: PR #8')
    } finally {
      app.unmount()
      source.close()
    }
  })
})
