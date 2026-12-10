// The run state machine lives in one module (#147): run-lifecycle.ts is the
// only one that adds or changes a run's or a stage's row, and these are its
// transitions. A new way to change a run's state shows up here, so it is added
// to the list on purpose, or moved where it belongs.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '../../..')
const LIFECYCLE = 'scripts/review/run-lifecycle.ts'

/**
 * SQL that adds or changes a run's or a stage's row: its state, owner, wait, lease or attempt.
 * Deleting rows (retention and purge, in history.ts) is out of scope on purpose.
 */
const WRITES_STATE = /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE)\s+(?:runs|stages)\b/i
/** The one other write: marking that a run recorded its findings' status changes nothing the lifecycle reads. */
const NOT_A_TRANSITION = /^'UPDATE runs SET findings_tracked_at = \? WHERE key = \?'$/

const sourceOf = (file: string) => ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest, true,
  file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)

/** The string and template literals in `node` that write a run's or a stage's state. */
function stateWrites(node: ts.Node, sf: ts.SourceFile): string[] {
  const found: string[] = []
  const visit = (n: ts.Node) => {
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n)) && WRITES_STATE.test(n.getText(sf))) {
      found.push(n.getText(sf).replace(/\s+/g, ' ').slice(0, 80))
    }
    ts.forEachChild(n, visit)
  }
  visit(node)
  return found
}

describe('run-lifecycle.ts', () => {
  const sf = sourceOf(LIFECYCLE)
  /** Each top-level function, by name, with the functions of this module it calls. */
  const functions = new Map<string, { exported: boolean; writes: boolean; calls: Set<string> }>()
  for (const statement of sf.statements) {
    const declaration = ts.isFunctionDeclaration(statement) && statement.name ? { name: statement.name.text, node: statement as ts.Node }
      : ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1 && ts.isIdentifier(statement.declarationList.declarations[0].name)
        ? { name: statement.declarationList.declarations[0].name.text, node: statement as ts.Node } : undefined
    if (!declaration) continue
    const calls = new Set<string>()
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) calls.add(n.expression.text)
      ts.forEachChild(n, visit)
    }
    visit(declaration.node)
    const exported = !!ts.getModifiers(statement as ts.FunctionDeclaration)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    functions.set(declaration.name, { exported, writes: stateWrites(declaration.node, sf).length > 0, calls })
  }
  const writes = (name: string, seen = new Set<string>()): boolean => {
    const fn = functions.get(name)
    if (!fn || seen.has(name)) return false
    seen.add(name)
    return fn.writes || [...fn.calls].some((callee) => writes(callee, seen))
  }

  it('lists its transitions: every exported function that changes a run or a stage', () => {
    const transitions = [...functions].filter(([name, fn]) => fn.exported && writes(name)).map(([name]) => name).sort()
    expect(transitions).toEqual([
      'abandonRun', // a run stops for good: cancelled, replaced, setup failed or stale
      'cancelRun', // a reviewer abandons a run
      'claimDrive', // `run drive` claims an interactive run for ReviewKit's launcher (#161)
      'claimPrCleanup', // cleanup holds a PR off new runs, abandoning a dead installer's reservation
      'clearBudgetWait', // the person answered a driven run's budget checkpoint (#161)
      'handOffDrive', // `run drive` records the hand-off done after the report, with no agent (#185)
      'interruptStages', // running stages fail: their workers are gone
      'markDeliveredWaiting', // a delivered run waits for the reviewer's closeout
      'parkForBudget', // `run drive` leaves a run at its spent budget, waiting for the person (#161)
      'publishHeadlessReview', // a headless launcher's draft is published and waits for the reviewer
      'releaseDrive', // `run drive` drops its claim once the report is done (#161)
      'releaseForCloseout', // `run finish` closes a run out unowned
      'releaseHeadlessClaim', // a headless launcher gives its run up, interrupted or failed
      'renewHeadlessLease', // a headless launcher keeps its claim
      'resumeHeadlessRun', // an interrupted headless run is claimed again
      'stageStep', // a stage begins, is done, fails or is skipped; finish finishes the run
      'startRun', // a run is reserved, installed and activated, replacing another
    ])
  })

  it('reads as a transition only when it writes state, so the list is not vacuous', () => {
    expect(functions.get('checkStep')?.exported).toBe(true)
    expect(writes('checkStep')).toBe(false)
  })
})

it('no module but run-lifecycle.ts adds or changes a run or a stage', () => {
  const files = ['scripts/review', 'scripts/tui'].flatMap((dir) =>
    (readdirSync(join(root, dir), { recursive: true }) as string[]).filter((name) => /\.tsx?$/.test(name)).map((name) => `${dir}/${name}`))
  expect(files).toContain(LIFECYCLE)
  const elsewhere = files.filter((file) => file !== LIFECYCLE).flatMap((file) => {
    const sf = sourceOf(file)
    return stateWrites(sf, sf).filter((sql) => !NOT_A_TRANSITION.test(sql)).map((sql) => `${file}: ${sql}`)
  })
  expect(elsewhere).toEqual([])
  const sf = sourceOf(LIFECYCLE)
  expect(stateWrites(sf, sf).length).toBeGreaterThan(10)
})
