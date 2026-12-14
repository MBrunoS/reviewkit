/** The manual-testing deliverable exists independently of app preparation. */
import { copiedTextProblem } from './check-report'
import { escapeInline, sectionBody, sectionPattern } from './markdown'

export interface ManualCheck {
  id: string
  title: string
  risk: 'H' | 'M' | 'L'
  kind: 'web' | 'device' | 'staging'
  startingState: string
  steps: string[]
  expected: string
  breakCondition: { steps: string[]; expected: string } | { notApplicable: string }
  result?: { status: 'pending' | 'pass' | 'fail' | 'skip'; notes: string; checkedBy?: string }
}

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim()) && value.length <= 2000 &&
  !/[\r\n]/.test(value) && !copiedTextProblem(value)
const steps = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(text)

export const pendingChecks = (checks: ManualCheck[] = []) => checks.filter((check) => !check.result || ['pending', 'skip'].includes(check.result.status))
/** The checks whose result is a fail (#158): an outcome every view of the report says, since nothing turns it into a finding on its own. */
export const failedChecks = (checks: ManualCheck[] = []) => checks.filter((check) => check.result?.status === 'fail')
/** "1 manual check failed" / "2 manual checks failed". */
export const failedText = (count: number) => `${count} manual ${count === 1 ? 'check' : 'checks'} failed`

export function manualCheckProblems(value: unknown): string[] {
  if (!Array.isArray(value)) return ['manualChecks must be an array']
  const ids = new Set<string>()
  return value.flatMap((item, index) => {
    const prefix = `manualChecks[${index}]`
    if (!record(item)) return [`${prefix} must be an object`]
    const problems: string[] = []
    if (typeof item.id !== 'string' || !/^M[1-9]\d*$/.test(item.id) || ids.has(item.id)) problems.push(`${prefix} needs a unique M-number id`)
    else ids.add(item.id)
    for (const field of ['title', 'startingState', 'expected']) if (!text(item[field])) problems.push(`${prefix}.${field} must be standalone, non-empty text`)
    if (!['H', 'M', 'L'].includes(String(item.risk))) problems.push(`${prefix}.risk must be H, M or L`)
    if (!['web', 'device', 'staging'].includes(String(item.kind))) problems.push(`${prefix}.kind must be web, device or staging`)
    if (!steps(item.steps)) problems.push(`${prefix}.steps must list exact actions`)
    const broken = item.breakCondition
    if (item.result !== undefined && (!record(item.result) || !['pending', 'pass', 'fail', 'skip'].includes(String(item.result.status)) ||
        typeof item.result.notes !== 'string' || (item.result.checkedBy !== undefined && !text(item.result.checkedBy)))) problems.push(`${prefix}.result is optional (leave it out for a check nobody has run); when given it is {"status":"pending|pass|fail|skip","notes":"…"}`)
    if (!record(broken) || ('notApplicable' in broken ? !text(broken.notApplicable) : !steps(broken.steps) || !text(broken.expected))) {
      problems.push(`${prefix}.breakCondition needs steps and expected, or a concrete notApplicable reason`)
    }
    return problems
  })
}

const plain = (value: string) => escapeInline(value)

export function checklistMarkdown(title: string, checks: ManualCheck[]): string {
  const problems = manualCheckProblems(checks)
  if (problems.length) throw new Error(problems.join('\n'))
  return [
    `# Manual testing: ${plain(title)}`,
    'Preparation: use your own dev setup, unless a prepared environment is recorded at the end of this file. This checklist started no app.',
    'Record pass, fail or skip in Result and observations in Notes. Chat results take precedence. Staging checks run only after deployment with the reviewer’s authorization.',
    ...checks.map((check) => [
      `## ${check.id}: ${plain(check.title)} [${check.risk}, ${check.kind}]`,
      `**Starting state:** ${plain(check.startingState)}`,
      '**Steps:**', ...check.steps.map((step, i) => `${i + 1}. ${plain(step)}`),
      `**Expected:** ${plain(check.expected)}`,
      '**Break a condition:**',
      ...('notApplicable' in check.breakCondition ? [`Not applicable: ${plain(check.breakCondition.notApplicable)}`] : [
        ...check.breakCondition.steps.map((step, i) => `${i + 1}. ${plain(step)}`),
        `**Expected invariant:** ${plain(check.breakCondition.expected)}`,
      ]),
      `**Result:** ${check.result?.status ?? 'pending'}`, `**Notes:** ${plain(check.result?.notes ?? '')}`,
    ].join('\n')),
  ].join('\n\n') + '\n'
}

/** Import a human's checklist edits once into the structured source; explicit prose results take precedence. */
export function checklistResults(checks: ManualCheck[], markdown: string): ManualCheck[] {
  return checks.map((check) => {
    if (check.result && check.result.status !== 'pending') return check
    const body = sectionBody(markdown, String.raw`${check.id}: [^\n]*\n`) ?? ''
    const status = /^\*\*Result:\*\*\s*(pending|pass|fail|skip)\b/im.exec(body)?.[1]?.toLowerCase() as NonNullable<ManualCheck['result']>['status'] | undefined
    if (!status) return check
    const notes = /^\*\*Notes:\*\*[ \t]*([\s\S]*)/m.exec(body)?.[1]?.trim() ?? ''
    return { ...check, result: { status, notes } }
  })
}

/** Refresh results without discarding preparation sections or additions to check definitions. */
export function updateChecklistResults(markdown: string, checks: ManualCheck[]): string {
  for (const check of checks) {
    const result = check.result
    if (!result) continue
    markdown = markdown.replace(sectionPattern(String.raw`${check.id}: [^\n]*\n`),
      (_section, heading: string, body: string) => heading + body
        .replace(/^\*\*Result:\*\*[^\n]*/m, () => `**Result:** ${result.status}`)
        .replace(/^\*\*Notes:\*\*[ \t]*([\s\S]*)$/m, (field, notes: string) =>
          notes.trim() === result.notes ? field : `**Notes:** ${plain(result.notes)}\n\n`))
  }
  return markdown
}

/** Check definitions stay intact when the hand-off adds URLs and a human fills results. */
export function checklistProblems(markdown: string, checks: ManualCheck[]): string[] {
  return checks.flatMap((check) => {
    const sections = [...markdown.matchAll(sectionPattern(String.raw`${check.id}: [^\n]*\n`, { flags: 'gm' }))]
    if (sections.length !== 1) return [`checklist.md must contain exactly one ${check.id} check`]
    const body = sections[0][2]
    const expected = checklistMarkdown('', [{ ...check, result: undefined }]).split(`## ${check.id}: `)[1].split('\n').slice(1)
      .filter((line) => line && !line.startsWith('**Result:**') && !line.startsWith('**Notes:**'))
    return expected.every((line) => body.includes(line)) && /\*\*Result:\*\*/.test(body) && /\*\*Notes:\*\*/.test(body)
      ? [] : [`checklist.md ${check.id} is missing its starting state, steps, expected result, broken condition or result fields`]
  })
}

const sectionsOf = (markdown: string) => [...markdown.matchAll(sectionPattern(String.raw`[^\n]*\n`, { flags: 'gm' }))].map(([text]) => text)
const checkIdOf = (section: string) => /^## (M[1-9]\d*): /.exec(section)?.[1]

/**
 * Rewrite the checklist for new or edited check definitions without losing what a person added:
 * each surviving check keeps its Result and Notes, and sections that are not checks
 * (a hand-off's Prepared environment, for example) are carried over after the checks.
 */
export function carryChecklist(previous: string, fresh: string): string {
  const old = new Map(sectionsOf(previous).flatMap((section) => { const id = checkIdOf(section); return id ? [[id, section] as const] : [] }))
  const results = (section: string) => /^\*\*Result:\*\*[\s\S]*$/m.exec(section)?.[0]
  let carried = fresh
  for (const section of sectionsOf(fresh)) {
    const id = checkIdOf(section)
    const kept = id && old.get(id) && results(old.get(id)!)
    if (kept) carried = carried.replace(section, section.replace(/^\*\*Result:\*\*[\s\S]*$/m, () => kept))
  }
  const extras = sectionsOf(previous).filter((section) => !checkIdOf(section))
  return extras.length ? `${carried.trimEnd()}\n\n${extras.map((section) => section.trimEnd()).join('\n\n')}\n` : carried
}
