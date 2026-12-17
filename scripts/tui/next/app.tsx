/**
 * The new TUI (REVIEWKIT_TUI=next): the walkthrough design. Two places: the
 * inbox, and a review with its steps. This is stage 1 of the redesign, so it
 * has the frame, the inbox, the stepper, the `/` finding picker and a
 * read-only Findings step; the rest of the steps arrive in the next stages.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Box, Text, useApp, useInput, useWindowSize } from 'ink'
import { copiedMessage, copyText, type Copied } from '../clipboard'
import { checkoutFile, openInEditor } from '../editor'
import { locationOf } from '../../review/finding-text'
import { mergedMark } from '../components/tabs'
import { findingFate, mergedFindingMarkdown, mergedTitle, type MergedLike } from '../model'
import { safeSource, type OpenedTarget, type ReviewSource, type RunSummary } from '../source'
import { C, MUTED } from '../theme'
import { POLL_MS } from '../screens/RunProgress'
import { Frame, columnOf, type Toast } from './frame'
import { Inbox } from './inbox'
import { cardOf, keyOf, sortCards, stageLine, walkOrder, type Card, type StepName } from './model'
import { memoryQueue, type Queue } from './queue'
import { Picker } from './picker'
import { DRAWER_MIN, Review } from './review'

export interface Size { columns: number; rows: number }

/** Below this the frame does not fit, so the screens say so. */
export const MIN_SIZE: Size = { columns: 40, rows: 10 }

type Screen =
  | { name: 'inbox' }
  | { name: 'review'; pr: number; step: StepName; index: number; visited: StepName[] }

/** A run still going, as the inbox reads it (not finished, not stopped). */
const going = (run: RunSummary) => run.state !== 'finished' && run.state !== 'abandoned'

const HELP = [
  ['Inbox', '↑/↓ choose · enter opens the next step · / browses the findings · q quits'],
  ['Review', 'tab or 1 2 3… change step · / go to a finding · esc inbox · enter continues'],
  ['Findings', '←/→ previous or next · d dismiss · f queue its issue · p queue a PR comment · u undo'],
  ['', 'c copy · e open in the editor · b keep the list open beside the card · ↑/↓ scroll'],
  ['', 'Queued comments and issues are only sent from the Send step.'],
  ['', ''],
  ['Built so far', 'inbox, stepper, finding picker and list, Understand, Findings with its actions.'],
  ['Coming', 'Read, Test and Send · new review · the mouse.'],
  ['', 'Unset REVIEWKIT_TUI to go back to the current TUI.'],
] as const

export function NextApp({ source: given, initial, repo, size, pollMs, queue: givenQueue, copy }: {
  source: ReviewSource
  /** Open this target's review first (`reviewkit ui 42`). */
  initial?: number
  repo?: string
  size?: Size
  pollMs?: number
  /** What you queued to post or file, kept until the Send step (queue.ts); nothing is kept without one. */
  queue?: Queue
  /** The clipboard `c` copies to (clipboard.ts); tests give their own. */
  copy?: (text: string, name: string) => Copied
}) {
  const source = useMemo(() => safeSource(given), [given])
  const terminal = useWindowSize()
  const width = size?.columns ?? terminal.columns ?? 80
  const height = size?.rows ?? terminal.rows ?? 24
  const [screen, setScreen] = useState<Screen>({ name: 'inbox' })
  const [opened, setOpened] = useState<OpenedTarget>()
  const [listings, setListings] = useState(0)
  const [picker, setPicker] = useState(false)
  const [selected, setSelected] = useState<number>()
  const [help, setHelp] = useState(false)
  const [toast, setToast] = useState<Toast>()
  const [busy, setBusy] = useState(false)
  const [prompting, setPrompting] = useState(false)
  const queue = useMemo(() => givenQueue ?? memoryQueue(), [givenQueue])
  const [queued, setQueued] = useState(0)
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
      return { card: cardOf(summary, target, running, progress), lastActive: summary.lastActive }
    }))
  }, [source, listings])

  /** Read a review and show it on `step` (Findings starts at the first finding still open). */
  const open = (pr: number, step: StepName = 'Understand', keep?: { index: number; visited: StepName[] }) => {
    let target: OpenedTarget
    try { target = source.openTarget(pr) } catch (failed) { return say((failed as Error).message, 'bad') }
    setOpened(target)
    const walk = walkOrder(target)
    const first = Math.max(0, walk.findIndex((finding) => findingFate(finding) === 'open'))
    const name = step === 'Findings' && !target.codeReview ? 'Understand' : step
    setPicker(false)
    setScreen({ name: 'review', pr, step: name, index: keep?.index ?? first, visited: keep?.visited ?? [] })
  }

  /** Read the review again after something changed it. */
  const reload = (pr: number) => {
    try { setOpened(source.openTarget(pr)) } catch { /* keep what is shown */ }
    setListings((n) => n + 1)
  }
  const decide = (pr: number, on: { run: string; findingId: string }, decision: 'dismiss' | 'reopen', finding: MergedLike, reason?: string, kind?: string) => {
    setBusy(true)
    source.decide(on.run, [on.findingId], decision, reason, kind)
      .then((lines) => {
        // A dismissed finding is not sent: whatever was queued for it goes.
        if (decision === 'dismiss' && opened && finding) for (const kind of ['post', 'issue'] as const) queue.remove(opened.target, kind, keyOf(finding))
        setQueued((n) => n + 1)
        say(lines.join(' · ') || (decision === 'dismiss' ? 'Dismissed.' : 'Reopened.'), 'good')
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
        return say(kind === 'post' ? 'Comment taken out of the queue.' : 'Issue taken out of the queue.', kept ? undefined : 'warn')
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
    },
    unqueue: (finding: MergedLike) => {
      if (!opened) return
      let kept = true
      for (const kind of ['post', 'issue'] as const) kept = queue.remove(opened.target, kind, keyOf(finding)) && kept
      setQueued((n) => n + 1)
      say('Taken out of the queue.', kept ? undefined : 'warn')
    },
    copy: (finding: MergedLike) => {
      const name = `reviewkit-${opened?.target ?? 'finding'}-${finding.findingId}.md`
      say(copiedMessage(mergedTitle(finding), (copy ?? copyText)(mergedFindingMarkdown(finding, mergedMark(finding)), name), ' as Markdown'), 'good')
    },
    editor: (finding: MergedLike) => {
      const at = finding.detail ? locationOf(finding.detail) : undefined
      if (!at) return say('This finding has no path:line to open.')
      const found = checkoutFile(source.root, at.path)
      if ('problem' in found) return say(found.problem, 'warn')
      let problem: string | undefined
      void Promise.resolve(suspendTerminal(() => { problem = openInEditor(found.file, at.line) }))
        .then(() => say(problem ?? `Opened ${at.path}:${at.line}`, problem ? 'bad' : undefined))
        .catch((error: unknown) => say(`Could not open the editor: ${(error as Error).message}`, 'bad'))
    },
    drawer: () => {
      const open = !drawer
      setDrawer(open)
      queue.setDrawer(open)
      say(open ? (width >= DRAWER_MIN ? 'The list stays open beside the card. b closes it.' : `The list needs ${DRAWER_MIN} columns; / finds a finding anywhere.`) : 'List closed.')
    },
  }
  const initialised = useRef(false)
  useEffect(() => {
    if (initialised.current || initial === undefined) return
    initialised.current = true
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
        if (screen.name === 'review') {
          try { setOpened(source.openTarget(screen.pr)) } catch { /* keep what is shown */ }
        }
      }
    }
    check()
    const id = setInterval(check, pollMs ?? POLL_MS)
    return () => clearInterval(id)
  }, [source, pollMs, screen.name === 'review' ? screen.pr : undefined])

  const findings = useMemo(() => (opened ? walkOrder(opened) : []), [opened])
  // Entries for findings no run raises any more are not shown (and the Send step skips them).
  const reviewQueue = useMemo(() => {
    if (!opened) return []
    const live = new Set(opened.findings.map(keyOf))
    return queue.list(opened.target).filter((entry) => live.has(entry.key))
  }, [queue, opened, queued])

  useInput((input, key) => {
    if (key.escape || input === '?' || input === 'q' || key.return) setHelp(false)
  }, { isActive: help })
  const tooSmall = width < MIN_SIZE.columns || height < MIN_SIZE.rows
  useInput((input) => { if (input === 'q') exit() }, { isActive: tooSmall })

  if (tooSmall) {
    return <Text wrap="wrap">{`Terminal too small: ${MIN_SIZE.columns}×${MIN_SIZE.rows} at least.`}</Text>
  }

  const body = (() => {
    if (help) {
      const column = columnOf(width)
      return (
        <Box flexDirection="column" paddingLeft={column.left} width={width}>
          <Text bold>Keys in this preview of the new TUI</Text>
          <Text> </Text>
          {HELP.map(([label, text], i) => <Text key={i}><Text color={C.accent} bold>{label.padEnd(14)}</Text><Text color={label ? undefined : MUTED}>{text}</Text></Text>)}
        </Box>
      )
    }
    if (screen.name === 'review' && opened?.pr === screen.pr) {
      if (picker) {
        return (
          <Picker
            findings={findings}
            width={width}
            height={height - 2}
            onClose={() => setPicker(false)}
            onPick={(index) => {
              setPicker(false)
              setScreen({ ...screen, step: 'Findings', index, visited: [...new Set([...screen.visited, 'Findings' as StepName])] })
            }}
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
          index={screen.index}
          visited={new Set(screen.visited)}
          {...(status ? { status: `Running: ${status}` } : {})}
          width={width}
          height={height - 2}
          active
          busy={busy}
          onPrompt={setPrompting}
          queue={reviewQueue}
          drawer={drawer}
          actions={actions}
          onStep={(step) => setScreen({ ...screen, step, visited: [...new Set([...screen.visited, screen.step])] })}
          onIndex={(index) => setScreen({ ...screen, index })}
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
        height={height - 2}
        active={!help}
        onOpen={(card: Card, step) => { setSelected(card.pr); open(card.pr, step) }}
        onNew={() => say('New review is not in the new TUI yet. Unset REVIEWKIT_TUI, or run reviewkit run start.')}
        onHelp={() => setHelp(true)}
      />
    )
  })()

  const review = screen.name === 'review' && opened?.pr === screen.pr ? opened : undefined
  const reviewTitle = review?.latest?.review?.title
  const hints = help ? ['esc close']
    : review && prompting ? ['⏎ save', 'esc cancel']
    : review ? (picker ? ['↑↓ choose', '⏎ open', 'esc close']
      : screen.name === 'review' && screen.step === 'Findings' ? ['←→ prev / next', 'd dismiss', 'f issue', 'p post', 'u undo', '/ all findings', 'tab step', 'esc inbox', '? keys']
        : screen.name === 'review' && screen.step === 'Understand' ? ['⏎ continue', '/ findings', 'tab step', 'esc inbox', '? keys', 'q quit']
          : ['tab step', '/ findings', 'esc inbox', '? keys', 'q quit'])
      : ['↑↓ choose', '⏎ open', '/ browse findings', '? keys', 'q quit']
  const chips = review && !help && !picker && findings.length ? [{ keyName: '/', label: `Findings ${findings.length}` }] : []
  return (
    <Frame width={width} height={height} {...(review ? { crumb: `${review.subject}${reviewTitle ? ` · ${reviewTitle}` : ''}` } : repo ? { crumb: repo } : {})} chips={chips} hints={hints} toast={toast}>
      {body}
    </Frame>
  )
}

function safeProgress(source: ReviewSource, id: string) {
  try { return source.progress(id) } catch { return undefined }
}

