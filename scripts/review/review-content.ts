/** Complete interchange content. Markdown prose is an authoring input, never the delivery source. */
import type { Review } from './check-review'
import type { RenderableReview } from './state'
import type { ReadingEntry } from './reading-guide'
import type { ManualCheck } from './manual-checklist'
import type { SettledNote, SettledRef } from './settled'

export interface FindingText {
  title?: string
  what?: string
  reason?: string
  fix?: string
  draft?: string
  overrides?: SettledRef
}
export interface ChangeLocation { path: string; startLine: number; endLine: number; revision: 'head' | 'base' }
export interface ReviewChange { change: string; locations: ChangeLocation[]; explainedBy: string }
export interface ReviewContent {
  title: string
  summary: string[]
  changes: ReviewChange[]
  readingGuide: (ReadingEntry & { why?: string })[]
  manualChecks: ManualCheck[]
  presentation: {
    header?: string; notes?: string; usage?: string; trivial?: string
    stageNotes: string[]; scopeUnknown: boolean; exclusions?: string; localHead?: string; mechanical?: string
    settled?: SettledNote[]; explainerDisagreements?: string[]; changesLabel?: string; summaryNotes?: string
  }
}

const unescape = (value: string) => value.replace(/\\([\\`*_\[\]])/g, '$1')
  .replace(/&(amp|lt|gt);/g, (_, entity: 'amp' | 'lt' | 'gt') => ({ amp: '&', lt: '<', gt: '>' })[entity])
const cells = (row: string) => row.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.trim())

export function parseSummary(markdown: string, subject: Review['subject']): { summary: string[]; changes: ReviewChange[]; changesLabel: string; summaryNotes?: string } {
  markdown = markdown.replace(/^## Focus\s*\n[\s\S]*?(?=^## |$(?![\s\S]))/gm, '')
  const intro = markdown.split(/^## /m)[0]
  const summary = [...intro.matchAll(/^- (.+)$/gm)].map((match) => match[1])
  const body = /^## How it's built\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(markdown)?.[1] ?? ''
  const rows = body.split('\n').filter((row) => /^\|/.test(row))
  const changes = rows.slice(2).map((row): ReviewChange => {
    const [change, where = '', explainedBy = ''] = cells(row)
    const locations: ChangeLocation[] = []
    const remaining = where.replace(/\[((?:\\.|[^\]\\\r\n])+)\]\((https:\/\/[^\s)]+)\)|(`+)[ ]?([^\n]+?)[ ]?\3/g, (_all, label: string, href: string, _fence: string, local: string) => {
      const decoded = unescape((label ?? local).trim())
      const point = /^(.+):([1-9]\d*)(?:-([1-9]\d*))?$/.exec(decoded)
      if (!point) throw new Error('How it\'s built: every Where location needs its full path:line')
      const [, path, start, end = start] = point
      let revision: 'head' | 'base' = 'head'
      if (href) {
        const url = new URL(href)
        const prefix = `/${subject.repository}/blob/`
        const parts = url.pathname.slice(prefix.length).split('/')
        const sha = parts.shift()
        if (url.origin !== (subject.origin ?? 'https://github.com') || !url.pathname.startsWith(prefix) ||
            (sha !== subject.head && sha !== subject.base) || decodeURIComponent(parts.join('/')) !== path ||
            url.hash !== `#L${start}${point[3] ? `-L${end}` : ''}` || url.search) {
          throw new Error('How it\'s built: every Where location must be a GitHub commit permalink matching the pinned repository, revision, path and lines')
        }
        revision = sha === subject.head ? 'head' : 'base'
      }
      locations.push({ path, startLine: Number(start), endLine: Number(end), revision })
      return ''
    }).replace(/<br\s*\/?\s*>|[\s,;]/gi, '')
    if (remaining || !locations.length) throw new Error('How it\'s built: every Where location must be a pinned permalink or a full path:line in backticks')
    return { change, locations, explainedBy }
  })
  const introNotes = intro.replace(/^- .+$/gm, '').trim()
  const other = markdown.slice(intro.length).replace(/^## How it's built\s*\n[\s\S]*?(?=^## |$(?![\s\S]))/m, '').trim()
  const tableNotes = body.split('\n').filter((row) => !/^\|/.test(row)).join('\n').trim()
  const summaryNotes = [introNotes, tableNotes, other].filter(Boolean).join('\n\n')
  return { summary, changes, changesLabel: cells(rows[0] ?? '')[2] ?? 'Explained by', ...(summaryNotes ? { summaryNotes } : {}) }
}

const plain = (value: string) => value.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!).replace(/[\\`*_\[\]]/g, '\\$&')
export function sourceLocation(subject: Review['subject'], point: ChangeLocation, local: boolean): string {
  const { path, startLine, endLine, revision } = point
  const label = `${path}:${startLine}${startLine === endLine ? '' : `-${endLine}`}`
  if (local) {
    const fence = '`'.repeat(Math.max(0, ...Array.from(label.matchAll(/`+/g), ([s]) => s.length)) + 1)
    return label.includes('`') ? `${fence} ${label} ${fence}` : `${fence}${label}${fence}`
  }
  const encoded = path.split('/').map((part) => encodeURIComponent(part).replace(/\(/g, '%28').replace(/\)/g, '%29')).join('/')
  return `[${plain(label)}](${subject.origin ?? 'https://github.com'}/${subject.repository}/blob/${subject[revision]}/${encoded}#L${startLine}${startLine === endLine ? '' : `-L${endLine}`})`
}
export function summaryMarkdown(content: Pick<ReviewContent, 'summary' | 'changes'> & { changesLabel?: string; summaryNotes?: string }, subject: Review['subject'], local: boolean): string {
  return content.summary.map((bullet) => `- ${bullet}`).join('\n') + `\n\n## How it's built\n\n| Change | Where | ${content.changesLabel ?? 'Explained by'} |\n| --- | --- | --- |\n` +
    content.changes.map((change) => `| ${change.change} | ${change.locations.map((point) => sourceLocation(subject, point, local)).join(', ')} | ${change.explainedBy} |`).join('\n') +
    (content.summaryNotes ? `\n\n${content.summaryNotes}` : '')
}

export const SCOPE_TEXT = {
  title: 'Changes outside the stated scope', what: 'The pull request changes files outside the expected path list.',
  reason: 'The extra changes extend the review beyond the stated intent.',
  fix: 'Move the extra changes into a separate pull request or update the expected paths and explain the expanded scope.',
}

export function completeReview(record: RenderableReview): Review {
  const { review, title, prose, stageNotes, scopeUnknown, exclusions, localHead, mechanical, readingGuide } = record
  const content = prose.trivial ? { summary: [], changes: [], changesLabel: 'Explained by' } : parseSummary(prose.summary ?? '', review.subject)
  return {
    ...review, specVersion: '0.7', title, summary: content.summary, changes: content.changes,
    readingGuide: (readingGuide ?? []).map((entry) => ({ ...entry, ...(prose.focusReasons?.[entry.path] ? { why: prose.focusReasons[entry.path] } : {}) })),
    manualChecks: (prose.manualChecks ?? []).map((check) => ({ ...check, result: check.result ?? { status: 'pending', notes: '' } })),
    findings: review.findings.map((finding) => {
      const details: FindingText = 'path' in finding ? prose.details?.[finding.findingId] ?? {} : SCOPE_TEXT
      return { ...finding, title: details.title ?? finding.rule, what: details.what, reason: details.reason, fix: details.fix,
        ...(details.draft ? { draft: details.draft } : {}), ...(details.overrides ? { overrides: details.overrides } : {}) }
    }),
    presentation: { stageNotes: stageNotes.filter(Boolean), scopeUnknown, exclusions, localHead, mechanical, header: prose.header, notes: prose.notes, usage: prose.usage,
      trivial: prose.trivial, settled: prose.settled, explainerDisagreements: prose.explainerDisagreements, changesLabel: content.changesLabel,
      summaryNotes: 'summaryNotes' in content ? content.summaryNotes : undefined },
  }
}
