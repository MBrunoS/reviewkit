/**
 * What `run start` produces, end to end through the bundle, pinned byte for
 * byte (#122, step 3). Each scenario records the command's output, the run it
 * stored (level, skips, config, stages) and every file in its workspace, in
 * tests/fixtures/run-start/<scenario>.txt.
 *
 * The fixtures were generated from run-start.ts before it was split into
 * target, diff, routing and workspace modules, and that split is checked
 * against them. An intended change to what run start writes means
 * regenerating them: `pnpm build && pnpm vitest run tests/unit/review/run-start.test.ts -u`,
 * then reading the fixture diff.
 *
 * Git runs without the machine's global or system config (no commit signing,
 * hooks or default-branch settings leak in), and commits have fixed authors
 * and dates, so their SHAs are the same on every machine. Paths, UUIDs, times and the package version are replaced by
 * placeholders.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import versionInfo from '../../../package.json'
import { repoKey } from '../../../scripts/review/repo'
import { verdictOf } from '../../../scripts/review/check-review'
import { ensureRepo, openDb } from '../../../scripts/review/db'
import { getRun, saveReviewRecord, stagesOf } from '../../../scripts/review/run-records'
import { runEstimateOf } from '../../../scripts/review/history'

const clone = join(__dirname, '..', '..', '..')
const bundle = join(clone, 'dist', 'reviewkit.mjs')
const fixture = (name: string) => join(clone, 'tests', 'fixtures', 'run-start', `${name}.txt`)

const fixed = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
}

let repo: string
let env: NodeJS.ProcessEnv
let transcript: string[]
beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'reviewkit-run-start-')))
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', repo], { env: { ...process.env, ...fixed } })
  mkdirSync(join(repo, 'tmp'))
  env = { ...process.env, ...fixed, TMPDIR: join(repo, 'tmp'), REVIEWKIT_STATE_DB: join(repo, 'state.db'), REVIEWKIT_CONFIG_DIR: join(repo, 'config'),
    CLAUDE_CONFIG_DIR: join(repo, 'claude'), CODEX_HOME: join(repo, 'codex') }
  delete env.REVIEWKIT_SESSION
  // The fixture's own files aren't the work under review.
  writeFileSync(join(repo, '.git', 'info', 'exclude'), 'state.db*\ntmp/\nconfig/\nclaude/\ncodex/\ntools/\npr.json\ncomments.json\nissues/\n')
  transcript = []
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, ...fixed } }).trim()
const put = (path: string, text: string) => {
  mkdirSync(join(repo, path, '..'), { recursive: true })
  writeFileSync(join(repo, path), text)
}
const commit = (message: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) put(path, text)
  git('add', '-A', '--', ...Object.keys(files))
  git('commit', '-qm', message)
  return git('rev-parse', 'HEAD')
}

const lines = (n: number, word: string) => Array.from({ length: n }, (_, i) => `export const ${word}${i} = ${i}\n`).join('')
const BASE_FILES = {
  'src/task.ts': lines(30, 'task'),
  'src/list.ts': lines(30, 'list'),
  'src/auth/session.ts': lines(10, 'session'),
  'src/task.test.ts': "import { task0 } from './task'\n",
  'README.md': '# Tasks\n',
}
const edit = (text: string, at: number[], suffix = 'changed') =>
  text.split('\n').map((line, i) => (at.includes(i) ? `${line} // ${suffix}` : line)).join('\n')

/** A GitHub stand-in: PR 7 from pr.json, review threads from comments.json, issues from issues/<n>.json. */
function mockGh() {
  git('branch', 'base')
  git('remote', 'add', 'origin', '.')
  mkdirSync(join(repo, 'tools'))
  writeFileSync(join(repo, 'tools', 'gh'), [
    '#!/bin/sh',
    'case "$1 $2" in',
    '  "pr view") cat pr.json ;;',
    '  "pr list") exit 0 ;;',
    '  "repo view") echo base ;;',
    '  "api graphql") if [ -f comments.json ]; then cat comments.json; else echo "HTTP 403: no access" >&2; exit 1; fi ;;',
    '  "issue view") n=$(basename "$3"); if [ -f "issues/$n.json" ]; then cat "issues/$n.json"; else exit 1; fi ;;',
    '  *) echo "unexpected gh $*" >&2; exit 1 ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o755 })
  env.PATH = `${join(repo, 'tools')}:${env.PATH}`
  return (head: string, body = 'Save the task.', extra: Record<string, unknown> = {}) => {
    git('update-ref', 'refs/pull/7/head', head)
    writeFileSync(join(repo, 'pr.json'), JSON.stringify({
      number: 7, url: 'https://github.com/example/tasks/pull/7', title: 'Save task', body,
      baseRefName: 'base', headRefName: 'task', headRefOid: head, isDraft: false,
      author: { login: 'test' }, closingIssuesReferences: [], ...extra,
    }))
  }
}

const invoke = (args: string[], input?: string) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, ...args], { encoding: 'utf8', cwd: repo, env, input })

const normalise = (text: string) => text
  .split(repo).join('<repo>')
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
  .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<time>')
  .split(`"${versionInfo.version}"`).join('"<version>"')

const state = <T>(read: (db: ReturnType<typeof openDb>, repoId: number) => T): T => {
  const db = openDb(env.REVIEWKIT_STATE_DB!)
  try { return read(db, ensureRepo(db, repoKey(repo))) } finally { db.close() }
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir).sort().flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? filesUnder(path) : [path]
  })
}

/** Run `run start` and record what it printed. */
function start(...args: string[]) {
  const result = invoke(['run', 'start', ...args])
  transcript.push(`$ reviewkit run start ${args.join(' ')}`, `exit ${result.status}`, '--- stdout', result.stdout.trimEnd(), '--- stderr', result.stderr.trimEnd(), '')
  return result
}

/** Run any other command and record what it printed. */
function command(...args: string[]) {
  const result = invoke(args)
  transcript.push(`$ reviewkit ${args.join(' ')}`, `exit ${result.status}`, '--- stdout', result.stdout.trimEnd(), '--- stderr', result.stderr.trimEnd(), '')
  return result
}

/** The run a successful start printed. */
const startedId = (result: ReturnType<typeof invoke>) => /→ run (\S+), workspace/.exec(result.stdout)![1]

/** Record a run as stored: its row, its stages and every file in its workspace. */
function record(id: string) {
  const { run, stages, estimate } = state((db, repoId) => {
    const run = getRun(db, repoId, id)
    if (!run) throw new Error(`no run ${id}`)
    return { run, stages: stagesOf(db, run.key), estimate: runEstimateOf(db, run.key) }
  })
  const { key: _key, repo: _repo, root: _root, createdAt: _created, finishedAt: _finished, ...row } = run
  // A headless launcher's lease runs from the moment it started.
  if (row.headlessLeaseUntil !== undefined) (row as Record<string, unknown>).headlessLeaseUntil = '<lease>'
  transcript.push(`=== run ${id}`, JSON.stringify(row, null, 2),
    '--- stages', ...stages.map((st) => `${st.stage}: ${st.state}${st.reason ? ` (${st.reason})` : ''}`),
    '--- stored estimate', JSON.stringify(estimate ?? null, null, 2), '')
  // The target folder's own files, such as the state database that owns it.
  const target = join(repo, '.review', run.target)
  for (const name of readdirSync(target).sort()) {
    const path = join(target, name)
    if (!statSync(path).isDirectory()) transcript.push(`--- target file ${name}`, readFileSync(path, 'utf8').trimEnd(), '')
  }
  const ws = join(repo, run.workspace)
  for (const path of filesUnder(ws)) transcript.push(`--- file ${relative(ws, path)}`, readFileSync(path, 'utf8').trimEnd(), '')
}

function refs() {
  transcript.push('=== refs/review', git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/review/'), '')
}

/** Mark a run finished with a report, as a finished review leaves it. */
function finish(id: string) {
  const ws = state((db, repoId) => {
    const run = getRun(db, repoId, id)!
    db.prepare("UPDATE runs SET state = 'finished', finished_at = ? WHERE key = ?").run('2026-01-02T00:00:00.000Z', run.key)
    return join(repo, run.workspace)
  })
  writeFileSync(join(ws, 'report.md'), `# Report of ${id}\n`)
  writeFileSync(join(ws, 'plan.md'), `# Plan of ${id}\n`)
  writeFileSync(join(ws, 'explain.md'), `# Explanation of ${id}\n`)
}

const settings = (json: object) => expect(invoke(['settings', 'set', '--json'], JSON.stringify(json)).status).toBe(0)
const runsApp = () => put('.reviewkit/project.md', '# Project\n\n## Running the app\nRun pnpm start on a free port.\n')

async function pinned(name: string) {
  refs()
  await expect(normalise(transcript.join('\n') + '\n')).toMatchFileSnapshot(fixture(name))
}

describe('run start on a PR, by level', () => {
  let setPr: ReturnType<typeof mockGh>
  beforeEach(() => {
    commit('Base', BASE_FILES)
    setPr = mockGh()
  })

  it('routes a one-line change to Lite automatically', async () => {
    setPr(commit('Save one task', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]) }))
    start('7', '--host', 'claude')
    record('7-1')
    await pinned('pr-auto-lite')
  })

  it('pins fast-approval input for an opted-in automatic Lite PR', async () => {
    settings({ liteFastApproval: true })
    setPr(commit('Save one task', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]), 'src/task.test.ts': "import { task0, task1 } from './task'\n" }))
    start('7', '--host', 'claude')
    record('7-1')
    // A risk-path rule that doesn't compile is reported, and leaves fast approval's input incomplete.
    put('.reviewkit/project.md', '# Project\n\n## Risk paths\n- `(unclosed`\n\n## Shared paths\n- `[bad`\n')
    start('7', '--replace')
    record('7-2')
    await pinned('pr-lite-fast-approval')
  })

  it('routes changes in several places to Standard automatically', async () => {
    setPr(commit('Save tasks and lists', {
      'src/task.ts': edit(BASE_FILES['src/task.ts'], [1, 14, 28]),
      'src/list.ts': edit(BASE_FILES['src/list.ts'], [1, 14, 28]),
      'README.md': '# Tasks\n\nSaves tasks.\n',
    }))
    start('7', '--host', 'codex')
    record('7-1')
    await pinned('pr-auto-standard')
  })

  it('routes a risk path to Deep automatically, and names Ultra', async () => {
    setPr(commit('Change the session', { 'src/auth/session.ts': edit(BASE_FILES['src/auth/session.ts'], [1]) }))
    start('7', '--host', 'claude')
    record('7-1')
    await pinned('pr-auto-deep')
  })

  it('takes level overrides, and --quick as Lite', async () => {
    setPr(commit('Change the session', { 'src/auth/session.ts': edit(BASE_FILES['src/auth/session.ts'], [1]) }))
    start('7', '--lite', '--host', 'claude')
    record('7-1')
    start('7', '--quick', '--replace')
    record('7-2')
    start('7', '--standard', '--replace')
    record('7-3')
    start('7', '--deep', '--standard')
    await pinned('pr-overrides')
  })

  it('waits for confirmation on Ultra, which nothing gives until #161: only cancelling or replacing it', async () => {
    setPr(commit('Save one task', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]) }))
    start('7', '--ultra', '--host', 'claude')
    record('7-1')
    start('7', '--ultra', '--replace')
    record('7-2')
    await pinned('pr-ultra')
  })

  it('takes PR text, linked and referenced issues, review threads and the trivial box into the workspace', async () => {
    const head = commit('Save one task', { 'docs/guide.md': 'Guide\n' })
    setPr(head, '<!-- template guidance -->\nSaves a task.\n\n- [x] **Trivial change**\n\n## Expected paths\n- `docs/**`', {
      closingIssuesReferences: [{ url: 'https://github.com/example/tasks/issues/3' }],
    })
    writeFileSync(join(repo, 'comments.json'), JSON.stringify({ data: { repository: { pullRequest: {
      closingIssuesReferences: { nodes: [{ number: 3, title: 'Write a guide', body: 'We need a guide.', url: 'https://github.com/example/tasks/issues/3' }] },
      reviewThreads: { totalCount: 1, nodes: [{ isResolved: false, isOutdated: false, path: 'docs/guide.md', line: 1, originalLine: 1,
        first: { totalCount: 1, nodes: [{ url: 'https://github.com/example/tasks/pull/7#discussion_r1', body: 'Say more.', authorAssociation: 'MEMBER', author: { __typename: 'User', login: 'alice' } }] },
        last: { nodes: [{ url: 'https://github.com/example/tasks/pull/7#discussion_r1', body: 'Say more.', authorAssociation: 'MEMBER', author: { __typename: 'User', login: 'alice' } }] } }] },
      comments: { totalCount: 0, nodes: [] },
    } } } }))
    start('7', '--standard', '--host', 'claude')
    record('7-1')
    // A PR closing nothing brings the issue its title or branch names, labelled as partial.
    mkdirSync(join(repo, 'issues'))
    writeFileSync(join(repo, 'issues', '12.json'), JSON.stringify({ number: 12, title: 'Big plan', body: 'Section 4.' }))
    rmSync(join(repo, 'comments.json'))
    setPr(head, '', { title: 'Save task (#12, section 4)' })
    start('7', '--standard', '--replace')
    record('7-2')
    await pinned('pr-intent')
  })
})

describe('run start on a PR, across runs', () => {
  let setPr: ReturnType<typeof mockGh>
  beforeEach(() => {
    commit('Base', BASE_FILES)
    setPr = mockGh()
  })

  it('reviews only new commits after a finished review, says when there are none, and all of it with --full or a level', async () => {
    setPr(commit('Save one task', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]) }))
    start('7', '--standard', '--host', 'claude')
    finish('7-1')
    const second = commit('Save another task', { 'src/task.ts': edit(edit(BASE_FILES['src/task.ts'], [3]), [20], 'again') })
    setPr(second)
    start('7')
    record('7-2')
    finish('7-2')
    start('7')
    start('7', '--since-last')
    start('7', '--full')
    record('7-3')
    finish('7-3')
    start('7', '--deep')
    record('7-4')
    await pinned('pr-incremental')
  })

  it('says when the last finished review has no report, and when no review is compatible', async () => {
    setPr(commit('Save one task', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]) }))
    start('7', '--since-last', '--host', 'claude')
    finish('7-1')
    rmSync(join(repo, '.review', 'pr-7', 'runs', '1', 'report.md'))
    setPr(commit('Save another task', { 'src/task.ts': edit(edit(BASE_FILES['src/task.ts'], [3]), [20], 'again') }))
    start('7')
    record('7-2')
    await pinned('pr-incremental-unavailable')
  })

  it('escalates a deeper review of a finished Lite head', async () => {
    setPr(commit('Save one task', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]) }))
    start('7', '--host', 'claude')
    finish('7-1')
    start('7', '--standard')
    record('7-2')
    await pinned('pr-escalation')
  })

  it('escalates to the Lite runs whose fast approval was ready, and covers their lines separately', async () => {
    settings({ liteFastApproval: true })
    const ready = commit('Save one task', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]) })
    setPr(ready)
    start('7', '--host', 'claude')
    const saveLite = (id: string, outcome: 'ready' | 'closer-look', finishedAt: string) => state((db, repoId) => {
      const { key, base, head } = getRun(db, repoId, id)!
      saveReviewRecord(db, key, {
        review: {
          specVersion: '0.6', reviewId: id, phase: 'final', mode: 'interactive', level: 'lite',
          subject: { repository: 'example/tasks', kind: 'pullRequest', pullRequest: 7, base, head },
          verdict: { ...verdictOf([]), producedBy: { tool: 'reviewkit', version: '0.2.0' }, fastApproval: { outcome, reasons: outcome === 'ready' ? [] : ['unchecked-claim'] } },
          findings: [], provenance: {},
        } as never,
        title: 'Save task', prose: {}, stageNotes: [], scopeUnknown: false,
      })
      db.prepare("UPDATE runs SET state = 'finished', finished_at = ? WHERE key = ?").run(finishedAt, key)
    })
    saveLite('7-1', 'ready', '2026-01-02T00:00:00.000Z')
    setPr(commit('Save lists', { 'src/list.ts': edit(BASE_FILES['src/list.ts'], [3]) }))
    start('7')
    saveLite('7-2', 'closer-look', '2026-01-03T00:00:00.000Z')
    start('7', '--standard', '--full')
    record('7-3')
    await pinned('pr-escalation-ready')
  })

  it('refuses to start while a run of the head is preparing, or a headless launcher holds it', async () => {
    setPr(commit('Save one task', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]) }))
    start('7', '--host', 'claude')
    const set = (sql: string) => state((db, repoId) => db.prepare(sql).run(getRun(db, repoId, '7-1')!.key))
    set("UPDATE runs SET state = 'preparing' WHERE key = ?")
    start('7')
    start('7', '--join')
    set(`UPDATE runs SET state = 'active', headless_lease_until = ${Date.UTC(2100, 0, 1)} WHERE key = ?`)
    start('7')
    start('7', '--join')
    await pinned('pr-refused-active')
  })

  it('refuses a head that shares no history with the base, and warns when the base is gone or the fetched head differs', async () => {
    const head = commit('Save one task', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]) })
    // A head fetched from GitHub that differs from what it reported: warned, and the fetched head reviewed.
    setPr(head)
    writeFileSync(join(repo, 'pr.json'), readFileSync(join(repo, 'pr.json'), 'utf8').replace(head, 'f'.repeat(40)))
    start('7', '--host', 'claude')
    record('7-1')
    // A stacked PR whose base branch was deleted: diffed against the default branch.
    setPr(head, 'Save the task.', { baseRefName: 'gone' })
    start('7', '--standard', '--replace')
    record('7-2')
    // A head with no history in common with the base.
    git('checkout', '-q', '--orphan', 'rewritten')
    const orphan = commit('Rewritten', { 'src/other.ts': 'export const other = 1\n' })
    setPr(orphan)
    start('7', '--replace')
    await pinned('pr-fetch-edges')
  })

  it('refuses a second run of the same head, joins it with --join and replaces it with --replace', async () => {
    setPr(commit('Save one task', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]) }))
    start('7', '--host', 'claude')
    start('7')
    start('7', '--join')
    start('7', '--replace')
    record('7-2')
    start('7', '--replace-run', '7-2', '--standard')
    record('7-3')
    start('7', '--join', '--replace')
    await pinned('pr-join-replace')
  })

  it('leaves excluded files out of the diffs, for this run only', async () => {
    put('.reviewkit/config.json', JSON.stringify({ exclude: ['^src/list[.]ts$'] }))
    setPr(commit('Save tasks', {
      'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]),
      'src/list.ts': edit(BASE_FILES['src/list.ts'], [3]),
      'README.md': '# Tasks\n\nMore.\n',
      'src/task.test.ts': "import { task1 } from './task'\n",
    }))
    start('7', '--exclude', 'README.md', '--exclude', 'src/*.test.ts', '--host', 'claude')
    record('7-1')
    start('7', '--exclude', '/abs')
    start('7', '--standard', '--replace')
    record('7-2')
    await pinned('pr-exclude')
  })

  it('says which device platforms a mobile change needs and which the author ran', async () => {
    commit('Mobile config', { '.reviewkit/config.json': JSON.stringify({ mobileRoot: 'apps/mobile/' }), 'apps/mobile/ios/app.ts': 'export const ios = 1\n' })
    git('branch', '-f', 'base')
    const head = commit('Change both platforms', { 'apps/mobile/ios/app.ts': 'export const ios = 2\n', 'apps/mobile/android/app.ts': 'export const android = 2\n' })
    setPr(head, 'Both.\n\n## Mobile\n- [x] **iOS**\n- [ ] **Android**\n')
    start('7', '--host', 'claude')
    record('7-1')
    setPr(head, 'No section.')
    start('7', '--replace')
    record('7-2')
    await pinned('pr-mobile')
  })

  it('counts a mechanical rename once and writes mechanical.md', async () => {
    const callers = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`src/use${i}.ts`, `import { loadThing } from './thing'\n\nexport const v${i} = loadThing(${i})\n`]))
    commit('Callers', { ...callers, 'src/thing.ts': 'export function loadThing(input) {\n  return input\n}\n', 'docs/thing.md': 'Call loadThing.\n' })
    git('branch', '-f', 'base')
    const renamed = Object.fromEntries(Object.entries(callers).map(([path, text]) => [path, text.replaceAll('loadThing', 'fetchThing')]))
    renamed['src/use3.ts'] = renamed['src/use3.ts'].replace('(3)', '(33)')
    setPr(commit('Rename loadThing', { ...renamed, 'src/thing.ts': 'export function fetchThing(input) {\n  return input\n}\n' }))
    start('7', '--host', 'claude')
    record('7-1')
    // An old name left only in excluded files isn't a leftover.
    start('7', '--exclude', 'docs/', '--replace')
    record('7-2')
    await pinned('pr-mechanical')
  })

  it('starts a QA run at Standard over the whole change, after a finished code review', async () => {
    runsApp()
    git('add', '.reviewkit')
    git('commit', '-qm', 'Notes')
    git('branch', '-f', 'base')
    settings({ stages: { execute: false } })
    setPr(commit('Save one task', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]) }))
    start('7', '--host', 'claude')
    finish('7-1')
    setPr(commit('Save another task', { 'src/task.ts': edit(edit(BASE_FILES['src/task.ts'], [3]), [20], 'again') }))
    start('7', '--qa')
    record('7-2')
    start('7', '--qa', '--lite')
    start('7', '--join')
    start('7', '--qa', '--join')
    await pinned('pr-qa')
  })
})

describe('run start on local targets', () => {
  beforeEach(() => {
    commit('Base', BASE_FILES)
    git('remote', 'add', 'origin', 'https://github.com/example/tasks.git')
  })

  it('reviews a commit against its parent, and a range from its merge base', async () => {
    const first = commit('Save one task\n\nBecause tasks get lost.', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]) })
    const second = commit('Save lists', { 'src/list.ts': edit(BASE_FILES['src/list.ts'], [3, 12, 24]), 'src/task.test.ts': "import { task3 } from './task'\n" })
    start('--commit', first, '--host', 'claude')
    record(`commit-${first.slice(0, 12)}-1`)
    const base = git('rev-parse', `${first}^`)
    start('--range', `${base}..${second}`, '--host', 'claude')
    record(`range-${base.slice(0, 12)}-${second.slice(0, 12)}-1`)
    start('--commit', second, '--deep', '--host', 'claude')
    record(`commit-${second.slice(0, 12)}-1`)
    await pinned('local-commit-range')
  })

  it('refuses what a commit or range review cannot do', async () => {
    const head = commit('Save one task', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]) })
    const root = git('rev-list', '--max-parents=0', 'HEAD')
    start('--commit', head, '--full')
    start('--commit', head, '--since-last')
    start('--commit', head, '--range', `${root}..${head}`)
    start('--commit', root)
    start('--commit', 'nope')
    start('--range', `${root}...${head}`)
    start('--range', `${head}..${root}`)
    start('--commit', head, '--staged')
    start('7', '--uncommitted')
    start('--uncommitted', '--intent', 'two\nlines')
    start('--uncommitted', '--standard')
    start('--uncommitted')
    await pinned('local-refusals')
  })

  it('refuses a range without common history, and a repository without a GitHub origin', async () => {
    const head = commit('Save one task', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]) })
    git('checkout', '-q', '--orphan', 'unrelated')
    const orphan = commit('Unrelated', { 'src/other.ts': 'export const other = 1\n' })
    git('checkout', '-q', 'main')
    start('--range', `${orphan}..${head}`)
    git('remote', 'set-url', 'origin', join(repo, 'elsewhere'))
    start('--commit', head)
    git('remote', 'remove', 'origin')
    start('--commit', head)
    await pinned('local-edges')
  })

  it('reviews a snapshot of uncommitted work, at Lite without --intent, and only the index with --staged', async () => {
    put('src/task.ts', edit(BASE_FILES['src/task.ts'], [3]))
    put('src/new.ts', 'export const fresh = 1\n')
    record(startedId(start('--uncommitted', '--host', 'claude')))
    git('add', 'src/task.ts')
    record(startedId(start('--uncommitted', '--staged', '--intent', 'Save the task twice', '--standard', '--host', 'claude')))
    // The same work again, now with a stated intent: one active run per snapshot.
    start('--uncommitted', '--intent', 'Save the task', '--host', 'claude')
    record(startedId(start('--uncommitted', '--intent', 'Save the task', '--replace', '--host', 'claude')))
    await pinned('local-uncommitted')
  })
})

describe('run start from a subdirectory', () => {
  // Regression tests, not characterization: before git ran from the top of the
  // repository, a start from src/auth diffed and routed only src/auth.
  beforeEach(() => {
    commit('Base', BASE_FILES)
    git('remote', 'add', 'origin', 'https://github.com/example/tasks.git')
  })

  /** Start a run from `dir` under the repository and return what it captured and routed. */
  function capturedFrom(dir: string, ...args: string[]) {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, 'run', 'start', ...args, '--host', 'claude'],
      { encoding: 'utf8', cwd: join(repo, dir), env })
    expect(result.status, result.stderr).toBe(0)
    const run = state((db, repoId) => getRun(db, repoId, startedId(result))!)
    const ws = join(repo, run.workspace)
    const file = (name: string) => readFileSync(join(ws, name), 'utf8')
    const meta = JSON.parse(file('meta.json'))
    return {
      head: run.head, base: run.base, level: run.level, depth: meta.depth, diffBytes: meta.diffBytes,
      source: file('source.diff'), tests: file('tests.diff'), files: file('files.md'), callers: file('callers.md'),
    }
  }

  /** The same start from the top and from src/auth captures the same change. */
  function sameFromSubdirectory(...args: string[]) {
    const fromTop = capturedFrom('.', ...args)
    const fromSub = capturedFrom('src/auth', ...args, '--replace')
    expect(fromSub).toEqual(fromTop)
    for (const path of ['src/task.ts', 'src/auth/session.ts']) expect(fromSub.source).toContain(`+++ b/${path}`)
    expect(fromSub.tests).toContain('+++ b/src/task.test.ts')
    return fromSub
  }

  it('reviews all uncommitted work, untracked files included', () => {
    put('src/task.ts', edit(BASE_FILES['src/task.ts'], [3]))
    put('src/auth/session.ts', edit(BASE_FILES['src/auth/session.ts'], [1]))
    put('src/task.test.ts', "import { task0, task3 } from './task'\n")
    put('src/new.ts', 'export const fresh = task3\n')
    put('src/auth/token.ts', 'export const token = 1\n')
    const captured = sameFromSubdirectory('--uncommitted')
    for (const path of ['src/new.ts', 'src/auth/token.ts']) expect(captured.source).toContain(`+++ b/${path}`)
  })

  it('reviews everything staged with --staged, and only that', () => {
    put('src/task.ts', edit(BASE_FILES['src/task.ts'], [3]))
    put('src/auth/session.ts', edit(BASE_FILES['src/auth/session.ts'], [1]))
    put('src/task.test.ts', "import { task0, task3 } from './task'\n")
    put('src/list.ts', edit(BASE_FILES['src/list.ts'], [3]))
    git('add', 'src/task.ts', 'src/auth/session.ts', 'src/task.test.ts')
    const captured = sameFromSubdirectory('--uncommitted', '--staged')
    expect(captured.source).not.toContain('src/list.ts')
  })

  it('reviews a whole commit', () => {
    const head = commit('Save one task and the session', {
      'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]),
      'src/auth/session.ts': edit(BASE_FILES['src/auth/session.ts'], [1]),
      'src/task.test.ts': "import { task0, task3 } from './task'\n",
    })
    const captured = sameFromSubdirectory('--commit', head)
    expect(captured.head).toBe(head)
  })
})

describe('run start for a headless review', () => {
  it('starts a headless run with its own skips and session, writes the workspace and hands it to the agent', async () => {
    commit('Base', BASE_FILES)
    const setPr = mockGh()
    // An agent that does nothing: the launcher's run start is what this pins.
    writeFileSync(join(repo, 'tools', 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    // In CI, a headless review needs an API key (#161); this fixture's agent takes any.
    env.ANTHROPIC_API_KEY = 'fixture-key'
    setPr(commit('Save one task', { 'src/task.ts': edit(BASE_FILES['src/task.ts'], [3]) }))
    command('review', '7', '--headless', '--host', 'claude', '--json')
    record('7-1')
    setPr(commit('Change the session', { 'src/auth/session.ts': edit(BASE_FILES['src/auth/session.ts'], [1]) }))
    command('review', '7', '--headless', '--host', 'claude', '--json', '--deep')
    record('7-2')
    await pinned('headless')
  })
})

describe('run start with no target, and its refusals', () => {
  it('picks the uncommitted work, or the commits since the default branch', async () => {
    const main = commit('Base', BASE_FILES)
    git('remote', 'add', 'origin', 'https://github.com/example/tasks.git')
    mkdirSync(join(repo, 'tools'))
    writeFileSync(join(repo, 'tools', 'gh'), '#!/bin/sh\necho \'no pull requests found for branch "main"\' >&2\nexit 1\n', { mode: 0o755 })
    env.PATH = `${join(repo, 'tools')}:${env.PATH}`
    git('update-ref', 'refs/remotes/origin/main', main)
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    start('--host', 'claude')
    put('src/task.ts', edit(BASE_FILES['src/task.ts'], [3]))
    start('--host', 'claude')
    git('add', 'src/task.ts')
    git('commit', '-qm', 'Save one task')
    start('--host', 'claude')
    start('--intent', 'Nothing staged')
    await pinned('no-target')
  })

  it('refuses malformed options before looking anything up', async () => {
    for (const args of [
      ['7', '--full', '--since-last'], ['7', '--lite', '--deep'], ['7', '--host', 'gpt'], ['0'], ['7', '8'],
      ['7', '--join', '--replace'], ['7', '--replace-run', 'nope'], ['7', '--session', 'nope'], ['7', '--qa'],
    ]) start(...args)
    runsApp()
    for (const args of [['7', '--qa', '--ultra'], ['7', '--qa', '--since-last'], ['--uncommitted', '--qa']]) start(...args)
    await pinned('refusals')
  })
})
