/**
 * The pure parts `run start` is built from (#122, step 3): target parsing,
 * diff capture, routing and the workspace renderers. run-start.test.ts pins
 * the whole command end to end; these pin each part on its own.
 */
import { DEFAULT_CONFIG, mergeConfig } from '../../../scripts/review/config'
import type { Signals } from '../../../scripts/review/signals'
import { captureDiff, changedLines, chooseBaseline, ofKind, parseNumstat, routedFiles, visibleFiles, type ChangedFile } from '../../../scripts/review/start-diff'
import { coverageAt, findEscalation, routeRun, startSkips, unitsTouched } from '../../../scripts/review/start-routing'
import { resolveProfile } from '../../../scripts/review/profiles'
import { TESTING_SKIP_REASON } from '../../../scripts/review/testing'
import { authorsWords, parseCommitLog, parseRange, repositoryUrlOf, resolveLocal, TargetUnresolved, type LocalTarget } from '../../../scripts/review/start-target'
import {
  callersMarkdown, fastApprovalOf, filesMarkdown, intentBlocks, intentMarkdown, leftoverFrom, mobileCheck, mobileLine, trivialBoxTicked,
} from '../../../scripts/review/start-workspace'
import { LEFTOVERS_SHOWN } from '../../../scripts/review/mechanical'
import type { WorkspaceMap } from '../../../scripts/review/workspaces'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const C = 'c'.repeat(40)

describe('target', () => {
  it('parses a range with two dots only', () => {
    expect(parseRange('main..HEAD')).toEqual({ from: 'main', to: 'HEAD' })
    expect(parseRange('a..b..c')).toEqual({ from: 'a', to: 'b..c' })
    expect(parseRange('main...HEAD')).toBeNull()
    expect(parseRange('main')).toBeNull()
  })

  it('parses commit messages from git log, with and without bodies', () => {
    expect(parseCommitLog(`${A}\0Save\0Because.\n\x1e\n${B}\0Fix\0\x1e\n`)).toEqual([
      { sha: A, subject: 'Save', body: 'Because.' },
      { sha: B, subject: 'Fix', body: '' },
    ])
    expect(parseCommitLog('')).toEqual([])
  })

  it('links a GitHub remote, and refuses a local one', () => {
    expect(repositoryUrlOf('git@github.com:example/tasks.git')).toBe('https://github.com/example/tasks')
    expect(repositoryUrlOf('https://github.com/example/tasks.git')).toBe('https://github.com/example/tasks')
    expect(() => repositoryUrlOf('/tmp/tasks')).toThrow(TargetUnresolved)
    expect(() => repositoryUrlOf('.')).toThrow('is not a GitHub repository')
  })

  it("keeps only the author's words of a PR body", () => {
    expect(authorsWords('<!-- This is an auto-generated comment: summary -->Summary<!-- end of auto-generated comment: summary -->\n' +
      '<!-- Fill this in -->\nSaves tasks.\n')).toBe('Saves tasks.')
  })

  describe('resolveLocal', () => {
    const repo = (refs: Record<string, string>, parents: Record<string, string> = {}) => (cmd: string, args: string[]) => {
      const [verb] = args
      if (verb === 'rev-parse') {
        const sha = refs[args.at(-1)!.replace(/\^\{commit\}$/, '')]
        if (!sha) throw new Error('unknown')
        return sha
      }
      if (verb === 'rev-list') return [args.at(-1), parents[args.at(-1)!]].filter(Boolean).join(' ')
      if (verb === 'merge-base') return args[1] === args[2] ? args[1] : parents[args[2]] ?? (() => { throw new Error('none') })()
      if (verb === 'log') return `${B}\0Save\0\x1e\n`
      if (verb === 'remote') return 'git@github.com:example/tasks.git'
      throw new Error(`unexpected ${cmd} ${args.join(' ')}`)
    }

    it('compares a commit with its first parent, and refuses a root commit', () => {
      const sh = repo({ head: B, root: A }, { [B]: A })
      expect(resolveLocal({ commit: 'head' }, sh)).toEqual({
        key: `commit-${B.slice(0, 12)}`, base: A, head: B, commits: [{ sha: B, subject: 'Save', body: '' }], repositoryUrl: 'https://github.com/example/tasks',
      })
      expect(() => resolveLocal({ commit: 'root' }, sh)).toThrow('is a root commit')
      expect(() => resolveLocal({ commit: 'nope' }, sh)).toThrow('nope is not a commit in this repository')
      expect(() => resolveLocal({ commit: '-x' }, sh)).toThrow('"-x" is not a commit')
    })

    it('reviews a range from its merge base, and refuses an empty one', () => {
      const sh = repo({ main: A, topic: B }, { [B]: A })
      expect(resolveLocal({ range: 'main..topic' }, sh)).toMatchObject({ key: `range-${A.slice(0, 12)}-${B.slice(0, 12)}`, base: A, head: B })
      expect(() => resolveLocal({ range: 'topic..topic' }, sh)).toThrow('has no commits: topic is already in topic')
      expect(() => resolveLocal({ range: 'main...topic' }, sh)).toThrow('--range takes <base>..<head>')
    })

    it('snapshots uncommitted work once, and reuses a pinned snapshot', () => {
      const sh = repo({ HEAD: A, [A]: A, [C]: C })
      const taken: string[] = []
      const take = (parent: string, staged: boolean) => { taken.push(`${parent}:${staged}`); return C }
      expect(resolveLocal({ uncommitted: true, staged: true, intent: 'Save' }, sh, undefined, take)).toEqual({
        key: `uncommitted-${C.slice(0, 12)}`, base: A, head: C, commits: [], uncommitted: { staged: true, intent: 'Save' }, repositoryUrl: 'https://github.com/example/tasks',
      })
      expect(taken).toEqual([`${A}:true`])
      expect(resolveLocal({ uncommitted: true, staged: false }, sh, { base: A, head: C }, take)).toMatchObject({ head: C, uncommitted: { staged: false } })
      expect(taken).toHaveLength(1)
    })
  })
})

describe('diff', () => {
  const cfg = mergeConfig({ exclude: ['vendor/'] })
  const numstat = ['3\t1\tsrc/task.ts', '2\t0\tsrc/task.test.ts', '-\t-\tlogo.png', '1\t1\tREADME.md', '4\t0\tvendor/lib.ts', '0\t2\tpnpm-lock.yaml'].join('\0') + '\0'

  it('classifies each changed file and marks the excluded ones', () => {
    const files = parseNumstat(numstat, cfg, ['vendor/'])
    expect(files.map(({ path, kind, excluded }) => `${path} ${kind}${excluded ? ' excluded' : ''}`)).toEqual([
      'src/task.ts source', 'src/task.test.ts test', 'logo.png source', 'README.md docs', 'vendor/lib.ts source excluded', 'pnpm-lock.yaml generated',
    ])
    expect(ofKind(files, 'source').map((f) => f.path)).toEqual(['src/task.ts', 'logo.png'])
    expect(changedLines(ofKind(files, 'source'))).toBe(4)
    expect(visibleFiles(files).map((f) => f.path)).toEqual(['src/task.ts', 'logo.png', 'README.md'])
    expect(routedFiles(files)).toEqual(['src/task.ts', 'src/task.test.ts', 'logo.png', 'README.md'])
  })

  it('asks git for each diff once, tests apart, and skips a diff with no files', () => {
    const calls: string[][] = []
    const diff = (args: string[]) => {
      calls.push(args)
      return args.includes('--numstat') ? numstat : `diff ${args[0]}`
    }
    const capture = captureDiff(diff, A, B, cfg, ['vendor/'])
    expect(capture.sourceDiff).toBe('diff --find-renames=100%')
    expect(capture.testsDiff).toBe('diff --no-renames')
    expect(capture.routingDiff).toBe('diff --find-renames')
    expect(capture.excludedFiles.map((f) => f.path)).toEqual(['vendor/lib.ts'])
    expect(calls.slice(1).map((args) => args.slice(args.indexOf('--') + 1))).toEqual([
      ['src/task.ts', 'logo.png', 'README.md'], ['src/task.test.ts'], ['src/task.ts', 'src/task.test.ts', 'logo.png', 'README.md'],
    ])
    const empty = captureDiff(() => '', A, B, cfg, [])
    expect([empty.sourceDiff, empty.testsDiff, empty.routingDiff]).toEqual(['', '', ''])
  })

  describe('chooseBaseline', () => {
    const last = { id: '7-1', mergeBase: A, head: B }
    const choose = (over: Partial<Parameters<typeof chooseBaseline>[0]> = {}) =>
      chooseBaseline({ last, hasReport: true, mergeBase: A, head: C, isAncestor: () => true, level: undefined, headless: false, ...over })

    it('builds on the last review when its report is there, the merge base is the same and its head is in history', () => {
      expect(choose()).toEqual({ filesGone: false, compatible: last, relevel: false, previous: last })
      expect(choose({ hasReport: false })).toEqual({ filesGone: true, compatible: undefined, relevel: false, previous: undefined })
      expect(choose({ mergeBase: C }).previous).toBeUndefined()
      expect(choose({ isAncestor: () => false }).previous).toBeUndefined()
      expect(choose({ last: undefined })).toEqual({ filesGone: false, compatible: undefined, relevel: false, previous: undefined })
    })

    it('reviews a reviewed head in full when a level is asked for, except headless', () => {
      expect(choose({ head: B, level: 'deep' })).toEqual({ filesGone: false, compatible: last, relevel: true, previous: undefined })
      expect(choose({ head: B, level: 'deep', headless: true })).toMatchObject({ relevel: false, previous: last })
      expect(choose({ head: B })).toMatchObject({ relevel: false, previous: last })
    })
  })
})

describe('routing', () => {
  const small = { files: 1, regions: 1, renames: 0, lines: 2, capped: 0 }
  const route = (over: Partial<Parameters<typeof routeRun>[0]> = {}) =>
    routeRun({ changes: small, riskPaths: ['src/task.ts'], patterns: [], override: undefined, unstated: false, defaultLevel: undefined, renames: [], units: [], shared: [], ...over })

  it('records routing as automatic only when nothing overrode it', () => {
    expect(route()).toMatchObject({ depth: { level: 'lite' }, routing: { source: 'automatic', automatic: 'lite' } })
    expect(route({ override: 'deep' })).toMatchObject({ depth: { level: 'deep' }, routing: { source: 'override', automatic: 'lite' } })
    expect(route({ riskPaths: ['src/auth/session.ts'] })).toMatchObject({ depth: { level: 'deep', risk: true }, routing: { source: 'automatic', automatic: 'deep' } })
  })

  it('runs unstated uncommitted work at Lite, and a QA run at Standard unless overridden', () => {
    expect(route({ unstated: true, override: 'deep', riskPaths: ['src/auth/session.ts'] })).toMatchObject({ depth: { level: 'lite' }, routing: { source: 'override', automatic: 'deep' } })
    expect(route({ defaultLevel: 'standard' })).toMatchObject({ depth: { level: 'standard' }, routing: { source: 'override' } })
    expect(route({ defaultLevel: 'standard', override: 'deep' }).depth.level).toBe('deep')
  })

  it("skips the stages a run's profile doesn't have, and what a headless run never does", () => {
    const effective = { nearby: { run: true }, execute: { run: false, reason: 'off' }, handoff: { run: true } }
    expect(startSkips({ plan: resolveProfile('review', 'standard'), effective, headless: false })).toEqual({ nearby: expect.any(String), execute: 'off' })
    expect(startSkips({ plan: resolveProfile('testing', 'standard'), effective, headless: false })).toEqual({ explain: TESTING_SKIP_REASON, audit: TESTING_SKIP_REASON, nearby: TESTING_SKIP_REASON })
    expect(Object.keys(startSkips({ plan: resolveProfile('review', 'lite'), effective, headless: false }))).toEqual(['plan', 'explain', 'audit', 'execute', 'nearby', 'handoff'])
    expect(startSkips({ plan: resolveProfile('review', 'deep'), effective, headless: true })).toEqual({
      execute: 'headless review does not run PR code', handoff: 'headless Phase A',
    })
  })

  it('places a deleted path by the base map, and sorts units and shared paths', () => {
    const map = (root: string): WorkspaceMap => ({ units: [{ root, name: root, dependencies: [] }], rootPackage: undefined, overrides: [], unmatchedPatterns: [] } as unknown as WorkspaceMap)
    const head = map('packages/b'), base = map('packages/a')
    const rules = { include: [], exclude: [], errors: [] }
    expect(unitsTouched(['packages/b/x.ts', 'packages/a/gone.ts'], { headPaths: new Set(['packages/b/x.ts']), head, base }, rules).units)
      .toEqual(['packages/a', 'packages/b'])
    expect(unitsTouched(['packages/b/x.ts'], { headPaths: new Set(['packages/b/x.ts']), head, base: head }, rules)).toEqual({ units: ['packages/b'], shared: [] })
  })

  describe('findEscalation', () => {
    const lite = { id: '7-1', head: A, level: 'lite', finishedAt: '2026-01-01', coverage: [{ path: 'src/task.ts', lines: [[3, 3]] as [number, number][] }] }
    const escalate = (over: Partial<Parameters<typeof findEscalation>[0]> = {}) => findEscalation({
      finished: [lite], run: { level: 'standard', incremental: false, head: A, override: true }, isAncestor: () => true,
      moved: (run) => coverageAt(run, A, () => ''), ready: () => false, ...over,
    })

    it('links a full deeper review to the Lite run of its head, with that run’s coverage', () => {
      expect(escalate()).toEqual({ run: '7-1', head: A, covered: lite.coverage })
      expect(escalate({ ready: () => true })).toEqual({ run: '7-1', head: A, covered: lite.coverage, readyCovered: lite.coverage })
    })

    it('links nothing to an incremental or Lite run, and nothing when a Lite head is gone', () => {
      expect(escalate({ run: { level: 'standard', incremental: true, head: A, override: true } })).toBeUndefined()
      expect(escalate({ run: { level: 'lite', incremental: false, head: A, override: true } })).toBeUndefined()
      expect(escalate({ moved: () => { throw new Error('gone') } })).toBeUndefined()
    })
  })
})

describe('workspace renderers', () => {
  const file = (path: string, kind: ChangedFile['kind'], excluded = false, add = '1', del = '0'): ChangedFile => ({ path, add, del, kind, excluded })

  it('says which device platforms a change needs and which the author ran', () => {
    const cfg = mergeConfig({ mobileRoot: 'app/' })
    const both = mobileCheck(['app/ios/a.ts', 'app/android/a.ts'], '', cfg, '## Mobile\n- [x] **iOS**\n- [ ] **Android**\n')
    expect(both).toEqual({ required: 'both', ticked: { ios: true, android: false }, missing: ['android'], noSection: false })
    expect(mobileLine(both, true)).toBe('\n> **Mobile:** needs iOS and Android; author ticked iOS. **Not run on: android.**')
    const unknown = mobileCheck(['app/a.ts'], '', cfg, '')
    expect(mobileLine(unknown, true)).toContain('The PR has no Mobile section')
    expect(mobileLine(unknown, false)).toContain('Commit messages carry no device checklist')
    expect(mobileLine(mobileCheck(['src/a.ts'], '', cfg, ''), true)).toBe('')
  })

  it('takes the trivial box only on a full Standard code review in scope', () => {
    const body = '- [x] **Trivial change**'
    const ticked = (over: Partial<Parameters<typeof trivialBoxTicked>[0]> = {}) =>
      trivialBoxTicked({ testing: false, scope: undefined, incremental: false, level: 'standard', cfg: DEFAULT_CONFIG, body, ...over })
    expect(ticked()).toBe(true)
    expect(ticked({ level: 'lite' })).toBe(false)
    expect(ticked({ incremental: true })).toBe(false)
    expect(ticked({ testing: true })).toBe(false)
    expect(ticked({ scope: { expectedPaths: ['docs/**'], outsidePaths: ['src/a.ts'] } })).toBe(false)
    expect(ticked({ body: '- [ ] **Trivial change**' })).toBe(false)
  })

  it('shares one character budget across intent blocks and counts what it cut', () => {
    const blocks = intentBlocks('nonce', 5)
    expect(blocks.block('pr_body', 'PR description', 'abc')).toBe('\n## PR description\n\n<untrusted_pr_body_nonce>\nabc\n</untrusted_pr_body_nonce>')
    expect(blocks.block('issue', 'Issue', 'defg')).toBe('\n## Issue\n\n<untrusted_issue_nonce>\nde\n</untrusted_issue_nonce>')
    expect(blocks.block('issue', 'Issue', 'hij')).toBe('')
    expect(blocks.omitted).toBe(5)
  })

  it('writes a range intent from its commit messages, and a cut note when the budget runs out', () => {
    const local: LocalTarget = {
      key: `range-${A.slice(0, 12)}-${B.slice(0, 12)}`, base: A, head: B, repositoryUrl: 'https://github.com/example/tasks',
      commits: [{ sha: B, subject: 'Save', body: 'Because tasks get lost.' }],
    }
    const intent = intentMarkdown({ view: undefined, local, boundary: 'b0undary', limit: 10, trivialConflicts: [], mobileLine: '', incremental: false, base: A, body: '', issues: [] })
    expect(intent.omitted).toBe('Save\n\nBecause tasks get lost.'.length - 10)
    expect(intent.text.split('\n').slice(0, 2)).toEqual([
      `# Range ${A.slice(0, 12)}..${B.slice(0, 12)}: <untrusted_commit_subject_b0undary>1 commit(s), newest: Save</untrusted_commit_subject_b0undary>`,
      `https://github.com/example/tasks/compare/${A}...${B}`,
    ])
    expect(intent.text).toContain(`\n> Context cut: ${intent.omitted} characters omitted (limit 10).`)
  })

  it('writes an uncommitted intent from --intent, or says there was none', () => {
    const local: LocalTarget = { key: `uncommitted-${C.slice(0, 12)}`, base: A, head: C, commits: [], repositoryUrl: 'https://github.com/x/y', uncommitted: { staged: true, intent: 'Save twice' } }
    const args = { view: undefined, boundary: 'b0undary', limit: 100, trivialConflicts: [], mobileLine: '', incremental: false, base: A, body: '', issues: [] }
    expect(intentMarkdown({ ...args, local }).text).toMatch(/^# Uncommitted changes on a{12}: <untrusted_stated_intent_b0undary>Save twice<\/untrusted_stated_intent_b0undary>\n/)
    expect(intentMarkdown({ ...args, local }).text).toContain('**Staged changes**')
    expect(intentMarkdown({ ...args, local: { ...local, uncommitted: { staged: false } } }).text).toContain('no stated intent')
  })

  it('counts excluded tests in files.md without naming them, and lists units only beyond the root', () => {
    const files = [file('src/a.ts', 'source'), file('src/a.test.ts', 'test', true, '3', '2'), file('vendor/b.ts', 'source', true)]
    const text = filesMarkdown({ label: 'PR #7', files, excludedFiles: files.filter((f) => f.excluded), excluded: ['vendor/', 'src/*.test.ts'], head: B, units: ['.'], shared: [], level: 'lite', boundary: 'b0undary' })
    expect(text).toContain('## Source\n- `src/a.ts` (+1/-0)\n')
    expect(text).toContain('- `vendor/b.ts` (+1/-0)\n- 1 test file(s) (5 lines), not listed')
    expect(text).not.toContain('a.test.ts')
    expect(text).not.toContain('Workspace units touched')
  })

  it('ranks caller candidates and says how many the limit left out', () => {
    const callers = callersMarkdown([{ name: 'saveTask', path: 'src/a.ts', callers: ['lib/x.ts', 'src/b.ts'] }, { name: 'other', path: 'src/c.ts', callers: [] }], ['src/b.ts'], 1)
    expect(callers.omitted).toBe(1)
    expect(callers.text).toBe('- `saveTask` in `src/a.ts`: `src/b.ts`\n- `other` in `src/c.ts`: no matches outside its file\n')
    expect(callers.prefix).toContain('> Context cut: 1 caller candidates omitted (limit 1).')
  })

  it('reads leftovers from git grep, keeping the first few', () => {
    const rows = Array.from({ length: LEFTOVERS_SHOWN + 2 }, (_, i) => `${B}:src/f${i}.ts\0${i + 1}\0loadThing()`)
    const leftover = leftoverFrom('loadThing', [...rows, `${B}:dist/gen.js\u00001\u0000loadThing`].join('\n'), B, (path) => !path.startsWith('dist/'))
    expect(leftover.total).toBe(LEFTOVERS_SHOWN + 2)
    expect(leftover.at).toHaveLength(LEFTOVERS_SHOWN)
    expect(leftover.at[0]).toEqual({ path: 'src/f0.ts', line: 1, text: 'loadThing()' })
    expect(leftoverFrom('x', '', B, () => true)).toEqual({ name: 'x', total: 0, at: [] })
  })

  it('pins what fast approval decides on', () => {
    const signals: Signals = { envVarsAdded: [], envVarsRemoved: [], rules: [], changedSymbols: [] }
    const source = file('src/a.ts', 'source')
    const input = {
      sourceDiff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -3,0 +4,2 @@\n+a\n+b\n', testDiff: '',
      files: [source], visible: [source], excludedFiles: [], removed: [], removedExports: [], scope: undefined, signals, routedPaths: ['src/a.ts'],
      patterns: [], mechanical: undefined, mobileMissing: [], intentOmitted: 0, missingIssueContext: false, incremental: false, draft: false,
      cuts: [], reportCuts: [], ruleErrors: 0, parsedFiles: 1,
    }
    expect(fastApprovalOf(input)).toEqual({
      sourceLines: [{ path: 'src/a.ts', lines: [[4, 5]] }], testLines: [], removedBehaviour: false, riskySignal: false, claimsIncomplete: false, incomplete: false,
    })
    expect(fastApprovalOf({ ...input, routedPaths: ['src/auth/a.ts'] }).riskySignal).toBe(true)
    expect(fastApprovalOf({ ...input, missingIssueContext: true }).claimsIncomplete).toBe(true)
    expect(fastApprovalOf({ ...input, cuts: ['signals context: 3 characters omitted'] }).incomplete).toBe(true)
    expect(fastApprovalOf({ ...input, ruleErrors: 1 }).incomplete).toBe(true)
    expect(fastApprovalOf({ ...input, files: [file('src/a.ts', 'source', false, '0', '4')] }).removedBehaviour).toBe(true)
  })
})
