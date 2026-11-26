import { resolveProfile } from '../../../scripts/review/profiles'
import { inVerificationScope, isVerificationClaim, knownModel, modelName, verificationCandidate } from '../../../scripts/review/verification'

describe('modelName', () => {
  it.each([
    'sonnet', 'claude-sonnet-4-5', 'claude-3-5-sonnet-20241022', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
    'anthropic/claude-sonnet-4.5', 'claude-sonnet-4-5[1m]', 'Claude-Sonnet-4-5-20250929',
  ])('maps %s to the sonnet family', (model) => {
    expect(modelName(model)).toBe('sonnet')
  })

  it('keeps families apart and strips date snapshots from other IDs', () => {
    expect(modelName('claude-3-opus-20240229')).toBe('opus')
    expect(modelName('claude-haiku-4-5')).toBe('haiku')
    expect(modelName('gpt-6-luna-2026-01-31')).toBe('gpt-6-luna')
    expect(modelName('gpt-6-luna-20260131')).toBe('gpt-6-luna')
    expect(modelName('gpt-6.1-sol')).toBe('gpt-6.1-sol')
  })

  it('treats placeholders as unknown', () => {
    expect(knownModel('inherit')).toBe(false)
    expect(knownModel(' Unknown ')).toBe(false)
    expect(knownModel('haiku')).toBe(true)
  })
})

describe('isVerificationClaim', () => {
  it('accepts only Should fix findings with claim evidence', () => {
    expect(isVerificationClaim('Should fix', undefined)).toBe(true)
    expect(isVerificationClaim('Should fix', 'claim')).toBe(true)
    expect(isVerificationClaim('Should fix', 'proof')).toBe(false)
    expect(isVerificationClaim('Blocker', 'claim')).toBe(false)
  })
})

describe('verificationCandidate', () => {
  it('binds the fingerprint to the scenario the verifier receives', () => {
    const run = { id: '1', base: 'b', head: 'h' } as Parameters<typeof verificationCandidate>[0]
    const finding = {
      findingId: 'x', category: 'Should fix', risk: 'M', path: 'a.ts', startLine: 1, endLine: 1, quote: 'q', rule: 'Retry fails', evidence: 'e',
    } as Parameters<typeof verificationCandidate>[1]
    const signedIn = verificationCandidate(run, finding, { what: 'Retries fail for signed-in users.', sourceModels: ['sonnet'] })!
    const anonymous = verificationCandidate(run, finding, { what: 'Retries fail for anonymous users.', sourceModels: ['sonnet'] })!
    expect(signedIn.fingerprint).not.toBe(anonymous.fingerprint)
  })
})

describe('inVerificationScope', () => {
  it('verifies every claim at Deep and Ultra, and only demoted Blockers at Standard', () => {
    const scope = (level: string) => resolveProfile('review', level).report.verificationScope
    for (const level of ['deep', 'ultra', 'quick']) {
      expect(inVerificationScope(scope(level), undefined)).toBe(true)
      expect(inVerificationScope(scope(level), { raisedAs: 'Blocker' })).toBe(true)
    }
    expect(inVerificationScope(scope('standard'), undefined)).toBe(false)
    expect(inVerificationScope(scope('standard'), {})).toBe(false)
    expect(inVerificationScope(scope('standard'), { raisedAs: 'Blocker' })).toBe(true)
  })
})
