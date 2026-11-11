import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Finding } from './findings'
import type { Run } from './state'

export interface FindingVerification {
  model: string
  outcome: 'confirmed' | 'disputed'
  reason: string
}

type Attribution = { what?: string; sourceModels?: string[] }
export function modelName(model: string): string {
  const name = model.trim().toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, '')
  return /^(?:claude-)?(haiku|sonnet|opus)(?:-|$)/.exec(name)?.[1] ?? name
}
export const knownModel = (model: unknown): model is string =>
  typeof model === 'string' && Boolean(model.trim()) && !['inherit', 'unknown'].includes(modelName(model))

export function knownSourceModels(models: unknown): models is string[] {
  return Array.isArray(models) && models.length > 0 && models.every(knownModel)
}

export function verificationCandidate(run: Run, finding: Finding, details?: Attribution) {
  const { sourceModels, what } = details ?? {}
  if (finding.category !== 'Should fix' || !knownSourceModels(sourceModels)) return
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([run.id, run.base, run.head, finding, what, sourceModels])).digest('hex')
  return { ...finding, what, sourceModels, fingerprint }
}

type Candidate = NonNullable<ReturnType<typeof verificationCandidate>>

function independent(model: string, candidate: Candidate): boolean {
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

export function verificationExclusions(claims: number, candidates: Candidate[], model: string | null) {
  return {
    unknownAttribution: claims - candidates.length,
    modelOverlap: model === null ? candidates.length : candidates.filter((candidate) => !independent(model, candidate)).length,
  }
}

export function readVerification(ws: string, candidates: Candidate[]) {
  const file = join(ws, 'verification.json')
  const decisions = new Map<string, FindingVerification>()
  if (!existsSync(file)) return { model: undefined, decisions }
  let input
  try {
    input = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`verification.json: ${(error as Error).message}`)
  }
  if (input?.model === null && Array.isArray(input.decisions) && input.decisions.length === 0) return { model: null, decisions }
  if (!knownModel(input?.model) || !Array.isArray(input.decisions)) {
    throw new Error('verification.json needs a model name and a decisions array, or a null model with no decisions')
  }
  const model: string = input.model.trim()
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
    if (candidate?.fingerprint !== fingerprint) continue
    if (!independent(model, candidate)) {
      throw new Error(`finding ${findingId}: the verifier model must differ from the source models`)
    }
    decisions.set(findingId, { model, outcome, reason: reason.trim() })
  }
  return { model, decisions }
}
