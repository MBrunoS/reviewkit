import { describe, expect, it } from 'vitest'
import { BIG_DIFF_BYTES, chooseDepth, levelOverride, compareToUsual, HEADLESS_CODEX_INLINE, riskPath, riskPathRules, riskPatterns, sizeNote, type StoredLevel } from '../../../scripts/review/depth'
import { estimateInput } from '../../../scripts/review/estimate'
import { levelTraits } from '../../../scripts/review/profiles'

/** A level's explain layout (#86), which its profile holds. */
const explanationLayout = (level: StoredLevel, ctx: Parameters<ReturnType<typeof levelTraits>['layout']>[0]) => levelTraits(level).layout(ctx)
const inlineExplanationBefore86 = (level: StoredLevel, diffBytes: number) => levelTraits(level).inlineExplainBefore86(diffBytes)
import type { ChangeSignals } from '../../../scripts/review/routing-signals'

/** Signals for `regions` change regions over `files` files, two non-trivial lines a region unless `more` says otherwise. */
const at = (regions: number, files = regions, more: Partial<ChangeSignals> = {}): ChangeSignals =>
  ({ files, regions, renames: 0, lines: 2 * regions, capped: 0, ...more })

describe('review depth', () => {
  it('routes a one-hunk authentication change to Deep, and supports an override', () => {
    const paths = ['src/auth/session.ts']
    expect(chooseDepth(at(1), paths, []).level).toBe('deep')
    expect(chooseDepth(at(1), paths, []).risk).toBe(true)
    expect(chooseDepth(at(1), paths, []).reason).toBe('risk path src/auth/session.ts; 1 change region in 1 file, 2 non-trivial lines')
    expect(chooseDepth(at(1), paths, [], 'lite')).toMatchObject({ level: 'lite', reason: expect.stringContaining('auth'), risk: false })
  })

  it('routes up to 3 changes to Lite, 16 across files to Deep, and never routes to Ultra', () => {
    expect(chooseDepth(at(3, 1), ['src/view.ts'], [])).toMatchObject({ level: 'lite', risk: false, reason: '3 change regions in 1 file, 6 non-trivial lines' })
    expect(chooseDepth(at(4, 1), ['src/view.ts'], []).level).toBe('standard')
    expect(chooseDepth(at(15), ['src/view.ts'], []).level).toBe('standard')
    expect(chooseDepth(at(16, 4), ['src/view.ts'], [])).toMatchObject({ level: 'deep', risk: false, reason: '16 change regions in 4 files, 32 non-trivial lines' })
    for (const level of ['lite', 'standard', 'deep', 'ultra'] as const) {
      expect(chooseDepth(at(2), ['src/auth/a.ts'], [], level)).toMatchObject({ level, reason: expect.stringMatching(new RegExp(`^--${level} override \\(automatic: deep, risk path`)) })
    }
  })

  it('needs breadth for Deep: many regions in one file, or only comments, stay Standard (#120)', () => {
    // One file can't reach Deep on its own count, however it's counted.
    expect(chooseDepth(at(20, 1), ['src/view.ts'], []).level).toBe('standard')
    expect(chooseDepth(at(4, 1, { capped: 1 }), ['src/view.ts'], []))
      .toMatchObject({ level: 'standard', reason: '4 change regions in 1 file (at most 4 counted per file), 8 non-trivial lines' })
    // A comment sweep across files isn't breadth either.
    expect(chooseDepth(at(20, 20, { lines: 0 }), ['src/view.ts'], []).level).toBe('standard')
    // Workspace units are breadth.
    expect(chooseDepth(at(16, 1), ['src/view.ts'], [], undefined, [], ['packages/a', 'packages/b']).level).toBe('deep')
  })

  it('names collapsed renames in the reason, and counts the other changes after them (#76)', () => {
    const group = (from: string, to: string, hunks: number, boundary = false) => ({
      substitutions: [{ from, to, count: hunks }], hunks, files: ['src/a.ts'],
      ...(boundary ? { boundary: { name: from, reason: 'is on an exported or public line' } } : {}),
    })
    const two = { substitutions: [{ from: 'fooBar', to: 'fooBaz', count: 9 }, { from: 'FooBar', to: 'FooBaz', count: 3 }, { from: 'FOO_BAR', to: 'FOO_BAZ', count: 1 }], hunks: 9, files: ['src/a.ts'] }
    expect(chooseDepth(at(1, 1, { renames: 1 }), [], [], undefined, [two]).reason)
      .toBe('mechanical rename `fooBar → fooBaz`, `FooBar → FooBaz` and 1 more in 9 places; 1 other change region in 1 file, 2 non-trivial lines')
    const four = [group('a1', 'b1', 4), group('c1', 'd1', 3), group('e1', 'f1', 2), group('g1', 'h1', 2)]
    expect(chooseDepth(at(2, 2, { renames: 4 }), [], [], undefined, four)).toMatchObject({
      level: 'standard', reason: 'mechanical renames `a1 → b1` in 4 places, `c1 → d1` in 3 places and 2 more; 2 other change regions in 2 files, 4 non-trivial lines',
    })
    expect(chooseDepth(at(0, 0, { renames: 1 }), [], [], undefined, [two])).toMatchObject({ level: 'lite', reason: expect.stringMatching(/; no other changes$/) })
    // A rename that crosses a boundary didn't collapse: its hunks count as regions.
    expect(chooseDepth(at(18), [], [], undefined, [group('fooBar', 'fooBaz', 18, true)])).toEqual({ level: 'deep', reason: '18 change regions in 18 files, 36 non-trivial lines', risk: false })
    expect(chooseDepth(at(1, 1, { renames: 1 }), ['src/auth/a.ts'], [], undefined, [group('fooBar', 'fooBaz', 9)]).reason).toMatch(/^risk path src\/auth\/a\.ts; mechanical rename/)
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
    expect(chooseDepth(at(1), ['src/sends/mail.ts'], patterns).level).toBe('deep')
    expect(chooseDepth(at(1), ['src/view.ts'], patterns).level).toBe('lite')
    expect(chooseDepth(at(5), ['src/view.ts'], patterns).level).toBe('standard')
    expect(chooseDepth(at(16), ['src/view.ts'], patterns).level).toBe('deep')
  })
})

describe('built-in risk paths (#120)', () => {
  it('matches auth (OAuth, authn, authz too), permissions, tenancy, migrations, payments, and database, ORM and API contract schemas', () => {
    for (const path of [
      'src/auth/session.ts', 'app/permissions.py', 'lib/tenancy/scope.rb', 'db/migrations/0042_add_index.sql', 'src/payments/charge.ts',
      'src/oauth/callback.ts', 'lib/oauth2/token.ts', 'lib/oauth2.ts', 'src/server/oauth.ts', 'src/authn/login.ts', 'src/authz/policy.ts', 'api/authz.go',
      'prisma/schema.prisma', 'packages/db/prisma/seed.ts', 'src/models.prisma', 'drizzle/0001_init.sql', 'alembic/versions/abc.py',
      'db/schema.rb', 'db/structure.sql', 'sql/schema.sql', 'packages/db/schema.sql', 'src/db/schema.ts',
      'packages/database/src/schema/users.ts', 'server/db/user-schema.ts', 'db/schema/generated.ts',
      'schema/user.sql', 'db/schema_v2.sql', 'src/lib/schema.ts', 'src/server/schema.ts', 'src/schema/index.ts', 'models/schema.py', 'src/validation/schema.ts',
      'src/graphql/schema.graphql', 'schema.graphql', 'api/user.schema.gql', 'schema/types.graphql', 'api/schema.graphqls', 'proto/schema.proto', 'api/v1/user.proto',
      'api/openapi.schema.yaml', 'openapi.yaml', 'docs/swagger.json', 'swagger/v1.json', 'api/openapi/paths.yml',
    ]) expect(riskPath([path], []), path).toBe(path)
  })

  it('leaves client form schemas, JSON schema files, client GraphQL queries, API doc assets and schema inside a longer name alone', () => {
    for (const path of [
      'spec/review.schema.json', 'spec/stats.schema.json', 'src/forms/create-api-key-form-schema.ts',
      'apps/web/src/features/vehicles/vehicle-form-schema.ts', 'src/forms/user.schema.ts', 'spec/schema/review.json',
      'docs/schema.md', 'src/authoring/editor.ts', 'src/dbg/schema.json', 'src/schemaless.ts', 'src/protocol.ts',
      'src/author.ts', 'docs/authoring.md', 'src/oauthor.ts', 'src/oauth3/x.ts', 'src/authzone.ts',
      'src/queries/getUser.graphql', 'src/components/UserCard.gql', 'public/swagger-ui/index.css', 'public/swagger-ui/config.json', 'src/swagger-theme.css', 'docs/openapi-guide.md',
    ]) expect(riskPath([path], []), path).toBeUndefined()
  })

  it('lets a project widen them under Risk paths', () => {
    const patterns = riskPatterns('## Risk paths\n- `(?:^|/)[^/]*schema[^/]*$`\n')
    expect(riskPath(['spec/review.schema.json'], patterns)).toBe('spec/review.schema.json')
    expect(chooseDepth(at(1), ['src/forms/create-api-key-form-schema.ts'], patterns)).toMatchObject({ level: 'deep', risk: true })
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

  it('ignores headings inside a code fence (#42)', () => {
    // A fenced example of the notes format must not turn Risk paths on, or off.
    const notes = [
      '## Example', '```md', '## Risk paths', '```', '- `^docs/`',
      '## Risk paths', '- `^src/sends/`', '~~~', '## Other', '~~~', '- `^src/billing/`',
    ].join('\n')
    expect(riskPathRules(notes).patterns.map(String)).toEqual(['/^src\\/sends\\//', '/^src\\/billing\\//'])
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
