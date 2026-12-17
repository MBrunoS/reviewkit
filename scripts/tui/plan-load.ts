/**
 * The plan path's limit (#161, point 5): how many reviews ReviewKit runs at
 * once on one host while it bills the person's plan. At the limit the TUI asks
 * before starting another; it never refuses, and an API key or a cloud
 * provider has no limit beyond the person's own budget. Only runs a launcher
 * holds count (`launchedRuns`): a review in the person's own agent session is
 * theirs, not ReviewKit's.
 */
import type { AuthKind } from '../review/auth-path'
import type { Host } from '../review/settings'
import type { PlanLoad } from './source'

export const HOST_NAME = { claude: 'Claude Code', codex: 'Codex' } as const

/** Bills that carry no plan limit: per token, or a cloud provider's account. */
const NO_PLAN: readonly AuthKind[] = ['api-key', 'cloud']

/** What to say before starting another review at the limit: in full (New review), and in one short line (R's question). */
export interface Crowded { text: string; short: string }

/**
 * What to say before starting another review on `host`, or undefined when
 * it's under the limit or doesn't bill a plan. `kind` undefined: the bill
 * isn't known (R reads none), so it may be the plan.
 */
export function planCrowded(load: PlanLoad | undefined, host: Host | undefined, kind?: AuthKind): Crowded | undefined {
  if (!load || !host || (kind && NO_PLAN.includes(kind))) return undefined
  const n = load.running.length
  if (n < load.limit) return undefined
  const shown = load.running.slice(0, 3).map((run) => `${run.id} in ${run.where}`).join(', ') + (n > 3 ? `, and ${n - 3} more` : '')
  const plan = kind === 'plan' ? 'your plan' : 'a plan'
  const running = `${n} review${n === 1 ? '' : 's'} already run${n === 1 ? 's' : ''} on ${HOST_NAME[host]}`
  return {
    text: `${running} (${shown}), and your limit on ${plan} is ${load.limit} (planReviews): another one draws on the same usage limits`,
    short: `${running}, your limit on a plan is ${load.limit}`,
  }
}
