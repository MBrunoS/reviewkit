/**
 * Why a stage was skipped, as recorded on its row, and the kind of reason
 * each is (#149): stage yield counts skips by kind, since reasons are free
 * text and the budget's carries token counts. A leaf module: the places that
 * record these reasons and stage-yield.ts both import it.
 */

/** Standard's execute when the audit left nothing for it (`executeOnDemand`). */
export const EXECUTE_NOT_NEEDED = 'Standard: the audit left no untested high-risk case'
/** Nearby when the plan, explanation and probes name no lead for it (`nearbyNotNeeded`). */
export const NEARBY_NO_LEADS = 'no nearby leads'
/** A stage the reviewer's settings turn off. */
export const SETTINGS_OFF = 'turned off in your reviewkit settings'
/** Execute and hand-off in a project that doesn't say how to run its app. */
export const NO_RUNNING_THE_APP = 'no "Running the app" section in .reviewkit/project.md'
/** A stage the plan turns off without a reason of its own (runs.ts `plannedSkips`). */
export const TURNED_OFF = 'turned off'
/** What headless Phase A leaves to the reviewer's finish. */
export const HEADLESS_NO_PR_CODE = 'headless review does not run PR code'
export const HEADLESS_PHASE_A = 'headless Phase A'
/**
 * Execute in a run ReviewKit drives, before #185: a launched session ran no PR code. Old driven runs
 * recorded it on execute and the hand-off, and the revert check turned off for it. Never recorded again;
 * it stays so old rows read as they did.
 */
export const DRIVEN_NO_PR_CODE = 'a review ReviewKit runs does not run PR code yet'
/** A driven Deep run's execute: its single session can't be split into the three sessions execute needs, so execute runs at Standard in v1 (#185). */
export const EXECUTE_NOT_AT_DEEP = 'execute runs at Standard in v1, not at Deep'
/** A driven run's PR code (the revert check) in CI: the launcher never runs it there (#185). */
export const PR_CODE_NOT_IN_CI = 'a review ReviewKit runs does not run PR code in CI'
/**
 * A driven run's PR code (the revert check) in a repository nobody has allowed it in yet (#185):
 * the TUI, `run start` and `run drive` in a terminal ask once per repository.
 */
export const PR_CODE_NOT_ACKNOWLEDGED = "not allowed in this repository yet: answer y when the TUI, or `reviewkit run start` or `run drive` in a terminal, asks to run the PR's tests"
/** The budget's skips (budget.ts `skipReason`) start with one of these, then the tokens used. */
export const BUDGET_SPENT = 'review budget spent'
export const BUDGET_FINISHED = 'reviewer finished at the review budget'
/** What the plan's trivial claim skips with (stage-spec.ts). */
export const TRIVIAL = 'trivial'

export const SKIP_KINDS = ['on-demand', 'no-leads', 'budget', 'settings', 'headless', 'trivial', 'other'] as const
export type SkipKind = (typeof SKIP_KINDS)[number]

/** The kind of a recorded skip reason; `other` for any reason this module doesn't name. */
export function skipKind(reason: string | null | undefined): SkipKind {
  if (!reason) return 'other'
  if (reason === EXECUTE_NOT_NEEDED) return 'on-demand'
  if (reason === NEARBY_NO_LEADS) return 'no-leads'
  if (reason.startsWith(BUDGET_SPENT) || reason.startsWith(BUDGET_FINISHED)) return 'budget'
  if (reason === SETTINGS_OFF || reason === TURNED_OFF || reason === NO_RUNNING_THE_APP || reason === PR_CODE_NOT_IN_CI || reason === PR_CODE_NOT_ACKNOWLEDGED || reason === EXECUTE_NOT_AT_DEEP ||
    reason.startsWith('subagents are off')) return 'settings'
  if (reason === HEADLESS_NO_PR_CODE || reason === HEADLESS_PHASE_A || reason === DRIVEN_NO_PR_CODE) return 'headless'
  if (reason === TRIVIAL) return 'trivial'
  return 'other'
}
