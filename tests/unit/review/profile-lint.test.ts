// Run profiles (#122): no module outside profiles.ts and `run start` checks a run's purpose or
// compares its level to a literal. Every such decision is a field of the run's profile.
//
// The check parses each module with the TypeScript compiler and looks at the syntax, so a
// comment, a string in a message or a renamed variable neither trips nor dodges it. Exceptions
// are the ALLOWED list below: each names its file, its rule and the exact code, and says why.
// An exception that no longer matches anything fails the test too, so the list can't go stale.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'

const root = resolve(__dirname, '../../..')

/** Where branching on purpose and level belongs: the profiles, and `run start`, which resolves the profile from its flags. */
const OWNERS = ['scripts/review/profiles.ts', 'scripts/review/run-start.ts', /^scripts\/review\/start-[a-z]+\.ts$/]

const LEVELS = new Set(['lite', 'standard', 'deep', 'ultra', 'quick'])
const PURPOSES = new Set(['review', 'testing'])
/** Helpers that decided from the purpose or level before profiles did. Calling or naming one again brings the branch back. */
const RETIRED = new Set([
  'deepWorkflow', 'explanationLayout', 'inlineExplanationBefore86', 'isTestingRun', 'isTestingReview', 'notTestingSql', 'codeReviewRuns',
  'testingSkips', 'TESTING_SKIPS', 'LITE_SKIPS', 'HEADLESS_CLAUDE_EFFORT', 'deeperThanLite',
])
/**
 * What may be called with a run's level (`run.level`): the profile lookups; naming, validating or
 * showing a level; comparing with past runs at the same level; and a SQL statement storing it.
 */
const TAKES_LEVEL = new Set(['profileOf', 'levelTraits', 'resolveProfile', 'runReportProfile', 'isStoredLevel', 'levelName', 'esc', 'String', 'compareToUsual', 'matches'])
const isSqlBind = (call: ts.CallExpression) => ts.isPropertyAccessExpression(call.expression) && ['get', 'run', 'all'].includes(call.expression.name.text) &&
  ts.isCallExpression(call.expression.expression) && nameOf(call.expression.expression.expression) === 'prepare'

export type Rule =
  | 'purpose check' | 'purpose literal' | 'level literal' | 'case on a level or purpose' | 'list of levels or purposes'
  | 'map keyed by level or purpose' | 'indexed by level' | 'retired helper' | 'testing flag' | 'helper called with a level'

export interface Hit { file: string; line: number; rule: Rule; code: string }

const literalText = (node: ts.Node): string | undefined =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : undefined
const isLevelOrPurpose = (node: ts.Node) => { const t = literalText(node); return t !== undefined && (LEVELS.has(t) || PURPOSES.has(t)) }
const nameOf = (node: ts.Node): string | undefined =>
  ts.isIdentifier(node) ? node.text : ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isElementAccessExpression(node) ? literalText(node.argumentExpression) : undefined
/** `level`, `run.level`, `start.level`, `run['level']`, through `as` casts and parentheses. */
const isLevelRead = (node: ts.Node): boolean => {
  while (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) node = node.expression
  return nameOf(node) === 'level' && !ts.isStringLiteral(node)
}
const isRunLevelRead = (node: ts.Node): boolean => {
  while (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) node = node.expression
  return (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && nameOf(node) === 'level'
}
const propertyKey = (name: ts.PropertyName): string | undefined =>
  ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name) ? name.text : undefined
const EQUALITY = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken])

/** Every place in `source` that decides from a run's purpose or level. */
export function branches(file: string, source: string): Hit[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const hits: Hit[] = []
  const hit = (node: ts.Node, rule: Rule) => hits.push({ file, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, rule, code: node.getText(sf).replace(/\s+/g, ' ') })
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && EQUALITY.has(node.operatorToken.kind)) {
      for (const side of [node.left, node.right]) {
        const name = nameOf(side)
        if (name === 'purpose' || (ts.isIdentifier(side) && side.text === 'TESTING_PURPOSE')) hit(node, 'purpose check')
        const text = literalText(side)
        if (text !== undefined && PURPOSES.has(text)) hit(node, 'purpose literal')
        if (text !== undefined && LEVELS.has(text)) hit(node, 'level literal')
      }
    }
    if (ts.isCaseClause(node) && isLevelOrPurpose(node.expression)) hit(node.expression, 'case on a level or purpose')
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ['includes', 'indexOf', 'has', 'some', 'find'].includes(node.expression.name.text)) {
      let receiver: ts.Expression = node.expression.expression
      if (ts.isNewExpression(receiver) && receiver.arguments?.length) receiver = receiver.arguments[0]
      if (ts.isArrayLiteralExpression(receiver) && receiver.elements.some(isLevelOrPurpose)) hit(node, 'list of levels or purposes')
    }
    if (ts.isObjectLiteralExpression(node)) {
      const keys = node.properties.flatMap((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name ? [propertyKey(p.name)] : [])
      if (keys.filter((k) => k !== undefined && LEVELS.has(k)).length >= 2 || keys.filter((k) => k !== undefined && PURPOSES.has(k)).length >= 2) hit(node, 'map keyed by level or purpose')
    }
    if (ts.isElementAccessExpression(node) && isLevelRead(node.argumentExpression)) hit(node, 'indexed by level')
    if (ts.isIdentifier(node) && RETIRED.has(node.text)) hit(node, 'retired helper')
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertySignature(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) &&
        node.name && ts.isIdentifier(node.name) && /^(?:is)?[Tt]esting$/.test(node.name.text)) {
      const init = 'initializer' in node ? node.initializer : undefined
      const type = 'type' in node ? node.type : undefined
      if ((init && !ts.isObjectLiteralExpression(init)) || (!init && (!type || type.kind === ts.SyntaxKind.BooleanKeyword))) hit(node, 'testing flag')
    }
    if (ts.isShorthandPropertyAssignment(node) && /^(?:is)?[Tt]esting$/.test(node.name.text)) hit(node, 'testing flag')
    if (ts.isCallExpression(node) && node.arguments.some(isRunLevelRead)) {
      const callee = nameOf(node.expression)
      if (!isSqlBind(node) && (!callee || !TAKES_LEVEL.has(callee))) hit(node, 'helper called with a level')
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hits
}

/**
 * The exceptions, each with why. `code` is the flagged node's text, whitespace collapsed; it
 * must match exactly, so an edit to an excepted line has to be looked at again.
 */
const ALLOWED: { file: string; rule: Rule; code: string; why: string }[] = [
  // Parsing the CLI's level flags: `--quick` is a deprecated alias for `--lite`.
  { file: 'scripts/review/depth.ts', rule: 'level literal', code: "f !== 'quick'", why: 'the level flags: --quick is a hidden alias' },
  { file: 'scripts/review/depth.ts', rule: 'level literal', code: "set[0] === 'quick'", why: 'the level flags: --quick warns' },
  { file: 'scripts/review/cli.ts', rule: 'map keyed by level or purpose', code: '{ lite: flag, standard: flag, deep: flag, ultra: flag, quick: flag }', why: 'the level flags parseArgs accepts' },
  // Which level flags `run start --qa` accepts: validating the CLI's options, before any profile exists.
  { file: 'scripts/review/testing.ts', rule: 'level literal', code: "values.level === 'lite'", why: '--qa refuses the --lite flag' },
  { file: 'scripts/review/testing.ts', rule: 'level literal', code: "values.level === 'ultra'", why: '--qa refuses the --ultra flag' },
  // Decoding stored settings: `quick` keys from before Lite load as `lite`.
  { file: 'scripts/review/settings.ts', rule: 'level literal', code: "key !== 'quick'", why: 'settings files from before Lite' },
  { file: 'scripts/review/settings.ts', rule: 'level literal', code: "key === 'quick'", why: 'settings files from before Lite' },
  // The reviewer's settings keyed by level: a value the user sets per level, read for the run's level, not a branch.
  { file: 'scripts/review/settings.ts', rule: 'indexed by level', code: 'budget.limits[level as BudgetLevel]', why: "the user's per-level limits" },
  { file: 'scripts/review/settings.ts', rule: 'indexed by level', code: 'budget.tokens[level]', why: "reading the user's per-level token budgets" },
  { file: 'scripts/review/settings.ts', rule: 'map keyed by level or purpose', code: '{ additionalFiles: 5, leads: 2, probes: 6, checks: 8, ...DEFAULT_CONTEXT_LIMITS, lite: { additionalFiles: 2 }, standard: { additionalFiles: 3, leads: 1 } }', why: "the default per-level limits, which the user's settings override" },
  { file: 'scripts/review/stage-spec.ts', rule: 'indexed by level', code: 'settings.budget.tokens[run.level as BudgetLevel]', why: "the user's per-level token budget" },
  { file: 'scripts/review/stage-spec.ts', rule: 'helper called with a level', code: 'limitsFor(settings.budget, run.level, ultra?.higherLimits)', why: "the user's per-level limits; the raise is the profile's `additions`" },
  // Counting by level in stats: one bucket per level, not a decision.
  { file: 'scripts/review/lite-misses.ts', rule: 'helper called with a level', code: 'Object.hasOwn(counts, run.level)', why: 'stats count runs per level' },
  { file: 'scripts/review/lite-misses.ts', rule: 'indexed by level', code: 'counts[run.level as ReviewLevel]', why: 'stats count runs per level' },
  { file: 'scripts/review/stats-export.ts', rule: 'indexed by level', code: 'counts[level]', why: 'stats show each level\'s share' },
]

const owned = (file: string) => OWNERS.some((owner) => typeof owner === 'string' ? owner === file : owner.test(file))

/** Every module the rule covers: scripts/review/*.ts and everything under scripts/tui, but the owners. */
function covered(): string[] {
  const review = readdirSync(join(root, 'scripts/review')).filter((name) => name.endsWith('.ts')).map((name) => `scripts/review/${name}`)
  const tui = (readdirSync(join(root, 'scripts/tui'), { recursive: true }) as string[])
    .filter((name) => /\.tsx?$/.test(name)).map((name) => relative(root, join(root, 'scripts/tui', name)).split('\\').join('/'))
  return [...review, ...tui].filter((file) => !owned(file)).sort()
}

const allowed = (hit: Hit) => ALLOWED.some((a) => a.file === hit.file && a.rule === hit.rule && a.code === hit.code)
const unexplained = (hits: Hit[]) => hits.filter((hit) => !allowed(hit)).map(({ file, line, rule, code }) => `${file}:${line} ${rule}: ${code}`)
const scan = (file: string, source = readFileSync(join(root, file), 'utf8')) => branches(file, source)

describe('purpose and level branches live in the profiles', () => {
  it('covers every module but the profiles and run start', () => {
    const files = covered()
    expect(files.length).toBeGreaterThan(60)
    expect(files).toContain('scripts/review/stage.ts')
    expect(files).toContain('scripts/tui/source.ts')
    expect(files.some((file) => file.startsWith('scripts/tui/screens/'))).toBe(true)
    expect(files.filter((file) => /profiles|run-start|start-[a-z]+\.ts/.test(file))).toEqual([])
  })

  it('finds no module outside them that checks the purpose or compares the level to a literal', () => {
    expect(unexplained(covered().flatMap((file) => scan(file)))).toEqual([])
  })

  it('has no exception that matches nothing', () => {
    const hits = covered().flatMap((file) => scan(file))
    const unused = ALLOWED.filter((a) => !hits.some((hit) => hit.file === a.file && hit.rule === a.rule && a.code === hit.code))
    expect(unused).toEqual([])
  })

  it('reads the profiles themselves as branching, so the check is not vacuous', () => {
    expect(scan('scripts/review/profiles.ts').length).toBeGreaterThan(5)
  })
})

describe('mutations: a branch brought back outside the profiles fails the check', () => {
  /** The check over `file` with `find` replaced by `put` (or `put` appended): what it finds that it didn't before. */
  function mutated(file: string, put: string, find?: string): string[] {
    const source = readFileSync(join(root, file), 'utf8')
    if (find !== undefined) expect(source, `${file} no longer contains the code this mutation replaces`).toContain(find)
    const changed = find === undefined ? `${source}\n${put}\n` : source.replace(find, put)
    return unexplained(branches(file, changed))
  }

  it.each([
    ['a level compared to a literal', 'scripts/review/stage.ts', "run.level === 'ultra' ? { mutationCheck", 'profileOf(run).additions ? { mutationCheck'],
    ['a purpose compared to its value', 'scripts/review/state.ts', "run.config?.purpose !== 'testing') completeReview", 'countsAsReview(run)) completeReview'],
    ['a purpose compared to the constant', 'scripts/review/findings.ts', 'if (run.config?.purpose === TESTING_PURPOSE) throw', 'if (!profile.codeFindings) throw'],
    ['a stored level compared in history', 'scripts/review/lite-misses.ts', "newest.level !== 'lite'", '!levelTraits(newest.level).recordsCoverage'],
    ['a list of levels', 'scripts/review/headless.ts', "['standard', 'lite', 'quick'].includes(run.level)", 'levelTraits(run.level).perStageSessions'],
    ['a set of levels', 'scripts/review/headless.ts', "new Set(['standard', 'lite']).has(run.level)", 'levelTraits(run.level).perStageSessions'],
    ['a map keyed by level, indexed by the run\'s', 'scripts/review/headless.ts', "const EFFORT: Record<string, string> = { standard: 'medium' }\nexport const effortOf = (run: Run) => EFFORT[run.level]"],
    ['a rank of levels', 'scripts/review/lite-misses.ts', 'const RANK = { lite: 0, standard: 1, deep: 2, ultra: 3 }'],
    ['a level\'s helper brought back', 'scripts/review/lite-misses.ts', 'deeperThanLite(run.level)', 'levelTraits(run.level).escalates'],
    ['a switch on the level', 'scripts/review/revert-job.ts', "export function off(run: Run) { switch (run.level) { case 'lite': return 'no' } }"],
    ['a retired helper called again', 'scripts/review/stage-spec.ts', "deepWorkflow(run.level) ? 'explainDeep' : 'explain'", 'profile.explainer.role'],
    ['isTestingRun brought back', 'scripts/review/lifecycle.ts', 'if (isTestingRun(run)) return', 'if (!countsAsReview(run)) return'],
    ['a helper given the run\'s level', 'scripts/review/report.ts', 'enabledLenses(run.level, run.config?.stages)', 'enabledLenses(run)'],
    ['a testing flag', 'scripts/review/stage.ts', 'export const status = (testing: boolean) => testing'],
    ['a testing flag in an object', 'scripts/review/report.ts', 'const options = { testing: profile.codeFindings === false }'],
    ['a purpose check in the TUI', 'scripts/tui/model.ts', "review.purpose === 'testing'", '!reviewReportProfile(review).codeFindings'],
    ['a level check in a TUI screen', 'scripts/tui/screens/RunPicker.tsx', "export const deep = (run: { level: string }) => run.level === 'deep'"],
    ['a level as a template literal', 'scripts/review/estimate.ts', 'export const ultra = (level: string) => level === `ultra`'],
    ['an excepted line edited', 'scripts/review/testing.ts', "values.level === 'deep'", "values.level === 'ultra'"],
  ] as [string, string, string, string?][])('%s', (_what, file, put, find) => {
    expect(mutated(file, put, find).length).toBeGreaterThan(0)
  })

  it('a new module is checked as soon as it exists', () => {
    expect(unexplained(branches('scripts/review/new-purpose.ts', "export const docs = (run: { config?: { purpose?: string } }) => run.config?.purpose === 'docs'"))).toHaveLength(1)
  })

  it('a comment or a message naming a level is not a branch', () => {
    expect(branches('scripts/review/x.ts', "// run.level === 'lite'\nexport const m = 'a Lite run: level === lite'")).toEqual([])
  })
})
