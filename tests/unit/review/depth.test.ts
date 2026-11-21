import { describe, expect, it } from 'vitest'
import { BIG_DIFF_BYTES, chooseDepth, levelOverride, compareToUsual, estimateInput, explanationLayout, HEADLESS_CODEX_INLINE, inlineExplanationBefore86, riskPathRules, riskPatterns, sizeNote } from '../../../scripts/review/depth'

describe('review depth', () => {
  it('routes a one-hunk authentication change to Deep, and supports an override', () => {
    const paths = ['src/auth/session.ts']
    expect(chooseDepth(1, paths, []).level).toBe('deep')
    expect(chooseDepth(1, paths, []).risk).toBe(true)
    expect(chooseDepth(1, paths, [], 'lite')).toMatchObject({ level: 'lite', reason: expect.stringContaining('auth'), risk: false })
  })

  it('routes up to 3 locations to Lite and never routes to Ultra', () => {
    expect(chooseDepth(3, ['src/view.ts'], [])).toMatchObject({ level: 'lite', risk: false })
    expect(chooseDepth(4, ['src/view.ts'], []).level).toBe('standard')
    expect(chooseDepth(15, ['src/view.ts'], []).level).toBe('standard')
    expect(chooseDepth(16, ['src/view.ts'], [])).toMatchObject({ level: 'deep', risk: false })
    for (const level of ['lite', 'standard', 'deep', 'ultra'] as const) {
      expect(chooseDepth(2, ['src/auth/a.ts'], [], level)).toMatchObject({ level, reason: expect.stringMatching(new RegExp(`^--${level} override \\(automatic: deep, risk path`)) })
    }
  })

  it('names collapsed renames in the reason, and keeps the old reason without one (#76)', () => {
    const group = (from: string, to: string, hunks: number, boundary = false) => ({
      substitutions: [{ from, to, count: hunks }], hunks, files: ['src/a.ts'],
      ...(boundary ? { boundary: { name: from, reason: 'is on an exported or public line' } } : {}),
    })
    const two = { substitutions: [{ from: 'fooBar', to: 'fooBaz', count: 9 }, { from: 'FooBar', to: 'FooBaz', count: 3 }, { from: 'FOO_BAR', to: 'FOO_BAZ', count: 1 }], hunks: 9, files: ['src/a.ts'] }
    expect(chooseDepth(2, [], [], undefined, [two]).reason).toBe('mechanical rename `fooBar → fooBaz`, `FooBar → FooBaz` and 1 more in 9 places; 1 other location')
    expect(chooseDepth(6, [], [], undefined, [group('a1', 'b1', 4), group('c1', 'd1', 3), group('e1', 'f1', 2), group('g1', 'h1', 2)]).reason)
      .toBe('mechanical renames `a1 → b1` in 4 places, `c1 → d1` in 3 places and 2 more; 2 other locations')
    // A rename that crosses a boundary didn't collapse: routing says what it always said.
    expect(chooseDepth(18, [], [], undefined, [group('fooBar', 'fooBaz', 18, true)])).toEqual({ level: 'deep', reason: '18 separate diff locations', risk: false })
    expect(chooseDepth(2, ['src/auth/a.ts'], [], undefined, [group('fooBar', 'fooBaz', 9)]).reason).toBe('risk path src/auth/a.ts')
  })

  it('takes one level flag, and maps the deprecated --quick to Lite with a warning', () => {
    const warnings: string[] = []
    const warn = (message: string) => warnings.push(message)
    expect(levelOverride({}, warn)).toEqual({})
    expect(levelOverride({ ultra: true }, warn)).toEqual({ level: 'ultra' })
    expect(levelOverride({ quick: true }, warn)).toEqual({ level: 'lite' })
    expect(warnings).toEqual([expect.stringContaining('--quick is deprecated')])
    expect(levelOverride({ lite: true, deep: true }, warn).error).toMatch(/choose one of --lite, --standard, --deep, --ultra/)
    expect(levelOverride({ quick: true, lite: true }, warn).error).toBeDefined()
  })

  it('has one layout per level: Lite one pass, Standard inline, Deep and Ultra in subagents at any size', () => {
    const on = { subagents: true, host: 'claude' as const }
    expect(explanationLayout('lite', on)).toEqual({ inline: true, reason: 'Lite is one pass' })
    expect(explanationLayout('standard', on)).toEqual({ inline: true, reason: expect.stringContaining('before plan') })
    for (const level of ['deep', 'ultra'] as const) {
      expect(explanationLayout(level, on)).toEqual({ inline: false })
      expect(explanationLayout(level, { ...on, headless: true })).toEqual({ inline: false })
      expect(explanationLayout(level, { ...on, subagents: false })).toEqual({ inline: true, reason: 'subagents are off in settings' })
      // Headless codex exec has no way to spawn agents.
      expect(explanationLayout(level, { subagents: true, host: 'codex', headless: true })).toEqual({ inline: true, reason: HEADLESS_CODEX_INLINE })
      expect(explanationLayout(level, { subagents: true, host: 'codex' })).toEqual({ inline: false })
    }
  })

  it('honours project risk paths and counts separate edits', () => {
    const patterns = riskPatterns('## Risk paths\n- `^src/sends/`\n\n## Other\n- `.*`')
    expect(chooseDepth(1, ['src/sends/mail.ts'], patterns).level).toBe('deep')
    expect(chooseDepth(1, ['src/view.ts'], patterns).level).toBe('lite')
    expect(chooseDepth(5, ['src/view.ts'], patterns).level).toBe('standard')
    expect(chooseDepth(16, ['src/view.ts'], patterns).level).toBe('deep')
  })
})

describe('risk paths', () => {
  it('skips a bullet that is not a valid regex and says which line it is on', () => {
    const notes = '# Project\n\n## Risk paths\n- `^src/sends/`\n- `[`\n\n## Other\n- `(`\n'
    const { patterns, errors } = riskPathRules(notes)
    expect(patterns.map(String)).toEqual(['/^src\\/sends\\//'])
    expect(errors).toEqual([expect.stringMatching(/^line 5: Risk paths bullet `\[` is not a valid regex/)])
    expect(() => riskPatterns(notes)).not.toThrow()
  })
})

describe('review input estimate', () => {
  it('uses comparable history and falls back when no sample matches', () => {
    const samples = [
      { level: 'standard' as const, diffBytes: 1000, inputTokens: 2_000_000 },
      { level: 'quick' as const, diffBytes: 1000, inputTokens: 50_000 },
    ]
    expect(estimateInput('standard', 1000, samples)).toMatchObject({ inputTokens: 2_000_000, samples: 1, usual: 'about your usual Standard review here' })
    expect(estimateInput('deep', 1000, samples)).toMatchObject({ samples: 0, usual: null })
  })

  it('keeps Quick history out of Lite estimates', () => {
    const quick = [{ level: 'quick' as const, diffBytes: 1000, inputTokens: 400_000 }]
    expect(estimateInput('lite', 1000, quick)).toMatchObject({ samples: 0, usual: null, inputTokens: 62_000 })
    expect(estimateInput('quick', 1000, quick)).toMatchObject({ samples: 1 })
  })

  it('asks for confirmation only when a review looks unusual', () => {
    const samples = [
      { level: 'deep' as const, diffBytes: 100_000, inputTokens: 5_000_000 },
      { level: 'deep' as const, diffBytes: 120_000, inputTokens: 6_000_000 },
    ]
    // a normal Deep review, millions of tokens and all: no question
    expect(estimateInput('deep', 110_000, samples)).toMatchObject({ confirm: false, why: null })
    // three times the usual diff: about 3× the usual cost, and the size says why
    const big = estimateInput('deep', 360_000, samples)
    expect(big.confirm).toBe(true)
    expect(big.why).toMatch(/^[\d.]+× your usual Deep review here, because it's a big PR \(360 KB of diff, 3× the usual size here\)$/)
    // nothing to compare with: only a big diff asks
    expect(estimateInput('standard', 50_000, [])).toMatchObject({ confirm: false })
    expect(estimateInput('standard', BIG_DIFF_BYTES, [])).toMatchObject({ confirm: true, why: 'a big PR (200 KB of diff), with no past Standard review here to compare' })
  })

  it('describes size and comparison in plain words', () => {
    expect(sizeNote(50_000, [])).toBeNull()
    expect(sizeNote(1_500_000, [])).toBe('a big PR (1.5 MB of diff)')
    expect(sizeNote(150_000, [{ level: 'quick', diffBytes: 100_000, inputTokens: 1 }])).toBeNull()
    expect(compareToUsual(500, 'quick', [{ level: 'deep', diffBytes: 1, inputTokens: 100 }])).toBeNull()
    expect(compareToUsual(50, 'deep', [{ level: 'deep', diffBytes: 1, inputTokens: 100 }])?.text).toBe('0.5× your usual Deep review here')
  })
})

it('classifies runs from before the per-level layouts as they ran: small Deep inline, Standard in a subagent', () => {
  expect(inlineExplanationBefore86('deep', 48_303)).toBe(true)
  expect(inlineExplanationBefore86('deep', 65_537)).toBe(false)
  expect(inlineExplanationBefore86('quick', 100_000)).toBe(true)
  expect(inlineExplanationBefore86('standard', 48_303)).toBe(false)
})

it('keeps a fixed Deep review cost when forecasting from a larger PR', () => {
  const estimate = estimateInput('deep', 48_303, [{ level: 'deep', diffBytes: 307_581, inputTokens: 5_855_721 }])
  expect(estimate.inputTokens).toBe(2_370_000)
})
