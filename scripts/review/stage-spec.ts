/** One host-neutral stage contract. The CLI owns routing; plugins only dispatch it. */
import { isPrTarget } from './target'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hostArg, usageError, type Args } from './args'
import { toolRoot } from './tool-root'
import { isStoredLevel } from './depth'
import { openRun } from './run-context'
import { isOptInStage, isStage, OUTPUT, pinnedStages, refusal, REQUIRED, STAGES, type Stage } from './runs'
import { ENFORCEMENT } from './budget'
import { BLIND_STAGES, type listEvidence } from './evidence'
import { limitsFor, loadSettings, mutationStage, runVerificationModels, runVerifyStage, secondExplainStage, ultraVerification, type BudgetLevel, type Host, type InvestigationLimits, type UserSettings } from './settings'
import { baselineFindings, type BaselineFindings } from './lifecycle'
import { checkResults } from './manual'
import { testPatterns } from './paths'
import type { Db } from './db'
import { projectConfigOf, getRun, stagesOf, type Run } from './run-records'
import { Refused } from './run-lifecycle'
import { COMMENTS_FILE, NON_FINDINGS_FILE, SETTLED_RULE } from './settled'
import { fastApprovalInput } from './fast-approval'
import { independent, knownModel } from './verification'
import { enabledLenses } from './ultra-lenses'
import { revertCommand, revertOff } from './revert-job'
import { profileOf } from './profiles'
import { EXECUTE_NOT_NEEDED, NEARBY_NO_LEADS } from './skip-reasons'

export { NEEDS_DEEP_FILES, STANDARD_FREE_SEARCHES, standardSearchRule } from './profiles'

/** Stages that work before reading earlier conclusions: they never see the baseline's findings. */
const EARLY_STAGES: readonly Stage[] = ['plan', 'explain', 'second-explain', 'audit']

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
export { EXECUTE_NOT_NEEDED, NEARBY_NO_LEADS }

/**
 * Why a Standard run's execute isn't needed, or null when it should run. It runs
 * on demand: only when the audit leaves an untested high-risk case. Only an
 * explicit `none` skips it: a missing, unfamiliar or bare section runs it.
 */
export function executeOnDemand(run: Pick<Run, 'level' | 'root' | 'workspace' | 'config'>, stage: Stage): string | null {
  // A testing run has no audit: execute is what it is for.
  if (stage !== 'execute' || !isStoredLevel(run.level) || !profileOf(run).executeOnDemand) return null
  return emptyLeadSection(join(run.root, run.workspace, 'audit.md'), UNTESTED_HEADING, false, true) ? EXECUTE_NOT_NEEDED : null
}

/** The audit's revert check: off and why, or the command that runs or joins it. */
function auditRevertCheck(run: Run, settings: UserSettings, root: string): { run: false; reason: string } | { run: true; command: string } {
  const off = revertOff(run, settings.stages.revertCheck)
  return off ? { run: false, reason: off } : { run: true, command: revertCommand(join(root, 'bin', 'reviewkit'), run.id, join(run.root, run.workspace)) }
}

/**
 * Whether a stage runs in a background subagent rather than inline, and for
 * explain and nearby, why one runs inline. The level's layout decides
 * (the profile's `layout`); a trivial candidate and a nearby with no leads stay
 * inline at any level.
 */
function routing(run: Run, stage: Stage, host: Host, settings: UserSettings, trivialCandidate: boolean, noNearbyLeads: boolean): { background: boolean; reason?: string } {
  if (stage === 'second-explain') return { background: true }
  if ((stage !== 'explain' && stage !== 'nearby') || !isStoredLevel(run.level)) return { background: false }
  // Plan goes first on a trivial candidate (`explainBeforePlan`), whatever the level's layout says.
  if (stage === 'explain' && trivialCandidate) return { background: false, reason: 'trivial candidate: plan runs first and may skip explain' }
  const pinned = stage === 'explain' && secondExplainStage(run, host).run
  const layout = profileOf(run).layout({ subagents: pinned ? run.config!.subagents : settings.subagents, host, headless: run.mode === 'headless' })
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

export function stageSpec(run: Run, stage: Stage, host: Host, settings: UserSettings, root: string, trivialCandidate = false, previous?: Run, noNearbyLeads = false, baseline?: string, earlierFindings?: BaselineFindings, ledger?: Ledger, planStarted = false, tests = testPatterns()) {
  if (stage === 'finish') throw new Refused(`finish has no stage spec: no session closes a run out (#158); \`reviewkit run finish ${run.id}\` finishes it`)
  const findingsKnown = run.incremental && earlierFindings && !EARLY_STAGES.includes(stage)
  if (!isStoredLevel(run.level)) throw new Error(`invalid review level: ${run.level}`)
  const profile = profileOf(run)
  const workspace = join(run.root, run.workspace)
  const second = stage === 'second-explain'
  const lenses = enabledLenses(run)
  // The opt-in additions a level offers (Ultra's), as the run's settings saved them.
  const ultra = profile.additions ? run.config?.stages : undefined
  const fullCallChains = stage === 'explain' && ultra?.fullCallChains
  const mediumRiskVariants = ['plan', 'audit', 'execute'].includes(stage) && ultra?.mediumRiskVariants
  const strong = ultraVerification(run, host)
  const route = routing(run, stage, host, settings, trivialCandidate, noNearbyLeads)
  const background = route.background
  const role = stage === 'nearby' ? 'nearby' : profile.explainer.role
  // Settled at run start; older runs fall back to the current settings.
  const pinnedModels = second || (stage === 'explain' && secondExplainStage(run, host).run)
    ? run.config?.models[host]
    : undefined
  const allLimits = run.config?.budget?.limits ?? limitsFor(settings.budget, run.level, ultra?.higherLimits)
  const limits = Object.fromEntries(profile.limits[stage].map((key) => [key, allLimits[key]])) as Partial<InvestigationLimits>
  const tokens = run.config?.budget ? run.config.budget.tokens : settings.budget.tokens[run.level as BudgetLevel] ?? null
  const blind = BLIND_STAGES.includes(stage)
  const cliQuoted = JSON.stringify(join(root, 'bin', 'reviewkit'))
  return {
    version: 1, toolRoot: root, run: run.id, ...(isPrTarget(run.target) ? { pr: run.pr } : {}), target: run.target, stage, host, workspace, base: run.base, head: run.head, mode: run.mode,
    ...(profile.recordedPurpose ? { purpose: profile.recordedPurpose } : {}),
    execution: {
      mode: background ? 'subagent' : 'inline',
      model: background ? (pinnedModels ?? settings.models[host])[second ? 'explain' : role] : 'inherit',
      ...(background && host === 'codex' ? { reasoningEffort: stage === 'nearby' ? 'low' : profile.explainer.codexEffort } : {}),
      ...(route.reason ? { reason: route.reason } : {}),
    },
    ...(second ? { paraphrase: { blind: true } } : {}),
    ...(stage === 'lenses' ? { lenses } : {}),
    ...(stage === 'explain' ? {
      explainScope: profile.explainScope,
      // A subagent explainer gets only this spec. Inline, explain is claimed before plan, so the session hasn't read
      // the intent yet, unless plan already began: a trivial candidate's plan, a claim by name, or a resume.
      paraphrase: { blind: background || !planStarted },
    } : {}),
    // Whether the audit uses the revert check, and the command that runs it or joins the coordinator's
    // background check (revert-job.ts). Off for Lite, headless runs, uncommitted work (#58) and in settings.
    ...(stage === 'audit' ? { revertCheck: auditRevertCheck(run, settings, root) } : {}),
    ...(fullCallChains || mediumRiskVariants ? { ultra: { ...(fullCallChains ? { fullCallChains: true } : {}), ...(mediumRiskVariants ? { mediumRiskVariants: true } : {}) } } : {}),
    ...(stage === 'audit' && profile.additions ? { mutationCheck: mutationStage(run) } : {}),
    ...(profile.singlePass === stage && fastApprovalInput(run) ? { liteFastApproval: true } : {}),
    ...(stage === 'report' && profile.verifiesFindings ? {
      verification: {
        // Settled at run start, as `report --verification-input` reads it; older runs fall back to the current settings.
        ...(strong ? { run: true } : runVerifyStage(run, () => settings)),
        models: strong ? [strong.model] : runVerificationModels(run, host, () => settings),
        ...(strong ? { allFindings: true } : {}),
        ...(host === 'codex' ? { reasoningEffort: strong ? 'high' : 'low' } : {}),
        independence: 'Give the verifier only the verification input, the settled files it lists in context, and the repository at the pinned commits. Never pass ledger evidence, stage outputs or earlier conclusions: it confirms a claim only by inspecting the cited code itself. Pass the shared input-handling rule to the verifier.',
      },
    } : {}),
    // The blind stages' closed paths, from the classifier the ledger withholds by (#91).
    ...(blind ? { closed: { tests } } : {}),
    budget: { limits, tokens, enforcement: ENFORCEMENT, ...(profile.outputBudget?.stages.includes(stage) ? { output: profile.outputBudget.budget } : {}) },
    ...(!second ? { evidence: {
      ...(ledger ? { current: ledger } : {}),
      list: `${cliQuoted} evidence list ${run.id} --stage ${stage} --json`,
      add: `${cliQuoted} evidence add ${run.id} --json`,
      resolve: `${cliQuoted} evidence resolve ${run.id} <unchecked-id> --stage ${stage} --by <evidence-id> [--environment <text>]`,
    } } : {}),
    skillPath: join(root, 'skills', profile.skills[stage], 'SKILL.md'),
    cli: join(root, 'bin', 'reviewkit'),
    inputs: profile.inputs[stage].map((file) => join(workspace, file)),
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
      ...(run.mode === 'headless' && host === 'claude' && /[*?]/.test(root) ? ['For headless Phase A, use reviewkit on PATH as <cli>: the installation path contains shell glob characters.'] : []),
      'The coordinator owns begin/done/fail. Do not repeat lifecycle commands from the stage skill. Take its coordinated branch. Do not clean up.',
      ...(Object.keys(limits).length ? [`Optional investigation limits: ${Object.entries(limits).map(([key, n]) => `at most ${n} ${limitWords(stage, key as keyof InvestigationLimits)}`).join('; ')}. These replace any number in the skill. Rank by risk and stop at the limit.${second ? ' Note relevant areas you could not inspect in your explanation.' : ' Record what remains with evidence add as kind "unchecked", reason "limit".'}`] : []),
      ...(fullCallChains ? ['The additional-file limit applies to unrelated investigation. Reads needed to trace removed call chains or check callers of changed signatures follow the full call-chain instructions.'] : []),
      ...profile.instructions[stage] ?? [],
      ...(!second ? [`Evidence ledger: ${ledger ? 'evidence.current is the ledger as this stage was claimed, in the same form evidence.list returns; use it instead of running evidence.list, and list again only after another stage may have recorded more' : 'run evidence.list before reading'}. Cite "valid" items instead of reading or running them again; "stale" and "unconfirmed" items need fresh evidence before you rely on them. Record the source excerpts and ${blind ? '' : 'command or probe results '}your conclusions rest on, and required or optional work you could not do as kind "unchecked", with evidence.add. Record them together in one call: pipe a JSON array of evidence objects, each with "stage": "${stage}", as printf '%s' '[{...},{...}]' | evidence.add. A refused item rejects the whole batch and names its position; fix it and send the batch again. The report copies an unchecked item's "what" as written, so describe the work itself: no plan case IDs like P3 and no workspace file names like plan.md. When you do work an open unchecked item describes, record the new evidence and close the item with evidence.resolve; only valid evidence closes it, so pass --environment for an execution result. Evidence supports your own reasoning; it never replaces checking a claim.`] : []),
      ...(blind ? [`${second ? 'Work independently of test evidence even if another stage started reading tests.' : `${stage} works before anyone reads the PR's tests: the ledger withholds test files and execution results from it, and refuses to record them.`} Do not look for them elsewhere. A path matching any regular expression in closed.tests is a test, at the base or the head, in the diff or not: test helpers and fixtures, and test runner configuration such as vitest.config.ts, vitest.sandbox.config.ts or jest.config.js. Do not open, show or grep them, and leave tests.diff closed.`] : []),
      'Inputs are available paths, not permission to read everything: obey the skill reading restrictions and handle optional missing files. The planner never reads tests or revert results.',
      ...(run.mode === 'headless' && !second ? ['Headless Phase A: make no external writes, ask no questions, and do not execute PR code, including tests and the revert check. Record work only running PR code could do (tests, the revert check, the app, a sandbox) as unchecked with reason "headless" and "required": false: the reviewer runs it after reading the draft.'] : []),
      ...(stage === 'plan' && trivialCandidate ? [`If the plan confirms the trivial claim and writes a single Trivial: line, skip the other analysis and handoff stages with: stage skip ${run.id} ${STAGES.filter((s) => !REQUIRED.includes(s) && (!isOptInStage(s) || (s === 'lenses' && lenses.length > 0))).join(' ')} --reason trivial. This is the only lifecycle exception: the coordinator still completes plan. If the claim is false, skip nothing.`] : []),
      ...(!second ? ['For an incremental run, reuse relevant cases from previousWorkspace/plan.md during planning if present. Never read its other outputs before audit; report consolidates the previous report and any available explanation and structured findings afterward. Previous workspaces are read-only.'] : []),
      ...(stage === 'report' && profile.readsSettled ? [`Already settled: ${COMMENTS_FILE} (a PR's review threads) and ${NON_FINDINGS_FILE} (what the project says is not a problem here), when the workspace has them. Read them after your own findings are drafted, and apply the rule in ${JSON.stringify(join(root, ...SETTLED_RULE))} before recording each finding: a match is not raised again without new evidence.`] : []),
      ...(findingsKnown ? ['baselineFindings lists what happened to earlier findings of this PR. Revalidate the open ones; status "unknown" means an older run recorded no status. Do not raise a dismissed finding again unless you have new evidence, and then say in its evidence what is new since the dismissal and its reason. Each dismissed finding has a dismissalKind saying why: contradicted (its reason cites the code that handles it; recheck that code), decided (settled outside the code), not-worth-it (valid but not worth acting on), unknown (recorded before kinds).'] : []),
      ...(second ? ['Work independently. Read only the listed inputs and pinned source. Leave every other stage output and the evidence ledger closed, including explain.md. Write only second-explain.md.'] : []),
      ...(stage === 'explain' && pinnedModels ? ['Tell the coordinator which model actually completed this work so it can be recorded on submit for the independent second explainer.'] : []),
      ...(stage === 'explain' ? [
        `Write explain.md's "What the diff does" section from the code before you read intent.md, and keep it as written.${background || !planStarted ? ' Do not open intent.md until that section has a description under it.' : ' paraphrase.blind is false: plan already began in this session and may have read the intent, so mark the paraphrase as the skill says.'}`,
        ...(profile.explainScope === 'targeted' ? ['explainScope is targeted (Standard): explain only removed behaviour, the intent\'s claims and what signals.md flags, with no Change map. Deep explains every hunk.'] : []),
      ] : []),
      ...(noNearbyLeads ? ['The CLI found no nearby leads. Write one line saying so to nearby.md in this workspace and return without further investigation.'] : []),
      ...(background ? ['Use a generic agent. Never post, file issues, ask the reviewer, or modify another stage output. Record a blocker in your output and report it if blocked.'] : []),
      ...profile.closingInstructions[stage] ?? [],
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
    // A skipped execute's probes, if it wrote any before it was skipped, can still name leads.
    && (existsSync(join(workspace, 'execute.md'))
      ? emptyLeadSection(join(workspace, 'execute.md'), 'Nearby leads', true)
      : stages.some((row) => row.stage === 'execute' && row.state === 'skipped'))
}

/**
 * Why nearby isn't needed, or null when it should run: the CLI found no lead
 * for it in the plan, the explanation or the probes. Nearby waits for explain,
 * audit and execute, so their outputs are final when `work` reaches it; a
 * missing output or section counts as a lead, never as none.
 */
export function nearbyNotNeeded(run: Run, stage: Stage, stages: SpecContext['stages']): string | null {
  return noNearbyLeadsFor(run, stage, stages) ? NEARBY_NO_LEADS : null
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
  const result = stageSpec(run, name, host, ctx.settings, toolRoot(), ctx.trivialCandidate, previous, noNearbyLeadsFor(run, name, ctx.stages), baseline,
    name !== 'second-explain' && run.incremental ? baselineFindings(db, run) : undefined, ledger, planStartedIn(ctx.stages) && planReadHere(run), testPatterns(projectConfigOf(run)))
  if (name === 'report' && ctx.stages.some(({ stage, state }) => stage === 'second-explain' && state === 'done')) {
    result.inputs.push(join(result.workspace, OUTPUT['second-explain']!))
  }
  if (name === 'report' && ctx.stages.some(({ stage, state }) => stage === 'lenses' && state === 'done')) {
    result.inputs.push(join(result.workspace, OUTPUT.lenses!))
  }
  // A failed manual check stays a result, never a finding (#158), so the next review would lose it: report carries it into its own checks.
  const failed = name === 'report' && run.incremental && previous ? failedBaselineChecks(db, previous) : []
  if (failed.length) {
    Object.assign(result, { baselineFailedChecks: failed })
    result.instructions.push(`baselineFailedChecks lists manual checks that failed in run ${previous!.id}, the run this one compares against. Nothing turned them into findings, so carry each into this report's manualChecks (its steps and expected result are in previousWorkspace/review.json when it is still there), its title saying it failed in run ${previous!.id}, for the reviewer to check again on this head; raise a finding as well only where the code shows the failure.`)
  }
  if (!existsSync(result.skillPath)) throw new Refused(`stage skill is missing: ${result.skillPath}`)
  return result
}

/** The manual checks that failed in `run`, with their recorded results, or none when they can't be read. */
function failedBaselineChecks(db: Db, run: Run): { id: string; title: string; risk: string; note: string }[] {
  try {
    return checkResults(db, run).filter((check) => check.status === 'fail').map(({ id, title, risk, note }) => ({ id, title, risk, note }))
  } catch { return [] }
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
