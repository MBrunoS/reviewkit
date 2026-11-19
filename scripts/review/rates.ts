/**
 * Explicitly supplied model rates, for a labelled API-equivalent estimate.
 * The same file serves `compare --rates` and the `rates` setting that adds a
 * money estimate to `run start`. The estimate is never a subscription charge.
 *
 *   { "currency": "USD", "source": "…", "asOf": "YYYY-MM-DD",
 *     "models": { "<model id>": { "input": 1, "cacheWrite": 1, "cacheRead": 1, "output": 1 } } }
 *
 * Rates are per million tokens. A model without rates, or an unknown model,
 * makes the estimate unavailable rather than partial.
 */
import { readFileSync } from 'node:fs'
import type { Tokens } from './usage'
import { knownModel } from './verification'

export type Rates = { currency: string; source: string; asOf: string; models: Record<string, Tokens> }
export const tokenKinds = ['input', 'cacheWrite', 'cacheRead', 'output'] as const

export function ratesFrom(path: string): Rates {
  const data = JSON.parse(readFileSync(path, 'utf8')) as Partial<Rates> | null
  const date = data?.asOf && Date.parse(data.asOf)
  if (!data || typeof data.currency !== 'string' || !/^[A-Z]{3}$/.test(data.currency) ||
      typeof data.source !== 'string' || !data.source.trim() || typeof data.asOf !== 'string' ||
      typeof date !== 'number' || !Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== data.asOf ||
      !data.models || typeof data.models !== 'object' || Array.isArray(data.models) ||
      !Object.entries(data.models).length || Object.values(data.models).some((rates) =>
        !rates || tokenKinds.some((kind) => !Number.isFinite(rates[kind]) || rates[kind] < 0))) {
    throw new Error('rates need a currency code, source, asOf date (YYYY-MM-DD), and nonnegative per-million token rates for each model and token category')
  }
  return data as Rates
}

/** The API-equivalent amount for these rows, or `null` with the models that have no rate. */
export function estimateCost(summary: { rows: { model: string; tokens: Tokens }[] } | null, rates: Rates) {
  if (!summary?.rows.length) return { amount: null, missingModels: [] }
  let amount = 0
  const missing = new Set<string>()
  for (const { model, tokens } of summary.rows) {
    if (!knownModel(model) || !Object.hasOwn(rates.models, model)) {
      missing.add(model || 'unknown')
      continue
    }
    for (const kind of tokenKinds) amount += tokens[kind] / 1_000_000 * rates.models[model][kind]
  }
  // Price what has rates; report the rest as missing.
  return { amount: Number.isFinite(amount) ? amount : null, missingModels: [...missing].sort() }
}

/** Two decimals, or two significant digits for amounts under one unit, so a small amount doesn't read as zero. */
export const formatAmount = (n: number) => n >= 1 || n === 0 ? n.toFixed(2) : n.toPrecision(2)
