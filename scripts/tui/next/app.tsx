/**
 * The TUI: the walkthrough design. Two places: the
 * inbox, and a review with its steps. This is stage 1 of the redesign, so it
 * has the frame, the inbox, the stepper, the `/` finding picker and a
 * read-only Findings step; the rest of the steps arrive in the next stages.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Box, Text, useApp, useInput, useWindowSize, type Key } from 'ink'
import { copiedMessage, copyText, type Copied } from '../clipboard'
import { checkoutFile, openInEditor } from '../editor'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchAgent } from '../../review/agent-guide'
import { onPath } from '../../review/proc'
import { withoutSession } from '../../review/process-group'
import type { Host } from '../../review/settings'
import { findingFate, mergedFindingMarkdown, mergedMark, mergedTitle, safeText, type MergedLike } from '../model'
import type { SendPreview } from '../source'
import type { ManualCheck } from '../../review/manual-checklist'
import { finishedText, notify } from '../notify'
import { settled, type RunProgress } from '../progress'
import { useRunCommands } from '../run-commands'
import { safeSetup, type SetupSource } from '../setup'
import { safeStarter, type Starter } from '../start-preview'
import { removalBlock, safeSource, type OpenedTarget, type ReviewSource, type RunSummary } from '../source'
import { C, MUTED } from '../theme'
import { CONTENT_ROWS, Frame, columnOf, type Toast } from './frame'
import { GearMenu, type GearItem } from './gear'
import { Inbox } from './inbox'
import { choicesFor, InitScreen, type Choice } from './init'
import type { InitSource } from './init-source'
import { cardOf, keyOf, sortCards, stageLine, walkOrder, type Card, type StepName } from './model'
import { memoryQueue, NO_COMPOSE, selectionKeys, textOf, VERDICTS, type Queue, type QueueEntry } from './queue'
import { Picker } from './picker'
import { MouseContext, type MouseHub } from './mouse'
import { POLL_MS, RunBody } from './run'
import { Settings } from './settings'
import { Runs } from './runs'
import { Usage } from './usage'
import { NewReview, type Started } from './start'
import { DRAWER_MIN, Review, type Positions } from './review'
import { PreviewView, planOf, rowsOf, SendStep, summaryOf, unitsOf, type Unit } from './send'

export interface Size { columns: number; rows: number }

/** Below this the frame does not fit, so the screens say so. */
export const MIN_SIZE: Size = { columns: 40, rows: 10 }

type Walk = { name: 'walk'; pr: number; step: StepName; positions: Positions; visited: StepName[] }
type Screen =
  | { name: 'inbox' }
  | Walk
  /** `back: 'runs'`: opened from a review's runs list, which esc returns to (and from there to `from`, the step you were on). */
  | { name: 'run'; pr: number; id: string; back?: 'runs'; from?: Walk }
  | { name: 'runs'; pr: number; from?: Walk }
  | { name: 'settings'; tab?: 'Doctor' }
  | { name: 'usage' }
  /** The set-up screen: `hosts` are the agents it can start; `at` the choice. */
  | { name: 'init'; update: boolean; choices: Choice[]; at: number }

/** A run still going, as the inbox reads it (not finished, not stopped). */
const going = (run: RunSummary) => run.state !== 'finished' && run.state !== 'abandoned'

const HELP = [
  ['Inbox', '↑/↓ choose · enter next step · / findings · a agent prompt'],
  ['', 'n new review · s settings · u usage · , the ⚙ menu · q quit'],
  ['', 'd delete the selected review for good (asks first)'],
  ['', 'i set up the repository (x hides the offer for this repository)'],
  ['Review', 'tab or 1–5 step · / find a finding · w wrap up · o its runs · esc inbox'],
  ['Findings', '←/→ prev/next · d dismiss · f issue · p comment · u undo'],
  ['', 'c copy · e editor · b keep the list open · ↑/↓ scroll'],
  ['Read', '←/→ prev/next file · space marks it read · e editor'],
  ['Test', '←/→ prev/next · y pass · x fail · s skip · h prepare the app'],
  ['Send', 'space in/out of the comment · e edit its text · v verdict · r whole review · x remove · d finish without posting · enter shows each text, y/n (e edits again)'],
  ['', 'Nothing is posted or filed before you press y on its text.'],
  ['Agent', 'a copies the prompt that hands the review to Claude/Codex'],
  ['', 'A opens Claude Code or Codex here with it, then comes back'],
  ['New review', 'type a PR, range or commit · ←/→ kind · l depth · f scope'],
  ['', 'h agent · c copies the run start command'],
  ['Running', 'enter opens the report · x cancel · r run · f finish · h test'],
  ['Settings', 'space changes · ctrl-s saves · tab next tab · r doctor · esc'],
  ['Mouse', 'click a button, step, hint, card or row · wheel scrolls'],
  ['', 'Shift+drag selects text · REVIEWKIT_MOUSE=0 turns it off'],
  ['Usage', 'u in the inbox: ←/→, [ ], tab or 1–7 tabs · ↑/↓ rows · c row · t tab'],
] as const

export function NextApp({ source: given, initial, repo, size, pollMs, queue: givenQueue, copy, starter: givenStarter, notify: notifyWith, mouse, release, setup: givenSetup, agents, init }: {
  source: ReviewSource
  /** What settings and doctor read and write (setup.ts); without one `s` says it can't. */
  setup?: SetupSource
  /** Whether the repository is set up, and the prompt that sets it up (init-source.ts); without one the set-up offer and `i` are off. */
  init?: InitSource
  /** A newer release, in one line when there is one (update.ts): shown under the inbox. */
  release?: () => Promise<string | undefined>
  /** Open this target's review first (`reviewkit ui 42`). */
  initial?: number
  repo?: string
  size?: Size
  pollMs?: number
  /** What you queued to post or file, kept until the Send step (queue.ts); nothing is kept without one. */
  queue?: Queue
  /** The clipboard `c` copies to (clipboard.ts); tests give their own. */
  copy?: (text: string, name: string) => Copied
  /** What New review starts a run with (start-preview.ts); without one `n` says it can't. */
  starter?: Starter
  /** How the terminal is told a review you watched finished (notify.ts); tests give their own. */
  notify?: (text: string) => void
  /** Clicks and the wheel (mouse.tsx); without one the screen is keyboard only. */
  mouse?: MouseHub
  /** The agents `A` can open and how one is started (the terminal is theirs until it exits); tests give their own. */
  agents?: { hosts: () => Host[]; launch: (host: Host, prompt: string, cwd: string) => string | undefined }
}) {
  const source = useMemo(() => safeSource(given), [given])
  const starter = useMemo(() => givenStarter && safeStarter(givenStarter), [givenStarter])
  const setup = useMemo(() => givenSetup && safeSetup(givenSetup), [givenSetup])
  const [settingsTyping, setSettingsTyping] = useState(false)
  const [settingsHints, setSettingsHints] = useState<string[]>([])
  const [gear, setGear] = useState<number>()
  const [usageHints, setUsageHints] = useState<string[]>([])
  const terminal = useWindowSize()
  const width = size?.columns ?? terminal.columns ?? 80
  const screenHeight = size?.rows ?? terminal.rows ?? 24
  // The bars sit at the edges of the whole terminal; what the screens draw between them is at most CONTENT_ROWS tall, centred by the frame.
  const height = Math.min(screenHeight, CONTENT_ROWS + 2)
  const [screen, setScreen] = useState<Screen>({ name: 'inbox' })
  const screenRef = useRef(screen)
  screenRef.current = screen
  const [opened, setOpened] = useState<OpenedTarget>()
  const [listings, setListings] = useState(0)
  /** Read the set-up state again (after the agent, or after hiding the offer). */
  const [initTick, setInitTick] = useState(0)
  const initState = useMemo(() => init?.state() ?? 'ready', [init, initTick, listings])
  const [picker, setPicker] = useState(false)
  const [selected, setSelected] = useState<number>()
  const [help, setHelp] = useState(false)
  const [toast, setToast] = useState<Toast>()
  const [busy, setBusy] = useState(false)
  const [prompting, setPrompting] = useState(false)
  /** `A` with two agents installed asks which: the run it opens, and the choices. */
  const [agentAsk, setAgentAsk] = useState<{ run: string; pr: number; hosts: Host[] }>()
  /** `d` on an inbox card asks before deleting its review: which one, and what goes with it. */
  const [removeAsk, setRemoveAsk] = useState<{ pr: number; subject: string; target: string; runs: number; next?: number }>()
  /** The PR whose deletion is under way: nothing else is done to it meanwhile. */
  const removing = useRef<number | undefined>(undefined)
  const [creating, setCreating] = useState(false)
  const [watch, setWatch] = useState<{ progress?: RunProgress; error?: string }>({})
  const [now, setNow] = useState(() => Date.now())
  const [readDone, setReadDone] = useState<Record<string, string[]>>({})
  const [flow, setFlow] = useState<{ ids: string[]; at: number; unit: Unit; preview?: SendPreview; sent: number; skipped: number }>()
  /** `d` on the Send step asks before finishing a review without posting. */
  const [finishAsk, setFinishAsk] = useState<{ pr: number; target: string; run: string; subject: string; open: number }>()
  const queue = useMemo(() => givenQueue ?? memoryQueue(), [givenQueue])
  const [queued, setQueued] = useState(0)
  /** Ticks when a review is finished without posting, or reopened: the inbox reads it again. */
  const [closedTick, setClosedTick] = useState(0)
  const [drawer, setDrawer] = useState(() => queue.drawer())
  const { exit, suspendTerminal } = useApp()
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)

  const say = (text: string, tone?: Toast['tone']) => {
    setToast({ text, ...(tone ? { tone } : {}) })
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setToast(undefined), 4000)
  }
  useEffect(() => () => clearTimeout(timer.current), [])

  const cards = useMemo(() => {
    let targets
    try { targets = source.targets() } catch { return [] }
    return sortCards(targets.map((summary) => {
      const running = summary.runs.find(going)
      let target: OpenedTarget | undefined
      try { target = source.openTarget(summary.pr) } catch { /* no report to read yet */ }
      let progress
      if (running) { try { progress = source.progress(running.id) } catch { /* not readable now */ } }
      return { card: cardOf(summary, target, running, progress, queue.closed(summary.target)), lastActive: summary.lastActive }
    }))
  }, [source, listings, closedTick])

  const [releaseLine, setReleaseLine] = useState<string>()
  useEffect(() => {
    let alive = true
    release?.().then((line) => { if (alive && line) setReleaseLine(safeText(line)) }, () => {})
    return () => { alive = false }
  }, [])

  /** Read a review and show it on `step` (Findings starts at the first finding still open). */
  const open = (pr: number, step: StepName = 'Understand'): boolean => {
    let target: OpenedTarget
    try { target = source.openTarget(pr) } catch (failed) { say((failed as Error).message, 'bad'); return false }
    setOpened(target)
    const walk = walkOrder(target)
    const first = Math.max(0, walk.findIndex((finding) => findingFate(finding) === 'open'))
    const name = step === 'Findings' && !target.codeReview ? 'Understand' : step
    setPicker(false)
    // Test opens on the first check still waiting for a result.
    const checks = target.latest?.review?.manualChecks ?? []
    const firstCheck = Math.max(0, checks.findIndex((check) => !check.result || check.result.status === 'pending'))
    setScreen({ name: 'walk', pr, step: name, positions: { Findings: first, Read: 0, Test: firstCheck }, visited: [] })
    return true
  }

  /** Copy the prompt that hands a review to your own agent (`a`, on a review or on its inbox card). */
  const agentRunOf = (target: OpenedTarget | undefined) => target?.runs.find((one) => one.deliveredAt && going(one)) ?? target?.latest?.run
  const AGENT_KEYS: { host: Host; name: string; key: string }[] = [{ host: 'claude', name: 'Claude Code', key: 'c' }, { host: 'codex', name: 'Codex', key: 'x' }]
  /** `A`: open the agent on this review, in the run's own checkout, then come back. */
  const openAgent = (target: OpenedTarget | undefined) => {
    const run = agentRunOf(target)
    if (!run || !source.agentPrompt) return say(source.agentPrompt ? 'No finished run to hand to your agent yet.' : 'There is no installation to point an agent at.', 'warn')
    const installed = (agents?.hosts ?? (() => AGENT_KEYS.map((one) => one.host).filter((host) => onPath(host))))()
    if (!installed.length) return say('Neither claude nor codex is on PATH: a copies the prompt to paste.', 'warn')
    if (installed.length === 1) return void startAgent(installed[0]!, run.id, run.pr)
    setAgentAsk({ run: run.id, pr: run.pr, hosts: installed })
  }
  /** `d`: ask whether to delete a review, unless something is still running for it. */
  const askRemove = (card: Card) => {
    if (!source.remove) return say('Reviews can\'t be deleted from here.', 'warn')
    if (removing.current !== undefined) return say('A review is being deleted: wait a moment.', 'warn')
    let runs = 1
    let name = `pr-${card.pr}`
    try {
      const target = source.targets().find((one) => one.pr === card.pr)
      if (!target) return say('That review is already gone.', 'warn')
      if (target.runs.some((run) => removalBlock(run))) return say(`${card.subject} has a run going: open it and stop it (x) first.`, 'warn')
      runs = target.runs.length
      name = target.target
    } catch { /* ask anyway: the source refuses what it can't delete */ }
    const at = cards.findIndex((one) => one.pr === card.pr)
    const next = (cards[at + 1] ?? cards[at - 1])?.pr
    // The question belongs to this card: moving to another one, or leaving the inbox, withdraws it (see the effect below).
    setSelected(card.pr)
    setRemoveAsk({ pr: card.pr, subject: card.subject, target: name, runs, ...(next !== undefined ? { next } : {}) })
  }
  const startAgent = async (host: Host, run: string, pr: number) => {
    let prompt: string
    try { prompt = source.agentPrompt!(run) } catch (error) { return say(`refused: ${(error as Error).message}`, 'bad') }
    // The agent is yours, in your own session: not this TUI's child, so nothing it records reads as the TUI's.
    const env = withoutSession(process.env)
    delete env.REVIEWKIT_ORIGIN
    let cwd = source.root
    try { cwd = source.checkoutOf?.(run) ?? source.root } catch { cwd = source.root }
    // A worktree that is gone would read as the agent failing to start.
    if (!existsSync(cwd) && existsSync(source.root)) cwd = source.root
    let problem: string | undefined
    try {
      await suspendTerminal(() => { mouse?.pause(); try { problem = agents ? agents.launch(host, prompt, cwd) : launchAgent(host, prompt, cwd, env) } finally { mouse?.resume() } })
    } catch (error) { problem = (error as Error).message }
    say(problem ?? `Back from ${AGENT_KEYS.find((one) => one.host === host)?.name ?? host}.`, problem ? 'bad' : undefined)
    setListings((n) => n + 1)
    reload(pr)
  }
  const handToAgent = (target: OpenedTarget | undefined) => {
    // A run delivered but not yet finished counts too: its report is on disk, as `--with-report` hands it over.
    const run = agentRunOf(target)
    if (!run || !source.agentPrompt) return say(source.agentPrompt ? 'No finished run to hand to your agent yet.' : 'There is no installation to point an agent at.', 'warn')
    let prompt: string
    try { prompt = source.agentPrompt(run.id) } catch (error) { return say(`refused: ${(error as Error).message}`, 'bad') }
    const result = (copy ?? copyText)(prompt, `reviewkit-${run.id}-prompt.txt`)
    say(result.program ? 'Copied. Paste it into Claude or Codex.' : `Copied via OSC 52. Paste it into Claude or Codex · also in ${result.file}`, 'good')
  }

  /** Read the review again after something changed it. */
  const reload = (pr: number) => {
    // A command that finishes later (a hand-off, a decision) may find another review open: that one is left alone.
    const now = screenRef.current
    if (now.name !== 'walk' || now.pr === pr) { try { setOpened(source.openTarget(pr)) } catch { /* keep what is shown */ } }
    setListings((n) => n + 1)
  }

  // The running screen: the run read every second, until it settles.
  const watching = screen.name === 'run' ? screen.id : undefined
  /** The tokens measured from the host logs for the run being watched (undefined until the first measurement). */
  const measured = useRef<number | null | undefined>(undefined)
  /** When the logs were last measured, and what that read found missing (collectUsage's gaps). */
  const [usage, setUsage] = useState<{ gaps: string[]; at: number }>()
  const readRun = (id: string): { progress?: RunProgress; error?: string } => {
    try { return { progress: source.progress(id, measured.current) } } catch (failed) { return { error: safeText((failed as Error).message) } }
  }
  const sawGoing = useRef(false)
  // The runs list's cursor and filter, kept while a run's stages or the help are on screen.
  const runsView = useRef<{ cursor: number; filter?: string } | undefined>(undefined)
  useEffect(() => {
    if (!watching) return
    sawGoing.current = false
    measured.current = undefined
    setUsage(undefined)
    setWatch(readRun(watching))
    const timer = setInterval(() => {
      setNow(Date.now())
      const next = readRun(watching)
      // A run that has settled does not change again: stop reading it.
      if (next.progress && settled(next.progress)) clearInterval(timer)
      // A failed read keeps the last good one on screen, under the error.
      setWatch((before) => (next.progress ? next : { ...(before.progress && before.progress.run.id === watching ? { progress: before.progress } : {}), ...(next.error ? { error: next.error } : {}) }))
    }, pollMs ?? POLL_MS)
    return () => clearInterval(timer)
  }, [source, watching, pollMs])
  // The tokens come from the host logs, which take a while to read: soon after the first frame, then 15 s after each
  // measurement ends (a minute after a slow one), in a child process, so keys never wait for it.
  const lastRead = useRef<RunProgress | undefined>(undefined)
  lastRead.current = watch.progress
  useEffect(() => {
    if (!watching || !source.measure) return
    const abort = new AbortController()
    let busy = false
    let due = 0
    const measure = () => {
      const last = lastRead.current
      if (busy || Date.now() < due || (last && last.run.id === watching && settled(last))) return
      busy = true
      const started = Date.now()
      source.measure!(watching, abort.signal).then(
        (result) => {
          if (abort.signal.aborted) return
          measured.current = result.used
          setUsage({ gaps: result.gaps.map(safeText), at: Date.now() })
          setWatch((before) => { const next = readRun(watching); return next.progress ? next : before })
        },
        (error: unknown) => { if (!abort.signal.aborted) setUsage({ gaps: [safeText((error as Error).message)], at: Date.now() }) },
      ).finally(() => {
        busy = false
        due = Date.now() + (Date.now() - started > 300 ? 60_000 : 15_000)
      })
    }
    const first = setTimeout(measure, 0)
    const timer = setInterval(measure, Math.min(pollMs ?? POLL_MS, 15_000))
    return () => { abort.abort(); clearTimeout(first); clearInterval(timer) }
  }, [source, watching, pollMs])
  // What was read of the run on this screen: the previous run's read, kept for a render after switching, is not shown.
  const shown = watch.progress && watch.progress.run.id === watching ? watch.progress : undefined
  // Run commands (x, r, f, h): on the run being watched, or, on the Test step, the review's own run for h.
  const commandRun = screen.name === 'run' ? shown?.run
    : screen.name === 'walk' && screen.step === 'Test' && opened?.pr === screen.pr ? opened.latest?.run : undefined
  const commands = useRunCommands({
    source, run: commandRun, copy: copy ?? copyText,
    setToast: (next) => { if (next) say(next.text, next.tone) },
    // Read when a command finishes, which may be long after it was asked: by the screen it is on now, not the one it was asked on.
    onChanged: () => {
      const now = screenRef.current
      if (now.name === 'run') setWatch(readRun(now.id))
      if (now.name === 'walk') reload(now.pr)
      else setListings((n) => n + 1)
    },
  })
  // The run you watched finished: its review opens, with the bell and a desktop notification (as the current TUI does).
  useEffect(() => {
    const progress = shown
    if (!watching || !progress) return
    if (!settled(progress)) { sawGoing.current = true; return }
    if (progress.state !== 'finished') return
    const watched = sawGoing.current
    // A finished run opened from the runs list stays: its stages are what was asked for.
    if (!watched && screen.name === 'run' && screen.back === 'runs') return
    // The review opens only if it can be read; otherwise the error stays on screen and nothing is announced.
    if (!open(progress.run.pr)) return
    if (watched) {
      (notifyWith ?? notify)(finishedText(progress.run.subject))
      say(`${progress.run.subject} finished: here is its review.`, 'good')
    }
  }, [shown?.state, shown?.run.id, watching])

  const decide = (pr: number, on: { run: string; findingId: string }, decision: 'dismiss' | 'reopen', finding: MergedLike, reason?: string, kind?: string) => {
    setBusy(true)
    source.decide(on.run, [on.findingId], decision, reason, kind)
      .then((lines) => {
        // A dismissed finding is not sent: whatever was queued for it goes.
        const wasPicked = decision === 'dismiss' && opened && finding && queue.list(opened.target).some((entry) => entry.kind === 'post' && entry.key === keyOf(finding))
        if (decision === 'dismiss' && opened && finding) for (const kind of ['post', 'issue'] as const) queue.remove(opened.target, kind, keyOf(finding))
        setQueued((n) => n + 1)
        say(lines.join(' · ') || (decision === 'dismiss' ? 'Dismissed.' : 'Reopened.'), 'good')
        if (wasPicked) picksChanged()
        reload(pr)
      })
      .catch((error: unknown) => say(`refused: ${(error as Error).message}`, 'bad'))
      .finally(() => setBusy(false))
  }
  const DRAFT = /issues\/([A-Za-z0-9_][\w.-]*\.md)/
  const actions = {
    dismiss: (finding: MergedLike, kind: string, reason: string | undefined) => {
      if (opened && finding.decideOn) decide(opened.pr, finding.decideOn, 'dismiss', finding, reason, kind)
    },
    reopen: (finding: MergedLike) => {
      if (opened && finding.decision) decide(opened.pr, { run: finding.decision.run, findingId: finding.decision.findingId }, 'reopen', finding)
    },
    queue: (finding: MergedLike, kind: 'post' | 'issue') => {
      if (!opened) return
      const key = keyOf(finding)
      if (queue.list(opened.target).some((entry) => entry.kind === kind && entry.key === key)) {
        const kept = queue.remove(opened.target, kind, key)
        setQueued((n) => n + 1)
        say(kind === 'post' ? 'Comment taken out of the queue.' : 'Issue taken out of the queue.', kept ? undefined : 'warn')
        if (kind === 'post') picksChanged()
        return
      }
      let kept = true
      const entry = { kind, key, title: mergedTitle(finding), at: new Date().toISOString() }
      if (kind === 'post') {
        if (opened.pr <= 0) return say(`${opened.subject} isn't a PR: there is nothing to post on.`, 'warn')
        if (!finding.decideOn) return say('No finished run still has this finding to post it from.', 'warn')
        kept = queue.add(opened.target, { ...entry, run: finding.decideOn.run, findingId: finding.decideOn.findingId })
      } else {
        const draft = finding.detail?.draft ? DRAFT.exec(finding.detail.draft)?.[1] : undefined
        if (!draft) return say('This finding has no issue draft to file.', 'warn')
        kept = queue.add(opened.target, { ...entry, run: finding.lastRaised.id, draft })
      }
      setQueued((n) => n + 1)
      say(kept ? `Queued ${kind === 'post' ? 'as a PR comment' : 'as an issue'}. Nothing is sent until the Send step.` : `Queued, but the config folder can't be written: it is lost when you quit.`, kept ? 'good' : 'warn')
      if (kind === 'post') picksChanged()
    },
    unqueue: (finding: MergedLike) => {
      if (!opened) return
      let kept = true
      const wasPicked = queue.list(opened.target).some((entry) => entry.kind === 'post' && entry.key === keyOf(finding))
      for (const kind of ['post', 'issue'] as const) kept = queue.remove(opened.target, kind, keyOf(finding)) && kept
      setQueued((n) => n + 1)
      say('Taken out of the queue.', kept ? undefined : 'warn')
      if (wasPicked) picksChanged()
    },
    copy: (finding: MergedLike) => {
      const name = `reviewkit-${opened?.target ?? 'finding'}-${finding.findingId}.md`
      say(copiedMessage(mergedTitle(finding), (copy ?? copyText)(mergedFindingMarkdown(finding, mergedMark(finding)), name), ' as Markdown'), 'good')
    },
    editor: (at: { path: string; line: number } | undefined) => {
      if (!at) return say('There is no path:line to open here.')
      const found = checkoutFile(source.root, at.path)
      if ('problem' in found) return say(found.problem, 'warn')
      let problem: string | undefined
      void Promise.resolve(suspendTerminal(() => { mouse?.pause(); try { problem = openInEditor(found.file, at.line) } finally { mouse?.resume() } }))
        .then(() => say(problem ?? `Opened ${at.path}:${at.line}`, problem ? 'bad' : undefined))
        .catch((error: unknown) => say(`Could not open the editor: ${(error as Error).message}`, 'bad'))
    },
    read: (key: string) => {
      if (!opened) return
      setReadDone((all) => {
        const mine = new Set(all[opened.target] ?? [])
        if (!mine.delete(key)) mine.add(key)
        return { ...all, [opened.target]: [...mine] }
      })
    },
    check: (check: ManualCheck, status: 'pass' | 'fail' | 'skip', note: string | undefined) => {
      const run = opened?.latest?.review ? opened.latest.run.id : undefined
      if (!opened || !run) return say('No finished run with a report to record on.', 'warn')
      const pr = opened.pr
      setBusy(true)
      source.recordCheck(run, check.id, status, note)
        .then((lines) => {
          say(lines.join(' · '), 'good')
          reload(pr)
          // On to the next check still waiting.
          const list = opened.latest?.review?.manualChecks ?? []
          const from = list.findIndex((one) => one.id === check.id)
          const later = list.findIndex((one, i) => i > from && (!one.result || one.result.status === 'pending'))
          if (later >= 0) setScreen((now) => (now.name === 'walk' && now.pr === pr ? { ...now, positions: { ...now.positions, Test: later } } : now))
        })
        .catch((error: unknown) => say(`refused: ${(error as Error).message}`, 'bad'))
        .finally(() => setBusy(false))
    },
    agent: () => handToAgent(opened),
    openAgent: () => openAgent(opened),
    runs: () => {
      if (!opened) return
      runsView.current = undefined
      setScreen((now) => ({ name: 'runs', pr: opened.pr, ...(now.name === 'walk' && now.pr === opened.pr ? { from: now } : {}) }))
    },
    handoff: () => {
      if (!commandRun) return say('There is no finished run here to prepare an app for.', 'warn')
      commands.handle('H', {} as Key)
    },
    drawer: () => {
      const open = !drawer
      setDrawer(open)
      queue.setDrawer(open)
      say(open ? (width >= DRAWER_MIN ? 'The list stays open beside the card. b closes it.' : `The list needs ${DRAWER_MIN} columns; / finds a finding anywhere.`) : 'List closed.')
    },
  }
  const gearItems: GearItem[] = [
    { id: 'settings', label: 'Settings', key: 's', ...(setup ? { note: 'stages, budget, models' } : { disabled: 'can\'t be read here' }) },
    { id: 'usage', label: 'Usage', key: 'u', ...(source.overview ? { note: 'tokens, runs, findings, yield' } : { disabled: 'can\'t be read here' }) },
    { id: 'doctor', label: 'Doctor', ...(setup ? { note: 'is this machine ready' } : { disabled: 'can\'t be read here' }) },
    { id: 'init', label: init && initState === 'ready' ? 'Update the setup' : 'Set up this repository', key: 'i', ...(init ? { note: 'notes and config' } : { disabled: 'can\'t be read here' }) },
    { id: 'keys', label: 'Keys', key: '?', note: 'what each key does' },
  ]
  const openGear = () => setGear(0)

  /** `i`: the set-up screen, with the agents on PATH to choose from. */
  const openInit = () => {
    if (!init) return say('Setting up can\'t be done from here.', 'warn')
    const hosts = (agents?.hosts ?? (() => AGENT_KEYS.map((one) => one.host).filter((host) => onPath(host))))()
    const update = init.state() === 'ready'
    setScreen({ name: 'init', update, choices: choicesFor(hosts, update), at: 0 })
  }
  const hideOffer = () => {
    if (!init) return
    const kept = init.hide()
    setInitTick((n) => n + 1)
    say(kept ? 'Hidden for this repository. ⚙ › Set up this repository still works.' : 'Hidden until you quit: the config folder can\'t be written.', kept ? undefined : 'warn')
  }
  /** Back on the inbox after the agent: what the setup left behind. */
  const afterInit = (update: boolean, host: string, problem: string | undefined) => {
    setInitTick((n) => n + 1)
    setScreen({ name: 'inbox' })
    if (problem) return say(problem, 'bad')
    const found = init?.files() ?? []
    if (update) return say(`Back from ${host}. Commit what changed so your team shares it.`)
    if (found.length) return say(`Set up: ${found.join(' and ').replace(/\.reviewkit\//g, '')} found in .reviewkit/. Commit them so your team shares them.`, 'good')
    say('Nothing was written. i tries again.', 'warn')
  }
  const initing = useRef(false)
  const pickInit = async (choice: Choice, update: boolean) => {
    if (!init || initing.current) return
    initing.current = true
    try { await runInit(choice, update) } finally { initing.current = false }
  }
  const runInit = async (choice: Choice, update: boolean) => {
    if (!init) return
    if (choice.kind === 'cancel') return setScreen({ name: 'inbox' })
    const prompt = init.prompt(update)
    if (choice.kind === 'copy') {
      const result = (copy ?? copyText)(prompt, 'reviewkit-init.txt')
      setScreen({ name: 'inbox' })
      return say(result.program ? 'Copied. Paste it into Claude or Codex in this repository.' : `Copied via OSC 52. Paste it into Claude or Codex in this repository · also in ${result.file}`, 'good')
    }
    try { init.prepare() } catch (error) { return say(`could not create your settings: ${(error as Error).message}`, 'bad') }
    // The agent is yours, in your own session: not this TUI's child (as with `A`).
    const env = withoutSession(process.env)
    delete env.REVIEWKIT_ORIGIN
    const name = AGENT_KEYS.find((one) => one.host === choice.host)?.name ?? choice.host
    let problem: string | undefined
    try {
      await suspendTerminal(() => { mouse?.pause(); try { problem = agents ? agents.launch(choice.host, prompt, source.root) : launchAgent(choice.host, prompt, source.root, env) } finally { mouse?.resume() } })
    } catch (error) { problem = (error as Error).message }
    afterInit(update, name, problem)
  }
  const pickGear = (item: GearItem) => {
    setGear(undefined)
    if (item.disabled) return say(`${item.label} ${item.disabled}.`, 'warn')
    if (item.id === 'keys') return setHelp(true)
    if (item.id === 'init') return openInit()
    if (item.id === 'usage') return setScreen({ name: 'usage' })
    setScreen({ name: 'settings', ...(item.id === 'doctor' ? { tab: 'Doctor' as const } : {}) })
  }
  const initialised = useRef(false)
  useEffect(() => {
    if (initialised.current || initial === undefined) return
    initialised.current = true
    // A run going for it: the running screen, as its inbox card opens.
    let running: RunSummary | undefined
    try { running = source.targets().find((summary) => summary.pr === initial)?.runs.find(going) } catch { /* open the review */ }
    if (running) { setSelected(initial); setScreen({ name: 'run', pr: initial, id: running.id }); return }
    open(initial)
  }, [])

  // Another process changed the database (a run moved on, a finding was decided): read again.
  const seen = useRef<string>(undefined)
  useEffect(() => {
    if (!source.changeMark) return
    const check = () => {
      let now: string
      try { now = source.changeMark!() } catch { return }
      const last = seen.current
      seen.current = now
      if (last !== undefined && last !== now) {
        setListings((n) => n + 1)
        if (screen.name === 'walk') {
          try { setOpened(source.openTarget(screen.pr)) } catch { /* keep what is shown */ }
        }
      }
    }
    check()
    const id = setInterval(check, pollMs ?? POLL_MS)
    return () => clearInterval(id)
  }, [source, pollMs, screen.name === 'walk' ? screen.pr : undefined])

  const findings = useMemo(() => (opened ? walkOrder(opened) : []), [opened])
  const entries = useMemo(() => (opened ? queue.list(opened.target) : []), [queue, opened, queued])
  // The cards show only entries of findings a run still raises; the Send step lists them all and says why one can't go.
  const reviewQueue = useMemo(() => {
    const live = new Set((opened?.findings ?? []).map(keyOf))
    return entries.filter((entry) => entry.kind === 'whole' || live.has(entry.key))
  }, [opened, entries])
  const planned = useMemo(() => (opened ? planOf(opened, entries) : []), [opened, entries])
  const compose = useMemo(() => (opened ? queue.compose(opened.target) : NO_COMPOSE), [queue, opened, queued])
  const units = useMemo(() => (opened ? unitsOf(opened, planned, compose, entries) : []), [opened, planned, compose, entries])
  const openFindings = useMemo(() => findings.filter((one) => findingFate(one) === 'open' && one.decision?.status !== 'filed'), [findings])
  const sendRows = useMemo(() => rowsOf(openFindings, planned, (opened?.pr ?? 0) > 0), [openFindings, planned, opened])
  /** Rows of the Send step's list that fit: what is under the stepper and the card's border, and the step's own lines. */
  const compactSend = height < 20
  const sendRoom = Math.max(1, Math.min(sendRows.length || 1, height - (compactSend ? 13 : 17)))

  /** The picks changed: your edited text was written for the old ones, so it goes (the verdict stays). */
  const picksChanged = () => {
    if (!opened) return
    const now = queue.compose(opened.target)
    if (now.text === undefined) return
    queue.setCompose(opened.target, { event: now.event })
    say('Your edited text was dropped, because the findings in the comment changed. Edit it again with e.', 'warn')
  }

  /** What New review's start flow reads of a run it just set up. */
  const runOf = (id: string) => { try { return source.progress(id).run } catch { return undefined } }
  /** A run was set up: watch it. */
  const started = ({ run, text, tone }: Started) => {
    setCreating(false)
    const found = runOf(run)
    say(text, tone)
    setListings((n) => n + 1)
    if (found) { setSelected(found.pr); setScreen({ name: 'run', pr: found.pr, id: run }) }
  }

  const toggleReview = () => {
    if (!opened) return
    if (entries.some((entry) => entry.kind === 'whole')) {
      queue.remove(opened.target, 'whole', 'whole')
      setQueued((n) => n + 1)
      say('The whole review is out of the queue.')
      return picksChanged()
    }
    if (!opened.latest) return say('No finished run to post yet.', 'warn')
    if (opened.pr <= 0) return say(`${opened.subject} isn't a PR: there is nothing to post on.`, 'warn')
    const kept = queue.add(opened.target, { kind: 'whole', key: 'whole', run: opened.latest.run.id, title: 'the whole review', at: new Date().toISOString() })
    setQueued((n) => n + 1)
    say('The whole review is queued as a PR comment.', kept ? 'good' : 'warn')
    picksChanged()
  }

  /** Space on a finding in the Send step: in or out of the comment. */
  const togglePick = (finding: MergedLike) => {
    if (!opened) return
    actions.queue(finding, 'post')
  }
  /** `x` on a queued thing in the Send step. */
  const removeQueued = (entry: QueueEntry) => {
    if (!opened) return
    queue.remove(opened.target, entry.kind, entry.key)
    if (entry.kind !== 'issue') picksChanged()
    setQueued((n) => n + 1)
  }
  /** `v`: the next verdict. Approve and Request changes are reviews on the PR, so a non-PR target has none. */
  const nextVerdict = () => {
    if (!opened) return
    if (opened.pr <= 0) return say(`${opened.subject} isn't a PR: there is nothing to approve.`, 'warn')
    const now = queue.compose(opened.target)
    const next = VERDICTS[(VERDICTS.indexOf(now.event) + 1) % VERDICTS.length]
    const kept = queue.setCompose(opened.target, { ...now, event: next })
    setQueued((n) => n + 1)
    say(next === 'comment' ? 'Verdict: comment only.' : next === 'approve' ? 'Verdict: approve. It is asked once more before anything is sent.' : 'Verdict: request changes. It needs some text.', kept ? undefined : 'warn')
  }
  /**
   * `e` on the Send step, or in a preview: your editor opens on the text of the comment (what was written before,
   * else what would be posted), and what you save is what is previewed and sent.
   */
  const editComment = (after?: () => void) => {
    if (!opened || !source.preview) { after?.(); return say('Nothing can be edited here.', 'warn') }
    if (opened.pr <= 0) { after?.(); return say(`${opened.subject} isn't a PR: there is nothing to comment on.`, 'warn') }
    const primary = units.find((unit) => unit.primary)
    const written = textOf(compose, entries)
    const target = opened.target
    const run = primary?.request.kind === 'post' ? primary.request.run : opened.latest?.run.id
    if (!run) { after?.(); return say('No finished run to comment on yet.', 'warn') }
    const open = (text: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'reviewkit-edit-'))
      const file = join(dir, 'comment.md')
      writeFileSync(file, text, { mode: 0o600 })
      let problem: string | undefined
      void Promise.resolve(suspendTerminal(() => { mouse?.pause(); try { problem = openInEditor(file, 1) } finally { mouse?.resume() } }))
        .then(() => {
          let edited: string | undefined
          try { edited = readFileSync(file, 'utf8') } catch { /* gone */ }
          if (problem || edited === undefined) return say(problem ?? 'The text could not be read back, so nothing changed.', 'bad')
          if (edited === text) return say('The text is as it was.')
          const now = queue.compose(target)
          const kept = queue.setCompose(target, { event: now.event, text: edited, keys: selectionKeys(queue.list(target)) })
          setQueued((n) => n + 1)
          say(`Your text is kept (${edited.trim() ? `${edited.trim().split(/\s+/).length} words` : 'empty'}). It is shown again before anything is sent.`, kept ? 'good' : 'warn')
        })
        .catch((error: unknown) => say(`Could not open the editor: ${(error as Error).message}`, 'bad'))
        .finally(() => { rmSync(dir, { recursive: true, force: true }); after?.() })
    }
    if (written !== undefined) return open(written)
    const picked = primary?.request.kind === 'post' ? primary.request.findingIds : []
    // What would be posted for the picks is the starting point; with none, a blank page.
    if (!picked.length && !primary?.entries.some((entry) => entry.kind === 'whole')) return open('')
    if (primary?.request.kind !== 'post') return open('')
    setBusy(true)
    source.preview({ kind: 'post', run, findingIds: picked })
      .then((preview) => open(preview.body))
      .catch((error: unknown) => { say(`refused: ${(error as Error).message}`, 'bad'); after?.() })
      .finally(() => setBusy(false))
  }

  /** `d` on the Send step: finish without posting, after one question; again on a finished review reopens it. */
  const askFinish = () => {
    if (!opened) return
    const run = opened.latest?.run.id
    if (!run) return say('No finished run to finish yet.', 'warn')
    if (queue.closed(opened.target) === run) {
      queue.setClosed(opened.target)
      setClosedTick((n) => n + 1)
      setQueued((n) => n + 1)
      return say(`${opened.subject} is open again.`)
    }
    setFinishAsk({ pr: opened.pr, target: opened.target, run, subject: opened.subject, open: openFindings.length })
  }

  // The send flow. One step of it at a time may be in flight (`lock`), and a step that finishes after the flow was
  // stopped or replaced (`gen` moved on) does nothing: so a second key, or esc, can't send or advance twice.
  const lock = useRef(false)
  const gen = useRef(0)
  const stopFlow = (message: string, tone?: Toast['tone']) => {
    gen.current++
    lock.current = false
    setFlow(undefined)
    setBusy(false)
    say(message, tone)
  }
  const outcome = (sent: number, skipped: number) => `Sent ${sent}, kept ${skipped} queued.`
  /** The unit with this id as the queue makes it now, against the review as it is now. */
  const unitNow = (fresh: OpenedTarget, id: string): Unit | undefined => {
    const now = queue.list(fresh.target)
    return unitsOf(fresh, planOf(fresh, now), queue.compose(fresh.target), now).find((unit) => unit.id === id)
  }
  /** Preview the next sendable unit from `at`: resolved against the review as it is now, then the exact text, then wait for y, n or esc. */
  const showPreview = (pr: number, ids: string[], at: number, sent: number, skipped: number) => {
    const mine = gen.current
    let fresh: OpenedTarget
    try { fresh = source.openTarget(pr) } catch (error) { return stopFlow(`refused: ${(error as Error).message}`, 'bad') }
    let index = at
    let unit: Unit | undefined
    while (index < ids.length) {
      unit = unitNow(fresh, ids[index])
      if (unit) break
      index++
    }
    if (!unit || !source.preview) return stopFlow(outcome(sent, skipped), sent ? 'good' : undefined)
    lock.current = true
    setBusy(true)
    setFlow({ ids, at: index, sent, skipped, unit })
    source.preview(unit.request)
      .then((preview) => { if (gen.current === mine) setFlow({ ids, at: index, sent, skipped, unit: unit!, preview }) })
      .catch((error: unknown) => { if (gen.current === mine) stopFlow(`refused: ${(error as Error).message}${sent ? ` ${outcome(sent, skipped)}` : ''}`, 'bad') })
      .finally(() => { if (gen.current === mine) { lock.current = false; setBusy(false) } })
  }
  const startSend = () => {
    if (lock.current || !opened) return
    if (!units.length) return say('Nothing here can be sent.', 'warn')
    if (!source.preview || !source.send) return say('Nothing can be sent from here.', 'warn')
    gen.current++
    showPreview(opened.pr, units.map((unit) => unit.id), 0, 0, 0)
  }
  const sendNow = () => {
    if (lock.current || !flow?.preview || !opened || !source.send) return
    const mine = gen.current
    const { ids, at, sent, skipped, unit } = flow
    const pr = opened.pr
    const target = opened.target
    lock.current = true
    setBusy(true)
    source.send(unit.request, flow.preview.token)
      .then((lines) => {
        for (const entry of unit.entries) queue.remove(target, entry.kind, entry.key)
        // The verdict and text were for this comment: the next one starts plain.
        if (unit.primary) queue.setCompose(target)
        setQueued((n) => n + 1)
        say(lines.join(' · '), 'good')
        reload(pr)
        if (gen.current !== mine) return
        lock.current = false
        showPreview(pr, ids, at + 1, sent + 1, skipped)
      })
      .catch((error: unknown) => { if (gen.current === mine) stopFlow(`not sent: ${(error as Error).message}${sent ? ` ${outcome(sent, skipped)}` : ''}`, 'bad') })
  }
  const skipNow = () => {
    if (lock.current || !flow?.preview || !opened) return
    const { ids, at, sent, skipped } = flow
    showPreview(opened.pr, ids, at + 1, sent, skipped + 1)
  }
  const cancelNow = () => {
    if (!flow) return
    if (lock.current && flow.preview) return say('It is being sent: wait a moment.', 'warn')
    stopFlow(`Stopped. Sent ${flow.sent}, the rest is still queued.`)
  }
  /** `e` in a preview: edit the comment's text, then look at the new text again. */
  const editInPreview = () => {
    if (lock.current || !flow?.preview || !opened || !flow.unit.primary) return say(flow?.unit.primary === false ? 'Only the comment with your verdict can be edited.' : 'Wait a moment.', 'warn')
    const { ids, at, sent, skipped } = flow
    const pr = opened.pr
    gen.current++
    setFlow(undefined)
    editComment(() => showPreview(pr, ids, at, sent, skipped))
  }

  useInput((input, key) => {
    if (key.escape || input === '?' || input === 'q' || key.return) setHelp(false)
  }, { isActive: help })
  // A confirmation (y/n) or the hand-off panel has every key.
  useInput((input, key) => {
    const ask = agentAsk
    if (!ask) return
    setAgentAsk(undefined)
    if (key.ctrl || key.meta) return
    const picked = AGENT_KEYS.filter(({ host }) => ask.hosts.includes(host)).find(({ key: k }, i) => input === k || input === String(i + 1))
    if (picked) void startAgent(picked.host, ask.run, ask.pr)
  }, { isActive: agentAsk !== undefined && !help })
  // A question about a review that is no longer on screen, or has a newer run since, is withdrawn: `y` must close what was asked about.
  useEffect(() => { if (finishAsk && (screen.name !== 'walk' || screen.pr !== finishAsk.pr || opened?.latest?.run.id !== finishAsk.run)) setFinishAsk(undefined) }, [finishAsk, screen, opened])
  // `d` on the Send step: y finishes the review without posting, any other key keeps it open.
  useInput((input, key) => {
    const ask = finishAsk
    if (!ask) return
    setFinishAsk(undefined)
    if (input !== 'y' || key.ctrl || key.meta) return say('Kept open.')
    const kept = queue.setClosed(ask.target, ask.run)
    setClosedTick((n) => n + 1)
    setQueued((n) => n + 1)
    say(`${ask.subject} is finished without posting. It is in Done; the Send step's d reopens it.${kept ? '' : ' (Not kept past quitting: the config folder can\'t be written.)'}`, kept ? 'good' : 'warn')
    setScreen({ name: 'inbox' })
    setListings((n) => n + 1)
  }, { isActive: finishAsk !== undefined && !help })
  // A click that opens another card or review while the question is up withdraws it: `y` must never delete what is not on screen.
  useEffect(() => { if (removeAsk && (screen.name !== 'inbox' || selected !== removeAsk.pr)) setRemoveAsk(undefined) }, [removeAsk, screen.name, selected])
  // `d` on an inbox card: y deletes the review, any other key keeps it.
  useInput((input, key) => {
    const ask = removeAsk
    if (!ask) return
    setRemoveAsk(undefined)
    if (input !== 'y' || key.ctrl || key.meta) return say('Kept.')
    removing.current = ask.pr
    void (async () => {
      try {
        await source.remove!(ask.pr)
        // What was queued to send for it goes with it: a later review of the same PR starts with an empty queue.
        queue.clear(ask.target)
        // The cursor goes to the card that took its place, not back to the top.
        setSelected((now) => (now === ask.pr ? ask.next : now))
        say(`Deleted ${ask.subject}${ask.next === undefined ? '. No reviews left.' : ''}`, 'good')
      } catch (failed) {
        say(`Not deleted: ${(failed as Error).message}`, 'bad')
      } finally {
        removing.current = undefined
        // Whatever happened, the list is read again: a partial delete leaves less than it had.
        setListings((n) => n + 1)
      }
    })()
  }, { isActive: removeAsk !== undefined && !help })
  useInput((input, key) => { commands.handle(commands.mode === 'HAND-OFF' && input === 'h' ? 'H' : input, key) }, { isActive: commands.asking && !help })
  useInput((input, key) => {
    if (input === ',' && !key.ctrl && !key.meta && screen.name !== 'settings' && screen.name !== 'usage' && screen.name !== 'init') openGear()
  }, { isActive: !help && gear === undefined && !creating && !prompting && !commands.asking && !flow && !picker && !settingsTyping && !agentAsk && !removeAsk })
  // The running screen's keys. The commands are lowercase here; the hook's own are the old capitals.
  const RUN_KEYS: Record<string, string> = { x: 'x', r: 'R', f: 'F', h: 'H' }
  useInput((input, key) => {
    if (screen.name !== 'run') return
    if (input === 'q') return exit()
    if (input === '?') return setHelp(true)
    if (key.escape) {
      if (screen.back === 'runs') return setScreen({ name: 'runs', pr: screen.pr, ...(screen.from ? { from: screen.from } : {}) })
      setListings((n) => n + 1)
      return setScreen({ name: 'inbox' })
    }
    if (input === 'o' || key.return) {
      const pr = shown?.run.pr ?? screen.pr
      return open(pr)
    }
    const mapped = RUN_KEYS[input]
    if (mapped && !key.ctrl && !key.meta) commands.handle(mapped, key)
  }, { isActive: screen.name === 'run' && !help && !commands.asking })
  // While a note or a name is being typed, a click on a button must not type its key.
  // Also while a y/n question or the hand-off panel has the keys, and in the New review popup, which types.
  useEffect(() => { if (mouse) mouse.locked = prompting || commands.asking || creating || settingsTyping || agentAsk !== undefined || removeAsk !== undefined }, [mouse, prompting, commands.asking, creating, settingsTyping, agentAsk, removeAsk])
  // The terminal is given back its mouse when the screen goes, however it goes.
  useEffect(() => () => mouse?.pause(), [mouse])
  const tooSmall = width < MIN_SIZE.columns || screenHeight < MIN_SIZE.rows
  useInput((input) => { if (input === 'q') exit() }, { isActive: tooSmall })

  if (tooSmall) {
    return <Text wrap="wrap">{`Terminal too small: ${MIN_SIZE.columns}×${MIN_SIZE.rows} at least.`}</Text>
  }

  const body = (() => {
    const helpBox = help ? (() => {
      const column = columnOf(width)
      return (
        <Box flexDirection="column" paddingLeft={column.left} width={width}>
          <Text bold>Keys</Text>
          <Text> </Text>
          {HELP.map(([label, text], i) => <Text key={i} wrap="truncate-end"><Text color={C.accent} bold>{label.padEnd(12)}</Text><Text color={label ? undefined : MUTED}>{text}</Text></Text>)}
        </Box>
      )
    })() : null
    // Settings stays mounted under the help, with what you changed and typed in it.
    if (screen.name === 'settings' && setup && gear === undefined) {
      return (
        <>
          {helpBox}
          <Box display={help ? 'none' : 'flex'} flexDirection="column">
            <Settings setup={setup} width={width} height={height - 2} active={!help} {...(screen.tab ? { tab: screen.tab } : {})} onBack={() => { setToast(undefined); setScreen({ name: 'inbox' }); setListings((n) => n + 1) }} onNote={say} onClearNote={() => setToast(undefined)} onTyping={setSettingsTyping} onHints={setSettingsHints} onHelp={() => setHelp(true)} onQuit={exit} copy={copy ?? copyText} />
          </Box>
        </>
      )
    }
    if (screen.name === 'usage' && gear === undefined) {
      return (
        <>
          {helpBox}
          <Box display={help ? 'none' : 'flex'} flexDirection="column">
            <Usage source={source} width={width} height={height - 2} active={!help} onBack={() => { setToast(undefined); setScreen({ name: 'inbox' }); setListings((n) => n + 1) }} onNote={say} onClearNote={() => setToast(undefined)} onHints={setUsageHints} onHelp={() => setHelp(true)} onQuit={exit} copy={copy ?? copyText} />
          </Box>
        </>
      )
    }
    if (helpBox) return helpBox
    if (commands.panel && (screen.name === 'run' || (screen.name === 'walk' && opened?.pr === screen.pr))) return commands.panel(width, height - 2)
    if (creating && starter) {
      return (
        <NewReview
          starter={starter}
          drive={source.drive}
          runOf={runOf}
          {...(source.planLoad ? { planLoad: source.planLoad } : {})}
          prCodeQuestion={() => source.prCodeQuestion?.()}
          allowPrCode={() => source.allowPrCode?.()}
          onStarted={started}
          onClose={() => setCreating(false)}
          onNote={say}
          onCopy={(text) => say(copiedMessage('the command', (copy ?? copyText)(text, 'reviewkit-run-start.txt')), 'good')}
          width={width}
          height={height - 2}
        />
      )
    }
    if (gear !== undefined) return <GearMenu items={gearItems} at={gear} onMove={setGear} onPick={pickGear} onClose={() => setGear(undefined)} width={width} />
    if (screen.name === 'init') {
      const here = screen
      return <InitScreen choices={here.choices} update={here.update} at={here.at} onMove={(to) => setScreen({ ...here, at: to })} onPick={(choice) => void pickInit(choice, here.update)} onClose={() => setScreen({ name: 'inbox' })} width={width} height={height - 2} active={!help && gear === undefined} />
    }
    if (screen.name === 'runs') {
      let target = opened?.pr === screen.pr ? opened : undefined
      if (!target) { try { target = source.openTarget(screen.pr) } catch { /* shown below */ } }
      if (!target) return <Text color="red">That review can't be read.</Text>
      return <Runs target={target} width={width} height={height - 2} active={!help} view={runsView.current} onView={(view) => { runsView.current = view }} onTyping={setSettingsTyping} onQuit={exit} onBack={() => { setSettingsTyping(false); if (screen.from) setScreen(screen.from); else open(screen.pr) }} onHelp={() => setHelp(true)} onOpen={(run) => { setSettingsTyping(false); setScreen({ name: 'run', pr: screen.pr, id: run.id, back: 'runs', ...(screen.from ? { from: screen.from } : {}) }) }} />
    }
    if (screen.name === 'run') return <RunBody {...(shown ? { progress: shown } : {})} {...(usage ? { usage } : {})} {...(watch.error && !shown ? { error: watch.error } : {})} now={now} width={width} height={height - 2} />
    if (screen.name === 'walk' && opened?.pr === screen.pr) {
      if (picker) {
        return (
          <Picker
            findings={findings}
            width={width}
            height={height - 2}
            onClose={() => setPicker(false)}
            onPick={(index) => {
              setPicker(false)
              setScreen({ ...screen, step: 'Findings', positions: { ...screen.positions, Findings: index }, visited: [...new Set([...screen.visited, 'Findings' as StepName])] })
            }}
          />
        )
      }
      if (flow) {
        if (!flow.preview) return <Box paddingLeft={columnOf(width).left}><Text color={MUTED}>{flow.unit.request.kind === 'issue' ? 'Preparing the issue, and asking GitHub for its label…' : 'Preparing the exact text…'}</Text></Box>
        return (
          <PreviewView
            key={flow.preview.token}
            preview={flow.preview}
            position={flow.at + 1}
            total={flow.ids.length}
            width={width}
            height={height - 2}
            onSend={sendNow}
            onSkip={skipNow}
            onCancel={cancelNow}
            onEdit={editInPreview}
          />
        )
      }
      const latestRun = opened.runs.at(-1)
      const status = latestRun && going(latestRun) ? stageLine(safeProgress(source, latestRun.id)) : undefined
      return (
        <Review
          key={`${screen.pr}`}
          target={opened}
          findings={findings}
          step={screen.step}
          positions={screen.positions}
          readDone={new Set(readDone[opened.target] ?? [])}
          send={<SendStep rows={sendRows} planned={planned} summary={summaryOf(opened, findings)} compose={compose} text={textOf(compose, entries)} units={units} pr={opened.pr} width={columnOf(width).width - 4} room={sendRoom} compact={compactSend} active={screen.step === 'Send' && !prompting && !busy && !flow && !agentAsk && !finishAsk} onStart={startSend} onToggle={togglePick} onRemove={(item) => removeQueued(item.entry)} onEdit={() => editComment()} onVerdict={nextVerdict} onReview={toggleReview} onFinish={askFinish} reviewQueued={entries.some((entry) => entry.kind === 'whole')} finished={queue.closed(opened.target) === opened.latest?.run.id} />}
          sendRows={(compactSend ? 6 : 10) + sendRoom}
          visited={new Set(screen.visited)}
          {...(status ? { status: `Running: ${status}` } : {})}
          width={width}
          height={height - 2}
          active={!commands.asking && !agentAsk && !finishAsk}
          busy={busy}
          onPrompt={setPrompting}
          queue={reviewQueue}
          drawer={drawer}
          actions={actions}
          onStep={(step) => setScreen({ ...screen, step, visited: [...new Set([...screen.visited, screen.step])] })}
          onPosition={(which, index) => setScreen({ ...screen, positions: { ...screen.positions, [which]: index } })}
          onPicker={() => setPicker(true)}
          onBack={() => { setScreen({ name: 'inbox' }); setListings((n) => n + 1) }}
          onHelp={() => setHelp(true)}
          onNote={say}
        />
      )
    }
    return (
      <Inbox
        cards={cards}
        selected={selected}
        onSelect={setSelected}
        width={width}
        height={height - 2 - (releaseLine ? 1 : 0)}
        notice={releaseLine}
        active={!help && !creating && !agentAsk && !removeAsk}
        onOpen={(card: Card, step) => {
          setSelected(card.pr)
          // A run going, or waiting for you, is watched; its old report is one `o` away, and Browse still opens its findings.
          if (card.run && step === card.next.step) { setListings((n) => n + 1); return setScreen({ name: 'run', pr: card.pr, id: card.run }) }
          open(card.pr, step)
        }}
        onDelete={askRemove}
        onOpenAgent={(card: Card) => { let target: OpenedTarget | undefined; try { target = source.openTarget(card.pr) } catch { /* nothing to open */ } openAgent(target) }}
        onAgent={(card: Card) => { let target: OpenedTarget | undefined; try { target = source.openTarget(card.pr) } catch { /* nothing to hand over */ } handToAgent(target) }}
        onUsage={() => (source.overview ? setScreen({ name: 'usage' }) : say('Usage can\'t be read here.', 'warn'))}
        onSettings={() => (setup ? setScreen({ name: 'settings' }) : say('Settings can\'t be read here.', 'warn'))}
        onNew={() => (starter ? setCreating(true) : say('Nothing can start a review from here.', 'warn'))}
        onSetup={openInit}
        onHide={hideOffer}
        offer={initState === 'offer'}
        onHelp={() => setHelp(true)}
      />
    )
  })()

  const review = screen.name === 'walk' && opened?.pr === screen.pr ? opened : undefined
  const reviewTitle = review?.latest?.review?.title
  const hints = help ? ['esc close']
    : creating ? []
    : gear !== undefined ? ['↑↓ choose', '⏎ open', 'esc close']
    : screen.name === 'settings' ? settingsHints
    : screen.name === 'usage' ? usageHints
    : screen.name === 'init' ? ['↑↓ choose', '⏎ pick', 'esc back']
    : screen.name === 'runs' ? (settingsTyping ? ['⏎ keep it', 'esc clear'] : ['↑↓ choose', '⏎ stages', '/ filter', 'esc back', '? keys', 'q quit'])
    : screen.name === 'run' ? ['⏎ open the report', 'x cancel', 'r run it', 'f finish', 'h prepare to test', 'esc inbox', '? keys']
    : review && flow ? (flow.preview ? ['y send', 'n skip, keep queued', '↑↓ scroll', 'esc stop'] : ['esc stop'])
    : agentAsk ? ['c/x choose', 'other key cancels']
    : finishAsk ? ['y finish', 'other key cancels']
    : removeAsk ? ['y delete', 'other key keeps it']
    : review && prompting ? ['⏎ save', 'esc cancel']
    : review ? (picker ? ['↑↓ choose', '⏎ open', 'esc close']
      : screen.name === 'walk' && screen.step === 'Findings' ? ['←→ prev / next', 'd dismiss', 'f issue', 'p post', 'u undo', '/ all findings', 'tab step', 'esc inbox', '? keys']
        : screen.name === 'walk' && screen.step === 'Read' ? ['←→ prev / next', 'space mark read', 'e open', 'w wrap up', 'tab step', 'esc inbox', '? keys']
        : screen.name === 'walk' && screen.step === 'Test' ? ['←→ prev / next', 'y pass', 'x fail', 's skip', 'h prepare to test', 'w wrap up', 'tab step', 'esc inbox']
        : screen.name === 'walk' && screen.step === 'Send' ? ['↑↓ choose', 'space pick', 'e edit', 'v verdict', '⏎ send', 'd finish', 'esc inbox']
        : screen.name === 'walk' && screen.step === 'Understand' ? ['⏎ continue', '/ findings', 'o runs', 'a agent prompt', 'tab step', 'esc inbox', '? keys', 'q quit']
          : ['tab step', '/ findings', 'esc inbox', '? keys', 'q quit'])
      : ['↑↓ choose', '⏎ open', 'n new review', ...(initState === 'offer' ? ['i set up'] : []), '/ browse findings', 'a agent prompt', 'd delete', 's settings', 'u usage', '? keys', 'q quit']
  // The header's ⚙ and ? answer a click, and `,` opens the gear, unless something is being typed or asked.
  const tooling = !creating && !prompting && !commands.asking && !flow && !settingsTyping && !picker && !agentAsk && !removeAsk && !finishAsk
  const waiting = reviewQueue.length
  const chips = screen.name === 'inbox' && !help && !creating && gear === undefined ? [{ keyName: 'n', label: 'New review', primary: true }]
    : review && !help && !picker && !flow ? [
    ...(findings.length ? [{ keyName: '/', label: `Findings ${findings.length}` }] : []),
    ...(review && review.runs.length > 1 ? [{ keyName: 'o', label: `Runs ${review.runs.length}` }] : []),
    { keyName: 'w', label: waiting ? `Wrap up · ${waiting} queued` : 'Wrap up' },
  ] : []
  return (
    <MouseContext value={mouse}>
    <Frame width={width} height={screenHeight} {...(review ? { crumb: `${review.subject}${reviewTitle ? ` · ${reviewTitle}` : ''}` } : screen.name === 'run' ? { crumb: `${shown?.run.subject ?? 'run'} · ${shown && settled(shown) ? 'run' : 'running'}` } : creating ? { crumb: 'New review' } : screen.name === 'init' && repo ? { crumb: `${repo} › ${screen.update ? 'Update the setup' : 'Set up'}` } : repo ? { crumb: repo } : {})} chips={chips} {...(tooling ? { tools: { onGear: () => (screen.name === 'settings' || screen.name === 'usage' || screen.name === 'init' ? say('esc goes back first.') : gear === undefined ? openGear() : setGear(undefined)), onHelp: () => setHelp(!help) } } : {})} hints={hints} toast={toast} {...(commands.prompt ? { prompt: commands.prompt } : finishAsk ? { prompt: <Text><Text bold>{`Finish ${finishAsk.subject} without posting?`}</Text>{` ${finishAsk.open ? `${finishAsk.open} open finding${finishAsk.open === 1 ? '' : 's'} stay readable. ` : ''}It moves to Done. `}<Text color={MUTED}>{'y finish · other key cancels'}</Text></Text> } : removeAsk ? { prompt: <Text><Text bold>{`Delete ${removeAsk.subject}`}</Text>{` and its ${removeAsk.runs === 1 ? 'run' : `${removeAsk.runs} runs`}? Findings, reports and decisions go too. `}<Text color={MUTED}>{'y delete · other key keeps it'}</Text></Text> } : agentAsk ? { prompt: <Text><Text bold>{'Open in: '}</Text>{AGENT_KEYS.filter(({ host }) => agentAsk.hosts.includes(host)).map(({ key: k, name }) => `${k} ${name}`).join(' · ')}<Text color={MUTED}>{' · other key cancels'}</Text></Text> } : {})}>
      {body}
    </Frame>
    </MouseContext>
  )
}

function safeProgress(source: ReviewSource, id: string) {
  try { return source.progress(id) } catch { return undefined }
}

