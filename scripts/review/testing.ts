/**
 * Testing runs (#59): plan → execute → report → hand-off → finish, with no
 * explain, audit, nearby or code findings. For people who test a change
 * rather than review its code.
 *
 * The user-facing name lives only here (`TESTING_NAME`, `TESTING_FLAG`), so a
 * rename is a change to these constants, the review skill's request table and
 * the docs. Code, skills and JSON say "testing" (`purpose: 'testing'`).
 *
 * What a testing run is, which stages it has and that it is no code-review
 * history, is its run profile (profiles.ts). This module holds only its names
 * and texts, and what `run start --qa` accepts.
 */
import { levelName, type StoredLevel } from './depth'

/** What people call a testing run. */
export const TESTING_NAME = 'QA'
/** The `run start` flag that starts one, without dashes. */
export const TESTING_FLAG = 'qa'
/** The value a testing run records as `RunConfig.purpose` and review.json's `purpose`. */
export const TESTING_PURPOSE = 'testing' as const

/** Why a testing run has no explain, audit or nearby: the reason its report's `Skipped:` line gives. */
export const TESTING_SKIP_REASON = `${TESTING_NAME} run: no code review`

/** Every view of a testing review says this, so no one reads its missing findings as a clean review. */
export const NOT_A_CODE_REVIEW = 'Not a code review: the code and its tests were not reviewed, and no code findings were looked for.'

/**
 * Why `run start --qa` can't go ahead with these options, or undefined. `startsAt` is the levels a
 * testing run's profile starts at (`startLevels`), the first without a level flag.
 */
export function testingOptionProblem(values: { level?: string; startsAt: readonly StoredLevel[]; sinceLast?: boolean; uncommitted?: boolean; intent?: string }): string | undefined {
  const flag = `--${TESTING_FLAG}`
  const [first, ...others] = values.startsAt
  if (values.level !== undefined && !(values.startsAt as readonly string[]).includes(values.level)) {
    return `reviewkit run start: ${flag} runs at ${[levelName(first), ...others.map((level) => `${levelName(level)} with --${level}`)].join(', or ')}; --${values.level} doesn't apply`
  }
  if (values.sinceLast) return `reviewkit run start: ${flag} always tests the whole change; drop --since-last`
  if (values.uncommitted && values.intent === undefined) return `reviewkit run start: ${flag} on uncommitted work needs --intent "<one line>": ${TESTING_NAME} tests against a stated intent`
  return undefined
}

export const NEEDS_RUNNING_THE_APP = `reviewkit run start: --${TESTING_FLAG} needs a "## Running the app" section in .reviewkit/project.md: ${TESTING_NAME} tries the change in a running copy of the app, and that section says how to start one. Add it (docs/running-the-app.md shows what goes in it), or review the code instead without --${TESTING_FLAG}.`
