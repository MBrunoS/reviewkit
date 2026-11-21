#!/usr/bin/env tsx
/**
 * Validate `.reviewkit/config.json` against the repository it sits in.
 *
 *   reviewkit check config            # human-readable
 *   reviewkit check config --json     # for agents (review-init)
 *   reviewkit check config --config <file>   # check a draft before writing it
 *   reviewkit check config --notes <file>    # and a draft project.md (default: .reviewkit/project.md)
 *
 * Errors (exit 1): invalid JSON, a field of the wrong type, a regex that
 * doesn't compile (double escaping in JSON is the usual cause), including a
 * path rule in project.md, reported with its line, an `exclude`
 * entry that isn't a path glob, or a `.reviewkit/org/non-findings.md` entry
 * with no reason under it or a heading used twice.
 * Warnings (exit 0): a path, exclude pattern or signal rule that matches nothing, a file that
 * looks like a test but is classed as source, or that looks hand-written but
 * is classed as generated. With no config file, it reports what the defaults
 * make of the repository, which is how review-init decides what to add.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_PATH, DEFAULT_CONFIG, ensureReviewDirExcluded, mergeConfig, ORG_NON_FINDINGS_PATH, ORG_RULES_PATH, PROJECT_NOTES_PATH, RUNNER_NAMES, type ReviewConfig } from './config'
import type { Args } from './args'
import { riskPathRules } from './depth'
import { classifyPath, excludeProblem, type PathKind } from './paths'
import { reviewRules } from './review-rules'
import { nonFindingEntries } from './settled'
import { isRunnerName } from './runners'
import { sharedPathRules, sharedPaths, sharedWorkspacePackages, type SharedPath } from './shared-paths'
import { matchesPath } from './scope'
import { noInput } from './spawn'
import { discoverWorkspaces, workspaceFiles, workspaceUnit } from './workspaces'

export interface ConfigReport {
  configFile: string | null
  errors: string[]
  warnings: string[]
  kinds: Record<PathKind, { count: number; samples: string[] }>
  units?: string[]
  sharedPaths?: { count: number; samples: SharedPath[] }
  sharedPackages?: { root: string; dependents: string[] }[]
}

const isStringArray = (x: unknown) => Array.isArray(x) && x.every((v) => typeof v === 'string')

/** Field types and regexes. Returns errors; a config with errors must not be used. */
export function validateShape(raw: unknown): string[] {
  const errors: string[] = []
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['the config must be a JSON object']
  const c = raw as Record<string, any>
  const regex = (where: string, value: unknown) => {
    if (typeof value !== 'string') return errors.push(`${where} must be a string (a regex)`)
    try {
      new RegExp(value)
    } catch (e) {
      errors.push(`${where} is not a valid regex: ${(e as Error).message}`)
    }
  }
  const known = new Set(['$schema', 'paths', 'exclude', 'neverTrivial', 'trivialCheckbox', 'signals', 'mobileRoot', 'revert', 'mutation'])
  for (const k of Object.keys(c)) if (!known.has(k)) errors.push(`unknown field "${k}"`)
  if (c.paths !== undefined) {
    if (typeof c.paths !== 'object' || c.paths === null) errors.push('paths must be an object')
    else
      for (const [k, v] of Object.entries(c.paths)) {
        if (!['test', 'generated', 'docs', 'config', 'units'].includes(k)) errors.push(`paths.${k}: unknown kind (test, generated, docs, config, units)`)
        else if (!isStringArray(v)) errors.push(`paths.${k} must be an array of regex strings`)
        else (v as string[]).forEach((r, i) => regex(`paths.${k}[${i}]`, r))
      }
  }
  if (c.exclude !== undefined) {
    if (!isStringArray(c.exclude)) errors.push('exclude must be an array of glob strings')
    else
      (c.exclude as string[]).forEach((glob, i) => {
        const problem = excludeProblem(glob)
        if (problem) errors.push(`exclude[${i}] ${JSON.stringify(glob)} ${problem}`)
      })
  }
  if (c.neverTrivial !== undefined) {
    if (!isStringArray(c.neverTrivial)) errors.push('neverTrivial must be an array of regex strings')
    else c.neverTrivial.forEach((r: string, i: number) => regex(`neverTrivial[${i}]`, r))
  }
  if (c.trivialCheckbox !== undefined && c.trivialCheckbox !== '') regex('trivialCheckbox', c.trivialCheckbox)
  if (c.signals !== undefined) {
    if (!Array.isArray(c.signals)) errors.push('signals must be an array')
    else
      c.signals.forEach((s: any, i: number) => {
        if (typeof s?.title !== 'string') errors.push(`signals[${i}].title must be a string`)
        regex(`signals[${i}].files`, s?.files)
        for (const k of ['added', 'unlessFiles', 'unlessLines'] as const) if (s?.[k] !== undefined) regex(`signals[${i}].${k}`, s[k])
        if (s?.note !== undefined && typeof s.note !== 'string') errors.push(`signals[${i}].note must be a string`)
      })
  }
  if (c.mobileRoot !== undefined && typeof c.mobileRoot !== 'string') errors.push('mobileRoot must be a string')
  for (const kind of ['revert', 'mutation'] as const) {
    const section = c[kind]
    if (section === undefined) continue
    if (typeof section !== 'object' || section === null || Array.isArray(section)) {
      errors.push(`${kind} must be an object`)
      continue
    }
    for (const key of Object.keys(section)) {
      if (kind === 'revert' && key === 'vitestConfigs') errors.push('revert.vitestConfigs was replaced by revert.runners: write each entry as { "match", "runner": "vitest", "config" }')
      else if (key !== 'runners') errors.push(`${kind}.${key}: unknown field`)
    }
    if (section.runners === undefined) continue
    if (!Array.isArray(section.runners)) errors.push(`${kind}.runners must be an array`)
    else section.runners.forEach((entry: unknown, i: number) => errors.push(...runnerEntryErrors(entry, `${kind}.runners[${i}]`, regex)))
  }
  return errors
}

/** One runner override: a built-in runner (and its config), or a JUnit command. */
// `regex` reports a bad `match` itself, into validateShape's list.
function runnerEntryErrors(v: any, where: string, regex: (where: string, value: unknown) => unknown): string[] {
  const errors: string[] = []
  if (typeof v !== 'object' || v === null) return [`${where} must be an object`]
  regex(`${where}.match`, v.match)
  for (const k of Object.keys(v)) if (!['match', 'runner', 'config', 'command', 'format'].includes(k)) errors.push(`${where}.${k}: unknown field`)
  if ((v.runner === undefined) === (v.command === undefined)) errors.push(`${where} needs either runner (${RUNNER_NAMES.join(', ')}) or command`)
  if (v.runner !== undefined && !isRunnerName(v.runner)) errors.push(`${where}.runner must be one of ${RUNNER_NAMES.join(', ')}`)
  if (v.config !== undefined) {
    if (typeof v.config !== 'string') errors.push(`${where}.config must be a string`)
    else if (!['vitest', 'jest', 'mocha'].includes(v.runner)) errors.push(`${where}.config only goes with runner vitest, jest or mocha`)
  }
  if (v.command !== undefined) {
    if (typeof v.command !== 'string') errors.push(`${where}.command must be a string`)
    else for (const p of ['{files}', '{report}']) if (!v.command.includes(p)) errors.push(`${where}.command must contain ${p}`)
  }
  if (v.format !== undefined) {
    if (v.format !== 'junit') errors.push(`${where}.format must be "junit"`)
    else if (v.command === undefined) errors.push(`${where}.format only goes with command`)
  }
  return errors
}

const LOOKS_LIKE_TEST = /(^|\/)(fixtures?|mocks?|__mocks__|testdata|testing|test-utils|test-helpers)(\/|$)|(^|[/._-])(test|spec)s?([._-]|\.\w+$)/i
const LOOKS_GENERATED_BY_DEFAULT = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|go\.sum|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock)$|\.snap$|__snapshots__\/|\.(gen|generated)\.[cm]?[jt]sx?$/

/** Classify the repository's files and look for likely mistakes. Pure: files and config in, report out. */
export function inspect(files: string[], cfg: ReviewConfig, raw: Record<string, any> | null): Omit<ConfigReport, 'configFile' | 'errors'> {
  const kinds = Object.fromEntries((['source', 'test', 'generated', 'docs', 'config'] as PathKind[]).map((k) => [k, { count: 0, samples: [] as string[] }])) as ConfigReport['kinds']
  const warnings: string[] = []
  const testLikeSource: string[] = []
  const handWrittenGenerated: string[] = []
  for (const f of files) {
    const kind = classifyPath(f, cfg)
    kinds[kind].count++
    if (kinds[kind].samples.length < 5) kinds[kind].samples.push(f)
    if (kind === 'source' && LOOKS_LIKE_TEST.test(f)) testLikeSource.push(f)
    if (kind === 'generated' && !LOOKS_GENERATED_BY_DEFAULT.test(f)) handWrittenGenerated.push(f)
  }
  const list = (xs: string[]) => xs.slice(0, 8).join(', ') + (xs.length > 8 ? `, +${xs.length - 8} more` : '')
  if (testLikeSource.length)
    warnings.push(`${testLikeSource.length} file(s) look like tests or test helpers but are classed as source, so the planner reads them and the revert check reverts them: ${list(testLikeSource)}. If they are, add a pattern to paths.test.`)
  if (handWrittenGenerated.length)
    warnings.push(`${handWrittenGenerated.length} file(s) are classed as generated by the config, so no stage sees their diff: ${list(handWrittenGenerated)}. Make sure nobody writes them by hand.`)

  if (raw) {
    for (const k of ['test', 'generated', 'docs', 'config'] as const)
      for (const r of raw.paths?.[k] ?? []) if (!files.some((f) => new RegExp(r).test(f))) warnings.push(`paths.${k} pattern ${JSON.stringify(r)} matches no file in the repository`)
    for (const glob of raw.exclude ?? []) if (!files.some((f) => matchesPath(f, glob))) warnings.push(`exclude pattern ${JSON.stringify(glob)} matches no file in the repository`)
    for (const r of raw.neverTrivial ?? []) if (!files.some((f) => new RegExp(r).test(f))) warnings.push(`neverTrivial pattern ${JSON.stringify(r)} matches no file`)
    for (const s of raw.signals ?? []) if (!files.some((f) => new RegExp(s.files).test(f))) warnings.push(`signal "${s.title}": files ${JSON.stringify(s.files)} matches no file`)
    for (const s of raw.signals ?? [])
      if (s.unlessFiles && !files.some((f) => new RegExp(s.unlessFiles).test(f))) warnings.push(`signal "${s.title}": unlessFiles ${JSON.stringify(s.unlessFiles)} matches no file, so its note always shows`)
    if (raw.mobileRoot && !files.some((f) => f.startsWith(raw.mobileRoot))) warnings.push(`mobileRoot "${raw.mobileRoot}" has no files`)
    for (const kind of ['revert', 'mutation'] as const) {
      for (const v of raw[kind]?.runners ?? []) {
        if (v.config && !files.includes(v.config)) warnings.push(`${kind}.runners: ${v.config} does not exist`)
        if (!files.some((f) => new RegExp(v.match).test(f))) warnings.push(`${kind}.runners pattern ${JSON.stringify(v.match)} matches no file`)
      }
    }
  }
  return { kinds, warnings }
}

/** The command, run by cli.ts with its arguments already parsed. */
export function main({ positionals, values }: Args): void {
  const asJson = values.json === true
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: noInput() }).trim()
  // review-init drafts into .review/init/ before any review has run here.
  ensureReviewDirExcluded(root)
  const file = typeof values.config === 'string' ? values.config : join(root, CONFIG_PATH)
  const report: ConfigReport = { configFile: existsSync(file) ? file : null, errors: [], warnings: [], kinds: {} as ConfigReport['kinds'] }

  let raw: Record<string, any> | null = null
  if (report.configFile) {
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
      report.errors = validateShape(raw)
    } catch (e) {
      report.errors = [`not valid JSON: ${(e as Error).message}`]
    }
  }
  const notes = typeof values.notes === 'string' ? values.notes : join(root, PROJECT_NOTES_PATH)
  const org = join(root, ORG_RULES_PATH)
  const projectNotes = existsSync(notes) ? readFileSync(notes, 'utf8') : ''
  const orgRules = existsSync(org) ? readFileSync(org, 'utf8') : ''
  const sharedRules = sharedPathRules(projectNotes)

  if (!report.errors.length) {
    const files = workspaceFiles(root)
    const cfg = raw ? mergeConfig(raw) : DEFAULT_CONFIG
    Object.assign(report, inspect(files, cfg, raw))
    const workspaces = discoverWorkspaces(root, files, cfg.paths.units)
    report.units = [...new Set(files.map((path) => workspaceUnit(path, workspaces)))].sort()
    for (const pattern of workspaces.unmatchedPatterns)
      report.warnings.push(`paths.units pattern ${JSON.stringify(pattern)} matches no file in the repository`)
    const eligible = files.filter((path) => {
      const kind = classifyPath(path, cfg)
      return (kind === 'source' || kind === 'config') && !cfg.exclude.some((pattern) => matchesPath(path, pattern))
    })
    const shared = sharedPaths(eligible, workspaces, sharedRules)
    report.sharedPaths = { count: shared.length, samples: shared.slice(0, 8) }
    report.sharedPackages = [...sharedWorkspacePackages(workspaces)].map(([root, dependents]) => ({ root, dependents }))
    const titles = (raw?.signals as ReviewConfig['signals'] | undefined)?.map(({ title }) => title) ?? []
    report.errors.push(...reviewRules(projectNotes, orgRules, [], [], titles).errors.map((error) =>
      `${error.startsWith('org:') ? org : notes}: ${error}`))
  }
  report.errors.push(...[...riskPathRules(projectNotes).errors, ...sharedRules.errors].map((error) => `${notes} ${error}`))
  // A report names the entry a finding overrides by its heading (#71).
  const nonFindings = join(root, ORG_NON_FINDINGS_PATH)
  if (existsSync(nonFindings)) report.errors.push(...nonFindingEntries(readFileSync(nonFindings, 'utf8')).errors.map((error) => `${nonFindings}: ${error}`))

  if (asJson) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(report.configFile ? `config: ${report.configFile}` : `no ${CONFIG_PATH}: showing what the defaults make of this repository`)
    for (const e of report.errors) console.log(`error: ${e}`)
    if (report.kinds.source) {
      for (const [k, v] of Object.entries(report.kinds)) console.log(`${k.padEnd(9)} ${String(v.count).padStart(6)}  ${v.samples.join(', ')}`)
      if (report.units?.length) console.log(`workspace units: ${report.units.join(', ')}`)
      if (report.sharedPaths?.count) console.log(`shared paths (${report.sharedPaths.count}): ${report.sharedPaths.samples.map(({ path }) => path).join(', ')}`)
      for (const { root, dependents } of report.sharedPackages ?? [])
        console.log(`shared package: ${root} (depended on by ${dependents.join(', ')})`)
      for (const w of report.warnings) console.log(`warning: ${w}`)
      if (!report.warnings.length) console.log('no warnings')
    }
  }
  process.exit(report.errors.length ? 1 : 0)
}
