/**
 * How the history screen and run progress (#124) name a run's level: the level,
 * then what its run profile shows after it (`standard QA`), as `reviewkit status`
 * lists it. The label is the profile's (RunSummary.label, from profileOf), so
 * nothing here reads the run's purpose.
 */
import type { RunSummary } from './source'

export const runLevelText = (run: Pick<RunSummary, 'level' | 'label'>): string => [run.level, run.label].filter(Boolean).join(' ')
