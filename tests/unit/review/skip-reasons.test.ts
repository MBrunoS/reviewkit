import { describe, expect, it } from 'vitest'
import { skipReason } from '../../../scripts/review/budget'
import { effectiveStages, DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { startSkips } from '../../../scripts/review/start-routing'
import { resolveProfile } from '../../../scripts/review/profiles'
import { EXECUTE_NOT_NEEDED, NEARBY_NO_LEADS, skipKind } from '../../../scripts/review/skip-reasons'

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
    expect(skipKind('the configured explain and explainDeep models must be known and distinct')).toBe('settings')
    expect(skipKind('headless Codex cannot dispatch a distinct explainer model')).toBe('headless')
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
