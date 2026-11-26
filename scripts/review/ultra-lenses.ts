import { profileOf } from './profiles'

/** Optional, source-only passes that Ultra can run before report consolidation. */
export const ULTRA_LENSES = [
  { key: 'securityLens', name: 'Security' },
  { key: 'dataLens', name: 'Data' },
  { key: 'migrationsLens', name: 'Migrations' },
] as const

type LensSettings = Partial<Record<(typeof ULTRA_LENSES)[number]['key'], boolean>>
type LensName = (typeof ULTRA_LENSES)[number]['name']

/** The lenses a run has: those its saved settings turn on, at a level with Ultra's additions. */
export function enabledLenses(run: { level: string; config?: { purpose?: string; stages?: LensSettings } | null }): LensName[] {
  const settings = run.config?.stages
  return profileOf(run).additions ? ULTRA_LENSES.filter(({ key }) => settings?.[key] === true).map(({ name }) => name) : []
}

/** A completed stage must contain a result for every enabled lens. */
export function lensOutputProblem(text: string, enabled: readonly LensName[]): string | undefined {
  const lines = text.split(/\r?\n/)
  const headings = lines.flatMap((line, index) => {
    const match = /^## (.+?)\s*$/.exec(line)
    return match ? [{ name: match[1], index }] : []
  })
  if (headings.length !== enabled.length || headings.some(({ name }, i) => name !== enabled[i])) {
    return `lenses.md needs one level-two section for each enabled lens, in order: ${enabled.join(', ')}`
  }
  for (const [i, { name, index }] of headings.entries()) {
    if (!lines.slice(index + 1, headings[i + 1]?.index).some((line) => line.trim() && !/^\s*#/.test(line))) {
      return `lenses.md needs a result or scope note under "## ${name}"`
    }
  }
}
