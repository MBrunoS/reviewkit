// Run profiles (#122): no module outside profiles.ts and `run start` checks a run's purpose or
// compares its level to a literal. Every such decision is a field of the run's profile.
//
// The check parses each module with the TypeScript compiler and looks at the syntax, so a
// comment, a string in a message or a renamed variable neither trips nor dodges it. A purpose is
// never read outside the profiles. A level is compared only with another level (or with a value
// that is none, such as `'auto'`), looked up in a profile, stored or shown: never taken apart,
// switched on, found in a list or compared, directly or through a helper, with a level's name.
// Names are followed to the constants they hold and the fields they were destructured from.
//
// Exceptions are the ALLOWED list below: each names its file, its rule and the exact code, and
// says why. An exception that no longer matches anything fails the test too, so the list can't
// go stale, and an edit to an excepted line has to be looked at again.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { STORED_LEVELS } from '../../../scripts/review/depth'
import { PURPOSES as PURPOSE_NAMES } from '../../../scripts/review/profiles'

const root = resolve(__dirname, '../../..')

/**
 * Where branching on purpose and level belongs: the profiles, and `run start`, which resolves the
 * profile from its flags. The TUI's start wizard (`scripts/tui/start.ts`, `start-preview.ts`) is
 * run start's other front end: it turns a person's choices into run start's flags and previews
 * run start with its own parts (start-*.ts), so it counts as run start. Its screen doesn't.
 */
const OWNERS = ['scripts/review/profiles.ts', 'scripts/review/run-start.ts', /^scripts\/review\/start-[a-z]+\.ts$/, /^scripts\/tui\/start(?:-[a-z]+)?\.ts$/]

const LEVELS: ReadonlySet<string> = new Set(STORED_LEVELS)
const PURPOSES: ReadonlySet<string> = new Set(PURPOSE_NAMES)
/** Lists of every level or purpose, imported by name. */
const LEVEL_LISTS = new Set(['LEVELS', 'STORED_LEVELS', 'LEVEL_FLAGS', 'PURPOSES'])
/** Helpers that decided from the purpose or level before profiles did. Calling or naming one again brings the branch back. */
const RETIRED = new Set([
  'deepWorkflow', 'explanationLayout', 'inlineExplanationBefore86', 'isTestingRun', 'isTestingReview', 'notTestingSql', 'codeReviewRuns',
  'testingSkips', 'TESTING_SKIPS', 'LITE_SKIPS', 'HEADLESS_CLAUDE_EFFORT', 'deeperThanLite',
])
/** Methods that ask whether a value is in a list. (A callback's comparison is checked on its own.) */
const MEMBERSHIP = new Set(['includes', 'indexOf', 'lastIndexOf', 'has'])
/** SQL that selects by level or by purpose. */
const SQL = /\blevel\s*(?:=|==|<>|!=|\bIN\b|\bLIKE\b)\s*\(?\s*'|\$\.purpose\b/i

export type Rule =
  | 'purpose read' | 'purpose literal' | 'level literal' | 'level compared' | 'switch or case on a level or purpose'
  | 'list of levels or purposes' | 'map keyed by level or purpose' | 'indexed by level' | 'level taken apart'
  | 'retired helper' | 'testing flag' | 'SQL on a level or purpose'

export interface Hit { file: string; line: number; rule: Rule; code: string }

const EQUALITY = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken])
const strip = (node: ts.Node): ts.Node => {
  while (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)) node = node.expression
  return node
}
const memberName = (node: ts.Node): string | undefined =>
  ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isElementAccessExpression(node) && (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)) ? node.argumentExpression.text : undefined
const propertyKey = (name: ts.PropertyName): string | undefined =>
  ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name) ? name.text : undefined

/** Every place in `source` that decides from a run's purpose or level. */
export function branches(file: string, source: string): Hit[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const hits: Hit[] = []
  const hit = (node: ts.Node, rule: Rule) => hits.push({ file, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, rule, code: node.getText(sf).replace(/\s+/g, ' ') })

  // What names stand for: constants, and names bound to a level or purpose.
  const constants = new Map<string, ts.Node>()
  const levelNames = new Set(['level'])
  const purposeNames = new Set(['purpose'])
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isVariableDeclarationList(node.parent) && node.parent.flags & ts.NodeFlags.Const) {
      constants.set(node.name.text, strip(node.initializer))
    }
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) {
      const from = node.propertyName ? propertyKey(node.propertyName) : node.name.text
      if (from === 'level') levelNames.add(node.name.text)
      if (from === 'purpose') purposeNames.add(node.name.text)
    }
    ts.forEachChild(node, collect)
  }
  collect(sf)
  // A constant that holds a level (`const l = run.level`) is a level too.
  for (const [name, init] of constants) if (memberName(init) === 'level') levelNames.add(name)

  /** The string a node stands for: a literal, or a constant holding one. */
  const literal = (node: ts.Node, depth = 0): string | undefined => {
    node = strip(node)
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    if (ts.isIdentifier(node) && depth < 5 && constants.has(node.text)) return literal(constants.get(node.text)!, depth + 1)
    return undefined
  }
  const isLevelOrPurpose = (node: ts.Node) => { const t = literal(node); return t !== undefined && (LEVELS.has(t) || PURPOSES.has(t)) }
  /** A list of levels or purposes: written out, held by a constant, or one of the lists every level is in. */
  const isLevelList = (node: ts.Node, depth = 0): boolean => {
    node = strip(node)
    if (ts.isNewExpression(node) && node.arguments?.length) return isLevelList(node.arguments[0], depth)
    if (ts.isArrayLiteralExpression(node)) return node.elements.some(isLevelOrPurpose)
    if (ts.isIdentifier(node)) return LEVEL_LISTS.has(node.text) || (depth < 5 && constants.has(node.text) && isLevelList(constants.get(node.text)!, depth + 1))
    return false
  }
  const isLevelRead = (node: ts.Node): boolean => {
    node = strip(node)
    return memberName(node) === 'level' || (ts.isIdentifier(node) && levelNames.has(node.text))
  }
  const isPurposeRead = (node: ts.Node): boolean => {
    node = strip(node)
    return memberName(node) === 'purpose' || (ts.isIdentifier(node) && purposeNames.has(node.text))
  }
  /** A value no level can equal: none, a number, or a string that names no level (`'auto'`). Level names are flagged on their own. */
  const isNoLevel = (node: ts.Node) => {
    const text = literal(node)
    node = strip(node)
    return node.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(node) && node.text === 'undefined') || ts.isNumericLiteral(node) || (text !== undefined && !LEVELS.has(text))
  }
  /** A string made at run time: a template with values in it, or a concatenation. */
  const isMadeString = (node: ts.Node) => { node = strip(node); return ts.isTemplateExpression(node) || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) }
  /** Where an expression is a name being declared or a type, not a value being read. */
  const declares = (node: ts.Node) => {
    const parent = node.parent
    return (ts.isPropertyAssignment(parent) && parent.name === node) || (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node)) ||
      ts.isTypeNode(parent) || (ts.isPropertyAccessExpression(parent) && parent.name === node)
  }

  const visit = (node: ts.Node): void => {
    // A purpose is read only by the profiles: here it's neither compared, tested for truth, nor passed on.
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && memberName(node) === 'purpose' && !ts.isTypeNode(node.parent)) {
      const assigned = ts.isBinaryExpression(node.parent) && node.parent.left === node && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
      if (!assigned) hit(node, 'purpose read')
    }
    if (ts.isIdentifier(node) && purposeNames.has(node.text) && node.text !== 'purpose' && !declares(node)) hit(node, 'purpose read')
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name) && (node.propertyName ? propertyKey(node.propertyName) : node.name.text) === 'purpose') hit(node, 'purpose read')
    if (ts.isBinaryExpression(node) && EQUALITY.has(node.operatorToken.kind)) {
      for (const side of [node.left, node.right]) {
        const text = literal(side)
        if ((text !== undefined && PURPOSES.has(text)) || (ts.isIdentifier(strip(side)) && (strip(side) as ts.Identifier).text === 'TESTING_PURPOSE')) hit(node, 'purpose literal')
        if (text !== undefined && LEVELS.has(text)) hit(node, 'level literal')
      }
      const [a, b] = [node.left, node.right]
      if ((isLevelRead(a) && !isLevelRead(b) && !isNoLevel(b)) || (isLevelRead(b) && !isLevelRead(a) && !isNoLevel(a))) hit(node, 'level compared')
    }
    if (ts.isSwitchStatement(node) && (isLevelRead(node.expression) || isPurposeRead(node.expression))) hit(node.expression, 'switch or case on a level or purpose')
    if (ts.isCaseClause(node) && isLevelOrPurpose(node.expression)) hit(node.expression, 'switch or case on a level or purpose')
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && MEMBERSHIP.has(node.expression.name.text) && isLevelList(node.expression.expression)) {
      hit(node, 'list of levels or purposes')
    }
    if (ts.isElementAccessExpression(node) && isLevelList(node.expression)) hit(node, 'list of levels or purposes')
    if (ts.isObjectLiteralExpression(node)) {
      const keys = node.properties.flatMap((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name ? [propertyKey(p.name)] : [])
      if (keys.filter((k) => k !== undefined && LEVELS.has(k)).length >= 2 || keys.filter((k) => k !== undefined && PURPOSES.has(k)).length >= 2) hit(node, 'map keyed by level or purpose')
    }
    if (ts.isElementAccessExpression(node) && isLevelRead(node.argumentExpression)) hit(node, 'indexed by level')
    // `level.startsWith('u')`, `run.level.length`, `level[0]`: a level read for its letters decides from them.
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && isLevelRead(node.expression)) hit(node, 'level taken apart')
    if (ts.isIdentifier(node) && RETIRED.has(node.text)) hit(node, 'retired helper')
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertySignature(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) &&
        node.name && ts.isIdentifier(node.name) && /^(?:is)?[Tt]esting$/.test(node.name.text)) {
      const init = 'initializer' in node ? node.initializer : undefined
      const type = 'type' in node ? node.type : undefined
      if ((init && !ts.isObjectLiteralExpression(init)) || (!init && (!type || type.kind === ts.SyntaxKind.BooleanKeyword))) hit(node, 'testing flag')
    }
    if (ts.isShorthandPropertyAssignment(node) && /^(?:is)?[Tt]esting$/.test(node.name.text)) hit(node, 'testing flag')
    // A helper handed a level and a level's name, or a string made to be one, compares them for the caller.
    if (ts.isCallExpression(node) && node.arguments.some(isLevelRead) && node.arguments.some((arg) => isLevelOrPurpose(arg) || isMadeString(arg) || isLevelList(arg))) hit(node, 'level compared')
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && SQL.test(node.text)) {
      hit(node, 'SQL on a level or purpose')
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
  // The level definitions themselves: which names are levels, and how one is written.
  { file: 'scripts/review/depth.ts', rule: 'list of levels or purposes', code: '(STORED_LEVELS as readonly string[]).includes(level)', why: 'isStoredLevel: whether a stored string is a level' },
  { file: 'scripts/review/depth.ts', rule: 'level taken apart', code: 'level[0]', why: 'levelName: a level written for people' },
  { file: 'scripts/review/depth.ts', rule: 'level taken apart', code: 'level.slice', why: 'levelName: a level written for people' },
  // Parsing the CLI's level flags: `--quick` is a deprecated alias for `--lite`.
  { file: 'scripts/review/depth.ts', rule: 'level literal', code: "f !== 'quick'", why: 'the level flags: --quick is a hidden alias' },
  { file: 'scripts/review/depth.ts', rule: 'level literal', code: "set[0] === 'quick'", why: 'the level flags: --quick warns, and maps to Lite' },
  { file: 'scripts/review/cli.ts', rule: 'map keyed by level or purpose', code: '{ lite: flag, standard: flag, deep: flag, ultra: flag, quick: flag }', why: 'the level flags parseArgs accepts' },
  // Decoding stored settings: `quick` keys from before Lite load as `lite`, and a settings file names only levels.
  { file: 'scripts/review/settings.ts', rule: 'level literal', code: "key !== 'quick'", why: 'settings files from before Lite' },
  { file: 'scripts/review/settings.ts', rule: 'level literal', code: "key === 'quick'", why: 'settings files from before Lite' },
  { file: 'scripts/review/settings.ts', rule: 'list of levels or purposes', code: '(LEVELS as readonly string[]).includes(key)', why: 'a settings file\'s level keys must name levels' },
  // The reviewer's settings keyed by level: a value the user sets per level, read for the run's level, not a branch.
  { file: 'scripts/review/settings.ts', rule: 'list of levels or purposes', code: '(LEVELS as readonly string[]).includes(level)', why: 'only a level the user can configure has limits of its own' },
  { file: 'scripts/review/settings.ts', rule: 'indexed by level', code: 'budget.limits[level as BudgetLevel]', why: "the user's per-level limits" },
  { file: 'scripts/review/settings.ts', rule: 'indexed by level', code: 'budget.tokens[level]', why: "reading the user's per-level token budgets" },
  { file: 'scripts/review/settings.ts', rule: 'map keyed by level or purpose', code: '{ additionalFiles: 5, leads: 2, probes: 6, checks: 8, ...DEFAULT_CONTEXT_LIMITS, lite: { additionalFiles: 2 }, standard: { additionalFiles: 3, leads: 1 } }', why: "the default per-level limits, which the user's settings override" },
  { file: 'scripts/review/stage-spec.ts', rule: 'indexed by level', code: 'settings.budget.tokens[run.level as BudgetLevel]', why: "the user's per-level token budget" },
  // Two levels compared: the level routing would have picked and the run's.
  { file: 'scripts/review/fast-approval.ts', rule: 'level compared', code: 'run.config.routing.automatic !== run.level', why: 'routed automatically to the level it runs at' },
  // Counting by level in stats: one bucket per level, not a decision.
  { file: 'scripts/review/lite-misses.ts', rule: 'indexed by level', code: 'counts[run.level as ReviewLevel]', why: 'stats count runs per level' },
  { file: 'scripts/review/stats-export.ts', rule: 'indexed by level', code: 'counts[level]', why: 'stats show each level\'s share' },
  // The start wizard's screen: the person's choice of purpose, handed to start.ts (run start's front end) as it is, and
  // estimates matched to the level chosen, both levels.
  { file: 'scripts/tui/screens/StartWizard.tsx', rule: 'purpose read', code: 'choice.purpose', why: 'the choice, handed to start.ts' },
  { file: 'scripts/tui/screens/StartWizard.tsx', rule: 'purpose read', code: 'purpose', why: 'the choice, kept as the screen\'s state' },
  { file: 'scripts/tui/screens/StartWizard.tsx', rule: 'level compared', code: 'e.level === of', why: 'the estimate for the level shown' },
  { file: 'scripts/tui/screens/StartWizard.tsx', rule: 'level compared', code: 'x.level === effective', why: 'the estimate for the level chosen' },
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
    expect(files).toContain('scripts/tui/screens/StartWizard.tsx')
    expect(files.filter((file) => /profiles|run-start|review\/start-[a-z]+\.ts|tui\/start(-[a-z]+)?\.ts/.test(file))).toEqual([])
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
    ['a helper given the run\'s level and a level\'s name', 'scripts/review/report.ts', "enabledLenses(run.level, 'ultra')", 'enabledLenses(run)'],
    ['a testing flag', 'scripts/review/stage.ts', 'export const status = (testing: boolean) => testing'],
    ['a testing flag in an object', 'scripts/review/report.ts', 'const options = { testing: profile.codeFindings === false }'],
    ['a purpose check in the TUI', 'scripts/tui/model.ts', "review.purpose === 'testing' ? 'cases' : 'findings'", 'reviewReportProfile(review).view.layout'],
    ['a level check in a TUI screen', 'scripts/tui/screens/RunPicker.tsx', "export const deep = (run: { level: string }) => run.level === 'deep'"],
    ['a level as a template literal', 'scripts/review/estimate.ts', 'export const ultra = (level: string) => level === `ultra`'],
    ['a level picked from the list of levels', 'scripts/review/stage.ts', 'export const deep = (run: Run) => run.level === LEVELS[2]'],
    ['a level held by a constant', 'scripts/review/stage.ts', "const DEEP = 'deep'\nexport const deep = (run: Run) => run.level === DEEP"],
    ['a level compared to a computed string', 'scripts/review/stage.ts', 'export const deep = (run: Run, d: string) => run.level === `${d}ep`'],
    ['a level\'s letters', 'scripts/review/stage.ts', "export const ultra = (level: string) => level.startsWith('u')"],
    ['a level\'s length', 'scripts/review/stage.ts', 'export const long = (run: Run) => run.level.length > 4'],
    ['a purpose tested for truth', 'scripts/review/stage.ts', "export const kind = (run: Run) => run.config?.purpose ? 'a' : 'b'"],
    ['a purpose destructured', 'scripts/review/stage.ts', 'export const kind = ({ config }: Run) => { const { purpose } = config!; return purpose }'],
    ['SQL selecting a level', 'scripts/review/state.ts', "export const deepRuns = (db: Db) => db.prepare(\"SELECT id FROM runs WHERE level = 'deep'\").all()"],
    ['SQL selecting a purpose', 'scripts/review/lifecycle.ts', "export const qa = \"json_extract(config_json, '$.purpose') = 'testing'\""],
    ['a destructured level compared', 'scripts/review/revert-job.ts', 'export const off = (run: Run) => { const { level } = run; return level === LEVELS[3] }'],
    ['a renamed level taken apart', 'scripts/review/revert-job.ts', "export const off = (run: Run) => { const { level: l } = run; return l.startsWith('l') }"],
    ['a level held by a constant, taken apart', 'scripts/review/revert-job.ts', "export const off = (run: Run) => { const l = run.level; return l.endsWith('e') }"],
    ['a helper that compares for the caller', 'scripts/review/revert-job.ts', "const same = (a: string, b: string) => a === b\nexport const off = (run: Run) => same(run.level, 'lite')"],
    ['a helper handed a constant level', 'scripts/review/revert-job.ts', "const LITE = 'lite'\nexport const off = (run: Run) => same(run.level, LITE)"],
    ['a helper handed a made-up level', 'scripts/review/revert-job.ts', 'export const off = (run: Run, x: string) => same(run.level, `${x}e`)'],
    ['a display helper used to compare', 'scripts/tui/screens/RunPicker.tsx', "export const shown = (run: { level: string }) => matches(run.level, 'deep')"],
    ['a level found by a callback', 'scripts/review/revert-job.ts', 'export const off = (run: Run) => LEVELS.some((l) => l === run.level && l.length > 4)'],
    ['a constant list of levels', 'scripts/review/headless.ts', "const ONE_PASS = ['lite', 'quick']\nexport const onePass = (run: Run) => ONE_PASS.includes(run.level)"],
    ['an excepted line edited', 'scripts/review/settings.ts', "key !== 'deep'", "key !== 'quick'"],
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
