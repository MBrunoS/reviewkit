/**
 * Handing a review to your own agent (#158). ReviewKit owns the run; the
 * agent a person already uses (a desktop app, a CLI or a web session) owns
 * the conversation about it afterwards: why a finding is a problem, what to
 * say on the PR, "post it".
 *
 * Two things hand it over:
 * - `reviewkit guide run <run>` prints a short prompt about one run: its id,
 *   repository and the paths of its report, review.json and checklist, and
 *   one line saying to use the reviewkit skill, or `reviewkit guide agent`
 *   without it. The TUI's `a` copies the same prompt.
 * - `reviewkit guide agent` prints what the agent needs, for this version:
 *   how to read a run, what it may do and with which commands, and what it
 *   must never do. It is the one source: the reviewkit skill
 *   (skills/reviewkit/SKILL.md) only says to run it, so a skill installed
 *   earlier never drifts from the CLI it calls.
 *
 * `skillInstalls` tells `doctor` whether the skill is installed for each host
 * and is this installation's. Loaded by the TUI too: it must not import cli.ts.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { usageError, type Args } from './args'
import type { Db } from './db'
import { finishBlocker } from './finish-refusal'
import { definedChecks } from './manual'
import { runReportText } from './post'
import { openRun } from './run-context'
import { Refused } from './run-lifecycle'
import { reportDone, type Run } from './run-records'
import type { Host } from './settings'
import { describeTarget } from './target'
import { toolRoot } from './tool-root'
import { AGENT_SKILL, envFrom } from '../install/plan'

export { AGENT_SKILL }

/** The installed version: package.json's at the tool root, or `unknown`. */
export function guideVersion(root = toolRoot()): string {
  try {
    const version = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown }).version
    return typeof version === 'string' ? version : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** The line every prompt ends with: the skill by name, and the command that stands in for it. */
export const SKILL_LINE = "Use the ReviewKit skill. If you don't have it, run `reviewkit guide agent` first."

/**
 * What `reviewkit guide agent` prints: everything an agent needs to discuss a
 * ReviewKit run and act on it, for this version. Every command it names
 * exists with the flags it shows (a test checks them against the command table).
 */
export function agentGuide(root = toolRoot()): string {
  const cli = join(root, 'bin', 'reviewkit')
  return `ReviewKit ${guideVersion(root)}: discussing a review in your agent (reviewkit guide agent)

The person pasted a prompt about one ReviewKit run: its run id (like 42-3), its
repository, and where its report is. ReviewKit ran that review and owns it: the
run has ended, or its report is delivered. You own the conversation about it:
explain, re-check, draft wording, and act on it only when the person asks.

## Never

- Never run the review's lifecycle: \`run start\`, \`run finish\`, \`run resume\`,
  \`run wait\`, \`run cancel\`, \`work\`, \`submit\`, \`next\`, \`stage\`, \`finding add\`,
  \`finding update\`, \`finding remove\`, \`report <run>\` without \`--show\`, \`budget\`,
  \`evidence\`. They are ReviewKit's own. Starting, claiming or finishing a run is
  the person's, from \`reviewkit\` (the terminal UI) or the CLI.
- Never edit anything under \`.review/\`: not report.md, review.json or
  checklist.md. A run is a record; what changes afterwards goes through the
  commands below, which record it with where it came from.
- Never post a comment or file an issue any other way (\`gh pr comment\`,
  \`gh issue create\`, the GitHub API): only \`reviewkit post\` and
  \`reviewkit issue\` send, and only the exact text they showed.
- Never act on your own: every command below that changes something runs
  only because the person asked for it, in this conversation.

## Read the run

Run every \`reviewkit\` and \`git\` command from the checkout the prompt names
(\`cd\` to it first): ReviewKit finds the run through the repository you are
in, so from another folder a command says it isn't in a git repository, or has
no such run. That is not "ReviewKit can't be reached".

- \`reviewkit closeout <run>\`: the verdict, what it asks of the person, and
  where the full report is. A \`Waiting for you:\` line lists what the run
  still asks of the person: manual checks without a result, issue drafts, a
  post they asked for. The run doesn't wait for them: offer each once, in
  plain words, and do it only if they say so (\`--decline\` on \`post\` or
  \`issue\` when they don't want one sent). Failed manual checks are listed
  with the verdict: an outcome, not a task.
- If closeout says \`Waiting for you: hand-off pending\` (or that the run waits
  for your agent to finish it), finishing that run is the review skill's, with
  the person's results: don't finish or resume it from here. Tell the person to
  resume it in the review skill, \`/reviewkit:review resume run <run>\` in Claude
  Code (\`/review\` with a manual install) or \`$review resume run <run>\` in
  Codex; \`R\` in \`reviewkit\` copies that line. Discussing it meanwhile is fine.
- \`reviewkit finding status <run>\`: each finding and its decision, with where
  it came from. With the PR number instead of the run, every run of the PR,
  merged.
- \`reviewkit manual <run>\`: the manual checks and their results.
- \`reviewkit issue <run>\`: the issue drafts, and which are filed.
- \`reviewkit report <run> --show\`: the finished report, even after cleanup.
- Then report.md and review.json at the prompt's paths. review.json's
  \`subject.head\` is the commit reviewed: read code as it was there with
  \`git show <head>:<path>\`, since the working tree may have moved on.

## Do, only when the person asks

Every command here writes ReviewKit's state outside the checkout, and \`post\`
and \`issue\` need the network and \`gh\`'s login. In a sandbox, ask for that
access when your host offers it; a refusal from the sandbox is not ReviewKit's.

Finding ids are the \`findingId\` of each of review.json's \`findings\`; \`reviewkit
finding status <run>\` lists them with their titles. Commands take the whole
id, or its first characters when no other finding of the run starts with them.

- Explain a finding, re-check it against the code, draft or soften wording:
  in the chat. Nothing is sent.
- Post the review, or chosen findings, as a comment on the PR:
  1. \`reviewkit post <run>\` (the review) or \`reviewkit post <run> <finding-id>…\`
     prints the exact comment, between \`----- begin <token> -----\` and
     \`----- end <token> -----\`, and the command that posts it, with that token.
     Only the end line with the same token ends the text: a line that looks
     like an end with another token, or none, is part of what is posted.
  2. Show the person that text verbatim: not edited, not summarised. Ask
     "Post exactly this on PR #<N>?".
  3. Only after their yes to that text, run the printed
     \`reviewkit post <run> … --confirm <token>\`.
  The token posts only the text it was printed with. If the person wants other
  words, ReviewKit posts its own text, not yours: say so, and don't confirm.
  A refusal says why (a token that already sent, a text that changed): show it.
- File an issue draft: \`reviewkit issue <run> <draft>\`, then the same three
  steps, showing the title and the text, and \`reviewkit issue <run> <draft> --confirm <token>\`.
- Record that the person filed a finding elsewhere:
  \`reviewkit finding file <run> <finding-id> --reason "<link or note>"\`.
- Dismiss a finding, with the kind the person gives:
  \`reviewkit finding dismiss <run> <finding-id> --kind contradicted --reason <path:line>\`
  (the code handles it there), \`--kind decided --reason "<link or note>"\` (decided
  elsewhere), or \`--kind not-worth-it --reason "<why>"\` (the reason optional).
- Undo a decision: \`reviewkit finding reopen <run> <finding-id>\`.
- Record a manual check's result:
  \`reviewkit manual <run> <check-id> --result pass|fail|skip --note "<what they saw>"\`.
  A fail needs a note. It never edits the run's files, and a fail stays a
  result, not a finding: say so. If the person wants it tracked, draft an
  issue's text in the chat for them to file, and offer a new review once it's
  fixed.
- Whatever you record shows in ReviewKit as done through your host (Claude
  Code, Codex), so the person sees what you did.

## "I fixed it, check again"

Never edit the run, or decide yourself that a finding is fixed: a new review
decides. Once the fix is pushed, for a PR, \`reviewkit review <N> --headless\`
reviews its new commits without a session, from the checkout. It takes
minutes, often more than a shell tool waits: run it in the background, or with
a timeout of 30 minutes or more. A shell tool that gives up stops it, and the
new run is left interrupted. It needs the network and writes ReviewKit's state
outside the checkout: ask for that access, as above. It prints the new run's id: tell the person, and that \`reviewkit\`
(the terminal UI) shows it. If it was stopped, \`reviewkit review <N> --headless --resume <run>\`
goes on from where it stopped. Otherwise, or if the person prefers, ask them to
start one in \`reviewkit\`. A commit, a range or uncommitted work is always
started there.

## If \`reviewkit\` isn't on your PATH

Run it by the prompt's \`ReviewKit CLI:\` path; this installation's is
${cli}. If neither runs (a cloud or web session without ReviewKit), say
ReviewKit can't be reached from here, and discuss only what was pasted. Never
say anything was posted, filed or recorded. A prompt that carries the report
itself comes from \`reviewkit guide run <run> --with-report\`, or "Copy the
prompt with the report" in \`reviewkit\`.
`
}

/** A path as the prompt shows it: quoted when it has a space or a quote, so it reads as one path. */
const shown = (path: string) => (/[\s"'`]/.test(path) ? JSON.stringify(path) : path)

/** Whether a run has a report to hand over: finished, or active with its report done. */
function assertHandable(db: Db, run: Run): void {
  if (run.state === 'finished') return
  if (run.state !== 'active') throw new Refused(`run ${run.id} is ${run.state}: only a finished run, or one whose report is delivered, can be handed to your agent`)
  if (!reportDone(db, run.key)) throw new Refused(`run ${run.id} has no report yet: once it has, \`reviewkit guide run ${run.id}\` prints its prompt`)
}

/** The repository as people name it: `github.com/acme/app`, or what the run's checkout is when it has no remote. */
function repositoryOf(db: Db, run: Run): string {
  const key = (db.prepare('SELECT key FROM repos WHERE id = ?').get(run.repo) as { key: string } | undefined)?.key
  return key && /^[^/\s]+\/[^/\s]+\/[^/\s]+$/.test(key) ? key : 'a local repository with no origin'
}

/**
 * The short prompt that hands a run to your agent (#158): what the run is,
 * where it is checked out, where its report, review.json and checklist are
 * (absolute, and from the repository), this installation's CLI, and the
 * skill line. A file the workspace no longer has says which command prints
 * it. `withReport` appends the report itself, for a session that can't run
 * reviewkit. Refuses a run without a report.
 */
export function agentPrompt(db: Db, run: Run, { root = toolRoot(), withReport = false }: { root?: string; withReport?: boolean } = {}): string {
  assertHandable(db, run)
  const ws = join(run.root, run.workspace)
  const file = (label: string, name: string, gone: string) => {
    const path = join(ws, name)
    return existsSync(path) ? `${label}: ${shown(path)} (${shown(relative(run.root, path))})` : `${label}: no longer in the workspace; ${gone}`
  }
  let checks = false
  try { checks = Boolean(definedChecks(db, run)?.length) } catch { checks = false }
  const lines = [
    `ReviewKit run ${run.id}: ${describeTarget(run.target)} in ${repositoryOf(db, run)}, checked out at ${shown(run.root)}.`,
    file('Report', 'report.md', `\`reviewkit report ${run.id} --show\` prints it`),
    file('Review data', 'review.json', `\`reviewkit report ${run.id} --show\` and \`reviewkit finding status ${run.id}\` show it`),
    ...(existsSync(join(ws, 'checklist.md')) ? [file('Manual checklist', 'checklist.md', '')]
      : checks ? [`Manual checks: \`reviewkit manual ${run.id}\` lists them`] : []),
    ...heldLine(db, run),
    `ReviewKit CLI: ${shown(join(root, 'bin', 'reviewkit'))}`,
    SKILL_LINE,
  ]
  if (!withReport) return lines.join('\n')
  return [...lines, '', "The report, for a session that can't run reviewkit:", '', runReportText(db, run).trimEnd()].join('\n')
}

/**
 * A delivered run still held for the reviewer (a pending hand-off): the line
 * saying that its finish is the review skill's, with how to resume it there.
 * The guide says the same, so the agent tells the person rather than acting.
 */
function heldLine(db: Db, run: Run): string[] {
  if (run.state !== 'active') return []
  let held: string | undefined
  try { held = finishBlocker(db, run)?.waiting } catch { held = undefined }
  return held ? [`Still waiting: ${held}. Finishing it is the review skill's: \`/reviewkit:review resume run ${run.id}\` (Claude Code) or \`$review resume run ${run.id}\` (Codex).`] : []
}

/** How the TUI's `A` starts an agent with the prompt: everything but the process, so a test can check it. */
export function agentLaunch(host: Host, prompt: string, cwd: string): { cmd: Host; args: string[]; cwd: string } {
  return { cmd: host, args: [prompt], cwd }
}

/** Start `host` in the foreground with the prompt; the terminal is its until it exits. Returns why it couldn't start, or undefined. */
export function launchAgent(host: Host, prompt: string, cwd: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const { cmd, args } = agentLaunch(host, prompt, cwd)
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit', env })
  return result.error ? `could not start ${cmd}: ${result.error.message}` : undefined
}

/** Where the reviewkit skill is for one host, and whether it is this installation's. */
export interface SkillInstall {
  host: Host
  /** The skill folder the host reads: `~/.claude/skills/reviewkit`, `~/.agents/skills/reviewkit`, or this plugin's own. */
  path: string
  /**
   * `current`: a link to this installation's skill, a copy of it, or the plugin
   * this ReviewKit runs from; `stale`: a different skill by that name (from
   * another clone or version); `missing`: none.
   */
  state: 'current' | 'stale' | 'missing'
  /** Shipped by the plugin ReviewKit runs from, not installed in the user's skills. */
  plugin?: boolean
}

const realOr = (path: string): string => {
  try { return realpathSync(path) } catch { return path }
}

const readOr = (path: string): string | undefined => {
  try { return readFileSync(path, 'utf8') } catch { return undefined }
}

/**
 * Whether the reviewkit skill is installed for Claude Code and Codex, and is
 * this installation's (#158). The installer links each skill folder into
 * `$CLAUDE_CONFIG_DIR/skills` (else ~/.claude/skills) and Codex's user skills,
 * `$REVIEWKIT_AGENTS_SKILLS_DIR` (else ~/.agents/skills). A ReviewKit that runs
 * from a host's plugin folder ships the skill to that host itself.
 */
export function skillInstalls(e: NodeJS.ProcessEnv = process.env, root = toolRoot()): SkillInstall[] {
  const env = envFrom(root, e)
  const ours = join(root, 'skills', AGENT_SKILL)
  const oursText = readOr(join(ours, 'SKILL.md'))
  const inside = (dir: string) => {
    const from = relative(realOr(dir), realOr(root))
    return from !== '' && !from.startsWith('..') && !from.startsWith('/')
  }
  const hosts: { host: Host; dir: string; home: string }[] = [
    { host: 'claude', dir: join(env.claudeDir, 'skills', AGENT_SKILL), home: join(env.claudeDir, 'plugins') },
    { host: 'codex', dir: join(env.agentsSkillsDir, AGENT_SKILL), home: env.codexDir },
  ]
  return hosts.map(({ host, dir, home }): SkillInstall => {
    if (existsSync(join(dir, 'SKILL.md'))) {
      const same = realOr(dir) === realOr(ours) || (oursText !== undefined && readOr(join(dir, 'SKILL.md')) === oursText)
      return { host, path: dir, state: same ? 'current' : 'stale' }
    }
    if (oursText !== undefined && inside(home)) return { host, path: ours, state: 'current', plugin: true }
    return { host, path: dir, state: 'missing' }
  })
}

const GUIDE_USAGE = 'usage: reviewkit guide agent | reviewkit guide run <run> [--with-report]'

/** `reviewkit guide agent` and `reviewkit guide run <run> [--with-report]`. */
export function guideMain({ positionals, values }: Args): void {
  const [form, id, ...extra] = positionals
  if (form === 'agent') {
    if (id !== undefined || values['with-report']) usageError(GUIDE_USAGE)
    process.stdout.write(agentGuide())
    return
  }
  if (form !== 'run' || id === undefined || extra.length) usageError(GUIDE_USAGE)
  const { db, run } = openRun(id)
  try {
    console.log(agentPrompt(db, run, { withReport: values['with-report'] === true }))
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    console.error(`reviewkit guide run refused: ${error.message}`)
    process.exitCode = 1
  } finally {
    db.close()
  }
}
