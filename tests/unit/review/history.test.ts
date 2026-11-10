import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { bindReport, reportHeadProblem } from '../../../scripts/review/history'

const dirs: string[] = []
const workspace = (head: string, report: string) => {
  const ws = join(mkdtempSync(join(tmpdir(), 'review-bind-')), '.review', 'pr-7')
  dirs.push(ws)
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'meta.json'), JSON.stringify({ head }))
  writeFileSync(join(ws, 'report.md'), report)
  return ws
}
const moveTo = (ws: string, head: string) => writeFileSync(join(ws, 'meta.json'), JSON.stringify({ head }))
afterEach(() => dirs.splice(0).forEach((d) => rmSync(join(d, '..', '..'), { recursive: true, force: true })))

describe('report binding', () => {
  it('ties a draft to its head, and flags it once the workspace moves on', () => {
    const ws = workspace('commit-a', 'report a')
    expect(reportHeadProblem(ws)).toMatch(/never checked as a draft at commit-a/)
    expect(bindReport(ws)).toBeNull()
    expect(reportHeadProblem(ws)).toBeNull()
    moveTo(ws, 'commit-b')
    expect(reportHeadProblem(ws)).toMatch(/drafted for commit-a, but the workspace is now at commit-b/)
  })

  it("won't move an unchanged report to a new head, but binds a rewritten one", () => {
    const ws = workspace('commit-a', 'report a')
    bindReport(ws)
    moveTo(ws, 'commit-b')
    expect(bindReport(ws)).toMatch(/unchanged since it was drafted for commit-a/)
    expect(reportHeadProblem(ws)).toMatch(/drafted for commit-a/)
    writeFileSync(join(ws, 'report.md'), 'report b')
    expect(bindReport(ws)).toBeNull()
    expect(reportHeadProblem(ws)).toBeNull()
  })

  it('has nothing to check once the trim removed meta.json', () => {
    const ws = workspace('commit-a', 'report a')
    rmSync(join(ws, 'meta.json'))
    expect(reportHeadProblem(ws)).toBeNull()
  })
})
