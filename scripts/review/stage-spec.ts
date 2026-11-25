/** One host-neutral stage contract. The CLI owns routing; plugins only dispatch it. */
import { isPrTarget } from './target'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hostArg, usageError, type Args } from './args'
import { toolRoot } from './cli'
import { deepWorkflow, explanationLayout, isStoredLevel, STANDARD_OUTPUT, STANDARD_PLAN_CASES } from './depth'
import { openRun } from './run-context'
import { isOptInStage, isStage, OUTPUT, pinnedStages, refusal, REQUIRED, STAGES, type Stage } from './runs'
import { ENFORCEMENT } from './budget'
import { BLIND_STAGES, type listEvidence } from './evidence'
import { effectiveStages, limitsFor, loadSettings, mutationStage, secondExplainStage, ultraVerification, verificationModels, type BudgetLevel, type Host, type InvestigationLimits, type UserSettings } from './settings'
import { baselineFindings, type BaselineFindings } from './lifecycle'
import { testPatterns } from './paths'
import { projectConfigOf, getRun, Refused, stagesOf, type Db, type Run } from './state'
import { COMMENTS_FILE, NON_FINDINGS_FILE, SETTLED_RULE } from './settled'
import { MECHANICAL_FILE } from './mechanical'
import { fastApprovalInput } from './fast-approval'
import { independent, knownModel } from './verification'
import { enabledLenses } from './ultra-lenses'
import { revertCommand, revertOff } from './revert-job'
import { isTestingRun, TESTING_PURPOSE } from './testing'

const SKILLS: Record<Stage, string> = {
  plan: 'review-plan', explain: 'review-explain', 'second-explain': 'review-second-explain', audit: 'review-audit', execute: 'review-execute',
  nearby: 'review-nearby', lenses: 'review-lenses', report: 'review-report', handoff: 'review-handoff', finish: 'review-finish',
}
const INPUTS: Record<Stage, string[]> = {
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
}

/** A testing run (testing.ts) has no explanation or audit: execute works from the plan, and the report from the plan and probes. */
const TESTING_INPUTS: Partial<Record<Stage, string[]>> = {
  execute: ['meta.json', 'plan.md', 'project.md'],
  report: ['meta.json', 'intent.md', 'plan.md', 'execute.md'],
  handoff: ['meta.json', 'intent.md', 'review.json', 'report.md', 'report-prose.json', 'checklist.md', 'plan.md', 'execute.md', 'project.md', 'app-preparation.json', 'preparation-choice.json'],
}
const TESTING_INSTRUCTION = 'purpose is "testing": this run tests the change and reviews no code. Explain, audit and nearby did not run, and nothing here records a code finding. Where the skill has a testing branch, take it; otherwise follow the skill as written.'

/**
 * A Lite run's single pass runs as its report stage, with its own skill and the scripted context only.
 * It writes the report, so it reads what's already settled too, last (#74, #71).
 */
const LITE_SKILL = 'review-lite'
const LITE_INPUTS = ['meta.json', 'intent.md', 'files.md', 'source.diff', 'tests.diff', 'signals.md', MECHANICAL_FILE, 'project.md', 'org-misses.md', COMMENTS_FILE, NON_FINDINGS_FILE]
const isLitePass = (run: Run, stage: Stage) => run.level === 'lite' && stage === 'report'

/** Stages that work before reading earlier conclusions: they never see the baseline's findings. */
const EARLY_STAGES: readonly Stage[] = ['plan', 'explain', 'second-explain', 'audit']

/** The investigation limits each stage follows. */
const STAGE_LIMITS: Partial<Record<Stage, (keyof InvestigationLimits)[]>> = {
  plan: ['additionalFiles'], explain: ['additionalFiles'], 'second-explain': ['additionalFiles'], nearby: ['leads'], lenses: ['additionalFiles'], execute: ['probes'], handoff: ['checks'],
}
const LIMIT_WORDS: Record<keyof InvestigationLimits, string> = {
  additionalFiles: 'additional non-test files to open beyond the diff and listed callers',
  leads: 'nearby leads to investigate',
  probes: 'cases to probe on the local app',
  checks: 'checks to prepare',
}

/** A limit in a stage's words: leads are nearby's leads, or elsewhere the follow-up threads a stage traces. */
function limitWords(stage: Stage, key: keyof InvestigationLimits): string {
  return key === 'leads' && stage !== 'nearby' ? 'follow-up leads to trace past the changed code and its listed callers (a removed helper\'s own callees, a caller\'s callers)' : LIMIT_WORDS[key]
}

/**
 * Missing or unfamiliar sections go to the scout. Only explicit empty lists bypass it.
 * With `explicitNone`, a bare heading isn't empty: the section must say `none`.
 */
function emptyLeadSection(path: string, heading: string, optional = false, explicitNone = false): boolean {
  if (!existsSync(path)) return false
  const lines = readFileSync(path, 'utf8').split(/\r?\n/)
  const label = (line: string) => line.trim().replace(/^(?:#{1,6}\s+|[-*]\s+)/, '').replace(/\*\*/g, '').trim()
  const matches = lines.flatMap((line, index) => {
    const value = label(line)
    return value === heading || value.startsWith(heading + ':') || value.startsWith(heading + ' ') ? [index] : []
  })
  if (!matches.length) return optional
  if (matches.length !== 1) return false
  const [index] = matches
  const body = [label(lines[index]).slice(heading.length).trim().replace(/^(?:\(omit if none\))?:?\s*/, '')]
  for (const line of lines.slice(index + 1)) {
    if (/^#{1,6}\s+/.test(line)) break
    body.push(line)
  }
  const words = body.map((line) => label(line).replace(/^_([^_]+)_$/, '$1'))
  return words.every((word) => /^(?:none\.?|)$/i.test(word)) && (!explicitNone || words.some((word) => /^none\.?$/i.test(word)))
}

/** The audit.md heading that lists the high-risk cases the PR's tests leave unproven, or `none`. */
export const UNTESTED_HEADING = 'Untested high-risk cases'
export const EXECUTE_NOT_NEEDED = 'Standard: the audit left no untested high-risk case'

/**
 * Why a Standard run's execute isn't needed, or null when it should run. It runs
 * on demand: only when the audit leaves an untested high-risk case. Only an
 * explicit `none` skips it: a missing, unfamiliar or bare section runs it.
 */
export function executeOnDemand(run: Pick<Run, 'level' | 'root' | 'workspace' | 'config'>, stage: Stage): string | null {
  // A testing run has no audit: execute is what it is for.
  if (stage !== 'execute' || run.level !== 'standard' || isTestingRun(run)) return null
  return emptyLeadSection(join(run.root, run.workspace, 'audit.md'), UNTESTED_HEADING, false, true) ? EXECUTE_NOT_NEEDED : null
}

/** The audit's revert check: off and why, or the command that runs or joins it. */
function auditRevertCheck(run: Run, settings: UserSettings, root: string): { run: false; reason: string } | { run: true; command: string } {
  const off = revertOff(run, settings.stages.revertCheck)
  return off ? { run: false, reason: off } : { run: true, command: revertCommand(join(root, 'bin', 'reviewkit'), run.id, join(run.root, run.workspace)) }
}

/** How much explain covers: every hunk at Deep and Ultra, only what removed behaviour, claims and signals flag at Standard (#61). */
export const explainScope = (level: string): 'targeted' | 'full' => (level === 'standard' ? 'targeted' : 'full')

/**
 * Whether a stage runs in a background subagent rather than inline, and for
 * explain and nearby, why one runs inline. The level's layout decides
 * (`explanationLayout`); a trivial candidate and a nearby with no leads stay
 * inline at any level.
 */
function routing(run: Run, stage: Stage, host: Host, settings: UserSettings, trivialCandidate: boolean, noNearbyLeads: boolean): { background: boolean; reason?: string } {
  if (stage === 'second-explain') return { background: true }
  if ((stage !== 'explain' && stage !== 'nearby') || !isStoredLevel(run.level)) return { background: false }
  // Plan goes first on a trivial candidate (`explainBeforePlan`), whatever the level's layout says.
  if (stage === 'explain' && trivialCandidate) return { background: false, reason: 'trivial candidate: plan runs first and may skip explain' }
  const pinned = stage === 'explain' && secondExplainStage(run, host).run
  const layout = explanationLayout(run.level, { subagents: pinned ? run.config!.subagents : settings.subagents, host, headless: run.mode === 'headless' })
  if (layout.inline) return { background: false, reason: layout.reason }
  if (stage === 'nearby' && noNearbyLeads) return { background: false, reason: 'the CLI found no nearby leads' }
  if (trivialCandidate) return { background: false, reason: 'trivial candidate: the plan may skip it' }
  return { background: true }
}

/**
 * Whether an inline explain is claimed before plan, so it writes "What the
 * diff does" before anything in the session reads intent.md (#86). A trivial
 * candidate plans first: the plan may skip explain.
 */
export const explainBeforePlan = (ctx: Pick<SpecContext, 'trivialCandidate'>): boolean => !ctx.trivialCandidate

/**
 * At Standard, the limits a stage gets besides its own: reading beyond the
 * diff and context files for every stage that reads code, and follow-up leads
 * for those that trace effects (#86). Deep keeps the per-stage list alone.
 */
const STANDARD_LIMITS: Partial<Record<Stage, (keyof InvestigationLimits)[]>> = {
  plan: ['additionalFiles', 'leads'], explain: ['additionalFiles', 'leads'], audit: ['additionalFiles', 'leads'], report: ['additionalFiles'],
}

const OUTPUT_STAGES: readonly Stage[] = ['plan', 'explain', 'audit', 'execute', 'report']

/** The stages whose output can carry a `## Needs Deep` section, which the report's "Deep suggested" line reads. */
export const NEEDS_DEEP_FILES: Partial<Record<Stage, string>> = { plan: 'plan.md', explain: 'explain.md', audit: 'audit.md' }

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

export function stageSpec(run: Run, stage: Stage, host: Host, settings: UserSettings, root: string, _diffBytes: number, trivialCandidate = false, previous?: Run, noNearbyLeads = false, baseline?: string, earlierFindings?: BaselineFindings, ledger?: Ledger, planStarted = false, tests = testPatterns()) {
  const findingsKnown = run.incremental && earlierFindings && !EARLY_STAGES.includes(stage)
  if (!isStoredLevel(run.level)) throw new Error(`invalid review level: ${run.level}`)
  const lite = isLitePass(run, stage)
  const workspace = join(run.root, run.workspace)
  const second = stage === 'second-explain'
  const lenses = enabledLenses(run.level, run.config?.stages)
  const ultra = run.level === 'ultra' ? run.config?.stages : undefined
  const fullCallChains = stage === 'explain' && ultra?.fullCallChains
  const mediumRiskVariants = ['plan', 'audit', 'execute'].includes(stage) && ultra?.mediumRiskVariants
  const strong = ultraVerification(run, host)
  const route = routing(run, stage, host, settings, trivialCandidate, noNearbyLeads)
  const background = route.background
  const standard = run.level === 'standard' && !lite
  const role = stage === 'nearby' ? 'nearby' : deepWorkflow(run.level) ? 'explainDeep' : 'explain'
  // Settled at run start; older runs fall back to the current settings.
  const pinnedModels = second || (stage === 'explain' && secondExplainStage(run, host).run)
    ? run.config?.models[host]
    : undefined
  const allLimits = run.config?.budget?.limits ?? limitsFor(settings.budget, run.level, ultra?.higherLimits)
  const limitKeys: (keyof InvestigationLimits)[] = lite ? ['additionalFiles']
    : [...new Set([...STAGE_LIMITS[stage] ?? [], ...(standard ? STANDARD_LIMITS[stage] ?? [] : [])])]
  const limits = Object.fromEntries(limitKeys.map((key) => [key, allLimits[key]])) as Partial<InvestigationLimits>
  const tokens = run.config?.budget ? run.config.budget.tokens : settings.budget.tokens[run.level as BudgetLevel] ?? null
  const blind = BLIND_STAGES.includes(stage)
  const testing = isTestingRun(run)
  const cliQuoted = JSON.stringify(join(root, 'bin', 'reviewkit'))
  return {
    version: 1, toolRoot: root, run: run.id, ...(isPrTarget(run.target) ? { pr: run.pr } : {}), target: run.target, stage, host, workspace, base: run.base, head: run.head, mode: run.mode,
    ...(testing ? { purpose: TESTING_PURPOSE } : {}),
    execution: {
      mode: background ? 'subagent' : 'inline',
      model: background ? (pinnedModels ?? settings.models[host])[second ? 'explain' : role] : 'inherit',
      ...(background && host === 'codex' ? { reasoningEffort: stage === 'nearby' ? 'low' : deepWorkflow(run.level) ? 'medium' : 'high' } : {}),
      ...(route.reason ? { reason: route.reason } : {}),
    },
    ...(second ? { paraphrase: { blind: true } } : {}),
    ...(stage === 'lenses' ? { lenses } : {}),
    ...(stage === 'explain' ? {
      explainScope: explainScope(run.level),
      // A subagent explainer gets only this spec. Inline, explain is claimed before plan, so the session hasn't read
      // the intent yet, unless plan already began: a trivial candidate's plan, a claim by name, or a resume.
      paraphrase: { blind: background || !planStarted },
    } : {}),
    // Whether the audit uses the revert check, and the command that runs it or joins the coordinator's
    // background check (revert-job.ts). Off for Lite, headless runs, uncommitted work (#58) and in settings.
    ...(stage === 'audit' ? { revertCheck: auditRevertCheck(run, settings, root) } : {}),
    ...(fullCallChains || mediumRiskVariants ? { ultra: { ...(fullCallChains ? { fullCallChains: true } : {}), ...(mediumRiskVariants ? { mediumRiskVariants: true } : {}) } } : {}),
    ...(stage === 'audit' && run.level === 'ultra' ? { mutationCheck: mutationStage(run) } : {}),
    ...(lite && fastApprovalInput(run) ? { liteFastApproval: true } : {}),
    ...(stage === 'report' && !lite && !testing ? {
      verification: {
        ...(strong ? { run: true } : effectiveStages(settings, false).verifyFindings),
        models: strong ? [strong.model] : verificationModels(settings, host),
        ...(strong ? { allFindings: true } : {}),
        ...(host === 'codex' ? { reasoningEffort: strong ? 'high' : 'low' } : {}),
        independence: 'Give the verifier only the verification input, the settled files it lists in context, and the repository at the pinned commits. Never pass ledger evidence, stage outputs or earlier conclusions: it confirms a claim only by inspecting the cited code itself. Pass the shared input-handling rule to the verifier.',
      },
    } : {}),
    // The blind stages' closed paths, from the classifier the ledger withholds by (#91).
    ...(blind ? { closed: { tests } } : {}),
    budget: { limits, tokens, enforcement: ENFORCEMENT, ...(standard && OUTPUT_STAGES.includes(stage) ? { output: STANDARD_OUTPUT } : {}) },
    ...(!second ? { evidence: {
      ...(ledger ? { current: ledger } : {}),
      list: `${cliQuoted} evidence list ${run.id} --stage ${stage} --json`,
      add: `${cliQuoted} evidence add ${run.id} --json`,
      resolve: `${cliQuoted} evidence resolve ${run.id} <unchecked-id> --stage ${stage} --by <evidence-id> [--environment <text>]`,
    } } : {}),
    skillPath: join(root, 'skills', lite ? LITE_SKILL : SKILLS[stage], 'SKILL.md'),
    cli: join(root, 'bin', 'reviewkit'),
    inputs: (lite ? LITE_INPUTS : (testing && TESTING_INPUTS[stage]) || INPUTS[stage]).map((file) => join(workspace, file)),
    previousRun: second ? null : run.previous,
    previousWorkspace: second ? null : baseline ?? (previous ? join(previous.root, previous.workspace) : null),
    ...(findingsKnown ? { baselineFindings: earlierFindings } : {}),
    output: {
      rules: readFileSync(join(root, 'skills', 'review-pr', 'output-rules.md'), 'utf8').trim(),
      files: [...(OUTPUT[stage] ? [OUTPUT[stage]!] : []), ...(stage === 'report' ? ['review.json', 'report-prose.json', 'checklist.md (when manual checks remain)'] : []), ...(stage === 'nearby' ? ['issues/*.md (only proven leads)'] : []), ...(stage === 'handoff' ? ['checklist.md (with preparation and results fields)'] : [])],
      reply: second ? 'One line: artifact path and the model that did the work. Do not paste the file.'
        : background ? 'One line: artifact path and finding counts. Do not paste the file.' : 'Follow the stage skill, including any reviewer hand-off.',
    },
    instructions: [
      'Follow output.rules for all prose and artifacts. Required structured records and review safeguards still apply.',
      'Read skillPath and follow it with this run id as $ARGUMENTS. The run already exists. Use this workspace and the recorded base/head; never start a run.',
      'Bind <cli> to the absolute cli field and quote it in shell commands. Run it from the repository under review.',
      // Claude permission rules can't express a quoted path holding * or ?, so only there a headless worker falls back to PATH.
      ...(run.mode === 'headless' && stage !== 'finish' && host === 'claude' && /[*?]/.test(root) ? ['For headless Phase A, use reviewkit on PATH as <cli>: the installation path contains shell glob characters.'] : []),
      'The coordinator owns begin/done/fail. Do not repeat lifecycle commands from the stage skill. Take its coordinated branch. Do not clean up except in finish.',
      ...(Object.keys(limits).length ? [`Optional investigation limits: ${Object.entries(limits).map(([key, n]) => `at most ${n} ${limitWords(stage, key as keyof InvestigationLimits)}`).join('; ')}. These replace any number in the skill. Rank by risk and stop at the limit.${second ? ' Note relevant areas you could not inspect in your explanation.' : ' Record what remains with evidence add as kind "unchecked", reason "limit".'}`] : []),
      ...(fullCallChains ? ['The additional-file limit applies to unrelated investigation. Reads needed to trace removed call chains or check callers of changed signatures follow the full call-chain instructions.'] : []),
      ...(testing ? [TESTING_INSTRUCTION] : []),
      ...(standard && standardScope(stage) && !(testing && stage === 'report') ? [standardScope(stage)!] : []),
      ...(standard && stage === 'plan' ? [`At Standard, plan at most ${STANDARD_PLAN_CASES} cases, ranked by risk, the High ones first. This replaces the skill's case count. A risk that doesn't fit gets one line under "## Needs Deep" instead of a case.`] : []),
      ...(standard && NEEDS_DEEP_FILES[stage] ? [standardSearchRule(NEEDS_DEEP_FILES[stage]!)] : []),
      ...(standard && OUTPUT_STAGES.includes(stage) && !testing ? [`Output budget (budget.output): keep each finding's evidence to at most ${STANDARD_OUTPUT.evidenceSentences} sentences and its fix to ${STANDARD_OUTPUT.fixSentences}, with one path:line each.${stage === 'report' ? ` Aim for at most ${STANDARD_OUTPUT.reportLines} lines in report.md; check report warns past it. Caps and Also noted keep the findings; never drop one to fit.` : ''}`] : []),
      ...(!second ? [`Evidence ledger: ${ledger ? 'evidence.current is the ledger as this stage was claimed, in the same form evidence.list returns; use it instead of running evidence.list, and list again only after another stage may have recorded more' : 'run evidence.list before reading'}. Cite "valid" items instead of reading or running them again; "stale" and "unconfirmed" items need fresh evidence before you rely on them. Record the source excerpts and ${blind ? '' : 'command or probe results '}your conclusions rest on, and required or optional work you could not do as kind "unchecked", with evidence.add. Record them together in one call: pipe a JSON array of evidence objects, each with "stage": "${stage}", as printf '%s' '[{...},{...}]' | evidence.add. A refused item rejects the whole batch and names its position; fix it and send the batch again. The report copies an unchecked item's "what" as written, so describe the work itself: no plan case IDs like P3 and no workspace file names like plan.md. When you do work an open unchecked item describes, record the new evidence and close the item with evidence.resolve; only valid evidence closes it, so pass --environment for an execution result. Evidence supports your own reasoning; it never replaces checking a claim.`] : []),
      ...(blind ? [`${second ? 'Work independently of test evidence even if another stage started reading tests.' : `${stage} works before anyone reads the PR's tests: the ledger withholds test files and execution results from it, and refuses to record them.`} Do not look for them elsewhere. A path matching any regular expression in closed.tests is a test, at the base or the head, in the diff or not: test helpers and fixtures, and test runner configuration such as vitest.config.ts, vitest.sandbox.config.ts or jest.config.js. Do not open, show or grep them, and leave tests.diff closed.`] : []),
      'Inputs are available paths, not permission to read everything: obey the skill reading restrictions and handle optional missing files. The planner never reads tests or revert results.',
      ...(run.mode === 'headless' && stage !== 'finish' && !second ? ['Headless Phase A: make no external writes, ask no questions, and do not execute PR code, including tests and the revert check. Record work only running PR code could do (tests, the revert check, the app, a sandbox) as unchecked with reason "headless" and "required": false: the reviewer runs it at --finish.'] : []),
      ...(stage === 'plan' && trivialCandidate ? [`If the plan confirms the trivial claim and writes a single Trivial: line, skip the other analysis and handoff stages with: stage skip ${run.id} ${STAGES.filter((s) => !REQUIRED.includes(s) && (!isOptInStage(s) || (s === 'lenses' && lenses.length > 0))).join(' ')} --reason trivial. This is the only lifecycle exception: the coordinator still completes plan. If the claim is false, skip nothing.`] : []),
      ...(!second ? ['For an incremental run, reuse relevant cases from previousWorkspace/plan.md during planning if present. Never read its other outputs before audit; report consolidates the previous report and any available explanation and structured findings afterward. Previous workspaces are read-only.'] : []),
      ...(stage === 'report' && !testing ? [`Already settled: ${COMMENTS_FILE} (a PR's review threads) and ${NON_FINDINGS_FILE} (what the project says is not a problem here), when the workspace has them. Read them after your own findings are drafted, and apply the rule in ${JSON.stringify(join(root, ...SETTLED_RULE))} before recording each finding: a match is not raised again without new evidence.`] : []),
      ...(findingsKnown ? ['baselineFindings lists what happened to earlier findings of this PR. Revalidate the open ones; status "unknown" means an older run recorded no status. Do not raise a dismissed finding again unless you have new evidence, and then say in its evidence what is new since the dismissal and its reason. Each dismissed finding has a dismissalKind saying why: contradicted (its reason cites the code that handles it; recheck that code), decided (settled outside the code), not-worth-it (valid but not worth acting on), unknown (recorded before kinds).'] : []),
      ...(second ? ['Work independently. Read only the listed inputs and pinned source. Leave every other stage output and the evidence ledger closed, including explain.md. Write only second-explain.md.'] : []),
      ...(stage === 'explain' && pinnedModels ? ['Tell the coordinator which model actually completed this work so it can be recorded on submit for the independent second explainer.'] : []),
      ...(stage === 'explain' ? [
        `Write explain.md's "What the diff does" section from the code before you read intent.md, and keep it as written.${background || !planStarted ? ' Do not open intent.md until that section has a description under it.' : ' paraphrase.blind is false: plan already began in this session and may have read the intent, so mark the paraphrase as the skill says.'}`,
        ...(explainScope(run.level) === 'targeted' ? ['explainScope is targeted (Standard): explain only removed behaviour, the intent\'s claims and what signals.md flags, with no Change map. Deep explains every hunk.'] : []),
      ] : []),
      ...(noNearbyLeads ? ['The CLI found no nearby leads. Write one line saying so to nearby.md in this workspace and return without further investigation.'] : []),
      ...(background ? ['Use a generic agent. Never post, file issues, ask the reviewer, or modify another stage output. Record a blocker in your output and report it if blocked.'] : []),
      ...(lite ? ['This is a Lite review: one pass in this session. Do not dispatch subagents, run a verifier, start the revert check or execute PR code. Write findings, report-prose.json and the rendered report as the skill says.'] : []),
      'Never approve, request changes or merge. GitHub comments and filing drafts require the reviewer to see and explicitly approve the exact text.',
    ],
  }
}

/** The evidence ledger `work` attaches to a claim: exactly what `evidence list --json` returns, so the stage need not list it again. */
export type Ledger = ReturnType<typeof listEvidence>

/** What every stage spec of a run reads: its checked metadata, settings and stages. Read once per call. */
export interface SpecContext {
  meta: { run: string; head: string; base: string; diffBytes: number; trivialTicked?: boolean; intentBoundary?: string; baseline?: string }
  trivialCandidate: boolean
  settings: UserSettings
  stages: ReturnType<typeof stagesOf>
}

/** Read and check the run's workspace metadata. Throws `Refused` when it doesn't match the run. Changes nothing. */
export function specContext(db: Db, run: Run): SpecContext {
  const meta = JSON.parse(readFileSync(join(run.root, run.workspace, 'meta.json'), 'utf8')) as SpecContext['meta']
  if (meta.run !== run.id || meta.head !== run.head || meta.base !== run.base) throw new Refused('run workspace metadata does not match its recorded run/base/head')
  if (!Number.isFinite(meta.diffBytes) || meta.diffBytes < 0) throw new Refused('run metadata has no valid diffBytes')
  const intentPath = join(run.root, run.workspace, 'intent.md')
  const trivialCandidate = meta.trivialTicked === true && existsSync(intentPath) && (meta.intentBoundary !== undefined || !readFileSync(intentPath, 'utf8').includes('Marked trivial, but touches runtime code'))
  return { meta, trivialCandidate, settings: loadSettings(), stages: stagesOf(db, run.key) }
}

/** The CLI found nothing for nearby to investigate: the plan, explanation and probes name no lead. */
function noNearbyLeadsFor(run: Run, stage: Stage, stages: SpecContext['stages']): boolean {
  const workspace = join(run.root, run.workspace)
  return stage === 'nearby'
    && emptyLeadSection(join(workspace, 'plan.md'), 'Noticed nearby (not this PR)')
    && emptyLeadSection(join(workspace, 'explain.md'), 'Nearby leads')
    && (stages.some((row) => row.stage === 'execute' && row.state === 'skipped')
      || emptyLeadSection(join(workspace, 'execute.md'), 'Nearby leads', true))
}

/** Whether `stage`'s spec would say `subagent`, without building the spec. */
export function runsInSubagent(run: Run, stage: Stage, host: Host, ctx: SpecContext): boolean {
  return routing(run, stage, host, ctx.settings, ctx.trivialCandidate, noNearbyLeadsFor(run, stage, ctx.stages)).background
}

/** A completed primary proves the alternate still differs if the primary fell back to another model. */
export function secondExplainBlocker(run: Run, host: Host, stages: SpecContext['stages']): string | null {
  const available = secondExplainStage(run, host)
  if (!available.run) return available.reason ?? 'not enabled for this run'
  const primary = stages.find(({ stage }) => stage === 'explain')
  if (primary?.state !== 'done' || !knownModel(primary.model)) return 'the primary explanation has no recorded model'
  if (!independent(run.config!.models[host].explain, { sourceModels: [primary.model] })) return 'the primary actually used the alternate model'
  return null
}

/** Whether plan has begun: an inline explain claimed after it can't be blind. */
const planStartedIn = (stages: SpecContext['stages']): boolean => stages.some((row) => row.stage === 'plan' && row.state !== 'pending')

/**
 * The stage spec for a run as `stage spec` and `work` return it. Throws
 * `Refused` when the stage can't begin (or, with `running`, isn't running) or
 * the workspace doesn't match the run. Changes nothing.
 */
/**
 * Whether a plan that began could have put the intent in this session's
 * context. A headless stage session starts fresh: plan's reads stay in the
 * session that ran plan, so explain is blind unless this session ran plan
 * first (a trivial candidate's order, when the two share a session).
 */
function planReadHere(run: Run): boolean {
  const pinned = pinnedStages(run)
  if (!pinned) return true
  const plan = pinned.indexOf('plan')
  const explain = pinned.indexOf('explain')
  return plan >= 0 && (explain < 0 || plan < explain)
}

export function buildSpec(db: Db, repo: number, run: Run, name: Stage, host: Host,
  { ledger, ctx = specContext(db, run), running = false }: { ledger?: Ledger; ctx?: SpecContext; running?: boolean } = {}) {
  // A running stage gets its spec again only when its claim is delivered again or adopted.
  const why = refusal(run.state, ctx.stages, running ? 'done' : 'begin', name)
  if (why) throw new Refused(why)
  if (name === 'second-explain') {
    const blocker = secondExplainBlocker(run, host, ctx.stages)
    if (blocker) throw new Refused(`second explainer cannot run: ${blocker}`)
  }
  const previous = name !== 'second-explain' && run.previous ? getRun(db, repo, run.previous) : undefined
  const baseline = run.incremental && ctx.meta.baseline === 'baseline' ? join(run.root, run.workspace, 'baseline') : undefined
  const result = stageSpec(run, name, host, ctx.settings, toolRoot(), ctx.meta.diffBytes, ctx.trivialCandidate, previous, noNearbyLeadsFor(run, name, ctx.stages), baseline,
    name !== 'second-explain' && run.incremental ? baselineFindings(db, run) : undefined, ledger, planStartedIn(ctx.stages) && planReadHere(run), testPatterns(projectConfigOf(run)))
  if (name === 'report' && ctx.stages.some(({ stage, state }) => stage === 'second-explain' && state === 'done')) {
    result.inputs.push(join(result.workspace, OUTPUT['second-explain']!))
  }
  if (name === 'report' && ctx.stages.some(({ stage, state }) => stage === 'lenses' && state === 'done')) {
    result.inputs.push(join(result.workspace, OUTPUT.lenses!))
  }
  if (!existsSync(result.skillPath)) throw new Refused(`stage skill is missing: ${result.skillPath}`)
  return result
}

export function spec({ positionals, values }: Args): void {
  const [id, name] = positionals
  if (positionals.length !== 2 || !isStage(name)) usageError('usage: reviewkit stage spec <run> <stage> [--json] --host claude|codex')
  if (values.reason) usageError('--reason is only for stage skip')
  const host = hostArg(values.host)
  const { db, repo, run } = openRun(id)
  try {
    let result: ReturnType<typeof buildSpec>
    try {
      result = buildSpec(db, repo, run, name, host)
    } catch (error) {
      if (error instanceof Refused) throw new Error(`reviewkit stage spec refused: ${error.message}`)
      throw error
    }
    console.log(values.json ? JSON.stringify(result, null, 2) : `${result.stage}: ${result.execution.mode} (${result.execution.model})\n${result.skillPath}\nworkspace: ${result.workspace}`)
  } finally { db.close() }
}
