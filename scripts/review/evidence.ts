/**
 * The evidence ledger: what a stage established, so a later stage can cite it
 * instead of reading or running the same thing again.
 *
 *   reviewkit evidence add <run> --json             one item, or a JSON array of items, on stdin
 *   reviewkit evidence list <run> --stage <stage> [--environment <text>] [--json]
 *   reviewkit evidence resolve <run> <id> --stage <stage> --by <id> [--environment <text>]
 *
 * Three kinds:
 * - `source`: a line range at the run's recorded head, base or merge base. The
 *   CLI reads the excerpt itself with `git show` and keeps the file's blob hash,
 *   so an item is valid exactly while that file is unchanged at that revision.
 * - `command`: a command, its exit code, a short output excerpt, the
 *   environment it ran in, the directory it ran in, and the content hashes of
 *   the files it depends on, read from that directory. A matching head alone
 *   doesn't make a result reproducible: the command may have run in a local
 *   app checkout or a revert worktree whose files differ from the head. It is
 *   valid only within its own run, while those files are unchanged in that
 *   directory, in a confirmed environment. Without a directory it is never
 *   more than unconfirmed.
 *   A revert-check pass is recorded from the CLI's own report instead
 *   (`kind: "revert-check"`): the revert check hashes each pass's inputs
 *   before it switches the source or removes its worktree, and the ledger
 *   checks them against the revisions that pass pinned.
 * - `unchecked`: work a limit, the budget or a blocker stopped. The report
 *   lists these as "Not checked" until a later attempt resolves them with
 *   newer evidence (`evidence resolve`).
 *
 * Reading restrictions are enforced here, not in each coordinator: plan and
 * explain run before anyone reads the PR's tests, so they never receive test
 * files or execution results, and may not record them either.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { toUSVString } from 'node:util'
import { usageError, type Args } from './args'
import { git as runGit } from './proc'
import { copiedTextProblem } from './check-report'
import { parseBatch } from './json'
import { classifyPath } from './paths'
import { openRun } from './run-context'
import { isStage, type Stage } from './runs'
import { addAll, allRows, transaction, type Db } from './db'
import { projectConfigOf, getRun, stagesOf, type Run } from './run-records'
import { Refused } from './run-lifecycle'

/** Stages that work before the PR's tests are read. */
export const BLIND_STAGES: readonly Stage[] = ['plan', 'explain']
export const UNCHECKED_REASONS = ['limit', 'budget', 'blocked', 'headless'] as const
export type Revision = 'head' | 'base' | 'mergeBase'
export const REVERT_PASSES = ['head', 'reverted'] as const
export type RevertPass = (typeof REVERT_PASSES)[number]

const MAX_LINES = 80
const MAX_OUTPUT = 4000
const MAX_TEXT = 1000

export type EvidenceInput =
  | { kind: 'source'; stage: Stage; path: string; startLine: number; endLine: number; at: Revision; supports?: string }
  | { kind: 'command'; stage: Stage; command: string; exitCode: number; output: string; environment: string; cwd?: string; inputs: string[]; supports?: string }
  | { kind: 'revert-check'; stage: Stage; pass: RevertPass; environment: string; supports?: string }
  | { kind: 'unchecked'; stage: Stage; what: string; reason: (typeof UNCHECKED_REASONS)[number]; required: boolean }

export type UncheckedReason = (typeof UNCHECKED_REASONS)[number]

export type EvidenceRecord =
  | { kind: 'source'; path: string; startLine: number; endLine: number; at: Revision; rev: string; blob: string; excerpt: string; supports?: string }
  | {
    kind: 'command'; command: string; exitCode: number; output: string; environment: string; head: string
    /** The absolute directory the command ran in; null when the recorder didn't say. */
    cwd: string | null
    /**
     * Content hashes of the inputs in `cwd` when recorded, or for a revert-check
     * pass the git blob ids the revert check captured before that pass ran;
     * null for a file that was missing.
     */
    inputs: Record<string, string | null>
    /** A revert-check pass: the files it ran on are pinned to revisions, so they can be checked after its worktree is gone. */
    pinned?: {
      pass: RevertPass; base: string; reverted: string[]
      /** When the pass ran. A pass is as fresh as its execution, not as the time someone recorded it. */
      ranAt: string
    }
    supports?: string
  }
  | {
    kind: 'unchecked'; what: string; reason: UncheckedReason; required: boolean
    /** Set when a later attempt supplied the missing evidence. */
    resolved?: { stage: Stage; by: string; at: string }
  }

export interface Evidence {
  evidenceId: string
  /** The run id that recorded it. */
  run: string
  stage: Stage
  /** A test file, or an execution result: withheld from the blind stages. */
  test: boolean
  record: EvidenceRecord
}

export type Status = 'valid' | 'stale' | 'unconfirmed' | 'open' | 'resolved'
export type Listed = Evidence & { status: Status; reason?: string }

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function text(value: unknown, field: string, max = MAX_TEXT): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} must be non-empty text`)
  if (value.length > max) throw new Error(`${field} is longer than ${max} characters; record a shorter excerpt`)
  // SQLite binds UTF-8 text, which would replace an unpaired surrogate.
  if (value !== toUSVString(value)) throw new Error(`${field} must contain well-formed Unicode`)
  return value
}

function filePath(value: unknown, field = 'path'): string {
  if (typeof value !== 'string' || value.includes('\0') || value.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`${field} must be a repository-relative file path`)
  }
  return text(value, field)
}

export function parseEvidence(input: unknown): EvidenceInput {
  if (!isObject(input)) throw new Error('expected one evidence object')
  const { kind, stage, ...rest } = input
  if (typeof stage !== 'string' || !isStage(stage)) throw new Error('stage must name the stage recording this evidence')
  const allow = (fields: string[]) => {
    const extra = Object.keys(rest).find((key) => !fields.includes(key))
    if (extra) throw new Error(`unknown ${String(kind)} evidence field: ${extra}; a ${String(kind)} item takes only kind, stage, ${fields.join(', ')}`)
  }
  const supports = rest.supports === undefined ? {} : { supports: text(rest.supports, 'supports') }
  switch (kind) {
    case 'source': {
      allow(['path', 'startLine', 'endLine', 'at', 'supports'])
      const { startLine, endLine } = rest
      if (typeof startLine !== 'number' || typeof endLine !== 'number' || !Number.isSafeInteger(startLine) ||
          !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine) {
        throw new Error('line range must be positive integers with startLine <= endLine')
      }
      if (endLine - startLine + 1 > MAX_LINES) throw new Error(`record at most ${MAX_LINES} lines per item; cite the relevant range`)
      const at = rest.at ?? 'head'
      if (at !== 'head' && at !== 'base' && at !== 'mergeBase') throw new Error('at must be head, base or mergeBase')
      return { kind, stage, path: filePath(rest.path), startLine, endLine, at, ...supports }
    }
    case 'command': {
      allow(['command', 'exitCode', 'output', 'environment', 'cwd', 'inputs', 'supports'])
      if (typeof rest.exitCode !== 'number' || !Number.isSafeInteger(rest.exitCode)) throw new Error('exitCode must be an integer')
      const inputs = rest.inputs ?? []
      if (!Array.isArray(inputs)) throw new Error('inputs must list the paths, relative to cwd, the result depends on')
      if (rest.cwd !== undefined && (typeof rest.cwd !== 'string' || !isAbsolute(rest.cwd))) throw new Error('cwd must be the absolute directory the command ran in')
      return {
        kind, stage, command: text(rest.command, 'command'), exitCode: rest.exitCode,
        output: text(rest.output, 'output', MAX_OUTPUT), environment: text(rest.environment, 'environment'),
        ...(rest.cwd === undefined ? {} : { cwd: text(rest.cwd, 'cwd') }),
        inputs: [...new Set(inputs.map((path) => filePath(path, 'inputs')))], ...supports,
      }
    }
    case 'revert-check': {
      allow(['pass', 'environment', 'supports'])
      if (!REVERT_PASSES.includes(rest.pass as RevertPass)) throw new Error(`pass must be one of ${REVERT_PASSES.join(', ')}`)
      return { kind, stage, pass: rest.pass as RevertPass, environment: text(rest.environment, 'environment'), ...supports }
    }
    case 'unchecked': {
      allow(['what', 'reason', 'required'])
      if (!UNCHECKED_REASONS.includes(rest.reason as (typeof UNCHECKED_REASONS)[number])) {
        throw new Error(`reason must be one of ${UNCHECKED_REASONS.join(', ')}`)
      }
      if (rest.required !== undefined && typeof rest.required !== 'boolean') throw new Error('required must be a boolean')
      // Phase A never runs PR code, so every headless review would be incomplete: the reviewer runs it after reading the draft (#91).
      if (rest.reason === 'headless' && rest.required === true) {
        throw new Error('headless work is never required: Phase A never runs PR code, and the reviewer runs it after reading the draft. Record it with "required": false')
      }
      const what = text(rest.what, 'what')
      // The report's "Not checked" line copies what as written, and the report stage can't edit it.
      const problem = copiedTextProblem(what)
      if (problem) throw new Error(`what ${problem}; the report copies it as written`)
      return { kind, stage, what, reason: rest.reason as (typeof UNCHECKED_REASONS)[number], required: rest.required === true }
    }
    default:
      throw new Error('kind must be source, command, revert-check or unchecked')
  }
}

/** What git can tell the ledger. Injected so the rules can be tested without a repository. */
export interface Git {
  blob(rev: string, path: string): string | null
  show(rev: string, path: string): string
  /** The content hash of a file on disk, or null when it isn't a readable file. */
  hashFile(path: string): string | null
}

export function repoGit(root: string): Git {
  const git = (args: string[]) => runGit(args, { cwd: root, trim: false, stderr: 'ignore', maxBuffer: 64 * 1024 * 1024 })
  return {
    blob(rev, path) {
      try {
        return git(['rev-parse', '--verify', '--quiet', `${rev}:${path}`]).trim() || null
      } catch {
        return null
      }
    },
    show: (rev, path) => git(['show', `${rev}:${path}`]),
    hashFile,
  }
}

export function hashFile(path: string): string | null {
  try {
    return statSync(path).isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : null
  } catch {
    return null
  }
}

const revisionOf = (run: Run, at: Revision) => (at === 'head' ? run.head : at === 'base' ? run.base : run.mergeBase)

/** One pass as `reviewkit revert-check <run>` writes it to `revert-check.json`. */
export interface RevertPassReport { pass: RevertPass; ranAt: string; command: string; exitCode: number; output: string; inputs: Record<string, string | null> }

/** Reads the run's revert-check report, or returns undefined when it has none. Injected for tests. */
export type ReadRevertCheck = () => unknown

/** The pass from the run's own revert-check report, refusing a report for other revisions. */
function revertPassOf(run: Run, pass: RevertPass, read: ReadRevertCheck): { base: string; reverted: string[]; pass: RevertPassReport } {
  const report = read()
  if (!isObject(report) || report.applicable !== true) throw new Refused(`run ${run.id} has no revert-check result to record; run \`reviewkit revert-check ${run.id}\` first`)
  if (report.head !== run.head || (report.base !== run.base && report.base !== run.mergeBase)) {
    throw new Refused("the revert-check report is for other revisions than this run's; run the revert check again")
  }
  const found: unknown = Array.isArray(report.passes) ? report.passes.find((item) => isObject(item) && item.pass === pass) : undefined
  if (!isObject(found) || !isObject(found.inputs) || typeof found.command !== 'string' || typeof found.output !== 'string' || !Number.isSafeInteger(found.exitCode) ||
      typeof found.ranAt !== 'string' || Number.isNaN(Date.parse(found.ranAt))) {
    throw new Refused(`the revert-check report has no ${pass} pass with captured inputs; run the revert check again`)
  }
  const reverted = Array.isArray(report.revertedSource) ? report.revertedSource.filter((path): path is string => typeof path === 'string') : []
  return { base: report.base as string, reverted, pass: found as unknown as RevertPassReport }
}

/** Resolve an input into what the ledger stores, refusing what its stage may not record. */
export function recordOf(
  run: Run, input: EvidenceInput, git: Git, isTest: (path: string) => boolean, readRevertCheck: ReadRevertCheck = () => undefined,
): { record: EvidenceRecord; test: boolean } {
  const blind = BLIND_STAGES.includes(input.stage)
  switch (input.kind) {
    case 'source': {
      const test = isTest(input.path)
      if (test && blind) throw new Refused(`${input.stage} works before the PR's tests are read; it may not record test files`)
      const rev = revisionOf(run, input.at)
      const blob = git.blob(rev, input.path)
      if (!blob) throw new Refused(`${input.path} does not exist at the run's ${input.at} (${rev.slice(0, 12)})`)
      const lines = git.show(rev, input.path).split('\n')
      if (lines.at(-1) === '') lines.pop()
      if (input.endLine > lines.length) throw new Refused(`${input.path} has ${lines.length} lines at the run's ${input.at}`)
      const excerpt = lines.slice(input.startLine - 1, input.endLine).join('\n')
      const { kind, path, startLine, endLine, at, supports } = input
      return { test, record: { kind, path, startLine, endLine, at, rev, blob, excerpt, ...(supports ? { supports } : {}) } }
    }
    case 'command': {
      if (blind) throw new Refused(`${input.stage} works before the PR's tests are read; it does not run commands for evidence`)
      // Hash the files where the command ran, not at the head: a probe or a
      // revert check runs against a working tree that can differ from it.
      const cwd = input.cwd ?? null
      if (cwd !== null && !existsSync(cwd)) throw new Refused(`cwd ${cwd} does not exist; record where the command ran`)
      const inputs = Object.fromEntries(input.inputs.map((path) => [path, cwd === null ? null : git.hashFile(join(cwd, path))]))
      const { kind, command, exitCode, output, environment, supports } = input
      return { test: true, record: { kind, command, exitCode, output, environment, head: run.head, cwd, inputs, ...(supports ? { supports } : {}) } }
    }
    case 'revert-check': {
      if (blind) throw new Refused(`${input.stage} works before the PR's tests are read; it does not record test results`)
      // The worktree is gone by now. Its inputs were captured before each pass
      // ran, and are checked against the revisions the pass pinned.
      const { base, reverted, pass } = revertPassOf(run, input.pass, readRevertCheck)
      const { environment, supports } = input
      return {
        test: true,
        record: {
          kind: 'command', command: text(pass.command, 'command'), exitCode: pass.exitCode, output: text(pass.output, 'output', MAX_OUTPUT), environment,
          head: run.head, cwd: null, inputs: pass.inputs, pinned: { pass: input.pass, base, reverted, ranAt: pass.ranAt }, ...(supports ? { supports } : {}),
        },
      }
    }
    case 'unchecked': {
      const { kind, what, reason, required } = input
      return { test: !blind, record: { kind, what, reason, required } }
    }
  }
}

const sequence = (evidenceId: string) => Number(evidenceId.slice(1))

interface EvidenceRow { evidence_id: string; run_id: string; stage: Stage; test: number; record: string }

export function evidenceOf(db: Db, run: number): Evidence[] {
  const rows = allRows<EvidenceRow>(db.prepare(
    `SELECT e.evidence_id, r.id AS run_id, e.stage, e.test, e.record FROM evidence e JOIN runs r ON r.key = e.run
     WHERE e.run = ? ORDER BY e.rowid`,
  ), run)
  return rows.map((row) => ({ evidenceId: row.evidence_id, run: row.run_id, stage: row.stage, test: row.test === 1, record: JSON.parse(row.record) as EvidenceRecord }))
}

export function addEvidence(
  db: Db, repo: number, id: string, input: EvidenceInput, git: Git, isTest: (path: string) => boolean, readRevertCheck?: ReadRevertCheck,
): Evidence {
  return transaction(db, () => {
    const run = getRun(db, repo, id)
    if (!run || run.state !== 'active') throw new Refused(`run ${id} is ${run?.state ?? 'missing'}; evidence requires an active run`)
    const stage = stagesOf(db, run.key).find((row) => row.stage === input.stage)
    if (stage?.state !== 'running') throw new Refused(`${input.stage} is ${stage?.state ?? 'pending'}, not running; only a running stage records evidence`)
    const { record, test } = recordOf(run, input, git, isTest, readRevertCheck)
    const existing = evidenceOf(db, run.key)
    // Recording the same thing again returns the item already recorded, unless
    // unchecked work was recorded since: then it is a new observation, made
    // after the gap, and it can resolve it. A revert-check pass carries its own
    // execution time, so re-adding the same report is never a new observation.
    const same = [...existing].reverse().find((item) => item.stage === input.stage && JSON.stringify(item.record) === JSON.stringify(record))
    const executed = record.kind === 'command' && record.pinned !== undefined
    if (same && (executed || !existing.some((item) => item.record.kind === 'unchecked' && sequence(item.evidenceId) > sequence(same.evidenceId)))) return same
    const evidenceId = insert(db, run.key, input.stage, record, test, existing)
    return { evidenceId, run: run.id, stage: input.stage, test, record }
  })
}

/**
 * Whether `item` may be shown to `stage` of `run`. The blind stages see only
 * non-test source excerpts that blind stages recorded, in this run or its
 * baseline. Unchecked items from a baseline describe another revision's scope.
 */
export function visibleTo(stage: Stage, run: Run, item: Evidence): boolean {
  if (item.record.kind === 'unchecked' && item.run !== run.id) return false
  if (!BLIND_STAGES.includes(stage)) return true
  return !item.test && BLIND_STAGES.includes(item.stage)
}

/** Is the item still true for `run`? Compares content, not just revisions. */
export function statusOf(run: Run, item: Evidence, git: Git, environment?: string): { status: Status; reason?: string } {
  const { record } = item
  if (record.kind === 'unchecked') {
    return record.resolved ? { status: 'resolved', reason: `resolved by ${record.resolved.by} in ${record.resolved.stage}` } : { status: 'open' }
  }
  if (record.kind === 'source') {
    const rev = revisionOf(run, record.at)
    if (rev === record.rev) return { status: 'valid' }
    const blob = git.blob(rev, record.path)
    return blob === record.blob ? { status: 'valid' }
      : { status: 'stale', reason: `${record.path} ${blob ? 'changed' : 'is gone'} at this run's ${record.at}; read it again` }
  }
  if (item.run !== run.id) return { status: 'stale', reason: 'execution results are not reused across runs; run it again' }
  if (record.pinned) {
    // Each input must be what the pass pinned: reverted source at the base, everything else at the head.
    const { pass, base, reverted } = record.pinned
    const differs = Object.entries(record.inputs)
      .filter(([path, blob]) => git.blob(pass === 'reverted' && reverted.includes(path) ? base : record.head, path) !== blob).map(([path]) => path)
    if (differs.length) return { status: 'stale', reason: `the revert check's ${pass} pass ran on files that differ from its pinned revisions: ${differs.join(', ')}` }
  } else if (record.cwd === null) {
    return { status: 'unconfirmed', reason: 'no execution directory was recorded, so its inputs cannot be checked; run it again before citing it as proof' }
  } else if (!existsSync(record.cwd)) {
    return { status: 'unconfirmed', reason: `its execution directory ${record.cwd} is gone, so its inputs cannot be checked; run it again before citing it as proof` }
  } else {
    const changed = Object.entries(record.inputs).filter(([path, hash]) => git.hashFile(join(record.cwd!, path)) !== hash).map(([path]) => path)
    if (changed.length) return { status: 'stale', reason: `inputs changed in ${record.cwd}: ${changed.join(', ')}` }
  }
  if (environment === undefined) {
    return { status: 'unconfirmed', reason: 'same run and inputs; confirm the environment matches (--environment) or run it again before citing it as proof' }
  }
  return environment === record.environment ? { status: 'valid' } : { status: 'stale', reason: `recorded in a different environment: ${record.environment}` }
}

/** The ledger as `stage` of `run` may use it: this run's items and, for an incremental run, its baseline's. */
export function listEvidence(db: Db, repo: number, run: Run, stage: Stage, git: Git, environment?: string): { items: Listed[]; withheld: number } {
  const previous = run.incremental && run.previous ? getRun(db, repo, run.previous) : undefined
  const all = [...(previous && previous.pr === run.pr ? evidenceOf(db, previous.key) : []), ...evidenceOf(db, run.key)]
  const visible = all.filter((item) => visibleTo(stage, run, item))
  const withheld = all.filter((item) => !visibleTo(stage, run, item) && !(item.record.kind === 'unchecked' && item.run !== run.id)).length
  return { items: visible.map((item) => ({ ...item, ...statusOf(run, item, git, environment) })), withheld }
}

function insert(db: Db, run: number, stage: Stage, record: EvidenceRecord, test: boolean, existing = evidenceOf(db, run)): string {
  const evidenceId = `E${existing.length + 1}`
  db.prepare('INSERT INTO evidence (run, evidence_id, stage, kind, test, record, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(run, evidenceId, stage, record.kind, test ? 1 : 0, JSON.stringify(record), new Date().toISOString())
  return evidenceId
}

/** Record unchecked work on the CLI's own behalf, such as a stage the budget skipped. Idempotent. */
export function recordUnchecked(db: Db, run: number, stage: Stage, what: string, reason: UncheckedReason, required = false): void {
  transaction(db, () => {
    const existing = evidenceOf(db, run)
    if (existing.some((item) => item.stage === stage && item.record.kind === 'unchecked' && item.record.what === what && !item.record.resolved)) return
    insert(db, run, stage, { kind: 'unchecked', what, reason, required }, !BLIND_STAGES.includes(stage), existing)
  })
}

/**
 * Close an unchecked item with newer evidence from this run: a retried stage
 * or a later one did the work. The evidence must postdate the item, so an
 * excerpt recorded before the gap can't paper over it, the resolving stage
 * must be allowed to see both, and the evidence must still be valid: a stale
 * or unconfirmed result never closes required work. An execution result is
 * valid only in an environment the resolver confirms with `environment`.
 */
export function resolveUnchecked(db: Db, repo: number, id: string, target: string, stage: Stage, by: string, git: Git, environment?: string): Evidence {
  return transaction(db, () => {
    const run = getRun(db, repo, id)
    if (!run || run.state !== 'active') throw new Refused(`run ${id} is ${run?.state ?? 'missing'}; evidence requires an active run`)
    if (stagesOf(db, run.key).find((row) => row.stage === stage)?.state !== 'running') throw new Refused(`${stage} is not running; only a running stage resolves unchecked work`)
    const items = evidenceOf(db, run.key)
    const item = items.find((e) => e.evidenceId === target)
    const proof = items.find((e) => e.evidenceId === by)
    if (item?.record.kind !== 'unchecked') throw new Refused(`${target} is not unchecked work in run ${id}`)
    if (item.record.resolved) throw new Refused(`${target} was already resolved by ${item.record.resolved.by}`)
    if (!proof || proof.record.kind === 'unchecked') throw new Refused(`${by} is not source or command evidence in run ${id}`)
    if (sequence(by) <= sequence(target)) throw new Refused(`${by} was recorded before ${target}; record the evidence the new attempt produced`)
    if (proof.record.kind === 'command' && proof.record.pinned) {
      // A cached report re-added after the gap is not a rerun: the pass itself must have run after it.
      const opened = (db.prepare('SELECT created_at FROM evidence WHERE run = ? AND evidence_id = ?').get(run.key, target) as { created_at: string }).created_at
      if (Date.parse(proof.record.pinned.ranAt) <= Date.parse(opened)) {
        throw new Refused(`${by} is a revert-check pass that ran before ${target} was recorded; run the revert check again and record the new pass`)
      }
    }
    if (!visibleTo(stage, run, item) || !visibleTo(stage, run, proof)) throw new Refused(`${stage} works before the PR's tests are read; it can't resolve with test or execution evidence`)
    const checked = statusOf(run, proof, git, environment)
    if (checked.status !== 'valid') throw new Refused(`${by} is ${checked.status}${checked.reason ? ` (${checked.reason})` : ''}; only valid evidence resolves unchecked work`)
    const record = { ...item.record, resolved: { stage, by, at: new Date().toISOString() } }
    db.prepare('UPDATE evidence SET record = ? WHERE run = ? AND evidence_id = ?').run(JSON.stringify(record), run.key, target)
    return { ...item, record }
  })
}

/** Work the run left unchecked and nothing later resolved, for the report. */
export function uncheckedOf(db: Db, run: number): { stage: Stage; what: string; reason: UncheckedReason; required: boolean }[] {
  return evidenceOf(db, run).flatMap(({ stage, record }) =>
    record.kind === 'unchecked' && !record.resolved ? [{ stage, what: record.what, reason: record.reason, required: record.required }] : [])
}

export function describe(item: Listed): string {
  const { record } = item
  const where = record.kind === 'source' ? `${record.path}:${record.startLine}-${record.endLine} at ${record.at}`
    : record.kind === 'command' ? `\`${record.command}\` → exit ${record.exitCode}${record.cwd ? ` in ${record.cwd}` : ''}` : `not checked: ${record.what} (${record.reason})`
  return `${item.evidenceId} ${item.run} ${item.stage} ${item.status}  ${where}${item.reason ? `  — ${item.reason}` : ''}`
}

export const USAGE = 'evidence add <run> --json (one object or an array) | evidence list <run> --stage <stage> [--environment <text>] [--json] | evidence resolve <run> <evidence-id> --stage <stage> --by <evidence-id> [--environment <text>]'

export function main({ positionals, values }: Args): void {
  const [action, id, target] = positionals
  const stage = typeof values.stage === 'string' ? values.stage : undefined
  const environment = typeof values.environment === 'string' ? values.environment : undefined
  const by = typeof values.by === 'string' ? values.by : undefined
  const add = action === 'add' && positionals.length === 2 && values.json && !stage && environment === undefined && by === undefined
  const list = action === 'list' && positionals.length === 2 && stage !== undefined && by === undefined
  const resolve = action === 'resolve' && positionals.length === 3 && stage !== undefined && by !== undefined && !values.json
  if (!add && !list && !resolve) usageError(`usage: reviewkit ${USAGE}`)
  if (stage !== undefined && !isStage(stage)) usageError(`not a stage: ${stage}`)
  let input: { items: EvidenceInput[]; batch: boolean } | undefined
  if (add) {
    try {
      input = parseBatch(JSON.parse(readFileSync(0, 'utf8')), parseEvidence)
    } catch (error) {
      usageError(`reviewkit evidence: ${(error as Error).message}`)
    }
  }
  const { db, repo, run } = openRun(id)
  try {
    const git = repoGit(run.root)
    if (add) {
      const config = projectConfigOf(run)
      const report = join(run.root, run.workspace, 'revert-check.json')
      const readRevertCheck = () => (existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : undefined)
      const isTest = (path: string) => classifyPath(path, config) === 'test'
      const saved = addAll(db, input!.items, input!.batch, (item) => addEvidence(db, repo, id, item, git, isTest, readRevertCheck))
      console.log(JSON.stringify(input!.batch ? saved : saved[0]))
      return
    }
    if (resolve) {
      console.log(JSON.stringify(resolveUnchecked(db, repo, id, target, stage as Stage, by!, git, environment)))
      return
    }
    const result = listEvidence(db, repo, run, stage as Stage, git, environment)
    if (values.json) console.log(JSON.stringify({ run: run.id, stage, ...result }, null, 2))
    else {
      console.log(result.items.length ? result.items.map(describe).join('\n') : 'no recorded evidence for this stage')
      if (result.withheld) console.log(`(${result.withheld} item(s) withheld: ${stage} works before the PR's tests are read)`)
    }
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    console.error(`reviewkit evidence refused: ${error.message}`)
    process.exitCode = 1
  } finally {
    db.close()
  }
}
