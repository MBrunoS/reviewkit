import { parse, type ParserPlugin } from '@babel/parser'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CaseResult, FileResult } from './runners'
import { signalGroup, spawnGroup } from './process-group'
import { selfArgs } from './self'

export const MUTATION_LIMITS = { mutants: 12, totalMs: 120_000, perMutantMs: 15_000 }

interface Mutation {
  file: string
  line: number
  original: string
  replacement: string
  start: number
  end: number
  priority: number
}
type Verdict = 'killed' | 'survived' | 'timed-out' | 'not-run'
export interface MutationOutcome {
  verdict: Verdict
  reason?: string
}
type MutationRow = Omit<Mutation, 'start' | 'end' | 'priority'> & MutationOutcome

interface MutationReport {
  base: string
  head: string
  applicable: boolean
  failed?: true
  reason?: string
  testFiles: string[]
  generated: number
  skippedByCap: number
  skippedByTime: number
  ran: number
  verdicts: MutationRow[]
}

interface Span {
  start: number
  end: number
  loc: { start: { line: number }; end: { line: number } }
}

interface Node extends Span {
  type: string
  operator?: string
  left?: Node
  right?: Node
  argument?: Node | null
  test?: Node | null
  body?: Node[]
  expression?: Node
  value?: boolean
}

const operators = new Map([
  ['>=', '>'], ['>', '>='], ['<=', '<'], ['<', '<='],
  ['===', '!=='], ['!==', '==='], ['==', '!='], ['!=', '=='],
  ['&&', '||'], ['||', '&&'],
])

/** Offsets come from parsed JS/TS syntax, so strings, comments and type annotations are never edits. */
export function mutationsOf(file: string, source: string, lines: Set<number> | 'all'): Mutation[] {
  if (!/\.[cm]?[jt]sx?$/.test(file) || (lines !== 'all' && lines.size === 0)) return []
  const plugins: ParserPlugin[] = ['decorators-legacy']
  if (/\.[cm]?tsx?$/.test(file)) plugins.push('typescript')
  if (/\.(jsx?|tsx)$/.test(file)) plugins.push('jsx')
  let ast: ReturnType<typeof parse>
  try {
    ast = parse(source, { sourceType: 'unambiguous', plugins, tokens: true })
  } catch {
    // A file in another dialect or with syntax the parser can't read has no safe candidates.
    return []
  }

  const result: Mutation[] = []
  function candidate(span: Span, replacement: string, priority: number): void {
    const { start, end, loc } = span
    const line = loc.start.line
    // Each edit changes one complete token/statement on a changed line only.
    if (line !== loc.end.line || (lines !== 'all' && !lines.has(line))) return
    result.push({ file, line, original: source.slice(start, end), replacement, start, end, priority })
  }

  const tokens: Span[] = ast.tokens ?? []
  function operatorToken(leftEnd: number, rightStart: number, operator: string): Span | undefined {
    let low = 0
    let high = tokens.length
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (tokens[middle].start < leftEnd) low = middle + 1
      else high = middle
    }
    for (let i = low; i < tokens.length && tokens[i].end <= rightStart; i++) {
      const token = tokens[i]
      if (source.slice(token.start, token.end) === operator) return token
    }
  }

  function visit(node: Node, parent?: Node): void {
    if (node.type === 'BinaryExpression' || node.type === 'LogicalExpression') {
      const replacement = operators.get(node.operator!)
      if (replacement && node.left && node.right) {
        const token = operatorToken(node.left.end, node.right.start, node.operator!)
        if (token) candidate(token, replacement, /^[<>]/.test(node.operator!) ? 0 : 1)
      }
    } else if (['IfStatement', 'ConditionalExpression'].includes(node.type) && node.test) {
      candidate(node.test, `!(${source.slice(node.test.start, node.test.end)})`, 2)
    } else if (node.type === 'ReturnStatement' && node.argument?.type === 'BooleanLiteral') {
      candidate(node.argument, node.argument.value ? 'false' : 'true', 2)
    }
    if (parent?.type === 'BlockStatement') {
      const earlyReturn = node.type === 'ReturnStatement' && parent.body?.at(-1) !== node
      const call = node.type === 'ExpressionStatement' && ['CallExpression', 'OptionalCallExpression'].includes(node.expression?.type ?? '')
      if (earlyReturn || call) candidate(node, ';', 3)
    }
    for (const child of Object.values(node)) {
      for (const item of Array.isArray(child) ? child : [child]) {
        if (item && typeof item.type === 'string' && typeof item.start === 'number' && item.loc) visit(item, node)
      }
    }
  }
  visit(ast.program as unknown as Node)
  return result
}

/** Keep high-signal operators first, sampling evenly from the diff within a priority. */
export function selectMutations(candidates: Mutation[], cap: number): Mutation[] {
  const selected: Mutation[] = []
  for (const priority of new Set(candidates.map((c) => c.priority).sort((a, b) => a - b))) {
    const group = candidates.filter((c) => c.priority === priority)
    const take = Math.min(cap - selected.length, group.length)
    for (let i = 0; i < take; i++) selected.push(group[Math.floor(i * group.length / take)])
    if (selected.length === cap) break
  }
  return selected
}

/** What `internal timed-run` runs: a test runner's command, and how long it may take. */
interface TimedRun { cmd: string; args: string[]; shell: boolean | undefined; timeout: number }

/**
 * The CLI's hidden `internal timed-run <json>` (cli.ts): the test runner as a
 * process group (process-group.ts), so the timeout also stops its workers.
 * Exit 124 is the deadline, 125 a runner that couldn't start, 1 a failure.
 */
export function timedRun(json: string): void {
  const { cmd, args, shell, timeout } = JSON.parse(json) as TimedRun
  const child = spawnGroup(cmd, args, { shell, stdio: 'inherit' })
  const timer = setTimeout(() => {
    signalGroup(child, 'SIGKILL')
    process.exit(124)
  }, timeout)
  child.on('error', (error) => {
    clearTimeout(timer)
    console.error(error.message)
    process.exitCode = 125
  })
  child.on('close', (code) => {
    clearTimeout(timer)
    if (process.exitCode === undefined) process.exitCode = code === 0 ? 0 : 1
  })
}

/** A test runner's command under timedRun, in a child process; `bundle` overrides the CLI bundle under Node (self.ts). */
export function runTimedTest(
  cmd: string, args: string[], shell: boolean | undefined, timeout: number,
  cwd: string, env: NodeJS.ProcessEnv, bundle?: string,
) {
  const run: TimedRun = { cmd, args, shell, timeout }
  return spawnSync(process.execPath, selfArgs(['internal', 'timed-run', JSON.stringify(run)], bundle), {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024, timeout: timeout + 1000, killSignal: 'SIGKILL',
  })
}

export function writeMutationReport(outDir: string, report: MutationReport): void {
  const lines = [
    `# Mutation check — ${report.head.slice(0, 10)} vs ${report.base.slice(0, 10)}`,
    '',
  ]
  if (!report.applicable) lines.push(`Not applicable: ${report.reason}.`)
  else {
    lines.push(
      `${report.ran} ran on ${report.testFiles.length} changed test file(s); ${report.generated} candidates, ${report.skippedByCap} skipped by count cap, ${report.skippedByTime} skipped by time cap.`,
      '',
      '## Surviving mutants (candidate findings)',
      ...report.verdicts.filter((m) => m.verdict === 'survived').map((m) =>
        `- ${JSON.stringify(m.file)}:${m.line} — no selected test distinguished ${JSON.stringify(m.original)} from ${JSON.stringify(m.replacement)}.`),
      '',
      '## Verdicts',
      ...report.verdicts.map((m) =>
        `- ${m.verdict}: ${JSON.stringify(m.file)}:${m.line} — ${JSON.stringify(m.original)} → ${JSON.stringify(m.replacement)}${m.reason ? ` (${m.reason})` : ''}`),
    )
  }
  const staging = mkdtempSync(join(outDir, '.mutation-check-'))
  try {
    const md = 'mutation-check.md'
    const json = 'mutation-check.json'
    writeFileSync(join(staging, md), lines.join('\n') + '\n')
    writeFileSync(join(staging, json), JSON.stringify(report, null, 2) + '\n')
    renameSync(join(staging, md), join(outDir, md))
    // The structured report marks completion after the audit artifact is ready.
    renameSync(join(staging, json), join(outDir, json))
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function casesByName(cases: CaseResult[]): Map<string, CaseResult[]> {
  const byName = new Map<string, CaseResult[]>()
  for (const c of cases) {
    const existing = byName.get(c.name)
    if (existing) existing.push(c)
    else byName.set(c.name, [c])
  }
  return byName
}

/** Attribute only observed failures that passed on the unmutated head. */
export function mutationVerdict(
  baseline: FileResult[],
  pass: { results: FileResult[]; timedOut: boolean; exit: number },
  isCrash: (failure?: string) => boolean,
): MutationOutcome {
  if (pass.timedOut) return { verdict: 'timed-out' }
  let compared = 0
  let incomplete = false
  for (const file of baseline) {
    const result = pass.results.find((r) => r.file === file.file)
    if (!result || result.loadError) {
      incomplete = true
      continue
    }
    // An ambiguous duplicate name gives no reliable baseline-to-mutant match.
    const byName = casesByName(result.cases)
    for (const matches of casesByName(file.cases).values()) {
      if (matches.every((c) => c.status !== 'passed')) continue
      const observed = byName.get(matches[0].name) ?? []
      if (matches.length !== 1 || observed.length !== 1) {
        incomplete = true
        continue
      }
      const probe = observed[0]
      if (probe.status === 'failed' && probe.failure && !isCrash(probe.failure)) return { verdict: 'killed' }
      if (probe.status === 'passed') compared++
      else incomplete = true
    }
  }
  if (compared > 0 && !incomplete && pass.exit === 0) return { verdict: 'survived' }
  return { verdict: 'not-run', reason: 'a baseline-passing test could not be verified' }
}
