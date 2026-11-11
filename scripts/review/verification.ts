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
const knownModel = (model: unknown): model is string =>
  typeof model === 'string' && Boolean(model.trim()) && modelName(model) !== 'inherit'

export function verificationCandidate(run: Run, finding: Finding, details?: Attribution) {
  const { sourceModels, what } = details ?? {}
  if (finding.category !== 'Should fix' || !Array.isArray(sourceModels) ||
      !sourceModels.length || !sourceModels.every(knownModel)) return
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
    const eligible = candidates.filter((candidate) => independent(model, candidate))
    if (eligible.length > batch.candidates.length) batch = { model, candidates: eligible }
  }
  return batch
}

export function readVerification(ws: string, candidates: Candidate[]): Map<string, FindingVerification> {
  const file = join(ws, 'verification.json')
  const results = new Map<string, FindingVerification>()
  if (!existsSync(file)) return results
  const input = JSON.parse(readFileSync(file, 'utf8'))
  if (!knownModel(input?.model) || !Array.isArray(input.decisions)) {
    throw new Error('verification.json needs a model name and a decisions array')
  }
  const model = input.model.trim()
  const pending = new Map(candidates.map((finding) => [finding.findingId, finding]))
  const seen = new Set<string>()
  for (const decision of input.decisions) {
    const { findingId, fingerprint, outcome, reason } = decision ?? {}
    if (typeof findingId !== 'string' || typeof fingerprint !== 'string' ||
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
    results.set(findingId, { model, outcome, reason: reason.trim() })
  }
  return results
}
