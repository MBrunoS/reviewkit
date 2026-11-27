// Report profiles (#122, step 2): what a run's purpose and level decide in its report, review.json and checks.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { main as exportMain } from '../../../scripts/review/adapters'
import { main as checkReportMain, lengthWarning } from '../../../scripts/review/check-report'
import { checkRunReview, reviewProblems, type Review } from '../../../scripts/review/check-review'
import { STORED_LEVELS } from '../../../scripts/review/depth'
import { closeoutLines } from '../../../scripts/review/delivery'
import { addFinding } from '../../../scripts/review/findings'
import { renderReport, renderReview } from '../../../scripts/review/report'
import { resolveProfile } from '../../../scripts/review/profiles'
import { reviewPageDoc } from '../../../scripts/review/review-page'
import { mergeSettings } from '../../../scripts/review/settings'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import { getRun, type RunConfig } from '../../../scripts/review/run-records'
import { startRun } from '../../../scripts/review/run-lifecycle'
import { plannedSkips } from '../../../scripts/review/runs'

const root = resolve(__dirname, '../../..')
const fixtures = join(root, 'tests', 'fixtures')

// check-report's command opens its run from the current repository; here it opens the test's database instead.
const opened = vi.hoisted(() => ({ dbPath: '', repoKey: '' }))
vi.mock('../../../scripts/review/run-context', async (original) => ({
  ...(await original<typeof import('../../../scripts/review/run-context')>()),
  openRun: (id: string) => {
    const db = openDb(opened.dbPath)
    const repo = ensureRepo(db, opened.repoKey)
    return { db, repo, run: getRun(db, repo, id)!, root: opened.repoKey }
  },
}))

/** What a command printed and how it ended: its exit code, or the error it threw. */
function capture(command: () => unknown): { out: string; err: string; exit: number | string } {
  let out = ''
  let err = ''
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { out += String(chunk); return true })
  const log = vi.spyOn(console, 'log').mockImplementation((...args) => { out += args.join(' ') + '\n' })
  const error = vi.spyOn(console, 'error').mockImplementation((...args) => { err += args.join(' ') + '\n' })
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args) => { err += args.join(' ') + '\n' })
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Exited(code ?? 0) }) as never)
  const before = process.exitCode
  process.exitCode = undefined
  try {
    command()
    return { out, err, exit: Number(process.exitCode ?? 0) }
  } catch (e) {
    return { out, err, exit: e instanceof Exited ? e.code : `threw: ${(e as Error).message}` }
  } finally {
    process.exitCode = before
    for (const spy of [write, log, error, warn, exit]) spy.mockRestore()
  }
}
class Exited extends Error {
  constructor(readonly code: number) { super(`exit ${code}`) }
}

/** Outputs are long and repeat across levels: each distinct text is written once, and entries refer to it by index. */
function texts() {
  const list: string[] = []
  const ref = (text: string) => {
    if (!list.includes(text)) list.push(text)
    return `#${list.indexOf(text)}`
  }
  return { list, ref }
}

/**
 * Saved reviews: each fixture under reviews-v0.7 and reviews-v0.8 at every stored level (and none),
 * through everything that reads a review.json: its checks, the Markdown view, closeout, the adapters
 * and the web page's labels. A level the schema refuses for a fixture records the refusal. The Lite
 * fixture also comes with a fast-approval verdict, which only a Lite review may carry.
 */
function savedView(ref: (text: string) => string, dir: string): Record<string, unknown> {
  const view: Record<string, unknown> = {}
  const sources: [string, string, Review][] = ['reviews-v0.7', 'reviews-v0.8'].flatMap((folder) =>
    readdirSync(join(fixtures, folder)).filter((name) => name.endsWith('.json')).sort().map((file) =>
      [folder, file, JSON.parse(readFileSync(join(fixtures, folder, file), 'utf8')) as Review] as [string, string, Review]))
  const lite = structuredClone(sources.find(([, file]) => file === 'lite.json')![2])
  lite.verdict.fastApproval = { outcome: 'ready', reasons: [] }
  sources.push(['reviews-v0.7', 'lite.json with a fast approval', lite])
  for (const [folder, name, original] of sources) {
    const file = name.replace(/ .*/, '')
    for (const level of [...STORED_LEVELS, undefined]) {
      const review = structuredClone(original)
      if (level === undefined) delete review.level
      else review.level = level
      const path = join(dir, 'review.json')
      writeFileSync(path, JSON.stringify(review))
      let rendered: string
      try { rendered = renderReview(review) } catch (e) { rendered = `threw: ${(e as Error).message}` }
      const exports = Object.fromEntries(['sarif', 'github-check', 'inline-review'].map((format) => {
        const result = capture(() => exportMain({ positionals: [path], values: { [format]: true } } as never))
        return [format, { ...result, out: ref(result.out) }]
      }))
      const labels = reviewPageDoc(review, null, new Date(0)).labels
      view[`${folder}/${name} ${level ?? 'no level'}`] = {
        problems: reviewProblems(review),
        rendered: ref(rendered),
        matchesSaved: existsSync(join(fixtures, folder, file.replace('.json', '.md'))) ? rendered === readFileSync(join(fixtures, folder, file.replace('.json', '.md')), 'utf8') : null,
        lengthWarning: lengthWarningAt(level, rendered),
        closeout: ref(closeoutLines(review, '/tmp/report.md')),
        exports,
        labels: { ...labels, outcomes: JSON.stringify(labels.outcomes) },
      }
    }
  }
  // A report exactly at Standard's length target gets no warning; one line more does.
  for (const lines of [50, 51]) {
    const report = Array.from({ length: lines }, (_, i) => `- line ${i + 1}`).join('\n') + '\n'
    for (const level of ['standard', 'deep']) view[`length ${lines} lines ${level}`] = { lengthWarning: lengthWarningAt(level, report) }
  }
  return view
}

/** `check report`'s length warning for a code review at a level, or at none. */
const lengthWarningAt = (level: string | undefined, report: string) => lengthWarning(level ? resolveProfile('review', level).report : {}, report)

const settings = mergeSettings({})
const baseConfig: RunConfig = { schema: 1, version: '0', host: null, diffBytes: 1000, subagents: true, stages: settings.stages, models: settings.models }
/** Every Ultra addition on, with a host, so Ultra's notes and stronger verification show. Other levels must ignore them. */
const ultraConfig: RunConfig = {
  ...baseConfig, host: 'claude',
  stages: { ...settings.stages, mutation: true, higherLimits: true, fullCallChains: true, mediumRiskVariants: true, strongVerifier: true, securityLens: true },
}

const SOURCE_LINES = 40
const source = Array.from({ length: SOURCE_LINES }, (_, i) => `export const value${i + 1} = ${i + 1}`).join('\n') + '\n'
const PLAN = '# Plan\n\n## Cases\n- Saving works.\n\n## Needs Deep\n- Retries across services are not traced\n'
const EXPLAIN = '# Explain\n\n## Removed behaviour\n| What | Where | Verdict |\n| --- | --- | --- |\n| Old save | src/values.ts | Replaced |\n| Old retry | src/values.ts | Fewer situations: only on timeout |\n\n## Needs Deep\nnone\n'
const AUDIT = '# Audit\n\n## Untested high-risk cases\nnone\n\n## Needs Deep\n- The cache key ignores the tenant\n'

/** Findings that fill every section past its cap: 2 Blockers, 7 Should fix (cap 5), 4 Test improvements and 5 Follow-ups (cap 3). */
function findingsFor(): { category: 'Blocker' | 'Should fix' | 'Test improvement' | 'Follow-up'; risk: 'H' | 'M' | 'L'; line: number }[] {
  const out: ReturnType<typeof findingsFor> = []
  let line = 1
  for (const [category, count] of [['Blocker', 2], ['Should fix', 7], ['Test improvement', 4], ['Follow-up', 5]] as const) {
    for (let i = 0; i < count; i++) out.push({ category, risk: (['H', 'M', 'L'] as const)[i % 3], line: line++ })
  }
  return out
}

/**
 * Runs: a code review and a QA run at every stored level, under default settings and with every
 * Ultra addition on, rendered with `reviewkit report` (the draft, and the verifier's input) and checked
 * with `check review` and `check report`. A code review renders twice: with findings in every section,
 * and as a trivial report. Runs with every Ultra addition on also state their expected paths, which a
 * QA run's review.json leaves out. Last, some rendered runs are changed behind the renderer's back
 * (report.md edited, a QA run's review.json deleted, the recorded purpose flipped) and checked again.
 */
function runView(ref: (text: string) => string, dir: string): Record<string, unknown> {
  const repo = join(dir, 'repo')
  mkdirSync(join(repo, 'src'), { recursive: true })
  // A global signing setting would make the commits below fail or prompt.
  const git = (...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '--quiet')
  writeFileSync(join(repo, 'src', 'values.ts'), 'export const value0 = 0\n')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Base')
  const base = git('rev-parse', 'HEAD')
  writeFileSync(join(repo, 'src', 'values.ts'), source)
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Values')
  const head = git('rev-parse', 'HEAD')
  opened.dbPath = join(dir, 'state.db')
  opened.repoKey = repo
  const testingCase = JSON.parse(readFileSync(join(fixtures, 'reviews-v0.8', 'testing.json'), 'utf8')) as Review
  const view: Record<string, unknown> = {}
  const runs = new Map<string, { id: string; ws: string }>()
  const withDb = <T>(read: (db: Db, repoId: number) => T): T => {
    const db = openDb(opened.dbPath)
    try { return read(db, ensureRepo(db, repo)) } finally { db.close() }
  }
  const checkReportOf = (id: string, values: Record<string, unknown> = {}) => {
    const result = capture(() => checkReportMain({ positionals: [id], values } as never))
    return { ...result, out: result.out.trim(), err: result.err.trim() }
  }
  let pr = 0
  for (const [configName, config] of [['default', baseConfig], ['ultra additions', ultraConfig]] as const) {
    for (const level of STORED_LEVELS) {
      for (const variant of ['findings', 'trivial', 'testing'] as const) {
        pr++
        const testing = variant === 'testing'
        const db: Db = openDb(opened.dbPath)
        let id: string
        let ws: string
        try {
          const repoId = ensureRepo(db, repo)
          const result = startRun(db, {
            repo: repoId, pr, root: repo, base, mergeBase: base, head, level, incremental: false, previous: null, ...(configName === 'default' ? {} : { scope: { expectedPaths: ['src/**'], outsidePaths: [] } }),
            config: testing ? { ...config, purpose: 'testing' } : config,
            skip: testing ? plannedSkips(resolveProfile('testing', 'standard'), { nearby: { run: true }, execute: { run: true }, handoff: { run: true } }) : { nearby: 'settings turn it off' },
          })
          if (!('started' in result)) throw new Error('expected a new run')
          const run = result.started
          id = run.id
          ws = join(repo, run.workspace)
          mkdirSync(ws, { recursive: true })
          // Ultra's notes name the stages that ran: plan, explain, audit and lenses here.
          for (const stage of testing ? ['plan'] : ['plan', 'explain', 'audit', 'lenses']) {
            db.prepare("INSERT INTO stages (run, stage, state) VALUES (?, ?, 'done') ON CONFLICT (run, stage) DO UPDATE SET state = 'done'").run(run.key, stage)
          }
          writeFileSync(join(ws, 'intent.md'), `# PR #${pr}: Save values\nhttps://github.com/example/values/pull/${pr} — by @test\n`)
          writeFileSync(join(ws, 'plan.md'), PLAN)
          if (!testing) {
            writeFileSync(join(ws, 'explain.md'), EXPLAIN)
            writeFileSync(join(ws, 'audit.md'), AUDIT)
          }
          const details: Record<string, unknown> = {}
          if (variant === 'findings') {
            for (const [i, { category, risk, line }] of findingsFor().entries()) {
              const finding = addFinding(db, repoId, id, {
                category, risk, path: 'src/values.ts', startLine: line, endLine: line, quote: `value${line} = ${line}`, rule: `rule-${i}`, evidence: `Line ${line} sets value${line}.`,
              })
              details[finding.findingId] = {
                title: `Finding ${i + 1}`, what: `Value ${line} is wrong.`, reason: `It breaks case ${line}.`, fix: `Set value${line} again.`,
                evidenceKind: category === 'Blocker' ? 'proof' : 'claim', sourceModels: ['opus'], sourceStages: ['audit'],
                ...(category === 'Should fix' && i === 2 ? { removedBehaviour: [2] } : {}),
                ...(category === 'Should fix' && i === 3 ? { raisedAs: 'Blocker' } : {}),
              }
            }
          }
          const prose = testing
            ? { summary: testingCase.summary!.map((line) => `- ${line}`).join('\n'), cases: testingCase.testing!.cases, manualChecks: testingCase.manualChecks, header: '**Hand-off:** pending, 2 checks for the reviewer' }
            : variant === 'trivial' ? { trivial: 'Trivial: renames a constant.' }
            : { summary: `- Sets every value.\n- Keeps the old save.\n\n## How it's built\n\n| Change | Where | Explained by |\n| --- | --- | --- |\n| Set the values | [src/values.ts:1-${SOURCE_LINES}](https://github.com/example/values/blob/${head}/src/values.ts#L1-L${SOURCE_LINES}) | Intent: set every value |\n`, details, header: '**Hand-off:** pending, 1 check for the reviewer', manualChecks: testingCase.manualChecks!.slice(0, 1) }
          writeFileSync(join(ws, 'report-prose.json'), JSON.stringify(prose))
        } finally {
          db.close()
        }
        runs.set(`${variant} ${level} ${configName}`, { id, ws })
        const attempt = (command: () => string) => { try { return command() } catch (e) { return `threw: ${(e as Error).message}` } }
        const verificationInput = withDb((db, repoId) => attempt(() => renderReport(db, repoId, id, { verificationInput: 'claude' })))
        const draft = withDb((db, repoId) => attempt(() => renderReport(db, repoId, id)))
        const report = existsSync(join(ws, 'report.md')) ? readFileSync(join(ws, 'report.md'), 'utf8').replaceAll(head, '<head>').replaceAll(base, '<base>') : null
        const reviewJson = existsSync(join(ws, 'review.json')) ? readFileSync(join(ws, 'review.json'), 'utf8')
          .replace(/"findingId": "[0-9a-f-]{36}"/g, '"findingId": "<id>"').replaceAll(head, '<head>').replaceAll(base, '<base>') : null
        const checkReview = withDb((db, repoId) => existsSync(join(ws, 'review.json')) ? checkRunReview(db, getRun(db, repoId, id)!) : null)
        const checkReport = checkReportOf(id, variant === 'trivial' ? { trivial: true } : {})
        const review = existsSync(join(ws, 'review.json')) ? JSON.parse(readFileSync(join(ws, 'review.json'), 'utf8')) as Review : undefined
        view[`${variant} ${level} ${configName}`] = {
          verificationInput: ref(verificationInput.replace(/"findingId":"[0-9a-f-]{36}"/g, '"findingId":"<id>"').replace(/"fingerprint":"[0-9a-f]{64}"/g, '"fingerprint":"<sha256>"').replaceAll(head, '<head>').replaceAll(base, '<base>')),
          draft,
          report: report === null ? null : ref(report),
          reviewJson: reviewJson === null ? null : ref(reviewJson),
          checkReview,
          checkReport,
          closeout: review ? ref(closeoutLines(review, '/tmp/report.md').replaceAll(head, '<head>')) : null,
        }
      }
    }
  }
  // Rendered runs, then changed behind the renderer's back: what the checks say about each.
  const drifted = runs.get('findings deep default')!
  writeFileSync(join(drifted.ws, 'report.md'), readFileSync(join(drifted.ws, 'report.md'), 'utf8').replace('- Sets every value.', '- Sets all values.'))
  view['report.md edited after rendering, deep'] = {
    checkReview: withDb((db, repoId) => checkRunReview(db, getRun(db, repoId, drifted.id)!)),
    checkReport: checkReportOf(drifted.id),
  }
  const unexported = runs.get('testing deep default')!
  rmSync(join(unexported.ws, 'review.json'))
  view['QA run without review.json, deep'] = { checkReport: checkReportOf(unexported.id) }
  for (const [key, change] of [['testing standard default', "json_remove(config_json, '$.purpose')"], ['findings standard default', "json_set(config_json, '$.purpose', 'testing')"]] as const) {
    const { id } = runs.get(key)!
    withDb((db, repoId) => db.prepare(`UPDATE runs SET config_json = ${change} WHERE key = ?`).run(getRun(db, repoId, id)!.key))
    view[`${key}, its recorded purpose changed after rendering`] = { checkReview: withDb((db, repoId) => checkRunReview(db, getRun(db, repoId, id)!)), checkReport: checkReportOf(id) }
  }
  return view
}

// The fixture was written from main's report code before report profiles (#122). A change to it is a change
// to what a report, its review.json or its checks say. After an intended change, regenerate it with
// `pnpm vitest run tests/unit/review/report-profiles.test.ts -u` and read the diff.
it('renders and checks every purpose and level the same as before report profiles', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reviewkit-report-profiles-')))
  try {
    const { list, ref } = texts()
    // Temporary paths appear in check output: the fixture says <tmp> instead.
    const fixed = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(dir, '<tmp>'))
    const saved = fixed(savedView(ref, dir))
    const runs = fixed(runView(ref, dir))
    list.splice(0, list.length, ...fixed(list))
    const lines = (entries: string[]) => entries.map((entry) => `  ${entry}`).join(',\n')
    const keyed = (record: Record<string, unknown>) => lines(Object.entries(record).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`))
    const text = `{\n "saved": {\n${keyed(saved)}\n },\n "runs": {\n${keyed(runs)}\n },\n "texts": [\n${lines(list.map((entry) => JSON.stringify(entry)))}\n ]\n}\n`
    expect(JSON.parse(text)).toEqual({ saved, runs, texts: list })
    await expect(text).toMatchFileSnapshot('../../fixtures/profiles/reports.json')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)
