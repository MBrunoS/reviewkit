/** Advisory adapters over the same validated review. Exporting is pure; publishing is explicit. */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { usageError, type Args } from './args'
import type { Review } from './check-review'
import { readReview, verdictLine } from './delivery'
import { guideLocation, guideMarkdown } from './reading-guide'
import { sourceLocation } from './review-content'
import { filesOf } from './lite-misses'
import { normaliseRemote } from './repo'
import { isTestingReview, testingCheckOf } from './testing-report'
import { TESTING_NAME } from './testing'

const active = (review: Review) => review.findings.filter((finding) => !('verification' in finding) || finding.verification?.outcome !== 'disputed')
const plain = (value: string) => value.replace(/\s+/g, ' ').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!).replace(/[\\`*_\[\]]/g, '\\$&')
const uri = (path: string) => path.split('/').map(encodeURIComponent).join('/')

export function findingBody(review: Review, finding: Review['findings'][number]): string {
  return [
    `**${finding.category} [${finding.risk}]: ${plain(finding.title ?? finding.rule)}**`,
    finding.what ? `**What happens:** ${plain(finding.what)}` : '',
    `**Evidence:** ${plain(finding.evidence.text)}${'path' in finding ? ' · ' + sourceLocation(review.subject, { path: finding.path, startLine: finding.startLine, endLine: finding.endLine, revision: 'head' }, Boolean(review.presentation?.localHead) || review.subject.kind === 'uncommitted') : ''}`,
    finding.reason ? `**Why:** ${plain(finding.reason)}` : '', finding.fix ? `**Fix:** ${plain(finding.fix)}` : '',
  ].filter(Boolean).join('\n\n')
}

export function sarifOf(review: Review) {
  const findings = active(review)
  const rules = [...new Set(findings.map((finding) => finding.rule))].sort()
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'ReviewKit', version: review.verdict.producedBy.version, informationUri: 'https://github.com/MBrunoS/reviewkit',
        rules: rules.map((id) => ({ id, shortDescription: { text: id } })) } },
      versionControlProvenance: [{ repositoryUri: `${review.subject.origin ?? 'https://github.com'}/${review.subject.repository}`, revisionId: review.subject.head }],
      results: findings.map((finding) => ({
        ruleId: finding.rule, ruleIndex: rules.indexOf(finding.rule),
        level: finding.category === 'Blocker' ? 'error' : finding.category === 'Should fix' ? 'warning' : 'note',
        message: { text: [finding.title ?? finding.rule, finding.what, finding.evidence.text, finding.reason, finding.fix].filter(Boolean).join('\n'), markdown: findingBody(review, finding) },
        ...('path' in finding ? { locations: [{ physicalLocation: { artifactLocation: { uri: uri(finding.path) }, region: { startLine: finding.startLine, endLine: finding.endLine } } }] } : {}),
        partialFingerprints: { 'reviewkit/findingId/v1': createHash('sha256').update(finding.findingId).digest('hex') },
        properties: { category: finding.category, risk: finding.risk, advisory: true, reviewId: review.reviewId },
      })),
    }],
  }
}

export function checkOf(review: Review) {
  const guide = guideMarkdown(review.readingGuide ?? [], guideLocation(review.subject, Boolean(review.presentation?.localHead) || review.subject.kind === 'uncommitted'),
    Object.fromEntries((review.readingGuide ?? []).filter((entry) => entry.why).map((entry) => [entry.path, entry.why!])))
  return {
    name: 'ReviewKit advisory review', head_sha: review.subject.head, status: 'completed', conclusion: 'neutral',
    external_id: `reviewkit:${review.subject.repository}:${review.reviewId}`,
    output: { title: verdictLine(review), summary: `Advisory AI review. No approval or merge gate.\n\n${guide}` },
  }
}

export function inlineReviewOf(review: Review) {
  if ((review.subject.kind ?? 'pullRequest') !== 'pullRequest' || !review.subject.pullRequest) throw new Error('inline reviews require a pull request subject')
  const scope = active(review).filter((finding) => !('path' in finding))
  return {
    commit_id: review.subject.head,
    body: `Advisory ReviewKit draft: ${verdictLine(review)}\n\nEdit and submit this pending review yourself.${scope.map((finding) => '\n\n' + findingBody(review, finding)).join('')}`,
    // Omitting event creates PENDING; never approve, request changes or submit automatically.
    comments: active(review).flatMap((finding) => 'path' in finding ? [{ path: finding.path, line: finding.endLine, side: 'RIGHT',
      ...(finding.startLine === finding.endLine ? {} : { start_line: finding.startLine, start_side: 'RIGHT' }), body: findingBody(review, finding) }] : []),
  }
}

export function inlineProblems(review: Review, diff: string): string[] {
  const files = filesOf(diff)
  return active(review).flatMap((finding) => {
    if (!('path' in finding)) return []
    const file = files.find((entry) => entry.to === finding.path)
    return file?.hunks.some((hunk) => hunk.newCount > 0 && finding.startLine >= hunk.newStart && finding.endLine < hunk.newStart + hunk.newCount)
      ? [] : [`${finding.path}:${finding.startLine} is outside the reviewed diff`]
  })
}

export function main({ positionals, values }: Args): void {
  const formats = ['sarif', 'github-check', 'inline-review'].filter((format) => values[format] === true)
  if (positionals.length !== 1 || formats.length !== 1) usageError('usage: reviewkit export <run|review.json> --sarif|--github-check|--inline-review [--out <file>] [--publish]')
  const format = formats[0]
  if (values.publish && (format === 'sarif' || values.out)) usageError('--publish is for a GitHub check or pending inline review, without --out')
  const { review } = readReview(positionals[0])
  const testing = isTestingReview(review)
  if (testing && format !== 'github-check') {
    // An empty SARIF run reads as clean, and uploading one can close earlier ReviewKit alerts.
    console.error(`reviewkit export: --${format} carries code findings; a ${TESTING_NAME} review has none. Use render, closeout or --github-check.`)
    process.exitCode = 1
    return
  }
  const payload = format === 'sarif' ? sarifOf(review) : format === 'github-check' ? testing ? testingCheckOf(review) : checkOf(review) : inlineReviewOf(review)
  const json = JSON.stringify(payload, null, 2) + '\n'
  if (!values.publish) {
    if (typeof values.out === 'string') writeFileSync(values.out, json)
    else process.stdout.write(json)
    return
  }
  if (review.presentation?.localHead || review.subject.kind === 'uncommitted') throw new Error('cannot publish an unpublished review head')
  const host = new URL(review.subject.origin ?? 'https://github.com').host
  const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  if (normaliseRemote(remote).toLowerCase() !== `${host}/${review.subject.repository}`.toLowerCase()) {
    throw new Error('publishing requires the current checkout’s origin to match the review repository and host')
  }
  const api = (args: string[], input?: string) => execFileSync('gh', ['api', '--hostname', host, ...args], {
    encoding: 'utf8', input, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], timeout: 60_000,
  })
  const repo = `repos/${review.subject.repository}`
  const endpoint = format === 'github-check' ? `${repo}/check-runs` : `${repo}/pulls/${review.subject.pullRequest}/reviews`
  if (format === 'inline-review') {
    const target = `${repo}/pulls/${review.subject.pullRequest}`
    const current = JSON.parse(api([target]))
    if (current.state !== 'open' || current.head?.sha !== review.subject.head) throw new Error('the pull request head changed or the PR is closed; review it again before publishing')
    const diff = api(['-H', 'Accept: application/vnd.github.diff', target])
    const problems = inlineProblems(review, diff)
    if (problems.length) throw new Error(problems.join('\n'))
  }
  if (format === 'github-check' && (payload as ReturnType<typeof checkOf> | ReturnType<typeof testingCheckOf>).output.summary.length > 65_535) throw new Error('check summary exceeds GitHub’s limit; use the full report or SARIF')
  const result = JSON.parse(api(['--method', 'POST', endpoint, '--input', '-'], json))
  console.log(JSON.stringify({ id: result.id, url: result.html_url, ...(format === 'inline-review' ? { state: result.state } : { conclusion: result.conclusion }) }))
}
