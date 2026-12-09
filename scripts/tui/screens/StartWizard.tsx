/**
 * Start a review (#124): what to review, code review or QA, and how deep, with
 * the level routing picks and the estimate at each level, then the agent that
 * runs it and the advanced options under a fold. Start runs it (#161): `reviewkit
 * run start …` sets the run up, then `reviewkit run drive <run>` runs it with
 * the person's own Claude Code or Codex, detached, so it goes on when the TUI
 * quits, and the review's Stages follow it. `c` copies the run start command
 * instead, to run in a terminal. QA can't start here yet: it needs execute,
 * which a run ReviewKit drives skips (#158). The preview runs in a child
 * process (start-preview.ts), so the keys keep answering while git and gh work.
 */
import { DEFAULT_PURPOSE, levelTraits, needsExecute } from '../../review/profiles'
import type { Host } from '../../review/settings'
import { useEffect, useRef, useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { LEVELS, levelName, type ReviewLevel } from '../../review/depth'
import { copiedMessage } from '../clipboard'
import { labelOf, matches, safeText, truncate, wrap } from '../model'
import {
  commandLine, commandRows, driveStartArgv, estimateText, fixedLevel, fullProblem, intentProblem, levelProblem, levelText, prProblem,
  purposeFor, purposeOptions, purposeText, QA_NOT_YET, rangeProblem, revProblem, targetText,
  type Problem, type Purpose, type StartChoice, type TargetChoice,
} from '../start'
import type { Bill, PreviewInput, StartPreview, Starter } from '../start-preview'
import type { DriveOptions, DriveStarted, PlanLoad, RunSummary } from '../source'
import { HOST_NAME, planCrowded } from '../plan-load'
import type { Targets } from '../targets'
import { ACCENT, C, GLYPH, MUTED, PLAIN, TONE, TONE_GLYPH } from '../theme'
import { HELP, KeyHelp } from '../components/Help'
import { HalfRow } from '../components/Pane'
import { Shell, shellBody, useShell, type Toast } from '../components/Shell'
import { Viewport, type Row } from '../components/Viewport'
import { edited } from '../components/input'

/** What to review (a PR, commits or uncommitted work), which one, then purpose, level and the command. */
export const STEPS = ['what', 'which', 'purpose', 'level', 'confirm'] as const
type Kind = 'pr' | 'commits' | 'uncommitted'
/** The row of the first step for each kind of target run start can find. */
const KIND_OF: Record<TargetChoice['kind'], number> = { pr: 0, commit: 1, range: 1, uncommitted: 2 }
type Step = (typeof STEPS)[number]

type Field = 'pr' | 'commit' | 'range' | 'intent'
interface Prompt { field: Field; ask: string; text: string; staged?: boolean; error?: string }

/** A row the cursor can rest on. */
interface Option {
  id: string
  label: string
  /** Right of the label, muted. */
  note?: string
  /** Shown under the selected option. */
  details?: string[]
  /** Why it can't be picked; it still shows, with the reason. */
  disabled?: string
}

type Detected = { state: 'looking' } | { state: 'found'; preview: StartPreview } | { state: 'none'; why: string }
type Previewed = { data?: StartPreview; error?: string }

/** What the preview depends on: not the level (every level is estimated) nor the intent. */
const previewInput = (choice: Pick<StartChoice, 'target' | 'purpose' | 'full' | 'exclude'>): PreviewInput => ({
  target: choice.target.kind === 'uncommitted' ? { kind: 'uncommitted', staged: choice.target.staged } : choice.target,
  purpose: choice.purpose, full: choice.full, exclude: choice.exclude,
})
const keyOf = (input: PreviewInput) => JSON.stringify(input)

const FIELD: Record<Field, { ask: string; check: (text: string) => Problem }> = {
  pr: { ask: 'PR number', check: prProblem },
  commit: { ask: 'Commit (a SHA, HEAD~1, a branch)', check: (text) => revProblem(text) },
  range: { ask: 'Range <base>..<head>', check: rangeProblem },
  intent: { ask: 'What it is for, one line (enter alone: Lite only)', check: intentProblem },
}

/** What the wizard says on the run's Stages once it started it (#161). */
export interface StartedNote { text: string; tone?: Toast['tone'] }

export function StartWizard({ starter, drive, runOf, planLoad, prCodeQuestion, allowPrCode, onStarted, width, height, onBack }: {
  /** Already passed through safeStarter. */
  starter: Starter
  /** `reviewkit run drive` detached (source.drive). Without it, or without starter.start, Start can't run a review here. */
  drive?: (id: string, options?: DriveOptions) => Promise<DriveStarted>
  /** A run as the state database has it, once run start set it up: whether it waits for its estimate's confirmation. */
  runOf?: (id: string) => RunSummary | undefined
  /** What runs on a host now, and the plan path's limit (source.planLoad): at the limit, Start asks first. */
  planLoad?: (host: Host) => PlanLoad
  /** Whether this repository still has to allow running PR code (source.prCodeQuestion, #185): Start asks it first, once. */
  prCodeQuestion?: () => string | undefined
  /** Record a y to that question (source.allowPrCode). */
  allowPrCode?: () => void
  /** The run is set up (and driven, unless the note says why not): open its Stages, with the note. Without it, Start can't run a review here. */
  onStarted?: (id: string, note: StartedNote) => void
  width: number
  height: number
  onBack: () => void
}) {
  const { exit } = useApp()
  const { active, copy } = useShell()
  const [toast, setShownToast] = useState<Toast>()
  const setToast = (next: Toast | undefined) => setShownToast(next && { ...next, text: safeText(next.text) })
  const [step, setStep] = useState<Step>('what')
  const [kind, setKind] = useState<Kind>('pr')
  const [targets, setTargets] = useState<{ data?: Targets; error?: string; done: boolean }>({ done: !starter.targets })
  /** Commits marked with space: the ends of a range. */
  const [marks, setMarks] = useState<string[]>([])
  const [filter, setFilter] = useState('')
  const [filtering, setFiltering] = useState(false)
  const [cursor, setCursor] = useState(0)
  const [detected, setDetected] = useState<Detected>({ state: 'looking' })
  const [target, setTarget] = useState<TargetChoice>()
  const [purpose, setPurpose] = useState<Purpose>(DEFAULT_PURPOSE)
  const [level, setLevel] = useState<'auto' | ReviewLevel>('auto')
  const [full, setFull] = useState(false)
  // A headless review takes neither excludes for one run nor a run to join or replace.
  const existing = 'refuse' as const
  const exclude: string[] = []
  const [advanced, setAdvanced] = useState(false)
  /** The whole command in the body, when the rows under it can't hold it all. */
  const [showCommand, setShowCommand] = useState(false)
  const [commandTop, setCommandTop] = useState(0)
  const [help, setHelp] = useState(false)
  const [prompt, setShownPrompt] = useState<Prompt>()
  // The prompt as the keys left it: keys that arrive together (a paste, a fast typist) each see the one before.
  const live = useRef<Prompt>(undefined)
  const setPrompt = (next: Prompt | undefined) => { live.current = next; setShownPrompt(next) }
  const [previews, setPreviews] = useState<Record<string, Previewed>>({})
  const [runsApp] = useState(() => starter.runsApp())
  const abort = useRef(new AbortController())
  /** The last row the whole command can scroll to, from its last draw. */
  const lastRow = useRef(0)
  useEffect(() => () => abort.current.abort(), [])

  /** The agents on PATH that can run it, Claude Code first; undefined when the starter can't tell (run drive picks). */
  const [hosts] = useState(() => starter.hosts?.())
  const [host, setHost] = useState<Host | undefined>(() => hosts?.[0])
  /** Whether Start is setting the run up or launching it: keys don't start a second one. */
  const [starting, setStarting] = useState(false)
  /** At the plan path's limit, why Start asks before starting another (#161): y starts it, any other key leaves it. */
  const [crowded, setCrowded] = useState<string>()
  /** Before the first review here that runs PR code, the question Start asks (#185): y allows it and starts, n starts without it, any other key leaves it. */
  const [consent, setConsent] = useState<string>()
  /** Which bill each host would use, read in the background once per host (#161). */
  const [bills, setBills] = useState<Partial<Record<Host | 'any', Bill>>>({})
  useEffect(() => {
    const key = host ?? 'any'
    if (bills[key]) return
    starter.bill?.(host, abort.current.signal).then((read) => { if (read && !abort.current.signal.aborted) setBills((all) => ({ ...all, [key]: read })) }, () => {})
  }, [host])
  const bill = bills[host ?? 'any']

  const remember = (input: PreviewInput, entry: Previewed) => setPreviews((all) => ({ ...all, [keyOf(input)]: entry }))

  // The open PRs, this branch's commits and the uncommitted work, for the lists.
  useEffect(() => {
    starter.targets?.(abort.current.signal).then(
      (data) => { if (!abort.current.signal.aborted) setTargets({ data, done: true }) },
      (error: unknown) => { if (!abort.current.signal.aborted) setTargets({ error: safeText((error as Error).message), done: true }) },
    )
  }, [starter])

  // Find the target as run start with no target does, and preview it, as soon as the wizard opens.
  useEffect(() => {
    starter.preview({ purpose: DEFAULT_PURPOSE, full: false, exclude: [] }, abort.current.signal).then(
      (preview) => {
        if (abort.current.signal.aborted) return
        setDetected({ state: 'found', preview })
        // The kind run start found is marked (found); the cursor stays on the first option, as on Home.
        remember(previewInput({ target: preview.target, purpose: DEFAULT_PURPOSE, full: false, exclude: [] }), { data: preview })
      },
      (error: unknown) => { if (!abort.current.signal.aborted) setDetected({ state: 'none', why: safeText((error as Error).message) }) },
    )
  }, [starter])

  const choiceSoFar = target && { target, purpose, full, exclude }
  const wanted = choiceSoFar && previewInput(choiceSoFar)
  const current = wanted && previews[keyOf(wanted)]
  // Preview each new combination of target, purpose, --full and excludes once; the level needs none.
  useEffect(() => {
    if (!wanted || previews[keyOf(wanted)]) return
    remember(wanted, {})
    starter.preview(wanted, abort.current.signal).then(
      (data) => { if (!abort.current.signal.aborted) remember(wanted, { data }) },
      (error: unknown) => { if (!abort.current.signal.aborted) remember(wanted, { error: safeText((error as Error).message) }) },
    )
  }, [wanted && keyOf(wanted)])

  const choice: StartChoice | undefined = target && { target, level, purpose, full, existing, exclude }
  let argv: string[] | undefined
  let argvProblem: string | undefined
  try {
    argv = choice && driveStartArgv(choice, host)
  } catch (error) {
    argvProblem = (error as Error).message
  }
  /** Why Start can't run the review here, past the choice itself. */
  const runProblem = !starter.start || !drive || !onStarted ? 'nothing can run a review from here: c copies the command to run in a terminal'
    : hosts && !hosts.length ? 'neither Claude Code nor Codex is on PATH: install and sign in to one, or c copies the command'
      : undefined

  const go = (next: Step) => { setStep(next); setCursor(0); setFilter(''); setFiltering(false); if (next !== 'which') setMarks([]) }
  const pickTarget = (picked: TargetChoice) => {
    setTarget(picked)
    // A choice the new target rules out goes back to its default.
    if (fullProblem(picked)) setFull(false)
    if (levelProblem(level, picked, purpose)) setLevel('auto')
    setPurpose(purposeFor(purpose, runsApp, picked))
    go('purpose')
  }

  // ── the options of each step ──
  const options = ((): Option[] => {
    const t = targets.data
    const found = detected.state === 'found' ? detected.preview.target : undefined
    if (step === 'what') {
      const here = t?.prs.find((pr) => pr.here)
      const ahead = t?.commits.filter((c) => c.ahead).length ?? 0
      const looking = !targets.done ? 'looking…' : undefined
      const mark = (row: number) => (found && KIND_OF[found.kind] === row ? ' (found)' : '')
      return [
        {
          id: 'pr', label: `A pull request${mark(0)}`,
          note: (looking ?? (t ? `${t.prs.length} open${here ? ` · #${here.number} is this branch` : ''}` : 'by number')),
          details: [found?.kind === 'pr' ? `run start would pick PR #${found.pr}, open for this branch.` : 'Its description, linked issues and review threads come with it.', ...(t?.prProblem ? [t.prProblem] : [])],
        },
        {
          id: 'commits', label: `Commits${mark(1)}`,
          note: (looking ?? (t ? (ahead ? `${ahead} ahead of ${t.base} · or any range` : `one commit or a range`) : 'by name')),
          details: ['One commit, against its first parent, or a range of them.'],
        },
        {
          id: 'uncommitted', label: `Uncommitted work${mark(2)}`,
          note: (looking ?? (t ? `${t.uncommitted} changed file${t.uncommitted === 1 ? '' : 's'}${t.staged ? `, ${t.staged} staged` : ''}` : '')),
          details: ['Staged and unstaged changes, and new files, against HEAD. Snapshotted, so later edits don\'t change it.'],
          ...(t && !t.uncommitted && found?.kind !== 'uncommitted' ? { disabled: 'nothing changed here' } : {}),
        },
      ]
    }
    if (step === 'which') {
      const keep = (option: Option) => matches(filter, option.label, option.note)
      if (kind === 'pr') {
        const prs: Option[] = (t?.prs ?? []).map((pr) => ({
          id: `pr:${pr.number}`,
          label: `#${pr.number}  ${pr.title}${found?.kind === 'pr' && found.pr === pr.number ? ' (found)' : ''}`,
          note: `${pr.here ? 'this branch · ' : ''}${pr.draft ? 'draft · ' : ''}${pr.author} · ${pr.age} · +${pr.additions} −${pr.deletions}`,
        }))
        const listed = new Set((t?.prs ?? []).map((pr) => pr.number))
        const foundPr: Option[] = found?.kind === 'pr' && !listed.has(found.pr) ? [{ id: `pr:${found.pr}`, label: `#${found.pr}  ${detected.state === 'found' ? detected.preview.label : ''} (found)`, note: 'this branch' }] : []
        return [
          ...[...foundPr, ...prs].filter(keep),
          ...(!targets.done ? [{ id: 'loading', label: 'Listing the open PRs…', disabled: 'gh, in the background' }] : []),
          { id: 'pr-other', label: 'Another PR, by number…', details: [t?.prProblem ?? 'Any PR of this repository, open or not.'] },
        ]
      }
      if (kind === 'commits') {
        const ahead = (t?.commits ?? []).filter((c) => c.ahead).length
        // The range run start found, else this branch against its base.
        const whole = found?.kind === 'range' ? found.range : ahead > 1 ? `${t!.base}..HEAD` : undefined
        const branch: Option[] = whole ? [{
          id: 'branch', label: `The whole branch: ${whole}${found?.kind === 'range' ? ' (found)' : ''}`,
          note: ahead ? `${ahead} commits` : undefined, details: ['Every commit on this branch that its base lacks.'],
        }] : []
        const commits: Option[] = (t?.commits ?? []).map((c, i, all) => {
          const firstOld = !c.ahead && (i === 0 || all[i - 1].ahead)
          const mark = marks.includes(c.sha) ? '◆ ' : '  '
          return {
            id: `commit:${c.sha}`, label: `${mark}${c.sha}  ${c.subject}${found?.kind === 'commit' && found.rev.startsWith(c.sha) ? ' (found)' : ''}`,
            note: `${firstOld ? `on ${t!.base} · ` : ''}${c.age}`,
            details: [marks.length === 1 && !marks.includes(c.sha) ? `enter: the range from ${marks[0]} to ${c.sha}.` : 'enter takes this commit; space marks it as one end of a range.'],
          }
        })
        return [
          ...[...branch, ...commits].filter(keep),
          ...(!targets.done ? [{ id: 'loading', label: 'Listing the commits…', disabled: 'git, in the background' }] : []),
          { id: 'commit-other', label: 'A commit, by name…', details: ['A SHA, HEAD~1, a branch or a tag.'] },
          { id: 'range-other', label: 'A range, by name…', details: ['<base>..<head>: the commits in head that base lacks.'] },
        ]
      }
      const staged = t?.staged ?? 1
      return [
        { id: 'uncommitted', label: `All uncommitted work${found?.kind === 'uncommitted' && !found.staged ? ' (found)' : ''}`, note: t ? `${t.uncommitted} file${t.uncommitted === 1 ? '' : 's'}` : undefined, details: ['Staged and unstaged changes, and new files, against HEAD.'] },
        { id: 'staged', label: `Only what is staged${found?.kind === 'uncommitted' && found.staged ? ' (found)' : ''}`, note: t ? `${staged} file${staged === 1 ? '' : 's'}` : undefined, details: ['The index against HEAD.'], ...(t && !staged ? { disabled: 'nothing is staged' } : {}) },
      ]
    }
    if (step === 'purpose') {
      // QA runs execute, which a run ReviewKit drives skips until #158: it can't start here.
      return purposeOptions(runsApp, target).map((option) => (needsExecute(option.id) && !option.disabled ? { ...option, disabled: QA_NOT_YET } : option))
    }
    if (step === 'level') {
      const data = current?.data
      const fixed = target && fixedLevel(target, purpose)
      const estimate = (of: ReviewLevel) => data?.estimates.find((e) => e.level === of)
      const auto = fixed?.level ?? data?.route?.level
      const autoEstimate = auto && estimate(auto)
      return [
        {
          id: 'auto', label: auto ? `Automatic → ${levelName(auto)}` : 'Automatic',
          note: autoEstimate ? estimateText(autoEstimate) : undefined,
          details: [
            fixed ? `Why: ${fixed.why}.` : data?.route ? `Why: ${data.route.reason}.` : current?.error ? 'Routing waits for the preview.' : 'Working out the route…',
            ...(data?.unchanged && !full ? [`No commits since run ${data.unchanged}: run start only points at that review. Pick a level, or Full review under Advanced, to review it again in full.`] : []),
          ],
        },
        ...LEVELS.map((of): Option => {
          const e = estimate(of)
          const problem = target && levelProblem(of, target, purpose)
          return {
            id: of, label: levelName(of), note: e ? estimateText(e) : undefined,
            details: [
              ...(e?.usual ? [`${levelName(of)} estimate: ${e.usual}.`] : []),
              ...(e?.confirm && e.why ? [`run start asks you to confirm first: ${e.why}.`] : []),
              ...(e?.cost?.unavailable ? [`No amount: ${e.cost.unavailable}.`] : []),
              ...(levelTraits(of).about ? [levelTraits(of).about!] : []),
            ],
            ...(problem ? { disabled: problem } : {}),
          }
        }),
      ]
    }
    if (step === 'confirm') {
      const fullWhy = target && fullProblem(target)
      const problem = argvProblem ?? runProblem
      const who = host ? HOST_NAME[host] : 'your Claude Code or Codex'
      return [
        crowded && !problem ? {
          id: 'start', label: 'Start another? y yes · any other key no',
          details: [`${crowded}.`, 'y starts it anyway; any other key leaves it unstarted.'],
        } : consent && !problem ? {
          id: 'start', label: 'Allow? y yes · n no · any other key leaves it',
          details: [consent, `y allows it here and starts; n starts without the revert check and asks again next time.`],
        } : {
          id: 'start', label: starting ? 'Starting…' : 'Start the review',
          details: problem ? [problem] : [`Sets the run up, then runs it with ${who} on this machine, to its report. It goes on if you quit; its Stages follow it here.`],
          ...(problem ? { disabled: problem } : starting ? { disabled: 'starting the review' } : {}),
        },
        ...(hosts && hosts.length > 1 && host ? [{
          id: 'host', label: `Run with ${HOST_NAME[host]}`, note: 'enter switches',
          details: [`Both are on PATH: enter switches to ${HOST_NAME[hosts.find((other) => other !== host)!]}. The bill above follows it.`],
        }] : []),
        { id: 'advanced', label: `${advanced ? GLYPH.open : GLYPH.closed} Advanced`, note: advanced ? undefined : 'full review' },
        ...(advanced ? [
          { id: 'full', label: '  Full review', note: full ? 'on (--full)' : 'off', details: ['A reviewed PR gets only the commits since its last finished review; --full reviews all of it again.'], ...(fullWhy ? { disabled: fullWhy } : {}) },
        ] : []),
      ]
    }
    return []
  })()
  const at = Math.min(cursor, Math.max(0, options.length - 1))
  const selected = options[at]

  /** `c`: the command that sets the run up, exactly as it runs (no `$ `), once there is a target. */
  const copyCommand = () => {
    if (!argv) return setToast({ text: argvProblem ? safeText(argvProblem) : 'Nothing to copy yet: pick a target first.', tone: argvProblem ? 'warn' : undefined })
    setToast({ text: `${copiedMessage('the run start command', copy(`${commandLine(argv)}\n`, 'reviewkit-run-start.txt'))}: run it in a terminal, then run drive`, tone: 'good' })
  }
  const canCopy = Boolean(argv)

  /**
   * Enter on Start (#161): `run start` sets the run up, then `run drive` runs
   * it, detached. A run that waits for its estimate's confirmation, as
   * the state database records it, is left waiting: its Stages ask, and R
   * confirms. run start prints "Confirmation required" for a large estimate at
   * any level, but only that run waits, so the text decides nothing. A drive
   * that stops at once is said there too, where R tries again.
   */
  const startReview = (anyway = false, asked = false) => {
    if (!argv || starting || !starter.start || !drive || !onStarted) return
    // On a plan, at the limit of reviews running on this host: ask first, before run start sets anything up.
    const crowd = anyway ? undefined : planCrowded(host && planLoad?.(host), host, bill?.kind)
    if (crowd) return setCrowded(crowd.text)
    // The first review here that would run the PR's code asks once (#185). Lite and uncommitted work run none.
    const resolved = level !== 'auto' ? level : (target && fixedLevel(target, purpose))?.level ?? current?.data?.route?.level
    const question = asked || (resolved && levelTraits(resolved).noRevertCheck) || target?.kind === 'uncommitted' ? undefined : prCodeQuestion?.()
    if (question) return setConsent(question)
    setStarting(true)
    setToast({ text: `Setting up ${target ? targetText(target) : 'the review'}: run start fetches and captures the change…` })
    starter.start(argv).then(async ({ run }) => {
      if (abort.current.signal.aborted) return
      const recorded = runOf?.(run)
      if (recorded?.waitingFor === 'confirmation') {
        return onStarted(run, { text: `Run ${run} waits for you: ${recorded.waitingReason ?? 'confirm its estimate'}. R confirms it and runs it.`, tone: 'warn' })
      }
      const who = host ? HOST_NAME[host] : 'your agent'
      try {
        const how = await drive(run, host ? { host } : {})
        onStarted(run, how === 'done' ? { text: `Run ${run} ran to its report.`, tone: 'good' } : { text: `Run ${run} is running with ${who}: it goes on if you quit.`, tone: 'good' })
      } catch (error) {
        onStarted(run, { text: `Run ${run} is set up, but run drive stopped: ${(error as Error).message}. R runs it again.`, tone: 'bad' })
      }
    }, (error: unknown) => {
      if (abort.current.signal.aborted) return
      setStarting(false)
      setToast({ text: `run start refused: ${(error as Error).message}`, tone: 'bad' })
    })
  }

  const choose = () => {
    if (!selected || selected.disabled) return
    if (step === 'what') {
      setKind(selected.id as Kind)
      return go('which')
    }
    if (step === 'which') {
      const id = selected.id
      if (id.startsWith('pr:')) return pickTarget({ kind: 'pr', pr: Number(id.slice(3)) })
      if (id === 'branch') return pickTarget({ kind: 'range', range: detected.state === 'found' && detected.preview.target.kind === 'range' ? detected.preview.target.range : `${targets.data!.base}..HEAD` })
      if (id.startsWith('commit:')) {
        const sha = id.slice(7)
        const other = marks.find((m) => m !== sha)
        if (!other) return pickTarget({ kind: 'commit', rev: sha })
        // A range from the older end's parent to the newer end: the list is newest first.
        const order = (targets.data?.commits ?? []).map((c) => c.sha)
        const [newer, older] = order.indexOf(sha) < order.indexOf(other) ? [sha, other] : [other, sha]
        return pickTarget({ kind: 'range', range: `${older}~1..${newer}` })
      }
      if (id === 'pr-other') return setPrompt({ field: 'pr', ask: FIELD.pr.ask, text: '' })
      if (id === 'commit-other') return setPrompt({ field: 'commit', ask: FIELD.commit.ask, text: '' })
      if (id === 'range-other') return setPrompt({ field: 'range', ask: FIELD.range.ask, text: '' })
      if (id === 'uncommitted' || id === 'staged') return setPrompt({ field: 'intent', ask: FIELD.intent.ask, text: '', staged: id === 'staged' })
    }
    if (step === 'purpose') {
      setPurpose(selected.id as Purpose)
      if (target && levelProblem(level, target, selected.id as Purpose)) setLevel('auto')
      return go('level')
    }
    if (step === 'level') {
      setLevel(selected.id as 'auto' | ReviewLevel)
      return go('confirm')
    }
    if (step === 'confirm') {
      if (selected.id === 'start') return startReview()
      if (selected.id === 'host' && hosts && host) return setHost(hosts.find((other) => other !== host) ?? host)
      if (selected.id === 'advanced') return setAdvanced((open) => !open)
      if (selected.id === 'full') return setFull((on) => !on)
    }
  }

  const submit = (entry: Prompt) => {
    const text = entry.text.trim()
    const problem = FIELD[entry.field].check(text)
    if (problem) return setPrompt({ ...entry, error: problem })
    setPrompt(undefined)
    if (entry.field === 'pr') return pickTarget({ kind: 'pr', pr: Number(text) })
    if (entry.field === 'commit') return pickTarget({ kind: 'commit', rev: text })
    if (entry.field === 'range') return pickTarget({ kind: 'range', range: text })
    if (entry.field === 'intent') return pickTarget({ kind: 'uncommitted', staged: entry.staged === true, ...(text ? { intent: text } : {}) })
  }

  useInput((input, key) => {
    if (help) return
    if (starting) {
      if (input === 'q') return exit()
      return setToast({ text: 'Starting the review: run start is still setting it up.' })
    }
    setToast(undefined)
    if (crowded) {
      setCrowded(undefined)
      if ((input === 'y' || input === 'Y') && !key.ctrl && !key.meta) return startReview(true)
      return setToast({ text: 'Not started: nothing was set up.' })
    }
    if (consent) {
      setConsent(undefined)
      const answer = key.ctrl || key.meta ? undefined : input.toLowerCase()
      if (answer === 'y') {
        try {
          allowPrCode?.()
        } catch (error) {
          return setToast({ text: `Not started: could not record your answer: ${(error as Error).message}`, tone: 'bad' })
        }
        return startReview(true, true)
      }
      if (answer === 'n') return startReview(true, true)
      return setToast({ text: 'Not started: nothing was set up.' })
    }
    if (live.current) {
      const now = live.current
      if (key.escape) return setPrompt(undefined)
      if (key.return) return submit(now)
      const next = edited(now.text, input, key)
      if (next !== undefined) setPrompt({ ...now, text: next, error: undefined })
      return
    }
    if (input === '?') return setHelp(true)
    if (showCommand) {
      if (input === 'q') return exit()
      if (input === 'c') return copyCommand()
      if (input === 'v' || key.escape || key.return) return setShowCommand(false)
      if (input === 'j' || key.downArrow) return setCommandTop((top) => Math.min(top + 1, lastRow.current))
      if (input === 'k' || key.upArrow) return setCommandTop((top) => Math.max(0, top - 1))
      return
    }
    if (filtering) {
      if (key.return || key.escape) { if (key.escape) setFilter(''); return setFiltering(false) }
      const next = edited(filter, input, key)
      if (next !== undefined) { setFilter(next); setCursor(0) }
      return
    }
    if (input === 'q') return exit()
    // After the filter: typed there, c and v are text.
    if (input === 'c') return copyCommand()
    if (input === 'v' && argv) { setCommandTop(0); return setShowCommand(true) }
    if (input === '/' && step === 'which' && kind !== 'uncommitted') return setFiltering(true)
    if (input === ' ' && step === 'which' && selected?.id.startsWith('commit:')) {
      const sha = selected.id.slice(7)
      return setMarks((now) => (now.includes(sha) ? now.filter((m) => m !== sha) : [...now, sha].slice(-2)))
    }
    if (key.escape && filter) return setFilter('')
    if (key.escape) {
      const index = STEPS.indexOf(step)
      return index === 0 ? onBack() : go(STEPS[index - 1])
    }
    if (input === 'j' || key.downArrow) return setCursor(Math.min(at + 1, options.length - 1))
    if (input === 'k' || key.upArrow) return setCursor(Math.max(at - 1, 0))
    if (key.return || input === ' ') return choose()
  }, { isActive: active })

  // ── drawing ──
  if (help) return <KeyHelp screen="start" width={width} height={height} hide={['x']} onClose={() => setHelp(false)} />

  // Home's layout: no sidebar, one centred column, one question at a time.
  const body = shellBody(width, height, false)
  const W = Math.max(10, Math.min(COLUMN, body.width - 4))
  const compact = body.height < 16

  const stepIndex = STEPS.indexOf(step)
  const summary = [
    target ? targetText(target) : undefined,
    stepIndex > 2 ? purposeText(purpose) : undefined,
    step === 'confirm' ? levelText(level) : undefined,
  ].filter(Boolean).join(' · ')

  const question = { text: QUESTION[step === 'which' ? `which:${kind}` : step] ?? '', color: undefined as string | undefined }

  // What the preview says, under the question: muted, only on the steps it matters to.
  const info: { text: string; color?: string; label?: string }[] = []
  /** Under the options, dimmed: what the numbers rest on (a PR as of your last fetch). */
  const footnote: string[] = []
  /** The size of the change, after the picks so far. */
  let changed: string | undefined
  const say = (line: string, color?: string) => { for (const [i, part] of wrap(line, W).entries()) info.push({ text: i && color ? `  ${part}` : part, color }) }
  if (!showCommand && (step === 'level' || (step === 'confirm' && !compact))) {
    const data = current?.data
    if (!current || (!current.data && !current.error)) say('Working out the level and estimates: git and gh run in the background…')
    else if (current.error) say(`${TONE_GLYPH.warn} Couldn't preview: ${current.error}`, TONE.warn)
    else if (data) {
      if (data.problem) say(`${TONE_GLYPH.warn} ${data.problem}`, TONE.warn)
      if (data.asOf) footnote.push(...wrap(data.asOf, W))
      if (data.change && step === 'confirm') {
        info.push({ label: 'Change', text: truncate(`${count(data.change.files)} file${data.change.files === 1 ? '' : 's'}, ${count(data.change.lines)} lines${data.change.excluded ? `, ${data.change.excluded} excluded` : ''}${data.incremental ? ` · since run ${data.incremental.run}` : ''}`, W - CARD) })
      } else if (data.change) {
        changed = `${count(data.change.files)} file${data.change.files === 1 ? '' : 's'}, ${count(data.change.lines)} lines changed${data.change.excluded ? `, ${count(data.change.excluded)} excluded` : ''}${data.incremental ? ` since run ${data.incremental.run}` : ''}`
      }
    }
    if (step === 'confirm' && data?.estimates.length) {
      const effective = level === 'auto' ? (target && fixedLevel(target, purpose)?.level) ?? data.route?.level : level
      const e = effective && data.estimates.find((x) => x.level === effective)
      if (e) info.push({ label: 'Level', text: truncate(`${levelText(level)}${level === 'auto' && effective ? ` → ${levelName(effective)}` : ''} · ${estimateText(e)}`, W - CARD) })
    }
  }

  // The confirm step reads as a card: what you picked, one line each.
  if (step === 'confirm' && !showCommand && target && !compact) {
    info.unshift({ label: 'Target', text: truncate(targetText(target), W - CARD) }, { label: 'Purpose', text: purposeText(purpose) })
    if (!info.some((line) => line.label === 'Level')) info.push({ label: 'Level', text: levelText(level) })
    // Who pays, before anything starts: the plan, or an API key billed per token (#161).
    if (bill) {
      info.push({
        label: 'Bill', text: truncate(`${HOST_NAME[bill.host]} · ${bill.text}`, W - CARD),
        ...(bill.kind === 'signed-out' ? { color: TONE.warn } : {}),
      })
    }
  }

  // The command exactly as it runs: cut at the column's width, every character kept, so the rows joined are the command.
  const commandText = argv ? `$ ${commandLine(argv)}` : ''
  const allCommandRows = commandText ? commandRows(commandText, W) : []

  const rows: Row[] = []
  const text = (key: string, line: string, color?: string, bold = false) => rows.push({ key, node: <Text color={color} bold={bold}>{line}</Text> })
  let focus: [number, number] = [0, 0]

  if (showCommand && argv) {
    rows.push({ key: 'cmd:rule', node: <Text color={C.border}>{GLYPH.rule.repeat(W)}</Text> })
    for (const [i, line] of allCommandRows.entries()) text(`cmd:${i}`, line, ACCENT)
    lastRow.current = Math.max(0, rows.length - 1)
    const top = Math.min(commandTop, lastRow.current)
    focus = [top, Math.min(rows.length - 1, top + Math.max(1, body.height - (compact ? 6 : 10)) - 1)]
  } else {
    // Home's rows: the label left, its note right, the selected one on the accent fill, its details under it.
    const spaced = step !== 'which' && !compact && body.height >= options.length * 2 + 17
    if (spaced) rows.push({ key: 'gap:top', node: null })
    for (const [i, option] of options.entries()) {
      const isAt = i === at
      const first = rows.length
      const note = option.disabled ? (option.id === 'detected' && option.note) || 'unavailable' : option.note ?? ''
      const room = W - 4
      // The label wins: a PR's title or a commit's subject keeps most of the row, and the note takes what is left.
      const label = truncate(option.label, Math.max(8, Math.min(option.label.length, room - 2 - Math.min(note.length, Math.floor(room * 0.4)))))
      const noteShown = truncate(note, Math.max(0, room - label.length - 2))
      const line = `${isAt ? GLYPH.cursor : ' '} ${label}${' '.repeat(Math.max(2, room - label.length - noteShown.length))}${noteShown}`
      const on = isAt && !option.disabled
      rows.push({
        key: `o:${option.id}`,
        bg: on ? C.selectedBg : undefined,
        fg: on ? C.selectedFg : undefined,
        node: (
          <Text>
            <Text color={on ? undefined : option.disabled ? MUTED : undefined} bold={on} dimColor={Boolean(option.disabled)}>{` ${line.slice(0, 2 + label.length)}`}</Text>
            <Text color={on ? undefined : MUTED}>{line.slice(2 + label.length)}</Text>
          </Text>
        ),
      })
      if (isAt) {
        const lines = [...(option.disabled ? [`Unavailable: ${option.disabled}`] : []), ...(option.details ?? [])]
        for (const [d, detail] of lines.entries()) {
          // An option you can pick takes its details into its fill: one card, the option and what it means.
          for (const [w, part] of wrap(detail, W - 6).entries()) {
            rows.push(on
              ? { key: `d:${option.id}:${d}:${w}`, bg: C.selectedBg, fg: C.selectedMuted, node: <Text>{`     ${part}`}</Text> }
              : { key: `d:${option.id}:${d}:${w}`, node: <Text color={d === 0 && option.disabled ? TONE.warn : MUTED}>{`     ${part}`}</Text> })
          }
        }
        focus = [first, rows.length - 1]
      }
      if (spaced) rows.push({ key: `gap:${option.id}`, node: null })
    }
    // The blank rows between the options: a fill over or under one reaches halfway into it, so the card reads as a pill.
    for (const [i, row] of rows.entries()) {
      if (row.node === null) row.node = <HalfRow width={W} above={PLAIN ? undefined : rows[i - 1]?.bg} below={PLAIN ? undefined : rows[i + 1]?.bg} />
    }
  }

  // The command, only where it is the thing to read: the confirm step (all of it with v, anywhere).
  const commandRoom = Math.max(1, Math.min(3, body.height - (compact ? 6 : 14)))
  const room = allCommandRows.length > commandRoom ? Math.max(2, commandRoom) : commandRoom
  const elided = allCommandRows.length > room
  const showCommandBlock = !showCommand && step === 'confirm'
  const commandLines = showCommand ? [truncate(`the whole command, above: ${allCommandRows.length} rows`, W)]
    : !showCommandBlock ? []
      : !commandText ? (argvProblem ? [truncate(argvProblem, W)] : [])
        : elided ? [...allCommandRows.slice(0, room - 1), truncate(`… ${allCommandRows.length - room + 1} more row${allCommandRows.length - room + 1 === 1 ? '' : 's'}: v shows the whole command`, W)]
          : allCommandRows

  // A field, inline under the options, as a form would have it.
  const promptRows = prompt ? [
    { key: 'p:ask', node: <Text color={MUTED} wrap="truncate-end">{prompt.ask}</Text> },
    { key: 'p:field', node: <Text wrap="truncate-end"><Text color={ACCENT}>{'› '}</Text>{prompt.text.slice(-(W - 4))}<Text inverse>{' '}</Text></Text> },
    ...(prompt.error ? [{ key: 'p:error', node: <Text color={TONE.bad} wrap="truncate-end">{`${TONE_GLYPH.bad} ${prompt.error}`}</Text> }] : []),
  ] : []
  const filterRow = filtering || filter
    ? <Text wrap="truncate-end"><Text color={ACCENT}>/ </Text>{filter}{filtering ? <Text inverse> </Text> : null}<Text color={MUTED}>{filtering ? '   enter keep · esc clear' : '   esc clears it'}</Text></Text>
    : null

  const stepper = STEPS.map((name, i) => ({ name, i, here: name === step, past: stepIndex > i }))
  const above = (compact ? 0 : 3) + 1 + (summary && step !== 'confirm' ? 1 : 0) + (step === 'confirm' && info.length ? 1 : 0) + info.length + (filterRow ? 1 : 0) + (compact ? 0 : 1)
  const below = (footnote.length && !compact ? footnote.length + 1 : 0) + (promptRows.length ? promptRows.length + 1 : 0) + (commandLines.length ? commandLines.length + (showCommand ? 0 : compact ? 1 : 2) : 0)
  const listHeight = Math.max(1, Math.min(rows.length, body.height - above - below))

  const statusKeys = prompt ? ['enter ok', 'esc cancel'] : showCommand ? HELP.startCommand : step === 'which' ? HELP.startWhich : HELP.start
  const statusHide = [
    ...(prompt || showCommand ? [] : step === 'which' ? [...(kind === 'commits' ? [] : ['space']), ...(kind === 'uncommitted' ? ['/'] : [])] : ['x', ...(elided ? [] : ['v'])]),
    ...(canCopy ? [] : ['c']),
  ]

  return (
    <Shell
      width={width}
      height={height}
      crumb="new review"
      mode={prompt ? 'TYPE' : filtering ? 'FILTER' : 'START'}
      keys={statusKeys}
      hide={statusHide}
      toast={toast}
      typing={Boolean(prompt) || filtering}
      commands={[
        ...(argv && !runProblem && step === 'confirm' ? [{ id: 'start-review', label: 'Start the review', key: 'enter', ...(starting ? { reason: 'starting it' } : {}), run: () => startReview() }] : []),
        ...(canCopy ? [{ id: 'copy-command', label: 'Copy the run start command', key: 'c', run: copyCommand }] : []),
        ...(argv ? [{ id: 'command', label: 'Show the whole command', key: 'v', run: () => { setCommandTop(0); setShowCommand(true) } }] : []),
      ]}
      bare
    >
      <Box flexDirection="column" width={body.width} height={body.height} alignItems="center" justifyContent={compact ? 'flex-start' : 'center'}>
        <Box flexDirection="column" width={W} flexShrink={0}>
          {compact ? null : (
            <>
              <Text wrap="truncate-end">
                <Text color={C.brand} bold>New review</Text>
                <Text color={MUTED}>{`   step ${Math.min(STEPS.length, (stepIndex < 0 ? STEPS.length : stepIndex + 1))} of ${STEPS.length}`}</Text>
              </Text>
              <Text wrap="truncate-end">
                {stepper.map(({ name, i, here, past }) => (
                  <Text key={name}>
                    {i ? <Text color={past ? C.accent : C.border}>{' ── '}</Text> : null}
                    <Text color={here ? ACCENT : past ? C.accent : MUTED} bold={here}>{past && !here ? TONE_GLYPH.good : here ? '●' : '○'} {labelOf(name)}</Text>
                  </Text>
                ))}
              </Text>
              <Text> </Text>
            </>
          )}
          <Text bold color={question.color} wrap="truncate-end">{question.text}</Text>
          {summary && step !== 'confirm' ? <Text color={MUTED} wrap="truncate-end">{changed ? `${summary} · ${changed}` : summary}</Text> : null}
          {step === 'confirm' && info.length ? <Text> </Text> : null}
          {info.map((line, i) => line.label
            ? <Text key={`info:${i}`} wrap="truncate-end"><Text color={MUTED}>{line.label.padEnd(CARD)}</Text><Text color={line.color}>{line.text}</Text></Text>
            : <Text key={`info:${i}`} color={line.color ?? MUTED} wrap="truncate-end">{line.text}</Text>)}
          {compact ? null : <Text> </Text>}
          {filterRow}
          <Viewport rows={rows} focus={focus} height={listHeight} width={W} />
          {footnote.length && !compact ? <><Text> </Text>{footnote.map((line, i) => <Text key={`fn:${i}`} color={MUTED} dimColor wrap="truncate-end">{line}</Text>)}</> : null}
          {promptRows.length ? <><Text> </Text>{promptRows.map((row) => <Box key={row.key} height={1} width={W}>{row.node}</Box>)}</> : null}
          {commandLines.length ? (
            <>
              {showCommand ? null : <>{compact ? null : <Text> </Text>}<Text color={C.border}>{GLYPH.rule.repeat(W)}</Text></>}
              {commandLines.map((line, i) => (
                <Box key={`cmd:${i}`} height={1} width={W} flexShrink={0}><Text color={argv && !(elided && i === commandLines.length - 1) && !showCommand ? ACCENT : MUTED} wrap="truncate-end">{line}</Text></Box>
              ))}
            </>
          ) : null}
        </Box>
      </Box>
    </Shell>
  )
}

/** A count with thousands separated: 11,603. */
const count = (n: number) => n.toLocaleString('en-US')


/** The width of a label on the confirm step's card. */
const CARD = 10

/** The column's widest, as Home's. */
const COLUMN = 72

/** The question each step asks. */
const QUESTION: Record<string, string> = {
  what: 'What do you want to review?',
  'which:pr': 'Which pull request?',
  'which:commits': 'Which commits?',
  'which:uncommitted': 'Which changes?',
  purpose: 'Code review, or QA?',
  level: 'How deep should it go?',
  confirm: 'Ready to review',
}
