/**
 * The settings screen's form (#124): which settings it edits, how each is
 * shown and changed, and the patch your edits make. Pure: it reads a
 * UserSettings and returns a SettingsPatch, which setup.ts saves through
 * `reviewkit settings set --json`'s own code (applySettingsPatch), so the
 * screen accepts only what the CLI accepts.
 */
import { labelOf } from './model'
import { LEVELS, levelName } from '../review/depth'
import { DEFAULT_PLAN_REVIEWS, DEFAULT_UNFINISHED_DAYS, HEADLESS_BUDGET_POLICIES, type Host, type ModelRole, type SettingsPatch, type UserSettings } from '../review/settings'

export const SECTIONS = ['Stages', 'Budget', 'Models', 'General'] as const
export type Section = (typeof SECTIONS)[number]

export type Value = boolean | number | string | null

export interface Field {
  /** Where it lives in the settings, as a patch path: `stages.nearby`, `budget.tokens.lite`. */
  path: string
  section: Section
  label: string
  kind: 'bool' | 'number' | 'enum' | 'text'
  options?: readonly string[]
  /** For a number: empty means no limit (`null`). */
  nullable?: boolean
  help: string
}

const STAGE_HELP: Record<keyof UserSettings['stages'], string> = {
  nearby: 'Reads the code around the change for problems the diff itself does not show.',
  verifyFindings: 'Checks each finding again before it reaches the report, and drops the ones that do not hold.',
  revertCheck: 'Reverts each change the tests should catch and runs them, to see whether they do.',
  mutation: 'Ultra only: mutates the changed lines and runs the tests. Needs the revert check.',
  secondExplain: 'A second, independent explanation of the change, at the levels that offer it.',
  higherLimits: 'Raises the reading limits (files, leads, probes) at the levels that offer it.',
  fullCallChains: 'Follows call chains to their end instead of a few steps.',
  mediumRiskVariants: 'Also looks for variants of medium-risk findings, not only high-risk ones.',
  strongVerifier: 'Verifies findings with the stronger model.',
  securityLens: 'A pass that looks only for security problems.',
  dataLens: 'A pass for data handling: migrations of rows, privacy, consistency.',
  migrationsLens: 'A pass for schema and data migrations.',
  execute: 'Runs the app to try the riskiest cases. Only where the project notes say how to run it.',
  handoff: 'Leaves a checklist of what only a person can check.',
}

const ROLE_HELP: Record<ModelRole, string> = {
  explain: 'Explains the change.',
  explainDeep: 'Explains the change at Deep and Ultra.',
  nearby: 'Reads the code around the change.',
  verify: 'Verifies findings.',
  verifyUltra: 'Verifies findings at Ultra.',
}

/** Every field the screen edits, in order. */
export function fields(): Field[] {
  const stages = (Object.keys(STAGE_HELP) as (keyof UserSettings['stages'])[]).map((key): Field => ({
    path: `stages.${key}`, section: 'Stages', label: labelOf(key), kind: 'bool', help: STAGE_HELP[key],
  }))
  const tokens = LEVELS.map((level): Field => ({
    path: `budget.tokens.${level}`, section: 'Budget', label: `Tokens · ${levelName(level)}`, kind: 'number', nullable: true,
    help: `The soft input-token budget for a ${levelName(level)} review, checked between stages. Empty: no budget.`,
  }))
  const models = (['claude', 'codex'] as Host[]).flatMap((host) => (Object.keys(ROLE_HELP) as ModelRole[]).map((role): Field => ({
    path: `models.${host}.${role}`, section: 'Models', label: `${labelOf(host)} · ${labelOf(role).toLowerCase()}`, kind: 'text', help: `${ROLE_HELP[role]} The model name ${host === 'claude' ? 'Claude Code' : 'Codex'} takes.`,
  })))
  return [
    ...stages,
    ...tokens,
    { path: 'budget.headless', section: 'Budget', label: 'Headless when spent', kind: 'enum', options: HEADLESS_BUDGET_POLICIES, help: 'What a headless review does once its budget is spent: skip the optional stages, or go on. An interactive review asks you.' },
    ...models,
    { path: 'subagents', section: 'General', label: 'Subagents', kind: 'bool', help: 'Lets explain, nearby and verification run in subagents on their own models.' },
    { path: 'liteFastApproval', section: 'General', label: 'Lite fast approval', kind: 'bool', help: 'Shows the opt-in verdict on a PR routed to Lite automatically.' },
    { path: 'planReviews', section: 'General', label: 'Reviews at once on a plan', kind: 'number', nullable: true, help: `How many reviews ReviewKit may run at once on one host while it bills your plan, before the TUI asks first. Empty: ${DEFAULT_PLAN_REVIEWS}.` },
    { path: 'retention.perPr', section: 'General', label: 'Keep runs per PR', kind: 'number', nullable: true, help: 'How many finished runs of a PR are kept. Empty: all of them.' },
    { path: 'retention.days', section: 'General', label: 'Keep runs for days', kind: 'number', nullable: true, help: 'How many days a finished run is kept. Empty: no limit.' },
    { path: 'retention.unfinishedDays', section: 'General', label: 'Settle idle runs after days', kind: 'number', nullable: true, help: `How many days an unfinished run may wait for you or sit idle before it is settled: finished if its report was delivered, else abandoned as stale. Empty: ${DEFAULT_UNFINISHED_DAYS}.` },
  ]
}

/** The value at `path` in `settings`; undefined where it isn't set. */
export function valueAt(settings: UserSettings, path: string): Value | undefined {
  let at: unknown = settings
  for (const key of path.split('.')) at = at && typeof at === 'object' ? (at as Record<string, unknown>)[key] : undefined
  return at as Value | undefined
}

/** How a value reads on the screen. */
export function shown(field: Field, value: Value | undefined): string {
  if (field.kind === 'bool') return value ? 'on' : 'off'
  if (value === null || value === undefined || value === '') return field.nullable ? 'none' : ''
  if (field.kind === 'number' && typeof value === 'number') return value.toLocaleString('en-US')
  return String(value)
}

/** What typing `text` into a number or text field makes, or why it can't. */
export function parse(field: Field, text: string): { value: Value } | { problem: string } {
  const trimmed = text.trim().replace(/[_,\s]/g, field.kind === 'number' ? '' : '$&')
  if (field.kind === 'number') {
    if (!trimmed) return field.nullable ? { value: null } : { problem: 'a number is needed' }
    const k = /^(\d+(?:\.\d+)?)([km])$/i.exec(trimmed)
    const n = k ? Number(k[1]) * (k[2].toLowerCase() === 'k' ? 1_000 : 1_000_000) : Number(trimmed)
    if (!Number.isInteger(n) || n < 0) return { problem: 'a whole number, such as 200000, 200k or 1.5m' }
    return { value: n }
  }
  if (!text.trim()) return { problem: 'a name is needed' }
  if (!/^[A-Za-z0-9._:/@-]+$/.test(text.trim())) return { problem: 'a model name has letters, digits and . _ : / @ - only' }
  return { value: text.trim() }
}

/** The next value of a switch or a choice: on and off, or the next option. */
export function cycle(field: Field, value: Value | undefined, step: 1 | -1 = 1): Value {
  if (field.kind === 'bool') return !value
  const options = field.options ?? []
  const at = Math.max(0, options.indexOf(String(value)))
  return options[(at + step + options.length) % options.length]
}

/** The patch that makes `edits` (path → value), as `reviewkit settings set --json` takes it. */
export function patchOf(edits: ReadonlyMap<string, Value>): SettingsPatch {
  const patch: Record<string, unknown> = {}
  for (const [path, value] of edits) {
    const keys = path.split('.')
    let at = patch
    for (const key of keys.slice(0, -1)) at = (at[key] ??= {}) as Record<string, unknown>
    at[keys[keys.length - 1]] = value
  }
  return patch as SettingsPatch
}
