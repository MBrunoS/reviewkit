/**
 * Testing runs (#59): plan → execute → report → hand-off → finish, with no
 * explain, audit, nearby or code findings. For people who test a change
 * rather than review its code.
 *
 * The user-facing name lives only here (`TESTING_NAME`, `TESTING_FLAG`), so a
 * rename is a change to these constants, the review skill's request table and
 * the docs. Code, skills and JSON say "testing" (`purpose: 'testing'`).
 */
import type { Stage } from './runs'

/** What people call a testing run. */
export const TESTING_NAME = 'QA'
/** The `run start` flag that starts one, without dashes. */
export const TESTING_FLAG = 'qa'
/** The value a testing run records as `RunConfig.purpose` and review.json's `purpose`. */
export const TESTING_PURPOSE = 'testing'

/** The stages a testing run skips from the start. Second-explain and lenses are Ultra's, which a testing run refuses. */
export const TESTING_SKIPS: readonly Stage[] = ['explain', 'audit', 'nearby']
export const TESTING_SKIP_REASON = `${TESTING_NAME} run: no code review`

/** Every view of a testing review says this, so no one reads its missing findings as a clean review. */
export const NOT_A_CODE_REVIEW = 'Not a code review: the code and its tests were not reviewed, and no code findings were looked for.'

export const isTestingRun = (run: { config?: { purpose?: string } | null }): boolean => run.config?.purpose === TESTING_PURPOSE

/**
 * The one SQL predicate that keeps testing runs out of code-review history:
 * incremental bases, reviewed heads, finding lifecycle, Lite escalation,
 * estimate training and stage yield. `alias` is the runs table's alias.
 */
export const notTestingSql = (alias = ''): string =>
  `COALESCE(json_extract(${alias ? `${alias}.` : ''}config_json, '$.purpose'), '') <> '${TESTING_PURPOSE}'`

/** The same rule for runs already read: code-review history only. */
export const codeReviewRuns = <T extends { config?: { purpose?: string } | null }>(runs: T[]): T[] => runs.filter((run) => !isTestingRun(run))

/** The skips a testing run starts with. Execute and hand-off run even when settings turn them off: the flag asks for them. */
export function testingSkips(settings: Record<'execute' | 'handoff', { run: boolean; reason?: string }>): { skip: Partial<Record<Stage, string>>; overridden: ('execute' | 'handoff')[] } {
  const skip: Partial<Record<Stage, string>> = {}
  for (const stage of TESTING_SKIPS) skip[stage] = TESTING_SKIP_REASON
  return { skip, overridden: (['execute', 'handoff'] as const).filter((stage) => !settings[stage].run) }
}

/** Why `run start --qa` can't go ahead with these options, or undefined. */
export function testingOptionProblem(values: { level?: string; sinceLast?: boolean; uncommitted?: boolean; intent?: string }): string | undefined {
  const flag = `--${TESTING_FLAG}`
  if (values.level === 'lite' || values.level === 'ultra') return `reviewkit run start: ${flag} runs at Standard, or Deep with --deep; --${values.level} doesn't apply`
  if (values.sinceLast) return `reviewkit run start: ${flag} always tests the whole change; drop --since-last`
  if (values.uncommitted && values.intent === undefined) return `reviewkit run start: ${flag} on uncommitted work needs --intent "<one line>": ${TESTING_NAME} tests against a stated intent`
  return undefined
}

export const NEEDS_RUNNING_THE_APP = `reviewkit run start: --${TESTING_FLAG} needs a "## Running the app" section in .reviewkit/project.md: ${TESTING_NAME} tries the change in a running copy of the app, and that section says how to start one. Add it (docs/running-the-app.md shows what goes in it), or review the code instead without --${TESTING_FLAG}.`
