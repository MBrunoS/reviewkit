/**
 * How the history screen and run progress (#124) name a run's level: the level,
 * then what its run profile shows after it (`standard QA`), as `reviewkit status`
 * lists it. The label is the profile's (RunSummary.label, from profileOf), so
 * nothing here reads the run's purpose.
 */
import type { RunSummary } from './source'

export const runLevelText = (run: Pick<RunSummary, 'level' | 'label'>): string => [run.level, run.label].filter(Boolean).join(' ')

/**
 * A run id or target as a table shows it: a range's long hashes cut to seven
 * characters, `range-e56fc9131a99-4d1e39b9080a-1` → `e56fc91..4d1e39b-1`, the
 * way the report's header names it. Anything else as it is.
 */
export const shortRun = (text: string): string => text.replace(/^(?:range|stack)-([0-9a-f]{7})[0-9a-f]*-([0-9a-f]{7})[0-9a-f]*/, '$1..$2')
