import { randomUUID } from 'node:crypto'
import { safeText } from './safe-text'
import { profileOf } from './profiles'
import { readFileSync } from 'node:fs'
import { toUSVString } from 'node:util'
import { usageError, type Args } from './args'
import { ORG_NON_FINDINGS_PATH } from './config'
import { matchFindings } from './fingerprint'
import { openRun, repoRoot } from './run-context'
import { parseRunId } from './runs'
import { SCOPE_RULE } from './scope'
import { addAll, allRows, openRepoDb, targetNumber, transaction, type Db } from './db'
import { getRun, type Run } from './run-records'
import { Refused } from './run-lifecycle'
import { describeTarget, isTargetKey, prKey, short } from './target'
import { parseBatch } from './json'
import { actionOrigin, type ActionOrigin } from './actions'

export const CATEGORIES = ['Blocker', 'Should fix', 'Test improvement', 'Follow-up'] as const
export const RISKS = ['H', 'M', 'L'] as const
/**
 * The stages a finding can come from, recorded in review.json as
 * `sourceStages`. A test gap comes from the plan and the audit together;
 * `report` is a claim the report raised itself. The scope finding is always
 * run start's (`setup`) and is not listed here.
 */
export const FINDING_STAGES = ['plan', 'audit', 'explain', 'nearby', 'execute', 'lenses', 'report'] as const
export type FindingStage = (typeof FINDING_STAGES)[number]

/** The keys of a `finding add` object, all required; any other key is refused. The stage skills spell them out (#86). */
export const FINDING_FIELDS = ['category', 'risk', 'path', 'startLine', 'endLine', 'quote', 'rule', 'evidence'] as const

export interface FindingInput {
  category: (typeof CATEGORIES)[number]
  risk: (typeof RISKS)[number]
  path: string
  startLine: number
  endLine: number
  quote: string
  rule: string
  evidence: string
}

export interface Finding extends FindingInput {
  findingId: string
}

function parseFinding(input: unknown): FindingInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('expected one finding object')
  }
  const { category, risk, path, startLine, endLine, quote, rule, evidence, ...extra } = input as Record<string, unknown>
  if (Object.keys(extra).length) throw new Error(`unknown finding field: ${Object.keys(extra)[0]}`)
  if (!CATEGORIES.includes(category as FindingInput['category'])) throw new Error(`category must be one of ${CATEGORIES.join(', ')}`)
  if (!RISKS.includes(risk as FindingInput['risk'])) throw new Error('risk must be H, M or L')
  if (typeof path !== 'string' || path.includes('\0') || path.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('path must be a repository-relative file path')
  }
  if (typeof startLine !== 'number' || typeof endLine !== 'number' ||
      !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine) {
    throw new Error('line range must be positive integers with startLine <= endLine')
  }
  if (typeof quote !== 'string' || !quote.trim() || typeof rule !== 'string' || !rule.trim() ||
      typeof evidence !== 'string' || !evidence.trim()) {
    throw new Error('quote, rule and evidence must be non-empty strings')
  }
  if (rule === SCOPE_RULE) throw new Error(`${SCOPE_RULE} is recorded automatically from the run's expected paths`)
  // SQLite binds UTF-8 text, which would replace an unpaired surrogate.
  for (const [field, text] of Object.entries({ path, quote, rule, evidence })) {
    if (text !== toUSVString(text)) throw new Error(`${field} must contain well-formed Unicode`)
  }
  return { category: category as FindingInput['category'], risk: risk as FindingInput['risk'], path, startLine, endLine, quote, rule, evidence }
}

export function findingsOf(db: Db, run: number): Finding[] {
  return allRows<Finding>(db.prepare(
    `SELECT finding_id AS findingId, category, risk, path, start_line AS startLine, end_line AS endLine, quote, rule, evidence
     FROM findings WHERE run = ? ORDER BY rowid`,
  ), run)
}

const sameCode = (a: FindingInput, b: FindingInput) => a.path === b.path && a.rule === b.rule && a.quote === b.quote
const sameRange = (a: FindingInput, b: FindingInput) => a.startLine === b.startLine && a.endLine === b.endLine

export function addFinding(db: Db, repo: number, id: string, input: FindingInput): Finding {
  return transaction(db, () => {
    const run = getRun(db, repo, id)
    if (!run || run.state !== 'active') throw new Refused(`run ${id} is ${run?.state ?? 'missing'}; findings require an active run`)
    const profile = profileOf(run)
    if (!profile.codeFindings) throw new Refused(`run ${id} is a ${profile.label} run: it records case results and manual checks, never code findings`)
    const current = findingsOf(db, run.key)
    const retry = current.find((f) =>
      sameCode(f, input) && sameRange(f, input) && f.category === input.category && f.risk === input.risk && f.evidence === input.evidence,
    )
    if (retry) return retry

    const baseline = run.incremental && run.previous ? getRun(db, repo, run.previous) : undefined
    const earlier = baseline?.state === 'finished' && baseline.pr === run.pr && baseline.seq < run.seq ? findingsOf(db, baseline.key) : []
    // Match the whole run as `compare` and the lifecycle do, then take the new finding's predecessor.
    const proposed = { findingId: '', ...input }
    const match = matchFindings(earlier, [...current, proposed]).matched.find(({ after }) => after === proposed)?.before
    const findingId = match && !current.some((f) => f.findingId === match.findingId) ? match.findingId : randomUUID()
    db.prepare(
      'INSERT INTO findings (run, finding_id, category, risk, path, start_line, end_line, quote, rule, evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(run.key, findingId, input.category, input.risk, input.path, input.startLine, input.endLine, input.quote, input.rule, input.evidence)
    return { findingId, ...input }
  })
}

function reviseFinding(db: Db, repo: number, run: string, id: string, input?: FindingInput): Finding | undefined {
  return transaction(db, () => {
    const current = getRun(db, repo, run)
    if (current?.state !== 'active') throw new Refused(`run ${run} is ${current?.state ?? 'missing'}; findings require an active run`)
    if (!input) {
      db.prepare('DELETE FROM findings WHERE run = ? AND finding_id = ?').run(current.key, id)
      return
    }
    const { changes } = db.prepare(
      'UPDATE findings SET category = ?, risk = ?, path = ?, start_line = ?, end_line = ?, quote = ?, rule = ?, evidence = ? WHERE run = ? AND finding_id = ?',
    ).run(input.category, input.risk, input.path, input.startLine, input.endLine, input.quote, input.rule, input.evidence, current.key, id)
    if (!changes) throw new Refused(`no finding ${id} in run ${run}`)
    return { findingId: id, ...input }
  })
}

const DECIDE = { file: 'filed', dismiss: 'dismissed', reopen: 'reopened' } as const
const DECISION_USAGE = 'reviewkit finding file <run> <finding-id>… [--reason <text>] | finding dismiss <run> <finding-id>… --kind contradicted|decided|not-worth-it [--reason <text>] | finding reopen <run> <finding-id>…'

/**
 * What `finding file|dismiss|reopen` does once its arguments are checked:
 * record the reviewer's decision, or undo it (lifecycle.ts), with where it
 * came from (`who`, actions.ts), and, for a dismissal, find the non-findings
 * entries it now suggests. Throws Refused when the run or a finding can't
 * take it. The report browser (scripts/tui) calls it too, as the TUI.
 */
export async function decideFindings(
  db: Db, { run, repo, root }: { run: Run; repo: number; root: string },
  ids: string[], action: keyof typeof DECIDE, reason?: string, kind?: string, who: ActionOrigin = actionOrigin(),
): Promise<{ recorded: string; suggestions: string[] }> {
  const { nonFindingSuggestions, recordDecision, reopenFindings } = await import('./lifecycle')
  if (action === 'reopen') {
    if (reason !== undefined || kind !== undefined) throw new Refused('finding reopen takes no --reason or --kind')
    const reopened = reopenFindings(db, run, ids, who)
    const open = reopened.filter((r) => !r.stands && !r.newer).map((r) => r.findingId)
    const lines = [
      ...(open.length ? [`run ${run.id}: ${open.length} finding${open.length === 1 ? '' : 's'} reopened: open again, as if never decided`] : []),
      // Undoing a newer decision brings back the one it replaced, as an undo does: say so, and where to undo that one.
      // Undoing an older run's decision while a later run holds one changes nothing in force: say the later one stands.
      ...reopened.filter((r) => r.newer).map(({ findingId, newer }) =>
        `run ${run.id}: ${findingId} reopened here; the later decision stands: ${newer!.status}${newer!.dismissalKind ? ` (${newer!.dismissalKind})` : ''} in run ${newer!.run}${newer!.reason ? ` (${newer!.reason})` : ''}; \`reviewkit finding reopen ${newer!.run} ${newer!.findingId}\` undoes that one`),
      ...reopened.filter((r) => r.stands && !r.newer).map(({ findingId, stands }) =>
        `run ${run.id}: ${findingId} reopened; the earlier decision stands: ${stands!.status}${stands!.dismissalKind ? ` (${stands!.dismissalKind})` : ''} in run ${stands!.run}${stands!.reason ? ` (${stands!.reason})` : ''}; \`reviewkit finding reopen ${stands!.run} ${stands!.findingId}\` undoes it too`),
    ]
    return { recorded: lines.join('\n'), suggestions: [] }
  }
  const decision = DECIDE[action]
  recordDecision(db, run, ids, decision, reason, kind, who)
  const recorded = `run ${run.id}: ${ids.length} finding${ids.length === 1 ? '' : 's'} ${decision}${kind ? ` (${kind})` : ''}`
  if (decision !== 'dismissed') return { recorded, suggestions: [] }
  // The same point dismissed on other PRs too: suggest a non-findings entry. The reviewer adds it; ReviewKit never writes the file.
  const { nonFindingHeadings } = await import('./settled')
  const suggestions = nonFindingSuggestions(db, repo, { headings: nonFindingHeadings(root), pending: run })
    .filter(({ dismissals }) => dismissals.some((d) => d.run === run.id && ids.includes(d.findingId)))
    .map(({ entry }) => entry)
  return { recorded, suggestions }
}

/** `finding status <pr|target>`: the target's findings merged across its runs (lifecycle.ts `targetFindings`). */
async function targetStatus(target: string, json: boolean): Promise<void> {
  const { targetFindings } = await import('./lifecycle')
  const key = isTargetKey(target) ? target : prKey(Number(target))
  const { db, repo } = openRepoDb(repoRoot())
  try {
    const pr = targetNumber(db, repo, key)
    const view = pr === undefined ? undefined : targetFindings(db, repo, pr)
    if (!view?.runs.length) {
      console.error(`reviewkit: no code review of ${describeTarget(key)} in this repository`)
      process.exitCode = 1
      return
    }
    if (json) {
      console.log(JSON.stringify(view, null, 2))
      return
    }
    const at = ({ id, head }: { id: string; head: string }) => `run ${id} (${short(head)})`
    const open = view.findings.filter((f) => f.open).length
    console.log(`${describeTarget(key)}: ${view.runs.length} run${view.runs.length === 1 ? '' : 's'}, ${view.findings.length} finding${view.findings.length === 1 ? '' : 's'}, ${open} open`)
    for (const r of view.runs) {
      console.log(`  ${r.id}  ${short(r.head)}  ${r.level}  ${r.state}  ${r.findings} finding${r.findings === 1 ? '' : 's'}${r.state === 'finished' && !r.tracked ? '  (predates finding statuses)' : ''}`)
    }
    for (const f of view.findings) {
      const where = f.path ? `${f.path}:${f.startLine}` : '(no path)'
      const status = f.resolvedBy ? `resolved in ${at(f.resolvedBy)}` : f.status
      const decision = f.decision && f.decision.status !== f.status ? `, ${f.decision.status} in run ${f.decision.run}` : ''
      const kind = f.decision?.dismissalKind ? ` (${f.decision.dismissalKind})` : ''
      const reason = f.decision?.reason ? `  (${f.decision.reason})` : ''
      const via = f.decision?.by ? `  via ${f.decision.by.via}` : ''
      console.log(`${f.findingId}  ${status}${decision}${kind}  ${f.rule}  ${where}  raised in ${at(f.lastRaised)}${reason}${via}`)
    }
  } finally {
    db.close()
  }
}

/** `finding file|dismiss|reopen <run> <id>…`, `finding status <run|pr|target>` and `finding resolved <run>`: the reviewer's decisions and the lifecycle (lifecycle.ts). */
async function lifecycleCommand({ positionals, values }: Args): Promise<void> {
  const [action, run, ...ids] = positionals
  const usage = `usage: ${DECISION_USAGE} | finding status <run|pr|target> [--json] | finding resolved <run> [--json]`
  const reads = action === 'status' || action === 'resolved'
  if (run === undefined || (reads ? ids.length || values.reason !== undefined : !ids.length || values.json)) usageError(usage)
  if (action !== 'dismiss' && values.kind !== undefined) usageError('--kind is only for finding dismiss')
  if (action === 'reopen' && values.reason !== undefined) usageError('--reason is only for finding file and finding dismiss')
  const reason = typeof values.reason === 'string' ? values.reason.trim() || undefined : undefined
  const kind = typeof values.kind === 'string' ? values.kind.trim() : undefined
  const { dismissalProblem, resolvedFindings, resolvedSection, runStatus } = await import('./lifecycle')
  if (action === 'dismiss') {
    const problem = dismissalProblem(kind, reason)
    if (problem) usageError(`reviewkit finding dismiss: ${problem}`)
  }
  if (action === 'status' && !parseRunId(run)) {
    if (!/^[1-9]\d*$/.test(run) && !isTargetKey(run)) usageError(usage)
    return targetStatus(run, values.json === true)
  }
  const { db, run: current, repo, root } = openRun(run)
  try {
    if (action === 'resolved') {
      if (values.json) console.log(JSON.stringify(resolvedFindings(db, current), null, 2))
      else process.stdout.write(resolvedSection(db, current))
      return
    }
    if (action !== 'status') {
      const { recorded, suggestions } = await decideFindings(db, { run: current, repo, root }, ids, action as keyof typeof DECIDE, reason, kind)
      console.log(recorded)
      for (const entry of suggestions) {
        console.log(`\nDismissed on two or more PRs now. Suggested entry for ${ORG_NON_FINDINGS_PATH}; if it holds, add it (reviewkit status --verbose lists every suggestion):\n\n${entry}`)
      }
      return
    }
    const status = runStatus(db, current)
    if (values.json) {
      console.log(JSON.stringify(status, null, 2))
      return
    }
    if (!status.tracked) console.log(`run ${current.id} has not recorded finding statuses${current.state === 'finished' ? ' (it predates them)' : ' yet; finish records them'}`)
    for (const f of status.findings) {
      const where = f.path ? `${f.path}:${f.startLine}` : '(no path)'
      const decision = f.decision ? `, ${f.decision}${f.dismissalKind ? ` (${f.dismissalKind})` : ''}` : ''
      console.log(`${f.findingId}  ${f.status}${decision}  ${f.rule}  ${where}${f.reason ? `  (${f.reason})` : ''}${f.decidedBy ? `  via ${f.decidedBy.via}` : ''}${'title' in f && f.title ? `  · ${safeText(f.title)}` : ''}`)
    }
    for (const f of status.resolved) console.log(`${f.findingId}  resolved  ${f.rule}  ${f.path ? `${f.path}:${f.startLine}` : '(no path)'}`)
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    console.error(`reviewkit finding refused: ${error.message}`)
    process.exitCode = 1
  } finally {
    db.close()
  }
}

export function main(args: Args): void | Promise<void> {
  const { positionals, values } = args
  if (['file', 'dismiss', 'reopen', 'status', 'resolved'].includes(positionals[0])) return lifecycleCommand(args)
  if (values.reason !== undefined) usageError('--reason is only for finding file and finding dismiss')
  if (values.kind !== undefined) usageError('--kind is only for finding dismiss')
  const [action, run, id] = positionals
  const add = action === 'add' && positionals.length === 2 && values.json
  const update = action === 'update' && positionals.length === 3 && values.json
  const remove = action === 'remove' && positionals.length === 3 && !values.json
  if (!add && !update && !remove) {
    usageError('usage: reviewkit finding add <run> --json (one object or an array) | update <run> <finding-id> --json | remove <run> <finding-id> | file <run> <finding-id>… [--reason <text>] | dismiss <run> <finding-id>… --kind contradicted|decided|not-worth-it [--reason <text>] | reopen <run> <finding-id>… | status <run|pr|target> [--json] | resolved <run> [--json]')
  }
  let input: { items: FindingInput[]; batch: boolean } | undefined
  if (!remove) {
    try {
      const parsed = JSON.parse(readFileSync(0, 'utf8'))
      // Only add takes a batch: update and remove name one finding.
      if (update && Array.isArray(parsed)) throw new Error('finding update takes one finding object')
      input = parseBatch(parsed, parseFinding)
    } catch (error) {
      usageError(`reviewkit finding: ${(error as Error).message}`)
    }
  }

  const { db, repo } = openRun(run)
  try {
    if (add) {
      const saved = addAll(db, input!.items, input!.batch, (item) => addFinding(db, repo, run, item))
      console.log(JSON.stringify(input!.batch ? saved : saved[0]))
    } else {
      const saved = reviseFinding(db, repo, run, id, input?.items[0])
      if (saved) console.log(JSON.stringify(saved))
    }
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    console.error(`reviewkit finding refused: ${error.message}`)
    process.exitCode = 1
  } finally {
    db.close()
  }
}
