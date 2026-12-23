import { describe, expect, it } from 'vitest'
import { skipReason } from '../../../scripts/review/budget'
import { effectiveStages, DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { startSkips } from '../../../scripts/review/start-routing'
import { resolveProfile } from '../../../scripts/review/profiles'
import { EXECUTE_NOT_NEEDED, NEARBY_NO_LEADS, PR_CODE_NOT_ACKNOWLEDGED, PR_CODE_NOT_IN_CI, skipKind } from '../../../scripts/review/skip-reasons'

describe('skipKind', () => {
  it('names the kind of each reason the CLI records', () => {
    expect(skipKind(EXECUTE_NOT_NEEDED)).toBe('on-demand')
    expect(skipKind(NEARBY_NO_LEADS)).toBe('no-leads')
    // The budget's reasons carry token counts, and still read as one kind.
    expect(skipKind(skipReason({ used: 2000, tokens: 1000 }, false))).toBe('budget')
    expect(skipKind(skipReason({ used: 3000, tokens: 3000 }, true))).toBe('budget')
    expect(skipKind(skipReason({ used: null, tokens: null }, false))).toBe('budget')
    expect(skipKind('trivial')).toBe('trivial')
    expect(skipKind('subagents are off in settings')).toBe('settings')
    expect(skipKind('turned off')).toBe('settings')
    // A driven run's PR code skipped in CI or before it was allowed is the person's setting (#185).
    expect([skipKind(PR_CODE_NOT_IN_CI), skipKind(PR_CODE_NOT_ACKNOWLEDGED)]).toEqual(['settings', 'settings'])
    expect(skipKind('off')).toBe('other')
    expect(skipKind(null)).toBe('other')
  })

  it('reads the reasons run start records from settings, and the project', () => {
    const off = effectiveStages({ ...DEFAULT_SETTINGS, stages: { ...DEFAULT_SETTINGS.stages, nearby: false, handoff: false } }, false)
    const skips = startSkips({ plan: resolveProfile('review', 'deep'), effective: off })
    expect(skipKind(skips.nearby)).toBe('settings')
    expect(skipKind(skips.handoff)).toBe('settings')
    // The project has no "Running the app" section.
    expect(skipKind(skips.execute)).toBe('settings')
  })
})
