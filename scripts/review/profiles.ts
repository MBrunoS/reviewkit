/**
 * Run profiles (#122): what a run's purpose and level decide, as data. Each purpose × level
 * has one profile, built from the shared parts below, and consumers read the profile
 * instead of checking the purpose or comparing the level to a literal. Only this module and
 * `run start` (run-start.ts, start-*.ts) may do either: profile-lint.test.ts checks.
 *
 * A profile holds the stages the run has (the stage engine in runs.ts skips the rest from
 * the start), each stage's skill, inputs, limits and instructions (stage-spec.ts), what its
 * level does (`LevelTraits`: layout, Ultra's additions, Lite's coverage, headless sessions,
 * the estimate's baseline), whether it counts as code-review history, and its report
 * profile: which report the run writes, and what its level says and checks there.
 *
 * A run's profile is resolved from its stored purpose and level on every read, so old runs
 * need nothing: their stage rows keep the skips they started with.
 */
import type { Args } from './args'
import type { Review } from './check-review'
import type { GuideCheck } from './check-report'
import { HEADLESS_CODEX_INLINE, isStoredLevel, LEVELS, levelName, STANDARD_OUTPUT, STANDARD_PLAN_CASES, type LayoutContext, type ReviewLevel, type StoredLevel } from './depth'
import type { FastApproval } from './fast-approval'
import type { Finding } from './findings'
import { MECHANICAL_FILE } from './mechanical'
import { CODE_REVIEW_REPORT, type Prose } from './report'
import { isOptInStage, STAGES, type Stage, type StagePlan } from './runs'
import type { Host, InvestigationLimits } from './settings'
import { COMMENTS_FILE, NON_FINDINGS_FILE } from './settled'
import type { Db } from './db'
import type { Run } from './run-records'
import { TESTING_FLAG, TESTING_NAME, TESTING_PURPOSE, TESTING_SKIP_REASON } from './testing'
import { TESTING_REPORT } from './testing-report'

/** A purpose's name: a key of `BUILT_IN_PURPOSES` below, or one `registerPurpose` added. */
export type Purpose = string
type LimitKey = keyof InvestigationLimits
type PerStage<T> = Record<Stage, T>

/** Where explain and nearby run: inline in the coordinator's session, with why, or in subagents. */
export interface Layout { inline: boolean; reason?: string }

/**
 * What a level decides whatever the run's purpose. `levelTraits` gives them for a level alone
 * (history rows, usage samples), a profile for a run. A level no run can have gets none of a
 * level's behaviour: every flag off, as the old `level === …` checks gave it.
 */
export interface LevelTraits {
  /** Where explain and nearby run at this level (#86), given the settings and host. */
  layout(ctx: LayoutContext): Layout
  /** The layout runs recorded before #86 used, for estimates that compare with them. */
  inlineExplainBefore86(diffBytes: number): boolean
  /** The settings model a background explainer uses, and a Codex explainer's reasoning effort. */
  explainer: { role: 'explain' | 'explainDeep'; codexEffort: 'medium' | 'high' }
  /** Whether the level offers Ultra's opt-in additions: mutation check, second explainer, lenses, stronger verifier, higher limits, full call chains and medium-risk variants. */
  additions: boolean
  /** Whether a run at this level always waits for the reviewer to confirm its estimate. */
  alwaysConfirms: boolean
  /** Typical input for a review at this level: the estimate's fixed part, and its guess with nothing to compare. */
  typicalInput: number
  /** Why the level never runs the revert check, whatever the settings say. */
  noRevertCheck?: string
  /** Whether the headless launcher starts one agent session per stage, not one for the whole review (#91). */
  perStageSessions: boolean
  /** The stages that share one headless session when one of them comes up first. */
  sharedSession: readonly Stage[]
  /** The `--effort` a headless Claude session runs at, or the user's own setting. */
  headlessEffort?: 'low' | 'medium' | 'high'
  /** Whether the run records the head lines its one pass covered (#97): a deeper run on that head escalates from it, and stats count what it missed. */
  recordsCoverage: boolean
  /** Whether a full run at this level escalates from a covered run before it (#97). */
  escalates: boolean
  /** What a person picking this level should know besides its estimate. */
  about?: string
}

export interface RunProfile extends LevelTraits {
  purpose: Purpose
  /** The run's level, or undefined for a level no run can have. */
  level: StoredLevel | undefined
  /** What the run records as `RunConfig.purpose` and a stage spec's `purpose`: its purpose's name. A code review records none. */
  recordedPurpose?: string
  /** What a run list shows after the level (`standard QA`); a code review shows the level alone. */
  label?: string
  /** Whether the run records code findings. A QA run records case results and manual checks instead. */
  codeFindings: boolean
  /** Whether the run is code-review history: incremental bases, reviewed heads, finding lifecycle, escalation, estimates, retention and stage yield. */
  history: { countsAsReview: boolean }
  /**
   * The stages this run has. The stage engine (`plannedSkips` in runs.ts) skips every other stage
   * from the start with `absentReason`, and when `followsStageSettings`, the stages the reviewer's
   * settings turn off, with the settings' reason first.
   */
  stages: readonly Stage[]
  absentReason: string
  followsStageSettings: boolean
  /** The skill each stage follows, by name under skills/. */
  skills: PerStage<string>
  /** The workspace files each stage may read, in order. */
  inputs: PerStage<readonly string[]>
  /** The investigation limits each stage follows. */
  limits: PerStage<readonly LimitKey[]>
  /** What this purpose and level tell each stage, after the limits and before the evidence ledger. */
  instructions: Partial<PerStage<readonly string[]>>
  /** What this purpose and level tell each stage last, before the rule against approving. */
  closingInstructions: Partial<PerStage<readonly string[]>>
  /** Stage output caps (budget.output), and the stages that get them. */
  outputBudget?: { budget: typeof STANDARD_OUTPUT; stages: readonly Stage[] }
  /** The stage a single-pass level (Lite) runs its whole review in. */
  singlePass?: Stage
  /** How much explain covers: every hunk, or only what removed behaviour, claims and signals flag (#61). */
  explainScope: 'targeted' | 'full'
  /** Whether the report sends findings to a verifier. */
  verifiesFindings: boolean
  /** Whether the report reads what's already settled (a PR's threads, the project's non-findings) before recording findings. */
  readsSettled: boolean
  /** Whether execute runs only when the audit leaves an untested high-risk case. */
  executeOnDemand: boolean
  /** What the run's report is, and what its level says and checks there. */
  report: ReportProfile
}

/**
 * What a purpose and level decide in the report, its review.json and the checks on them (#122, step 2).
 * A run's comes from its recorded purpose and level (`runReportProfile`), a saved review's from the
 * purpose and level its review.json records (`reviewReportProfile`).
 */
export interface ReportProfile {
  /** The report this purpose writes: how it renders, what its review.json holds, and how both are checked and delivered. */
  readonly view: ReportView
  /** Whether the report holds code findings. A QA report holds case results and manual checks instead. */
  codeFindings: boolean
  /** What a run list or a report screen shows after the level (`QA`); a code review shows none. */
  label?: string
  /** The findings sections, in category order, each with its cap: past it, a finding goes to Also noted. Empty for a report with no findings. */
  sections: readonly FindingSection[]
  /** One header line that says what the level left out, in place of the list of skipped stages. */
  leftOut?: string
  /** The header line on what this level leaves to Deep, for a report that isn't trivial. */
  scopeNote?: string
  /** Whether a report that isn't trivial suggests Deep when the run found reasons to (a Blocker, a gap, a `## Needs Deep` line). */
  suggestsDeep: boolean
  /** Whether the header says what Ultra's additions did: higher limits, full call chains, medium-risk variants and the mutation check. */
  ultraNotes: boolean
  /** Why findings go to no verifier at this level, whatever the settings say. */
  verifierOff?: string
  /** The unproven claims a verifier checks: all of them, or only Blockers demoted for want of proof (Standard, #61). */
  verificationScope: VerificationScope
  /** Whether a stronger verifier may check every finding, not only claims (Ultra). */
  verifiesEveryFinding: boolean
  /** Whether review.json may carry a Lite fast-approval verdict. */
  fastApproval: boolean
  /** The non-blank lines report.md should stay within; `check report` warns past it. */
  lengthTarget?: number
}

export type VerificationScope = 'claims' | 'demoted-blockers'

/** A findings section of a code review's report. */
export interface FindingSection {
  category: Finding['category']
  heading: string
  /** How many findings the section shows; the rest go to Also noted. */
  cap: number
  /** The label of a shown finding's reason, in the sections that list findings in full. */
  why?: string
}

/** What `reviewkit report` renders a run with: what it was asked for, and what intent.md and report-prose.json say. */
export interface RunRender {
  subject: { heading: string; origin: string; repository: string; number?: number }
  title: string
  prose: Prose
  final: boolean
  /** Return the verifier's batch for this host instead of rendering. */
  verificationInput?: Host
}

/** What `check report` checks a run's report.md with. */
export interface ReportCheck extends GuideCheck {
  report: string
  /** The workspace's review.json, if there is one. */
  exported?: Review
  ws: string
  run: Run
  values: Args['values']
  origin?: string
  fastApproval?: FastApproval
}

/** A purpose's report, one implementation per purpose: a code review (report.ts) or a QA run (testing-report.ts). */
export interface ReportView {
  /** Render a run's report.md and review.json, or return the verifier's batch, as `reviewkit report` does. Called inside its transaction. */
  renderRun(db: Db, run: Run, ws: string, render: RunRender): string
  /** The Markdown view of a complete review.json. */
  render(review: Review): string
  /** The cross-field rules review.json must meet beyond its schema. */
  reviewProblems(review: Review): string[]
  /** What `check report` finds wrong with a run's report.md, besides its manual checks. */
  reportProblems(check: ReportCheck): string[]
  /** Whether review.json records the run's expected-path scope, and its scope finding. */
  measuresScope: boolean
  /** What `closeout` prints. */
  closeout(review: Review, reportPath: string | undefined, command: string): string
  /** The neutral GitHub check `export --github-check` builds. */
  githubCheck(review: Review): { output: { summary: string } }
  /** Why `export` refuses this format for this report, or undefined. */
  exportRefusal(format: string): string | undefined
  /** The web page's heading, verdict line and banner. */
  pageLabels(review: Review): { heading: string; verdict: string; notCodeReview: string | null }
  /** What the review is made of, which decides how the page and the TUI lay it out: findings by category, or cases tried and handed off. */
  layout: 'findings' | 'cases'
  /** The page's wording that differs by report: the Purpose row, the summary's and the manual checks' headings, and a verdict class of its own. */
  pageLayout: PageLayout
  /** The TUI's verdict line, when the report has no findings verdict: its outcome, and whether something failed. */
  outcome?(review: Review): { text: string; failed: boolean }
}

/** The web page's wording for a report (`ReportView.pageLayout`). The page runs in the browser, so it reads this rather than a profile. */
export interface PageLayout {
  /** The page's Purpose row. */
  purposeRow: string
  summary: string
  checks: string
  verdictClass?: string
}

// Shared parts.

const SKILLS: PerStage<string> = {
  plan: 'review-plan', explain: 'review-explain', 'second-explain': 'review-second-explain', audit: 'review-audit', execute: 'review-execute',
  nearby: 'review-nearby', lenses: 'review-lenses', report: 'review-report', handoff: 'review-handoff', finish: 'review-finish',
}
// A function, not a constant: mechanical.ts and this module import each other through report.ts,
// so MECHANICAL_FILE may not exist yet while this module loads. Profiles are built on first use.
const inputs = (): PerStage<readonly string[]> => ({
  plan: ['meta.json', 'intent.md', 'files.md', 'source.diff', 'signals.md', 'callers.md', 'project.md', 'org-misses.md'],
  explain: ['meta.json', 'intent.md', 'files.md', 'source.diff', 'signals.md', MECHANICAL_FILE, 'callers.md', 'project.md', 'org-misses.md'],
  'second-explain': ['source.diff', 'signals.md', MECHANICAL_FILE, 'callers.md', 'intent.md', 'files.md', 'project.md'],
  audit: ['meta.json', 'intent.md', 'plan.md', 'tests.diff', 'source.diff', 'signals.md', MECHANICAL_FILE, 'project.md'],
  execute: ['meta.json', 'plan.md', 'audit.md', 'project.md'],
  nearby: ['meta.json', 'plan.md', 'explain.md', 'execute.md'],
  lenses: ['meta.json', 'intent.md', 'files.md', 'source.diff', 'signals.md', MECHANICAL_FILE, 'callers.md', 'project.md'],
  report: ['meta.json', 'intent.md', 'plan.md', 'explain.md', 'audit.md', 'execute.md', 'nearby.md', 'signals.md', MECHANICAL_FILE, COMMENTS_FILE, NON_FINDINGS_FILE],
  handoff: ['meta.json', 'intent.md', 'review.json', 'report.md', 'report-prose.json', 'checklist.md', 'plan.md', 'explain.md', 'audit.md', 'execute.md', 'project.md', 'app-preparation.json', 'preparation-choice.json'],
  // report.md stays an input for drafts made before v0.7, which have no complete review.json.
  finish: ['meta.json', 'review.json', 'report.md', 'report-prose.json', 'checklist.md'],
})
const STAGE_LIMITS: Partial<PerStage<readonly LimitKey[]>> = {
  plan: ['additionalFiles'], explain: ['additionalFiles'], 'second-explain': ['additionalFiles'], nearby: ['leads'], lenses: ['additionalFiles'], execute: ['probes'], handoff: ['checks'],
}

/** A testing run (testing.ts) has no explanation or audit: execute works from the plan, and the report from the plan and probes. */
const TESTING_INPUTS: Partial<PerStage<readonly string[]>> = {
  execute: ['meta.json', 'plan.md', 'project.md'],
  report: ['meta.json', 'intent.md', 'plan.md', 'execute.md'],
  handoff: ['meta.json', 'intent.md', 'review.json', 'report.md', 'report-prose.json', 'checklist.md', 'plan.md', 'execute.md', 'project.md', 'app-preparation.json', 'preparation-choice.json'],
}
const TESTING_INSTRUCTION = 'purpose is "testing": this run tests the change and reviews no code. Explain, audit and nearby did not run, and nothing here records a code finding. Where the skill has a testing branch, take it; otherwise follow the skill as written.'

/**
 * A Lite run's single pass runs as its report stage, with its own skill and the scripted context only.
 * It writes the report, so it reads what's already settled too, last (#74, #71).
 */
const LITE_PASS: Stage = 'report'
const LITE_SKILL = 'review-lite'
const liteInputs = () => ['meta.json', 'intent.md', 'files.md', 'source.diff', 'tests.diff', 'signals.md', MECHANICAL_FILE, 'project.md', 'org-misses.md', COMMENTS_FILE, NON_FINDINGS_FILE]
const LITE_INSTRUCTION = 'This is a Lite review: one pass in this session. Do not dispatch subagents, run a verifier, start the revert check or execute PR code. Write findings, report-prose.json and the rendered report as the skill says.'

/**
 * At Standard, the limits a stage gets besides its own: reading beyond the
 * diff and context files for every stage that reads code, and follow-up leads
 * for those that trace effects (#86). Deep keeps the per-stage list alone.
 */
const STANDARD_LIMITS: Partial<PerStage<readonly LimitKey[]>> = {
  plan: ['additionalFiles', 'leads'], explain: ['additionalFiles', 'leads'], audit: ['additionalFiles', 'leads'], report: ['additionalFiles'],
}
const OUTPUT_STAGES: readonly Stage[] = ['plan', 'explain', 'audit', 'execute', 'report']

/** The stages whose output can carry a `## Needs Deep` section, which the report's "Deep suggested" line reads. */
export const NEEDS_DEEP_FILES: Partial<PerStage<string>> = { plan: 'plan.md', explain: 'explain.md', audit: 'audit.md' }

/** Searches and listings a Standard stage may run to locate code before each further one counts as a lead (#86). */
export const STANDARD_FREE_SEARCHES = 2

/**
 * Standard's rule for searches: a measured run's explain ran 6 `git grep`s and
 * plan and audit more greps and `ls-tree`s, none counted against `leads`.
 */
export function standardSearchRule(file: string): string {
  return `Searches count at Standard: a search or listing past the diff and the context files (git grep, git ls-tree, Grep, Glob) is a lead, and counts toward budget.limits.leads. The first ${STANDARD_FREE_SEARCHES} in this stage are free, to locate code the diff names; check callers.md for callers before searching. Past the limit, record what you would search for as kind "unchecked", reason "limit", or write it under "## Needs Deep" in ${file}.`
}

/** What Standard looks for, said in each Standard spec that reads code (#86). Open-ended reasoning past it is Deep's. */
function standardScope(stage: Stage): string | null {
  const file = NEEDS_DEEP_FILES[stage]
  if (file) return `Standard scope: look only at the intent's claims, removed behaviour, what signals.md flags, and untested high-risk cases. Open-ended reasoning past those (other callers, renames elsewhere, malformed inputs nobody claimed, configuration paths the diff doesn't touch) is Deep's. When you notice such a risk, or a lead past your limits, write one line naming it under "## Needs Deep" in ${file} and do not investigate it. The report copies that line as written: describe the risk, without plan case IDs or workspace file names. With nothing to add, leave the section out.`
  if (stage === 'report') return 'Standard scope: consolidate what the stages found; do not investigate new risks. The renderer reads "## Needs Deep" from plan.md, explain.md and audit.md for its "Deep suggested" line.'
  return null
}

/** Standard's instructions for a stage. A run that records no code findings (a QA run) gets no report scope or output caps. */
function standardInstructions(stage: Stage, codeFindings: boolean): string[] {
  const scope = standardScope(stage)
  const deepFile = NEEDS_DEEP_FILES[stage]
  return [
    ...(scope && (codeFindings || stage !== 'report') ? [scope] : []),
    ...(stage === 'plan' ? [`At Standard, plan at most ${STANDARD_PLAN_CASES} cases, ranked by risk, the High ones first. This replaces the skill's case count. A risk that doesn't fit gets one line under "## Needs Deep" instead of a case.`] : []),
    ...(deepFile ? [standardSearchRule(deepFile)] : []),
    ...(OUTPUT_STAGES.includes(stage) && codeFindings ? [`Output budget (budget.output): keep each finding's evidence to at most ${STANDARD_OUTPUT.evidenceSentences} sentences and its fix to ${STANDARD_OUTPUT.fixSentences}, with one path:line each.${stage === 'report' ? ` Aim for at most ${STANDARD_OUTPUT.reportLines} lines in report.md; check report warns past it. Caps and Also noted keep the findings; never drop one to fit.` : ''}`] : []),
  ]
}

/** A code review's findings sections: Blockers and Should fix in full up to their caps, the others one line each. */
const CODE_REVIEW_SECTIONS: readonly FindingSection[] = [
  { category: 'Blocker', heading: 'Blockers', cap: Infinity, why: 'Why this is a blocker' },
  { category: 'Should fix', heading: 'Should fix', cap: 5, why: 'Why ask before approving' },
  { category: 'Test improvement', heading: 'Test improvements', cap: 3 },
  { category: 'Follow-up', heading: 'Follow-ups', cap: 3 },
]

/** A Lite report's header says in one line what it left out, in place of the list of skipped stages. */
export const LITE_NOTE = 'Lite review: one pass, with no revert check, verification, nearby, execute or hand-off.'

/** What a Standard review leaves to Deep beyond its skipped stages (#61). The `Skipped:` line still lists those. */
export const STANDARD_NOTE = 'Standard review: the explanation covers removed behaviour, the stated claims and the diff signals, not every hunk, and verification checks only Blockers demoted for want of proof.'

// What a level does, whatever the purpose.

/** Why a Standard run skips nearby: the search for older bugs is Deep's and Ultra's. */
export const STANDARD_NEARBY = 'Standard: runs at Deep and Ultra'

/** Deep's layout (#86): explain and nearby in subagents, unless the settings or the host can't. */
function subagentLayout({ subagents, host, headless }: LayoutContext): Layout {
  if (!subagents) return { inline: true, reason: 'subagents are off in settings' }
  if (headless && host === 'codex') return { inline: true, reason: HEADLESS_CODEX_INLINE }
  return { inline: false }
}

const NO_LEVEL: LevelTraits = {
  layout: subagentLayout,
  inlineExplainBefore86: () => false,
  explainer: { role: 'explain', codexEffort: 'high' },
  additions: false,
  alwaysConfirms: false,
  typicalInput: 0,
  perStageSessions: false,
  sharedSession: [],
  recordsCoverage: false,
  escalates: false,
}

/** A one-pass level: Lite, and Quick from before Lite. Explain and nearby, if they run, stay inline. */
const onePass = (level: StoredLevel): Partial<LevelTraits> => ({
  layout: () => ({ inline: true, reason: `${levelName(level)} is one pass` }),
  inlineExplainBefore86: () => true,
  perStageSessions: true,
})

/** Deep's workflow, which Ultra shares and adds to: the deep explainer, and before #86 explain inline up to 64 KB of diff. */
const DEEP: Partial<LevelTraits> = {
  explainer: { role: 'explainDeep', codexEffort: 'medium' },
  inlineExplainBefore86: (diffBytes) => diffBytes <= 64 * 1024,
  escalates: true,
}

/**
 * What each level does. Lite is one pass with its covered lines recorded and no revert check.
 * Standard runs explain inline before plan, a headless session per stage with explain and plan
 * sharing one (#91). Headless Claude runs it at medium effort, like Codex's Standard subagents:
 * at the user's high, 16.5k of a measured Standard run's 39k output tokens were thinking (#86).
 * Deep and Ultra give explain and nearby subagents and stay one headless session: a `--print`
 * session per stage would serialize their background subagents. Ultra adds its opt-in additions
 * and always confirms.
 */
const LEVEL_TRAITS: Readonly<Record<StoredLevel, LevelTraits>> = {
  lite: { ...NO_LEVEL, ...onePass('lite'), typicalInput: 50_000, noRevertCheck: 'Lite runs no revert check', recordsCoverage: true },
  quick: { ...NO_LEVEL, ...onePass('quick'), typicalInput: 150_000 },
  standard: {
    ...NO_LEVEL, typicalInput: 650_000, escalates: true,
    layout: () => ({ inline: true, reason: 'Standard runs explain inline, before plan' }),
    perStageSessions: true, sharedSession: ['explain', 'plan'], headlessEffort: 'medium',
  },
  deep: { ...NO_LEVEL, ...DEEP, typicalInput: 1_500_000 },
  ultra: {
    ...NO_LEVEL, ...DEEP, typicalInput: 1_800_000, additions: true, alwaysConfirms: true,
    about: 'Never picked automatically: Deep with its own budget, and optional extras such as the mutation check.',
  },
}

/** What a level does, for a level alone (a history row, a usage sample). A level no run can have does nothing a level does. */
/**
 * Rows that each carry a level, in level order (lite → standard → deep → ultra,
 * then any other level by name), each with the level's name as people read it:
 * for screens that list levels side by side.
 */
export function inLevelOrder<T extends { level: string }>(rows: readonly T[]): (T & { levelLabel: string })[] {
  const rank = (level: string) => { const i = (LEVELS as readonly string[]).indexOf(level); return i < 0 ? LEVELS.length : i }
  return [...rows]
    .sort((a, b) => rank(a.level) - rank(b.level) || a.level.localeCompare(b.level))
    .map((row) => ({ ...row, levelLabel: isStoredLevel(row.level) ? levelName(row.level) : row.level }))
}

export const levelTraits = (level: string): LevelTraits => isStoredLevel(level) ? LEVEL_TRAITS[level] : NO_LEVEL

// The stages a run has.

/** Every stage but the opt-in ones, which only Ultra's settings add. */
const coreStages = () => STAGES.filter((stage) => !isOptInStage(stage))
const without = (stages: readonly Stage[], left: readonly Stage[]) => stages.filter((stage) => !left.includes(stage))

/** The stages a code review has at a level. Lite's one pass runs as its report stage. */
function reviewStages(level: StoredLevel): { stages: readonly Stage[]; absentReason: string } {
  switch (level) {
    case 'lite': return { stages: ['report', 'finish'], absentReason: 'Lite' }
    // Quick runs started before Lite existed keep their old skips.
    case 'quick': return { stages: without(coreStages(), ['nearby', 'execute']), absentReason: 'Quick' }
    case 'standard': return { stages: without(coreStages(), ['nearby']), absentReason: STANDARD_NEARBY }
    case 'deep': return { stages: coreStages(), absentReason: 'none' }
    case 'ultra': return { stages: STAGES, absentReason: 'none' }
  }
}

/**
 * What a purpose decides whatever the level. A purpose is one entry in `BUILT_IN_PURPOSES`: its
 * name is what its runs record as `RunConfig.purpose` (the code review records none).
 */
export interface PurposeDefinition {
  /** What a run list and a report show after the level (`QA`). */
  label?: string
  /** Whether its runs record code findings, and so get the findings sections, verifiers, settled-findings reading and output caps. */
  codeFindings: boolean
  /** Whether its runs are code-review history (see `RunProfile.history`). */
  history: { countsAsReview: boolean }
  /** The levels `run start` starts it at. */
  startsAt: readonly ReviewLevel[]
  /** The level it starts at without a level flag, in place of routing's choice. */
  defaultLevel?: ReviewLevel
  /** The `run start` flag that asks for it, without dashes. The code review needs none. */
  flag?: string
  /** Its stages at every level, when they aren't the level's own (a code review's). */
  plan?: StagePlan
  /** The inputs it reads at a stage in place of the code review's. */
  inputs?: Partial<PerStage<readonly string[]>>
  /** What it tells every stage, before the level's instructions. */
  instruction?: string
  /** Its report (`ReportView`). A function: report.ts and testing-report.ts load this module, so their views may not exist while it loads. */
  view(): ReportView
}

/** The purpose a run that records none has: the code review. */
export const DEFAULT_PURPOSE = 'review' as const

/** Every purpose that ships, by name. The name is the data contract: `RunConfig.purpose` and review.json's `purpose` (spec/review.schema.json). */
const BUILT_IN_PURPOSES = {
  [DEFAULT_PURPOSE]: { codeFindings: true, history: { countsAsReview: true }, startsAt: LEVELS, view: () => CODE_REVIEW_REPORT },
  // A QA run (testing.ts) has no explanation, audit or nearby at any level: execute works from the plan, and it always
  // has execute and hand-off, whatever the settings say. It looks for no findings, leaves no reviewed head, and is
  // nobody's baseline or estimate sample.
  [TESTING_PURPOSE]: {
    label: TESTING_NAME, codeFindings: false, history: { countsAsReview: false }, startsAt: ['standard', 'deep'], defaultLevel: 'standard', flag: TESTING_FLAG,
    plan: { stages: ['plan', 'execute', 'report', 'handoff', 'finish'], absentReason: TESTING_SKIP_REASON, followsStageSettings: false },
    inputs: TESTING_INPUTS, instruction: TESTING_INSTRUCTION, view: () => TESTING_REPORT,
  },
} as const satisfies Record<string, PurposeDefinition>

/** The purposes that ship. */
export type BuiltInPurpose = keyof typeof BUILT_IN_PURPOSES
/** The purposes a run records by name: every one but the code review. */
export type RecordedPurpose = Exclude<BuiltInPurpose, typeof DEFAULT_PURPOSE>
export const PURPOSES = Object.keys(BUILT_IN_PURPOSES) as BuiltInPurpose[]

const purposes = new Map<string, PurposeDefinition>(Object.entries(BUILT_IN_PURPOSES))

/**
 * Add a purpose that isn't built in, for a test that shows a new purpose needs no change to the
 * stage engine. A shipped purpose is an entry in `BUILT_IN_PURPOSES` instead. Returns a function
 * that removes it again.
 */
export function registerPurpose(name: string, definition: PurposeDefinition): () => void {
  if (purposes.has(name)) throw new Error(`purpose ${name} already exists`)
  purposes.set(name, definition)
  return () => {
    purposes.delete(name)
    for (const key of [...profileCache.keys()]) if (key.startsWith(`${name} `)) profileCache.delete(key)
  }
}

const definition = (purpose: Purpose): PurposeDefinition => {
  const found = purposes.get(purpose)
  if (!found) throw new Error(`unknown purpose: ${purpose}`)
  return found
}

/** The levels `run start` starts a purpose at. */
export const startLevels = (purpose: Purpose): readonly ReviewLevel[] => definition(purpose).startsAt

/**
 * Whether a code review at `level` has `stage` at all. A stage it lacks is
 * skipped on every run as the level's absence, not as a decision, so stage
 * yield leaves those skips out. True at an unknown level.
 */
export function levelHasStage(level: string, stage: string): boolean {
  return !isStoredLevel(level) || (reviewStages(level).stages as readonly string[]).includes(stage)
}

/** What a purpose is, for `run start` and its front ends: its label, flag, levels and the level it starts at. */
export const purposeDefinition = (purpose: Purpose): Readonly<PurposeDefinition> => definition(purpose)

/** The stages a code review has at a level, or at no known level (all of them). Lite's pass replaces the settings' stages. */
const levelPlan = (level: StoredLevel | undefined): StagePlan =>
  level ? { ...reviewStages(level), followsStageSettings: level !== 'lite' } : { stages: STAGES, absentReason: 'none', followsStageSettings: true }

/**
 * The report profile of a purpose at a level, or at no known level (a review saved before levels, or a
 * level no run can have), which gets none of a level's notes or allowances. A QA report has no length
 * target: it has no findings to shorten.
 */
function buildReport(purpose: Purpose, level: StoredLevel | undefined): ReportProfile {
  const { codeFindings, label, view } = definition(purpose)
  const standard = level === 'standard'
  return {
    // A getter: report.ts and testing-report.ts load this module, so their views may not exist yet while it loads.
    get view() { return view() },
    codeFindings,
    ...(label ? { label } : {}),
    sections: codeFindings ? CODE_REVIEW_SECTIONS : [],
    ...(level === 'lite' ? { leftOut: LITE_NOTE, verifierOff: 'Lite' } : {}),
    ...(standard ? { scopeNote: STANDARD_NOTE } : {}),
    suggestsDeep: standard,
    ultraNotes: level === 'ultra',
    verificationScope: standard ? 'demoted-blockers' : 'claims',
    verifiesEveryFinding: level === 'ultra',
    fastApproval: level === 'lite',
    ...(standard && codeFindings ? { lengthTarget: STANDARD_OUTPUT.reportLines } : {}),
  }
}

/** Per stage, the non-empty lists only. */
function perStage<T>(of: (stage: Stage) => readonly T[]): Partial<PerStage<readonly T[]>> {
  return Object.fromEntries(STAGES.flatMap((stage) => {
    const list = of(stage)
    return list.length ? [[stage, list]] : []
  }))
}

/**
 * One purpose at one level. A purpose starts only at its `startsAt` levels, but every pair has a
 * profile, so a stored run at any level still gets the specs it got before.
 */
function build(purpose: Purpose, level: StoredLevel | undefined): RunProfile {
  const own = definition(purpose)
  const findings = own.codeFindings
  const plan = own.plan ?? levelPlan(level)
  const standard = level === 'standard'
  const singlePass = level === 'lite' ? LITE_PASS : undefined
  const fullStages = <T>(of: (stage: Stage) => T): PerStage<T> => Object.fromEntries(STAGES.map((stage) => [stage, of(stage)])) as PerStage<T>
  const all = inputs()
  const lite = liteInputs()
  return {
    purpose,
    level,
    ...(level ? LEVEL_TRAITS[level] : NO_LEVEL),
    ...(purpose === DEFAULT_PURPOSE ? {} : { recordedPurpose: purpose }),
    ...(own.label ? { label: own.label } : {}),
    codeFindings: findings,
    history: own.history,
    ...plan,
    skills: fullStages((stage) => (stage === singlePass ? LITE_SKILL : SKILLS[stage])),
    inputs: fullStages((stage) => (stage === singlePass ? lite : own.inputs?.[stage] ?? all[stage])),
    limits: fullStages((stage) => (stage === singlePass ? ['additionalFiles']
      : [...new Set([...STAGE_LIMITS[stage] ?? [], ...(standard ? STANDARD_LIMITS[stage] ?? [] : [])])])),
    instructions: perStage((stage) => [...(own.instruction ? [own.instruction] : []), ...(standard ? standardInstructions(stage, findings) : [])]),
    closingInstructions: perStage((stage) => (stage === singlePass ? [LITE_INSTRUCTION] : [])),
    ...(standard ? { outputBudget: { budget: STANDARD_OUTPUT, stages: OUTPUT_STAGES } } : {}),
    ...(singlePass ? { singlePass } : {}),
    explainScope: standard ? 'targeted' : 'full',
    verifiesFindings: findings && !singlePass,
    readsSettled: findings,
    // On demand after an audit: a run without one (a QA run) executes because that is what it is for.
    executeOnDemand: standard && plan.stages.includes('audit'),
    report: buildReport(purpose, level),
  }
}

/** Every profile built so far, by purpose and level (`-` for none). Built on first use: modules this one imports may still be loading while it loads. */
const profileCache = new Map<string, RunProfile>()
const cached = (purpose: Purpose, level: StoredLevel | undefined): RunProfile => {
  const key = `${purpose} ${level ?? '-'}`
  let profile = profileCache.get(key)
  if (!profile) profileCache.set(key, profile = build(purpose, level))
  return profile
}

/** The profile for a purpose and level. Throws on a level no run can have, or a purpose there is none of. */
export function resolveProfile(purpose: Purpose, level: string): RunProfile {
  if (!isStoredLevel(level)) throw new Error(`invalid review level: ${level}`)
  definition(purpose)
  return cached(purpose, level)
}

/** The purpose a recorded name means: its own, or the code review for none and for one this version doesn't know. */
const purposeNamed = (name: string | null | undefined): Purpose => name && purposes.has(name) ? name : DEFAULT_PURPOSE

/** A run's purpose, from the purpose it recorded: none is a code review, as is one this version doesn't know. */
export const purposeOf = (run: { config?: { purpose?: string | null } | null }): Purpose => purposeNamed(run.config?.purpose)

/**
 * A run's profile, from its recorded purpose and level. Never throws: a run at a level no run can
 * have gets its purpose's unlevelled profile, which does nothing a level does.
 */
export const profileOf = (run: { level: string; config?: { purpose?: string | null } | null }): RunProfile =>
  cached(purposeOf(run), isStoredLevel(run.level) ? run.level : undefined)

/** Whether a run is code-review history (`history.countsAsReview`). Its purpose decides, at every level. */
export const countsAsReview = (run: { config?: { purpose?: string | null } | null }): boolean => definition(purposeOf(run)).history.countsAsReview

/**
 * The SQL predicate for `history.countsAsReview` on the runs table aliased `alias`: the one place a
 * query learns which recorded purposes are code-review history. It lists the purposes whose runs
 * aren't, by the name they record, so a run that records none (a code review) or a purpose this
 * version doesn't know counts, as `purposeOf` reads it. The code review records no name and counts.
 */
export function reviewHistorySql(alias = ''): string {
  const column = `json_extract(${alias ? `${alias}.` : ''}config_json, '$.purpose')`
  const excluded = [...purposes].filter(([name, own]) => name !== DEFAULT_PURPOSE && !own.history.countsAsReview).map(([name]) => name)
  if (!excluded.length) return '1'
  return excluded.length === 1 ? `COALESCE(${column}, '') <> '${excluded[0]}'` : `COALESCE(${column}, '') NOT IN (${excluded.map((p) => `'${p}'`).join(', ')})`
}

/** The report profile of a purpose at a level, or at no known level. Never throws, so old runs and reviews still render and check. */
const reportProfile = (purpose: Purpose, level: string | undefined): ReportProfile =>
  cached(purpose, level !== undefined && isStoredLevel(level) ? level : undefined).report

/** A run's report profile, from its recorded purpose and level. */
export const runReportProfile = (run: { level: string; config?: { purpose?: string | null } | null }): ReportProfile => reportProfile(purposeOf(run), run.level)

/** A saved review's report profile, from the purpose and level its review.json records. */
export const reviewReportProfile = (review: { purpose?: string; level?: string }): ReportProfile =>
  reportProfile(purposeNamed(review.purpose), review.level)
