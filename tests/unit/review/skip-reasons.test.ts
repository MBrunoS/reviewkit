import { describe, expect, it } from 'vitest'
import { skipReason } from '../../../scripts/review/budget'
import { effectiveStages, DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { startSkips } from '../../../scripts/review/start-routing'
import { resolveProfile } from '../../../scripts/review/profiles'
import { DRIVEN_NO_PR_CODE, EXECUTE_NOT_NEEDED, HEADLESS_NO_PR_CODE, NEARBY_NO_LEADS, PR_CODE_NOT_ACKNOWLEDGED, PR_CODE_NOT_IN_CI, skipKind } from '../../../scripts/review/skip-reasons'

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
    expect(skipKind(HEADLESS_NO_PR_CODE)).toBe('headless')
    // Old driven runs keep reading as they did; a driven run's PR code skipped in CI or before it was allowed is the person's setting (#185).
    expect(skipKind(DRIVEN_NO_PR_CODE)).toBe('headless')
    expect([skipKind(PR_CODE_NOT_IN_CI), skipKind(PR_CODE_NOT_ACKNOWLEDGED)]).toEqual(['settings', 'settings'])
    expect(skipKind('off')).toBe('other')
    expect(skipKind(null)).toBe('other')
  })

  it('reads the reasons run start records from settings, the project and headless mode', () => {
    const off = effectiveStages({ ...DEFAULT_SETTINGS, stages: { ...DEFAULT_SETTINGS.stages, nearby: false, handoff: false } }, false)
    const skips = startSkips({ plan: resolveProfile('review', 'deep'), effective: off, headless: false })
    expect(skipKind(skips.nearby)).toBe('settings')
    expect(skipKind(skips.handoff)).toBe('settings')
    // The project has no "Running the app" section.
    expect(skipKind(skips.execute)).toBe('settings')
    const headless = startSkips({ plan: resolveProfile('review', 'deep'), effective: effectiveStages(DEFAULT_SETTINGS, true), headless: true })
    expect([skipKind(headless.execute), skipKind(headless.handoff)]).toEqual(['headless', 'headless'])
  })
})
