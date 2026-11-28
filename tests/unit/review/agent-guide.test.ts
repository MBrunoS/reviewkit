// Handing a review to your own agent (#158): the short prompt for one run, the guide that is the one source of
// what the agent may do, the skill that only points at it, and whether the skill is installed and current.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { agentGuide, agentLaunch, agentPrompt, guideVersion, skillInstalls, SKILL_LINE } from '../../../scripts/review/agent-guide'
import { COMMANDS } from '../../../scripts/review/cli'
import { openDb, type Db } from '../../../scripts/review/db'
import { renderRecord } from '../../../scripts/review/report'
import { stageStep } from '../../../scripts/review/run-lifecycle'
import { getRun, reviewRecordOf, type Run } from '../../../scripts/review/run-records'
import { codeReview } from '../tui/fixtures'
import { makeRepo, seedActive, seedRun } from '../tui/seed'

const toolRoot = resolve(__dirname, '../../..')

let dir: string
let root: string
let dbFile: string
let db: Db
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-guide-'))
  root = makeRepo(join(dir, 'repo'))
  dbFile = join(dir, 'state.db')
})
afterEach(() => {
  try { db?.close() } catch { /* closed */ }
  rmSync(dir, { recursive: true, force: true })
})

function finished(): Run {
  const run = seedRun(dbFile, root, codeReview())
  db = openDb(dbFile)
  return getRun(db, run.repo, run.id)!
}

describe('the prompt for one run (guide run)', () => {
  it('says what the run is, where its files are, absolute and from the repository, the CLI, and the skill line, in a few lines', () => {
    const run = finished()
    const ws = join(run.root, run.workspace)
    mkdirSync(ws, { recursive: true })
    for (const name of ['report.md', 'review.json', 'checklist.md']) writeFileSync(join(ws, name), 'x\n')
    const prompt = agentPrompt(db, run, { root: toolRoot })
    const lines = prompt.split('\n')
    expect(lines.length).toBeLessThanOrEqual(7)
    expect(lines[0]).toBe(`ReviewKit run ${run.id}: PR #7 in github.com/example/tasks, checked out at ${run.root}.`)
    expect(lines).toContain(`Report: ${join(ws, 'report.md')} (${join(run.workspace, 'report.md')})`)
    expect(lines).toContain(`Review data: ${join(ws, 'review.json')} (${join(run.workspace, 'review.json')})`)
    expect(lines).toContain(`Manual checklist: ${join(ws, 'checklist.md')} (${join(run.workspace, 'checklist.md')})`)
    expect(lines).toContain(`ReviewKit CLI: ${join(toolRoot, 'bin', 'reviewkit')}`)
    expect(lines.at(-1)).toBe(SKILL_LINE)
    expect(SKILL_LINE).toBe("Use the ReviewKit skill. If you don't have it, run `reviewkit guide agent` first.")
  })

  it('names the command that prints a file the workspace no longer has, and leaves out a checklist it never had', () => {
    const run = finished()
    const prompt = agentPrompt(db, run, { root: toolRoot })
    expect(prompt).toContain(`Report: no longer in the workspace; \`reviewkit report ${run.id} --show\` prints it`)
    expect(prompt).toContain('Review data: no longer in the workspace;')
    expect(prompt).not.toContain('checklist')
  })

  it('quotes a path with a space, so it reads as one path', () => {
    const spaced = makeRepo(join(dir, 'my repo'))
    const run = seedRun(dbFile, spaced, codeReview())
    db = openDb(dbFile)
    expect(agentPrompt(db, getRun(db, run.repo, run.id)!, { root: toolRoot }).split('\n')[0]).toContain(`checked out at ${JSON.stringify(spaced)}.`)
  })

  it('adds the report itself with --with-report, for a session that can\'t run reviewkit', () => {
    const run = finished()
    const prompt = agentPrompt(db, run, { root: toolRoot, withReport: true })
    const [short, report] = prompt.split("\n\nThe report, for a session that can't run reviewkit:\n\n")
    expect(short).toBe(agentPrompt(db, run, { root: toolRoot }))
    expect(report).toBe(renderRecord(reviewRecordOf(db, run.key)!)!.trimEnd())
  })

  it('hands over a delivered run still going, and refuses one with no report yet', () => {
    const active = seedActive(dbFile, root)
    db = openDb(dbFile)
    expect(() => agentPrompt(db, active, { root: toolRoot })).toThrow(`run ${active.id} has no report yet`)
    for (const stage of ['plan', 'explain', 'audit'] as const) {
      stageStep(db, active.key, 'begin', stage)
      stageStep(db, active.key, 'done', stage)
    }
    stageStep(db, active.key, 'skip', 'execute', 'off')
    stageStep(db, active.key, 'skip', 'nearby', 'off')
    stageStep(db, active.key, 'begin', 'report')
    stageStep(db, active.key, 'done', 'report')
    const prompt = agentPrompt(db, active, { root: toolRoot })
    expect(prompt).toContain(`ReviewKit run ${active.id}: PR #7`)
    // A run still held for the reviewer says its finish is the review skill's, with how to resume it there.
    expect(prompt).toContain(`Still waiting: hand-off pending. Finishing it is the review skill's: \`/reviewkit:review resume run ${active.id}\` (Claude Code) or \`$review resume run ${active.id}\` (Codex).`)
    stageStep(db, active.key, 'skip', 'handoff', 'off')
    // Without the hand-off, this seeded report still predates structured reports, which also waits for the agent.
    expect(agentPrompt(db, active, { root: toolRoot })).toContain('Still waiting: closeout in your agent (an older report).')
  })

  it('starts the agent with the prompt as its one argument, in the checkout', () => {
    expect(agentLaunch('codex', 'the prompt', '/repo')).toEqual({ cmd: 'codex', args: ['the prompt'], cwd: '/repo' })
  })
})

describe('the guide (guide agent)', () => {
  const guide = agentGuide(toolRoot)

  it('is headed with this version', () => {
    expect(guide.split('\n')[0]).toBe(`ReviewKit ${guideVersion(toolRoot)}: discussing a review in your agent (reviewkit guide agent)`)
    expect(guideVersion(toolRoot)).toBe(JSON.parse(readFileSync(join(toolRoot, 'package.json'), 'utf8')).version)
  })

  /** Every `reviewkit …` span, as the command and flags it names. */
  const spans = [...guide.matchAll(/`(reviewkit [^`]+)`/g)].map((m) => m[1])

  it('names only commands the CLI has, with only flags they take', () => {
    expect(spans.length).toBeGreaterThan(12)
    const wrong: string[] = []
    for (const span of spans) {
      const [, name, sub] = span.split(/\s+/)
      const command = COMMANDS[name]
      if (!command) { wrong.push(`${span}: no command ${name}`); continue }
      const entry = 'subcommands' in command ? command.subcommands[sub] : command
      if (!entry) { wrong.push(`${span}: no ${name} ${sub}`); continue }
      if ('forms' in entry && entry.forms && !/^[<-]/.test(sub ?? '<') && !Object.keys(entry.forms).some((form) => form === `${name} ${sub}`)) wrong.push(`${span}: no form ${name} ${sub}`)
      for (const [, flag] of span.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)) {
        if (!(flag in (entry.options ?? {}))) wrong.push(`${span}: --${flag}`)
      }
    }
    expect(wrong).toEqual([])
  })

  it('names the lifecycle commands it forbids as commands the CLI has', () => {
    const never = guide.slice(guide.indexOf('## Never'), guide.indexOf('## Read the run'))
    const named = [...never.split('- Never edit')[0].matchAll(/`([a-z][a-z ]*?)(?: <run>)?`/g)].map((m) => m[1]).filter((name) => name !== 'reviewkit')
    expect(named).toEqual(expect.arrayContaining(['run start', 'run finish', 'work', 'submit', 'stage', 'finding add']))
    for (const name of named) {
      const [first, second] = name.split(' ')
      const command = COMMANDS[first]
      expect(command, name).toBeDefined()
      if (second && 'subcommands' in command) expect(command.subcommands[second], name).toBeDefined()
      if (second && 'forms' in command && command.forms) expect(command.forms[name], name).toBeDefined()
    }
  })

  it('says to show the previewed text verbatim and to confirm only after a yes, never to send another way, and what to do without reviewkit', () => {
    expect(guide).toContain('Show the person that text verbatim')
    expect(guide).toContain('Only after their yes to that text')
    expect(guide).toContain('`gh pr comment`')
    expect(guide).toContain('Never edit anything under `.review/`')
    expect(guide).toContain("If `reviewkit` isn't on your PATH")
    expect(guide).toContain(join(toolRoot, 'bin', 'reviewkit'))
    expect(guide).toContain('`reviewkit review <N> --headless`')
    // Commands find the run through the current repository, and a re-review outlives a short shell timeout.
    expect(guide).toContain('Run every `reviewkit` and `git` command from the checkout the prompt names')
    expect(guide).toContain('run it in the background, or with\na timeout of 30 minutes or more')
    expect(guide).toContain('`reviewkit review <N> --headless --resume <run>`')
    // The preview's end is the line with its own token; the sandbox note comes before anything is done.
    expect(guide).toContain('`----- end <token> -----`')
    expect(guide.indexOf('In a sandbox, ask for that\naccess')).toBeLessThan(guide.indexOf('- Explain a finding'))
    expect(guide).toContain('`reviewkit\nfinding status <run>` lists them with their titles')
    // A pending hand-off is the review skill's to finish: the agent tells the person how to resume it.
    expect(guide).toContain('`Waiting for you: hand-off pending`')
    expect(guide).toContain('`/reviewkit:review resume run <run>`')
  })
})

describe('the reviewkit skill', () => {
  const skill = readFileSync(join(toolRoot, 'skills/reviewkit/SKILL.md'), 'utf8')

  it('is little more than "run reviewkit guide agent", so it never drifts from the CLI', () => {
    expect(skill).toMatch(/^---\nname: reviewkit\n/)
    expect(skill).toContain('Run `reviewkit guide agent` and follow what it prints')
    expect(skill.split('\n').length).toBeLessThan(25)
    // A plugin install may put nothing on PATH: the skill falls back to its own installation.
    expect(skill).toContain('follow any symlink of this skill\'s folder, then go two folders up')
    // No command but the guide: the instructions live in agent-guide.ts.
    expect([...skill.matchAll(/`reviewkit [^`]+`/g)].map((m) => m[0])).toEqual(['`reviewkit guide agent`'])
  })

  it('may be invoked by Codex on its own, as a pasted prompt asks', () => {
    expect(readFileSync(join(toolRoot, 'skills/reviewkit/agents/openai.yaml'), 'utf8')).toContain('allow_implicit_invocation: true')
  })
})

describe('whether the skill is installed (doctor)', () => {
  const env = () => ({ HOME: join(dir, 'home'), CLAUDE_CONFIG_DIR: join(dir, 'claude'), REVIEWKIT_AGENTS_SKILLS_DIR: join(dir, 'agents'), CODEX_HOME: join(dir, 'codex') })

  it('is missing until installed, current as a link or a copy of this installation\'s, and stale as another', () => {
    const e = env()
    expect(skillInstalls(e, toolRoot).map(({ host, state }) => [host, state])).toEqual([['claude', 'missing'], ['codex', 'missing']])
    mkdirSync(join(e.CLAUDE_CONFIG_DIR, 'skills'), { recursive: true })
    symlinkSync(join(toolRoot, 'skills/reviewkit'), join(e.CLAUDE_CONFIG_DIR, 'skills/reviewkit'))
    cpSync(join(toolRoot, 'skills/reviewkit'), join(e.REVIEWKIT_AGENTS_SKILLS_DIR, 'reviewkit'), { recursive: true })
    expect(skillInstalls(e, toolRoot)).toEqual([
      { host: 'claude', path: join(e.CLAUDE_CONFIG_DIR, 'skills/reviewkit'), state: 'current' },
      { host: 'codex', path: join(e.REVIEWKIT_AGENTS_SKILLS_DIR, 'reviewkit'), state: 'current' },
    ])
    writeFileSync(join(e.REVIEWKIT_AGENTS_SKILLS_DIR, 'reviewkit/SKILL.md'), '---\nname: reviewkit\n---\nan older one\n')
    expect(skillInstalls(e, toolRoot)[1]).toMatchObject({ host: 'codex', state: 'stale' })
  })

  it('is the plugin\'s own when ReviewKit runs from a host\'s plugin folder', () => {
    const e = env()
    const plugin = join(e.CLAUDE_CONFIG_DIR, 'plugins/cache/reviewkit/reviewkit/1.0.0')
    mkdirSync(join(plugin, 'skills'), { recursive: true })
    cpSync(join(toolRoot, 'skills/reviewkit'), join(plugin, 'skills/reviewkit'), { recursive: true })
    expect(skillInstalls(e, plugin)).toEqual([
      { host: 'claude', path: join(plugin, 'skills/reviewkit'), state: 'current', plugin: true },
      { host: 'codex', path: join(e.REVIEWKIT_AGENTS_SKILLS_DIR, 'reviewkit'), state: 'missing' },
    ])
  })
})
