import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import versionInfo from '../../package.json'
import { usageError, type Args } from './args'
import { GITHUB_ORIGIN, markdownProblems, pullRequestFromIntent, removedBehaviourVerdicts } from './check-report'
import { hasStructuredReview, reviewProblems, verdictOf, type Review } from './check-review'
import { CATEGORIES, RISKS, findingsOf, type Finding } from './findings'
import { openRun } from './run-context'
import { getRun, recordArtifacts, stagesOf, transaction } from './state'

interface FindingProse {
  title?: string
  what?: string
  reason?: string
  fix?: string
  draft?: string
  evidenceKind?: 'claim' | 'proof' | 'red-green'
}

interface Prose {
  summary?: string
  header?: string
  notes?: string
  usage?: string
  confirmedBy?: string
  models?: Record<string, string>
  provenance?: Review['provenance']
  details?: Record<string, FindingProse>
  trivial?: string
}

const SECTIONS = ['Blockers', 'Should fix', 'Test improvements', 'Follow-ups']
const CAPS = [Infinity, 5, 3, 3]
const plain = (text: string) => text.replace(/\s+/g, ' ').trim().replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]!)
  .replace(/[\\[`*_\]]/g, '\\$&')
const generatedHeading = /^(?:#{1,6}\s+(?:Blockers|Should fix|Test improvements|Follow-ups|Also noted|What this PR does)\s*$|\*\*\d+ blockers? ·)/im

function readProse(ws: string): Prose {
  const prose = JSON.parse(readFileSync(join(ws, 'report-prose.json'), 'utf8')) as Prose
  if (!prose || typeof prose !== 'object' || Array.isArray(prose)) throw new Error('report-prose.json must be an object')
  for (const field of ['summary', 'header', 'notes', 'usage', 'trivial'] as const) {
    const text = prose[field]
    if (text === undefined) continue
    if (typeof text !== 'string' || !text.trim()) throw new Error(`report-prose.json: ${field} must be non-empty text`)
    if (generatedHeading.test(text)) throw new Error(`report-prose.json: ${field} contains a generated report heading or verdict`)
  }
  if (prose.trivial && !/^Trivial: [^\r\n]+$/.test(prose.trivial.trim())) throw new Error('the trivial report must be one Trivial: line')
  return prose
}

const excerpt = (text: string) => text.trim().replace(/\s+/g, ' ')

export function checkCitations(root: string, head: string, findings: Finding[]): void {
  const files = new Map<string, string[]>()
  for (const { path, startLine, endLine, quote } of findings) {
    const location = `${path}:${startLine}-${endLine}`
    if (!files.has(path)) {
      try {
        const blob = execFileSync('git', ['cat-file', 'blob', `${head}:${path}`], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
        files.set(path, blob.replace(/\n$/, '').split('\n'))
      } catch {
        throw new Error(`${location}: cannot read the file at ${head}`)
      }
    }
    const lines = files.get(path)!
    if (endLine > lines.length || !excerpt(lines.slice(startLine - 1, endLine).join('\n')).includes(excerpt(quote))) {
      throw new Error(`${location}: quote does not occur in the cited range at ${head}`)
    }
  }
}

function location(review: Review, { path, startLine, endLine }: Finding): string {
  const range = startLine === endLine ? '' : `-${endLine}`
  const urlRange = range ? `-L${endLine}` : ''
  const encoded = path.split('/').map((part) => encodeURIComponent(part).replace(/\(/g, '%28').replace(/\)/g, '%29')).join('/')
  return `[${plain(path)}:${startLine}${range}](${review.subject.origin ?? GITHUB_ORIGIN}/${review.subject.repository}/blob/${review.subject.head}/${encoded}#L${startLine}${urlRange})`
}

function render(review: Review, title: string, prose: Prose, findings: Finding[], stageNotes: string[]): string {
  if (prose.trivial) {
    if (findings.length) throw new Error('a trivial report cannot have findings')
    return prose.trivial.trim() + '\n'
  }
  const { counts, blocking } = review.verdict
  const asks = counts['Should fix']
  const verdict = blocking ? 'recommend requesting changes' : asks ? `nothing blocks; **${asks} ${asks === 1 ? 'ask' : 'asks'}** before approving` : 'nothing blocks; no asks'
  const countLine = `${counts.Blocker} blockers · ${asks} should fix · ${counts['Test improvement']} test improvements · ${counts['Follow-up']} follow-ups`
  const sections = [
    `# Review: PR #${review.subject.pullRequest}, ${plain(title)}\n**${countLine}**: ${verdict}`,
    prose.header, ...stageNotes, `## What this PR does\n${prose.summary?.trim() ?? ''}`,
  ]
  const overflow: string[] = []
  for (const [i, category] of CATEGORIES.entries()) {
    const entries: string[] = []
    for (const f of findings.filter((f) => f.category === category).sort((a, b) => RISKS.indexOf(a.risk) - RISKS.indexOf(b.risk))) {
      const details = prose.details?.[f.findingId]
      const where = location(review, f)
      const label = plain(details?.title ?? f.rule)
      const evidence = `${where} · ${plain(f.evidence)}`
      if (entries.length >= CAPS[i]) {
        overflow.push(`- ${category} [${f.risk}]: ${label} · ${evidence}`)
      } else if (i < 2) {
        const { what, reason: why, fix } = details ?? {}
        if (!what?.trim() || !why?.trim() || !fix?.trim()) {
          throw new Error(`finding ${f.findingId} needs what, reason and fix prose`)
        }
        const reason = i === 0 ? 'Why this is a blocker' : 'Why ask before approving'
        entries.push([
          `- **[${f.risk}] ${label}**`,
          `  **What happens:** ${plain(what)}`,
          `  **Evidence:** ${evidence}`,
          `  **${reason}:** ${plain(why)}`,
          `  **Fix:** ${plain(fix)}`,
        ].join('\n'))
      } else {
        entries.push(`- **[${f.risk}] ${label}**: ${evidence}${details?.draft ? ` · ${details.draft}` : ''}`)
      }
    }
    if (entries.length) sections.push(`## ${SECTIONS[i]}\n${entries.join('\n')}`)
  }
  sections.push(prose.notes, overflow.length ? `## Also noted\n${overflow.join('\n')}` : undefined, prose.usage)
  return sections.filter(Boolean).join('\n\n') + '\n'
}

function publish(ws: string, report: string, review: Review): void {
  const files = [['report.md', report], ['review.json', JSON.stringify(review, null, 2) + '\n']]
  const suffix = `.${randomUUID()}.tmp`
  try {
    for (const [file, contents] of files) writeFileSync(join(ws, file + suffix), contents, { flag: 'wx' })
    for (const [file] of files) renameSync(join(ws, file + suffix), join(ws, file))
  } finally {
    for (const [file] of files) rmSync(join(ws, file + suffix), { force: true })
  }
}

export function main({ positionals, values }: Args): void {
  if (positionals.length !== 1) usageError('usage: reviewkit report <run> [--final]')
  const [id] = positionals
  const { db } = openRun(id)
  try {
    const message = transaction(db, () => {
      const run = getRun(db, id)!
      if (run.state !== 'active') throw new Error(`run ${id} is ${run.state}`)
      const ws = join(run.root, run.workspace)
      const intentFile = join(ws, 'intent.md')
      const subject = existsSync(intentFile) ? pullRequestFromIntent(readFileSync(intentFile, 'utf8')) : undefined
      const reportFile = join(ws, 'report.md')
      if (values.final && existsSync(reportFile) && !hasStructuredReview(db, run)) {
        const report = readFileSync(reportFile, 'utf8')
        const issues = /^Trivial: [^\r\n]+$/.test(report.trim())
          ? []
          : markdownProblems(ws, report, { final: true, origin: subject?.origin })
        if (issues.length) throw new Error(issues.join('\n'))
        return 'validated legacy report.md'
      }
      if (!subject || subject.number !== run.pr) throw new Error('intent.md must identify the run’s GitHub pull request')
      const { heading, origin, repository } = subject
      const title = heading.replace(/^# PR #\d+: /, '')
      const prose = readProse(ws)
      const findings = findingsOf(db, id)
      const review: Review = {
        specVersion: '0.1',
        reviewId: run.id,
        ...(run.incremental && run.previous ? { supersedes: run.previous } : {}),
        phase: values.final ? 'final' : 'draft',
        mode: 'interactive',
        confirmedBy: prose.confirmedBy,
        subject: {
          repository, pullRequest: run.pr, base: run.base, head: run.head,
          ...(origin === GITHUB_ORIGIN ? {} : { origin }),
        },
        verdict: { ...verdictOf(findings), producedBy: { tool: 'reviewkit', version: versionInfo.version, models: prose.models } },
        findings: findings.map(({ evidence, ...f }) => {
          const kind = prose.details?.[f.findingId]?.evidenceKind ?? (f.category === 'Blocker' ? 'proof' : 'claim')
          return { ...f, evidence: kind === 'red-green' ? { kind, text: evidence, base: run.base, head: run.head } : { kind, text: evidence } }
        }),
        provenance: prose.provenance ?? {},
      }
      const problems = reviewProblems(review)
      if (problems.length) throw new Error(problems.join('\n'))
      checkCitations(run.root, run.head, findings)
      const explainFile = join(ws, 'explain.md')
      const explain = existsSync(explainFile) ? readFileSync(explainFile, 'utf8') : undefined
      const removals = removedBehaviourVerdicts(explain ?? '')
      const gaps = removals.filter((r) => ['Fewer situations', 'Dropped, not explained'].includes(r.verdict))
      const skipped = stagesOf(db, id).filter((s) => s.state === 'skipped')
      const stageNotes = [
        removals.length ? `Removed behaviour: ${gaps.length} not fully replaced` : '',
        skipped.length ? `Skipped: ${skipped.map((s) => `${s.stage} (${plain(s.reason ?? '')})`).join(', ')}` : '',
      ]
      const report = render(review, title, prose, findings, stageNotes)
      const issues = prose.trivial ? [] : markdownProblems(ws, report, { final: values.final === true, origin })
      if (issues.length) throw new Error(issues.join('\n'))
      publish(ws, report, review)
      recordArtifacts(db, run, ['report.md', 'review.json'])
      return 'rendered report.md and review.json'
    })
    console.log(message)
  } catch (error) {
    console.error(`reviewkit report: ${(error as Error).message}`)
    process.exitCode = 1
  } finally {
    db.close()
  }
}
