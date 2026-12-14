import type { Run } from './run-records'
import type { Stage } from './runs'

/**
 * The first line of a headless prompt: what `reviewkit usage` and
 * `trace-check` match a session to its run by. `created` is the run's
 * creation time, which a resume keeps: another state database's run with the
 * same id in the same workspace has its own (#91, problem 4).
 */
export function headlessPromptLine(run: Pick<Run, 'id' | 'pr' | 'target' | 'createdAt'>, stage?: Stage): string {
  const subject = run.pr > 0 ? `PR #${run.pr}` : run.target
  return `Run ReviewKit headless Phase A ${stage ? `stage ${stage} ` : ''}for existing run ${run.id} of ${subject}${run.createdAt ? ` (created ${run.createdAt})` : ''}.`
}
