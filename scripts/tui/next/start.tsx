/**
 * New review, as a popup of two moves: pick what to review (type a PR number,
 * a range or a commit, or choose from the open PRs, this branch and your
 * uncommitted work), then say how (review or QA, how deep) and start. It uses
 * the New review popup's own pieces: the Starter's preview (read-only), `run start`
 * to set the run up and `run drive` to run it with your own agent, the
 * plan-limit question and the one-time question before a repository's PR code
 * runs here (#185).
 */
import { useEffect, useRef, useState } from 'react'
import { Box, Text, useInput } from 'ink'
import { DEFAULT_PURPOSE, levelTraits } from '../../review/profiles'
import { LEVELS, levelName, type ReviewLevel } from '../../review/depth'
import type { Host } from '../../review/settings'
import { matches, safeText, truncate, wrap } from '../model'
import { commandLine, driveStartArgv, estimateText, fixedLevel, fullProblem, intentProblem, levelProblem, purposeOptions, purposeFor, targetText, type Purpose, type StartChoice, type TargetChoice } from '../start'
import type { Bill, PreviewInput, StartPreview, Starter } from '../start-preview'
import type { DriveOptions, DriveStarted, PlanLoad, RunSummary } from '../source'
import { HOST_NAME, planCrowded } from '../plan-load'
import type { Targets } from '../targets'
import { editLine, lineOf, type Line } from '../components/input'
import { Caret } from '../components/Caret'
import { C, MUTED, PLAIN, TONE } from '../theme'
import { Button, columnOf, TabBar } from './frame'
import { Hit } from './mouse'

/** What the popup tells the screen once a run is set up: its id and what to say about it. */
export interface Started { run: string; text: string; tone?: 'good' | 'warn' | 'bad' }

interface Option { id: string; label: string; note?: string; target?: TargetChoice; disabled?: string }

/** The lists to choose from, one tab each. */
const TABS = ['Stacks', 'PRs', 'Commits', 'Uncommitted'] as const
type Tab = (typeof TABS)[number]

/** The tab a target is listed on. */
export function tabOf(target: TargetChoice): Tab {
  return target.kind === 'stack' ? 'Stacks' : target.kind === 'pr' ? 'PRs' : target.kind === 'uncommitted' ? 'Uncommitted' : 'Commits'
}

/** A typed value as a target: a PR number, a range, or a commit. */
export function typedTarget(text: string): TargetChoice | undefined {
  const value = text.trim().replace(/^#/, '')
  // Never an option: a leading dash would be read as one by git. Seven or more digits are an abbreviated commit, not a PR.
  if (value.startsWith('-')) return undefined
  if (/^\d{1,6}$/.test(value)) return { kind: 'pr', pr: Number(value) }
  if (/^[A-Za-z0-9._/~^@{}+:][A-Za-z0-9._/~^@{}+:-]*\.\.[A-Za-z0-9._/~^@{}+:-]+$/.test(value)) return { kind: 'range', range: value }
  if (/^[0-9a-f]{7,40}$/i.test(value) || /^HEAD(~\d+)?$/.test(value)) return { kind: 'commit', rev: value }
  return undefined
}

const sameTarget = (a: TargetChoice, b: TargetChoice) => JSON.stringify(a) === JSON.stringify(b)

export function NewReview({ starter, drive, runOf, planLoad, prCodeQuestion, allowPrCode, onStarted, onClose, onNote, onCopy, width, height }: {
  starter: Starter
  drive?: (id: string, options?: DriveOptions) => Promise<DriveStarted>
  runOf?: (id: string) => RunSummary | undefined
  planLoad?: (host: Host) => PlanLoad
  prCodeQuestion?: () => string | undefined
  allowPrCode?: () => void
  onStarted: (started: Started) => void
  onClose: () => void
  onNote: (text: string) => void
  /** Copy the `run start` command as a person would type it (c). */
  onCopy?: (text: string) => void
  width: number
  height: number
}) {
  const [line, setLine] = useState<Line>(lineOf())
  const text = line.text
  const [cursor, setCursor] = useState(0)
  const [targets, setTargets] = useState<{ data?: Targets; error?: string; done: boolean }>({ done: !starter.targets })
  const [found, setFound] = useState<StartPreview>()
  /** The tab you switched to; until you do, the one the suggestion is on. */
  const [chosenTab, setChosenTab] = useState<Tab>()
  const [phase, setPhase] = useState<'pick' | 'intent' | 'how'>('pick')
  /** Uncommitted work asks what it is for first (no intent: Lite only, no QA): which kind, and the line so far. */
  const [intentFor, setIntentFor] = useState<{ staged: boolean; line: Line }>()
  const [target, setTarget] = useState<TargetChoice>()
  const [purpose, setPurpose] = useState<Purpose>(DEFAULT_PURPOSE)
  const [level, setLevel] = useState<'auto' | ReviewLevel>('auto')
  /** `--full`: a PR already reviewed gets only its new commits unless this is on. */
  const [full, setFull] = useState(false)
  const [previews, setPreviews] = useState<Record<string, { data?: StartPreview; error?: string }>>({})
  const [starting, setStarting] = useState(false)
  /** Set at once by begin(): two keys in one tick can't both start a run. */
  const going = useRef(false)
  const [asking, setAsking] = useState<{ kind: 'crowd' | 'consent'; text: string }>()
  const [runsApp] = useState(() => starter.runsApp())
  const [hosts] = useState(() => starter.hosts?.())
  const [hostAt, setHostAt] = useState(0)
  const host: Host | undefined = hosts?.[hostAt]
  /** Which bill each host would use, read in the background once per host (#161). */
  const [bills, setBills] = useState<Partial<Record<Host | 'any', Bill>>>({})
  useEffect(() => {
    const key = host ?? 'any'
    if (bills[key]) return
    starter.bill?.(host, abort.current.signal).then((read) => { if (read && !abort.current.signal.aborted) setBills((all) => ({ ...all, [key]: read })) }, () => {})
  }, [host])
  const bill = bills[host ?? 'any']
  const abort = useRef(new AbortController())
  useEffect(() => () => abort.current.abort(), [])

  useEffect(() => {
    starter.targets?.(abort.current.signal).then(
      (data) => { if (!abort.current.signal.aborted) setTargets({ data, done: true }) },
      (error: unknown) => { if (!abort.current.signal.aborted) setTargets({ error: safeText((error as Error).message), done: true }) },
    )
    // What `run start` with no target would pick, as the first suggestion.
    starter.preview({ purpose: DEFAULT_PURPOSE, full: false, exclude: [] }, abort.current.signal).then(
      (preview) => { if (!abort.current.signal.aborted) setFound(preview) },
      () => {},
    )
  }, [starter])

  const input: PreviewInput | undefined = target && { target, purpose, full, exclude: [] }
  const key = input ? JSON.stringify(input) : ''
  useEffect(() => {
    if (!input || previews[key]) return
    setPreviews((all) => ({ ...all, [key]: {} }))
    starter.preview(input, abort.current.signal).then(
      (data) => { if (!abort.current.signal.aborted) setPreviews((all) => ({ ...all, [key]: { data } })) },
      (error: unknown) => { if (!abort.current.signal.aborted) setPreviews((all) => ({ ...all, [key]: { error: safeText((error as Error).message) } })) },
    )
  }, [key])
  const preview = previews[key]

  /** Everything to choose from, by tab. */
  const lists = ((): Record<Tab, Option[]> => {
    const t = targets.data
    const out: Record<Tab, Option[]> = { Stacks: [], PRs: [], Commits: [], Uncommitted: [] }
    // What `run start` with no target would pick goes first on the tab it belongs to, unless something is typed.
    if (found) out[tabOf(found.target)].push({ id: 'found', label: `${found.label} (this branch)`, note: 'what reviewkit run start picks', target: found.target })
    for (const stack of t?.stacks ?? []) {
      const lines = stack.prs.reduce((sum, pr) => ({ add: sum.add + pr.additions, del: sum.del + pr.deletions }), { add: 0, del: 0 })
      out.Stacks.push({
        id: `stack:${stack.top}`, label: `Stack  ${stack.prs.map((pr) => `#${pr.number}`).join(' → ')}`,
        note: `${stack.prs.length} PRs as one review · ${stack.prs.some((pr) => pr.here) ? 'this branch · ' : ''}${safeText(stack.prs.at(-1)!.author)} · +${lines.add} −${lines.del}`,
        target: { kind: 'stack', pr: stack.top },
      })
    }
    for (const pr of t?.prs ?? []) {
      const choice: TargetChoice = { kind: 'pr', pr: pr.number }
      if (found && sameTarget(found.target, choice)) continue
      out.PRs.push({ id: `pr:${pr.number}`, label: `#${pr.number}  ${safeText(pr.title)}`, note: `${pr.here ? 'this branch · ' : ''}${pr.draft ? 'draft · ' : ''}${safeText(pr.author)} · ${pr.age} · +${pr.additions} −${pr.deletions}`, target: choice })
    }
    const ahead = (t?.commits ?? []).filter((c) => c.ahead).length
    const whole: TargetChoice | undefined = t ? { kind: 'range', range: `${t.base}..HEAD` } : undefined
    if (t && whole && ahead > 1 && !(found && sameTarget(found.target, whole))) out.Commits.push({ id: 'branch', label: `The whole branch: ${t.base}..HEAD`, note: `${ahead} commits`, target: whole })
    for (const commit of t?.commits ?? []) {
      const choice: TargetChoice = { kind: 'commit', rev: commit.sha }
      if (found && sameTarget(found.target, choice)) continue
      out.Commits.push({ id: `commit:${commit.sha}`, label: `${commit.sha}  ${safeText(commit.subject)}`, note: `${commit.ahead ? 'on this branch · ' : ''}${commit.age}`, target: choice })
    }
    if (t?.uncommitted) {
      out.Uncommitted.push({ id: 'uncommitted', label: 'Uncommitted work', note: `${t.uncommitted} file${t.uncommitted === 1 ? '' : 's'}`, target: { kind: 'uncommitted', staged: false } })
      if (t.staged) out.Uncommitted.push({ id: 'staged', label: 'Only what is staged', note: `${t.staged} file${t.staged === 1 ? '' : 's'}`, target: { kind: 'uncommitted', staged: true } })
    }
    return out
  })()
  // Until you switch, the first tab that has something: the open PRs, else uncommitted work, else commits.
  const firstTab: Tab = !targets.done ? 'PRs' : (['PRs', 'Uncommitted', 'Commits', 'Stacks'] as const).find((name) => lists[name].length) ?? 'PRs'
  const tab: Tab = chosenTab ?? firstTab
  const typed = typedTarget(text)
  const options = ((): Option[] => {
    const out: Option[] = []
    if (typed) out.push({ id: 'typed', label: `${targetText(typed)}`, note: 'what you typed', target: typed })
    return [...out, ...lists[tab].filter((option) => !(typed && option.target && sameTarget(typed, option.target)) && matches(text, option.label, option.note))]
  })()
  const switchTab = (by: number | Tab) => {
    const next = typeof by === 'number' ? TABS[(TABS.indexOf(tab) + by + TABS.length) % TABS.length]! : by
    setChosenTab(next)
    setCursor(0)
  }
  const at = Math.min(cursor, Math.max(0, options.length - 1))

  const choice: StartChoice | undefined = target && { target, level, purpose, full, existing: 'refuse', exclude: [] }
  let argv: string[] | undefined
  let argvProblem: string | undefined
  try { argv = choice && driveStartArgv(choice, host) } catch (error) { argvProblem = (error as Error).message }
  const runProblem = !starter.start || !drive ? 'nothing can run a review from here'
    : hosts && !hosts.length ? 'neither Claude Code nor Codex is on PATH: install and sign in to one'
      : undefined

  /** Take `chosen` as the target and go on to the kind and depth. */
  const choose = (chosen: TargetChoice) => {
    setTarget(chosen)
    // Only a PR can be reviewed in part, so only a PR can be asked for in full.
    setFull(false)
    setPurpose((now) => purposeFor(now, runsApp, chosen))
    if (levelProblem(level, chosen, purpose)) setLevel('auto')
    setPhase('how')
  }
  const pick = (option: Option | undefined) => {
    if (!option?.target) return
    if (option.target.kind === 'uncommitted' && option.target.intent === undefined) { setIntentFor({ staged: option.target.staged, line: lineOf() }); return setPhase('intent') }
    choose(option.target)
  }

  const kinds = purposeOptions(runsApp, target)
  const toggleKind = () => {
    const other = kinds.find((one) => one.id !== purpose)
    if (!other) return
    if (other.disabled) return onNote(`Can't start that here: ${other.disabled}.`)
    setPurpose(other.id)
    if (target && levelProblem(level, target, other.id)) setLevel('auto')
  }
  const toggleFull = () => {
    const why = target && fullProblem(target)
    if (!target || why) return onNote(`Full review: ${why ?? 'pick a target first'}.`)
    if (!full && preview?.data && !preview.data.incremental && !preview.data.unchanged) return onNote('Full review: this PR has no earlier review, so it is reviewed whole already.')
    setFull((on) => !on)
  }
  const cycleLevel = () => {
    if (!target) return
    const all: ('auto' | ReviewLevel)[] = ['auto', ...LEVELS]
    const from = all.indexOf(level)
    for (let step = 1; step <= all.length; step++) {
      const next = all[(from + step) % all.length]
      if (next === 'auto' || !levelProblem(next, target, purpose)) return setLevel(next)
    }
  }

  const begin = (anyway = false, consented = false) => {
    if (!argv || going.current || !starter.start || !drive || runProblem) return
    let crowd
    let question: string | undefined
    try {
      crowd = anyway ? undefined : planCrowded(host && planLoad?.(host), host, bill?.kind)
      if (crowd) return setAsking({ kind: 'crowd', text: crowd.text })
      const resolved = level !== 'auto' ? level : (target && fixedLevel(target, purpose))?.level ?? preview?.data?.route?.level
      question = consented || (resolved && levelTraits(resolved).noRevertCheck) ? undefined : prCodeQuestion?.()
    } catch (error) {
      return onNote(`Not started: ${safeText((error as Error).message)}`)
    }
    if (question) return setAsking({ kind: 'consent', text: question })
    going.current = true
    setStarting(true)
    onNote(`Setting up ${target ? targetText(target) : 'the review'}: run start fetches and captures the change…`)
    // What happens after run start does not depend on this popup being open: the run is set up, and it is driven and shown either way.
    starter.start(argv).then(async ({ run }) => {
      const recorded = runOf?.(run)
      if (recorded?.waitingFor === 'confirmation') {
        return onStarted({ run, text: `Run ${run} waits for you: ${recorded.waitingReason ?? 'confirm its estimate'}. r confirms it and runs it.`, tone: 'warn' })
      }
      const who = host ? HOST_NAME[host] : 'your agent'
      try {
        const how = await drive(run, host ? { host } : {})
        onStarted({ run, text: how === 'done' ? `Run ${run} ran to its report.` : `Run ${run} is running with ${who}: it goes on if you quit.`, tone: 'good' })
      } catch (error) {
        onStarted({ run, text: `Run ${run} is set up, but run drive stopped: ${(error as Error).message}. r runs it again.`, tone: 'bad' })
      }
    }, (error: unknown) => {
      going.current = false
      if (!abort.current.signal.aborted) setStarting(false)
      onNote(`run start refused: ${safeText((error as Error).message)}`)
    })
  }

  useInput((char, k) => {
    if (starting || going.current) return
    if (asking) {
      const answer = k.ctrl || k.meta ? '' : char.toLowerCase()
      const kind = asking.kind
      setAsking(undefined)
      if (kind === 'crowd') return answer === 'y' ? begin(true) : onNote('Not started.')
      if (answer === 'y') { try { allowPrCode?.() } catch (error) { return onNote(`Not started: could not record your answer: ${(error as Error).message}`) } return begin(true, true) }
      return answer === 'n' ? begin(true, true) : onNote('Not started.')
    }
    if (phase === 'pick') {
      if (k.escape) return onClose()
      if (k.return) return pick(options[at])
      if (k.tab) return switchTab(k.shift ? -1 : 1)
      if (k.downArrow || (k.ctrl && char === 'n')) return setCursor(Math.min(at + 1, options.length - 1))
      if (k.upArrow || (k.ctrl && char === 'p')) return setCursor(Math.max(at - 1, 0))
      const next = editLine(line, char, k)
      if (next) { setLine(next); if (next.text !== text) setCursor(0) }
      return
    }
    if (phase === 'intent' && intentFor) {
      if (k.escape) { setIntentFor(undefined); return setPhase('pick') }
      if (k.return) {
        const said = intentFor.line.text.trim()
        if (intentProblem(said)) return onNote(`Not a usable intent: ${intentProblem(said)}.`)
        const chosen: TargetChoice = { kind: 'uncommitted', staged: intentFor.staged, ...(said ? { intent: said } : {}) }
        setIntentFor(undefined)
        return choose(chosen)
      }
      const next = editLine(intentFor.line, char, k)
      if (next) setIntentFor({ ...intentFor, line: next })
      return
    }
    if (k.escape) return setPhase('pick')
    if (k.return) return begin()
    if (char === 'h' && hosts && hosts.length > 1) return setHostAt((at) => (at + 1) % hosts.length)
    if (k.leftArrow || k.rightArrow || char === 'k' || char === 't' || char === 'r') return toggleKind()
    if (char === 'l' || k.tab) return cycleLevel()
    if (char === 'f') return toggleFull()
    if (char === 'c') return argv && onCopy ? onCopy(commandLine(argv)) : onNote(argvProblem ?? 'Nothing to copy yet.')
  })

  const emptyText = targets.error ?? (!targets.done ? 'Listing the open PRs and this branch…'
    : (tab === 'PRs' || tab === 'Stacks') && targets.data?.prProblem ? targets.data.prProblem
      : text ? 'Nothing matches. Type a PR number, a range or a commit.'
      : tab === 'Stacks' ? 'No stacks: no open PR builds on another one.'
        : tab === 'PRs' ? 'No open PRs.'
          : tab === 'Commits' ? 'No commits to list.' : 'Nothing uncommitted.')
  const column = columnOf(width)
  const inner = column.width - 4
  const rows = Math.max(3, height - 8)
  const first = Math.max(0, Math.min(at - Math.floor(rows / 2), Math.max(0, options.length - rows)))
  const data = preview?.data
  const fixed = target && fixedLevel(target, purpose)
  const auto = fixed?.level ?? data?.route?.level
  const estimateOf = (of: ReviewLevel) => data?.estimates.find((e) => e.level === of)
  const shownLevel = level === 'auto' ? auto : level
  const problem = argvProblem ?? runProblem ?? preview?.error ?? data?.problem
  return (
    <Box paddingLeft={column.left} width={width}>
      <Box borderStyle="round" borderColor={C.borderFocus} width={column.width} paddingX={1} flexDirection="column" flexShrink={0}>
        {phase === 'pick' ? (
          <>
            <Box justifyContent="space-between" width={inner}>
              <Text wrap="truncate-end"><Text bold>New review</Text><Text color={C.accent}>{'  › '}</Text><Caret line={line} width={inner - 23} /></Text>
              <Text color={MUTED}>{targets.done ? '' : 'listing…'}</Text>
            </Box>
            <Text color={MUTED} wrap="truncate-end">Type a PR number, a range (a..b) or a commit · tab switches lists</Text>
            <TabBar labels={TABS.map((name) => (targets.done || lists[name].length ? `${name} ${lists[name].length}` : name))} active={TABS.indexOf(tab)} width={inner} onPick={(i) => switchTab(TABS[i]!)} />
            {options.length === 0 ? <Text color={MUTED}>{emptyText}</Text> : null}
            {options.slice(first, first + rows).map((option, i) => {
              const selected = first + i === at
              return (
                <Box key={option.id} width={inner} flexShrink={0}>
                  <Hit fill onClick={() => pick(option)}>
                  <Text wrap="truncate-end" backgroundColor={selected && !PLAIN ? C.selectedBg : undefined} color={selected ? C.selectedFg : undefined} bold={selected}>
                    {selected ? '› ' : '  '}{truncate(option.label, Math.max(10, inner - 4))}
                    {option.note ? <Text color={selected ? C.selectedMuted : MUTED}>{`  ${option.note}`}</Text> : null}
                  </Text>
                  </Hit>
                </Box>
              )
            })}
          </>
        ) : phase === 'intent' && intentFor ? (
          <>
            <Text bold>{intentFor.staged ? 'Only what is staged' : 'Uncommitted work'}</Text>
            <Text color={MUTED} wrap="truncate-end">What it is for, one line (enter alone: Lite only, and no QA).</Text>
            <Text> </Text>
            <Text wrap="truncate-end"><Text color={C.accent}>{'› '}</Text><Caret line={intentFor.line} width={inner - 2} /></Text>
            <Text> </Text>
            <Text color={MUTED}>⏎ continue · esc back</Text>
          </>
        ) : asking ? (
          <>
            {/* The whole question, whatever the width: a y answers all of it. The title and the gap go first when the screen is short. */}
            {wrap(asking.text, inner).length + 7 <= height ? <><Text bold wrap="truncate-end">{target ? (data?.label ?? targetText(target)) : ''}</Text><Text> </Text></> : null}
            {wrap(asking.text, inner).map((line, i) => <Box key={i} flexShrink={0}><Text bold>{line}</Text></Box>)}
            <Text> </Text>
            <Text><Text color={C.accent}>y</Text><Text color={MUTED}>{asking.kind === 'consent' ? ' allow and start · ' : ' start anyway · '}</Text>{asking.kind === 'consent' ? <><Text color={C.accent}>n</Text><Text color={MUTED}>{' start without it · '}</Text></> : null}<Text color={MUTED}>any other key: not now</Text></Text>
          </>
        ) : (
          <>
            <Text bold wrap="truncate-end">{target ? (data?.label ?? targetText(target)) : ''}</Text>
            {data?.change ? <Text color={MUTED}>{`${data.change.files} file${data.change.files === 1 ? '' : 's'} · ${data.change.lines} lines${data.change.excluded ? ` · ${data.change.excluded} excluded` : ''}`}</Text> : <Text color={MUTED}>{preview?.error ? '' : 'Reading the change…'}</Text>}
            <Text> </Text>
            <Text wrap="truncate-end"><Text color={MUTED}>{'Kind      '}</Text>{kinds.map((one) => <Text key={one.id} bold={one.id === purpose} color={one.disabled ? MUTED : undefined}>{`${one.id === purpose ? '● ' : '○ '}${one.label}  `}</Text>)}</Text>
            <Text wrap="truncate-end"><Text color={MUTED}>{'Depth     '}</Text><Text bold>{level === 'auto' ? `Automatic${auto ? ` → ${levelName(auto)}` : ''}` : levelName(level)}</Text>{shownLevel && estimateOf(shownLevel) ? <Text color={MUTED}>{`  ${estimateText(estimateOf(shownLevel)!)}`}</Text> : null}</Text>
            {hosts && hosts.length > 1 && host ? <Text wrap="truncate-end"><Text color={MUTED}>{'Agent     '}</Text><Text bold>{HOST_NAME[host]}</Text><Text color={MUTED}>{'  h switches'}</Text></Text> : null}
            {bill ? <Text wrap="truncate-end"><Text color={MUTED}>{'Bill      '}</Text><Text color={bill.kind === 'signed-out' ? TONE.warn : undefined}>{`${HOST_NAME[bill.host]} · ${bill.text}`}</Text></Text> : null}
            {fixed && level === 'auto' ? <Text color={MUTED} wrap="truncate-end">{`Why: ${fixed.why}.`}</Text> : data?.route && level === 'auto' ? <Text color={MUTED} wrap="truncate-end">{`Why: ${data.route.reason}.`}</Text> : null}
            {target && !fullProblem(target) && (full || data?.incremental || data?.unchanged) ? <Text wrap="truncate-end"><Text color={MUTED}>{'Scope     '}</Text><Text bold>{full ? 'All of it again (--full)' : data?.incremental ? `Since run ${data.incremental.run}` : 'Since its last review'}</Text><Text color={MUTED}>{full ? '  f: only what is new' : '  f: all of it again'}</Text></Text> : null}
            {data?.unchanged && !full ? <Text color={TONE.warn} wrap="truncate-end">{`No commits since run ${data.unchanged}: run start only points at that review. f reviews it in full.`}</Text> : null}
            {problem ? wrap(problem, inner).slice(0, 3).map((line, i) => <Text key={i} color={TONE.warn}>{line}</Text>) : null}
            <Text> </Text>
            <Box justifyContent="space-between" width={inner}>
              <Text color={MUTED} wrap="truncate-end">{`←→ kind · l depth${target && !fullProblem(target) ? ' · f scope' : ''} · c copy${hosts && hosts.length > 1 ? ' · h agent' : ''} · esc back`}</Text>
              {starting ? <Text color={MUTED}>starting…</Text> : problem ? <Text> </Text> : <Button keyName="⏎" label="Start →" primary />}
            </Box>
          </>
        )}
      </Box>
    </Box>
  )
}
