import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Finding } from './findings'
import type { VerificationScope } from './profiles'
import type { Run } from './run-records'

export interface FindingVerification {
  model: string
  outcome: 'confirmed' | 'disputed'
  reason: string
}

type Attribution = { what?: string; sourceModels?: string[]; evidenceKind?: string }
/**
 * The model family used to decide independence. Claude IDs come in many
 * spellings (`sonnet`, `claude-sonnet-4-5`, `claude-3-5-sonnet-20241022`,
 * `us.anthropic.claude-sonnet-4-5-20250929-v1:0`, `anthropic/claude-sonnet-4.5`),
 * so any ID naming a Claude family maps to that family. Other IDs lose a
 * trailing context-window tag and date snapshot (`-2025-01-31` or `-20250131`).
 */
export function modelName(model: string): string {
  const name = model.trim().toLowerCase().replace(/\[[^\]]*\]$/, '')
  const family = /(?:^|[^a-z0-9])(haiku|sonnet|opus)(?=[^a-z]|$)/.exec(name)?.[1]
  return family ?? name.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, '')
}

/** Placeholders that name no model, so they can't prove independence. */
const PLACEHOLDER_MODELS = ['inherit', 'unknown']
export const knownModel = (model: unknown): model is string =>
  typeof model === 'string' && Boolean(model.trim()) && !PLACEHOLDER_MODELS.includes(modelName(model))

/** Only unproven Should fix findings go to the verifier. */
export const isVerificationClaim = (category: string, evidenceKind: string | undefined): boolean =>
  category === 'Should fix' && (evidenceKind ?? 'claim') === 'claim'

/**
 * Whether a level's verification scope (its report profile's) sends this unproven claim to the
 * verifier. Deep and Ultra verify every one. Standard verifies only a Blocker demoted to Should fix
 * for want of proof (`raisedAs: "Blocker"` in its report details), the claims that decide whether
 * a PR is blocked (#61).
 */
export const inVerificationScope = (scope: VerificationScope, details?: { raisedAs?: string }): boolean =>
  scope === 'claims' || details?.raisedAs === 'Blocker'

export function knownSourceModels(models: unknown): models is string[] {
  return Array.isArray(models) && models.length > 0 && models.every(knownModel)
}

export function verificationCandidate(run: Run, finding: Finding, details?: Attribution, allFindings = false) {
  const { sourceModels, what, evidenceKind } = details ?? {}
  if ((!allFindings && finding.category !== 'Should fix') || !knownSourceModels(sourceModels)) return
  const kind = evidenceKind ?? (finding.category === 'Blocker' ? 'proof' : 'claim')
  // The verifier judges the scenario in `what` as well as the recorded
  // finding, so a decision only holds for the exact text it was given.
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([run.id, run.base, run.head, finding, what, sourceModels, ...(allFindings ? [kind] : [])])).digest('hex')
  return { ...finding, what, sourceModels, fingerprint, ...(allFindings ? { evidenceKind: kind } : {}) }
}

type Candidate = NonNullable<ReturnType<typeof verificationCandidate>>

export function independent(model: string, candidate: { sourceModels: string[] }): boolean {
  return candidate.sourceModels.every((source) => modelName(source) !== modelName(model))
}

export function selectVerificationBatch(models: string[], candidates: Candidate[]) {
  let batch: { model: string | null; candidates: Candidate[] } = { model: null, candidates: [] }
  for (const model of models) {
    if (!knownModel(model)) continue
    const eligible = candidates.filter((candidate) => independent(model, candidate))
    if (eligible.length > batch.candidates.length) batch = { model, candidates: eligible }
  }
  return batch
}

/** Claims the verifier can't check: no known producer, or (once a verifier is chosen) a shared one. */
export function verificationExclusions(claims: number, candidates: { sourceModels: string[] }[], model?: string | null) {
  return {
    unknownAttribution: claims - candidates.length,
    ...(model === undefined ? {} : {
      modelOverlap: model === null ? candidates.length : candidates.filter((candidate) => !independent(model, candidate)).length,
    }),
  }
}

export function readVerification(ws: string, candidates: Candidate[], expectedModels?: string[]) {
  const file = join(ws, 'verification.json')
  const decisions = new Map<string, FindingVerification>()
  let stale = 0
  if (!existsSync(file)) return { model: undefined, decisions, stale }
  let input
  try {
    input = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`verification.json: ${(error as Error).message}`)
  }
  if (input?.model === null && Array.isArray(input.decisions) && input.decisions.length === 0) return { model: null, decisions, stale }
  if (!knownModel(input?.model) || !Array.isArray(input.decisions)) {
    throw new Error('verification.json needs a model name and a decisions array, or a null model with no decisions')
  }
  const model: string = input.model.trim()
  if (expectedModels && !expectedModels.some((expected) => modelName(expected) === modelName(model))) {
    throw new Error('verification.json needs the pinned stronger verifier model')
  }
  const pending = new Map(candidates.map((finding) => [finding.findingId, finding]))
  const seen = new Set<string>()
  for (const decision of input.decisions) {
    const { findingId, fingerprint, outcome, reason } = decision ?? {}
    if (typeof findingId !== 'string' || !findingId.trim() || typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint) ||
        !['confirmed', 'disputed'].includes(outcome) || typeof reason !== 'string' || !reason.trim()) {
      throw new Error('verification.json decisions need a finding ID, fingerprint, outcome and reason')
    }
    if (seen.has(findingId)) throw new Error(`verification.json repeats finding ${findingId}`)
    seen.add(findingId)
    const candidate = pending.get(findingId)
    // A hand-off or retry may remove or revise a previously verified claim.
    if (candidate?.fingerprint !== fingerprint) {
      stale++
      continue
    }
    if (!independent(model, candidate)) {
      throw new Error(`finding ${findingId}: the verifier model must differ from the source models`)
    }
    decisions.set(findingId, { model, outcome, reason: reason.trim() })
  }
  return { model, decisions, stale }
}
