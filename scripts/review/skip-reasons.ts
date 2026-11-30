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
/** Ultra's second explainer when the configured models can't give an independent one. */
export const SECOND_EXPLAIN_MODELS = 'the configured explain and explainDeep models must be known and distinct'
/** Ultra's second explainer in headless Codex. */
export const HEADLESS_CODEX_SECOND_EXPLAIN = 'headless Codex cannot dispatch a distinct explainer model'
/** What headless Phase A leaves to the reviewer's finish. */
export const HEADLESS_NO_PR_CODE = 'headless review does not run PR code'
export const HEADLESS_PHASE_A = 'headless Phase A'
/** Execute and hand-off in a run ReviewKit drives: a launched session runs no PR code yet (#161, #158). */
export const DRIVEN_NO_PR_CODE = 'a review ReviewKit runs does not run PR code yet'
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
  if (reason === SETTINGS_OFF || reason === TURNED_OFF || reason === NO_RUNNING_THE_APP || reason === SECOND_EXPLAIN_MODELS || reason.startsWith('subagents are off')) return 'settings'
  if (reason === HEADLESS_NO_PR_CODE || reason === HEADLESS_PHASE_A || reason === HEADLESS_CODEX_SECOND_EXPLAIN || reason === DRIVEN_NO_PR_CODE) return 'headless'
  if (reason === TRIVIAL) return 'trivial'
  return 'other'
}
