// The facts the docs restate from the code, checked against it in both
// directions, so a change to one that forgets the other fails here instead of
// drifting (#42).
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Review } from '../../../scripts/review/check-review'
import { COMMAND_REGISTRY, COMMANDS } from '../../../scripts/review/cli'
import { DEEP_CHANGES, LITE_CHANGES, LITE_LINES } from '../../../scripts/review/depth'
import { PATH_RULE_SECTIONS } from '../../../scripts/review/path-rules'
import { renderReview } from '../../../scripts/review/report'
import { REGION_CAP, REGION_GAP, REGION_LINES } from '../../../scripts/review/routing-signals'
import { PREREQUISITES, STAGES } from '../../../scripts/review/runs'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import fixture from '../../fixtures/reviews-v0.7/pr.json'

const root = join(__dirname, '../../..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')
const docs = readdirSync(join(root, 'docs')).filter((name) => name.endsWith('.md')).sort()
const userDocs = ['README.md', ...docs.map((name) => `docs/${name}`)]
const architecture = read('docs/architecture.md')

/** Whether each line is inside a fenced code block (the fence lines included). */
function fencedLines(lines: string[]): boolean[] {
  let fenced = false
  return lines.map((line) => {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; return true }
    return fenced
  })
}

/** The section of `text` under the first heading that starts with `heading`, up to the next heading of that level or higher outside a fence. */
function section(text: string, heading: string): string {
  const level = heading.match(/^#+/)![0].length
  const all = text.split('\n')
  const fenced = fencedLines(all)
  const start = all.findIndex((line, i) => !fenced[i] && line.startsWith(heading))
  if (start < 0) throw new Error(`no ${heading}`)
  const end = all.findIndex((line, i) => i > start && !fenced[i] && new RegExp(`^#{1,${level}} `).test(line))
  return all.slice(start + 1, end < 0 ? undefined : end).join('\n')
}

/** A Markdown table row's cells, split at `|` but not at an escaped `\|`. */
const cells = (row: string) => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim())

/** The rows of the table whose header row is exactly `header`. */
function tableRows(text: string, header: string): string[][] {
  const lines = text.split('\n')
  const at = lines.findIndex((line) => line.trim() === header)
  if (at < 0) throw new Error(`no table ${header}`)
  const rows = lines.slice(at + 2)
  return rows.slice(0, rows.findIndex((line) => !line.trim().startsWith('|'))).map(cells)
}

const SCRIPTS_HEADER = '| Command | Script | What it does |'

interface Invocation { file: string; text: string; words: string[] }

/**
 * Every place the docs show a command: code spans and code-block lines that
 * start with `reviewkit `, and each code span in the first cell of
 * architecture.md's Scripts table, where a span after the first leaves out the
 * `reviewkit ` (`watch [--label <name>]`). Prose is never read as a command.
 */
const invocations: Invocation[] = [
  ...userDocs.flatMap((file) => {
    const lines = read(file).split('\n')
    const fenced = fencedLines(lines)
    return lines.flatMap((line, i) => fenced[i]
      ? (/^\s*reviewkit /.test(line) ? [{ file, text: line.replace(/\s#\s.*$/, '') }] : [])
      : [...line.matchAll(/`(reviewkit [^`]+)`/g)].map((m) => ({ file, text: m[1] })))
  }),
  ...tableRows(architecture, SCRIPTS_HEADER).flatMap(([first]) =>
    [...first.matchAll(/`([^`]+)`/g)].map((m) => ({ file: 'docs/architecture.md (Scripts)', text: m[1].startsWith('reviewkit ') ? m[1] : `reviewkit ${m[1]}` }))),
].map(({ file, text }) => {
  const clean = text.replace(/\\\|/g, '|').trim()
  return { file, text: clean, words: clean.split(/\s+/).slice(1) }
})

/** The subcommands an invocation names: `run cancel|wait|resume` names three. */
const subsOf = ({ words }: Invocation) => (words[1] ?? '').replace(/:$/, '').split('|')
const flagsOf = (text: string) => [...text.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)].map((m) => m[1])

describe('the docs index', () => {
  const index = read('docs/README.md')
  const links = [...index.matchAll(/\]\(([\w-]+\.md)\)/g)].map((m) => m[1])

  it('links every doc under docs/ exactly once, by a link to the whole file', () => {
    expect(links.slice().sort()).toEqual(docs.filter((name) => name !== 'README.md'))
  })

  it('names no file in backticks instead of linking it', () => {
    expect(index.match(/^- `[\w-]+\.md`/gm)).toBeNull()
  })

  it('is what the README points to, with no second copy of it', () => {
    const readme = read('README.md')
    expect(readme).toContain('](docs/README.md)')
    // A second table of docs drifts from the index: the audit found five missing.
    expect(section(readme, '## Documentation')).not.toMatch(/^\|/m)
  })
})

describe('commands in the docs', () => {
  // Named as what logs from older versions hold, in this one place only.
  const historical = (inv: Invocation) => inv.file === 'docs/the-report.md' && inv.words[0] === 'context'

  it('finds the invocations it checks', () => {
    expect(invocations.length).toBeGreaterThan(100)
  })

  it('name a command, and a subcommand of a group, that the CLI has', () => {
    const unknown = invocations.filter((inv) => {
      const [name] = inv.words
      if (name.startsWith('-') || name.startsWith('<') || name === 'help' || historical(inv)) return false
      const command = COMMANDS[name]
      return !command || ('subcommands' in command && !subsOf(inv).every((sub) => sub in command.subcommands))
    }).map(({ file, text }) => `${file}: ${text}`)
    expect(unknown).toEqual([])
  })

  it('pass only flags the command takes', () => {
    const wrong: string[] = []
    for (const inv of invocations) {
      const command = COMMANDS[inv.words[0]]
      if (!command) continue
      const entries = 'subcommands' in command ? subsOf(inv).map((sub) => command.subcommands[sub]).filter(Boolean) : [command]
      for (const flag of flagsOf(inv.text)) {
        if (flag !== 'help' && !entries.some((entry) => flag in (entry.options ?? {}))) wrong.push(`${inv.file}: --${flag} in ${inv.text}`)
      }
    }
    expect(wrong).toEqual([])
  })

  /** Whether an invocation is of a registry entry: `finding file`, `status --record`, `run start`. */
  const isOf = (inv: Invocation, entry: string) => {
    const [name, rest] = entry.split(' ')
    if (inv.words[0] !== name) return false
    if (!rest) return true
    return rest.startsWith('--') ? flagsOf(inv.text).includes(rest.slice(2)) : subsOf(inv).includes(rest)
  }

  it("cover every command, subcommand and form in architecture.md's Scripts table", () => {
    const table = invocations.filter(({ file }) => file === 'docs/architecture.md (Scripts)')
    expect(COMMAND_REGISTRY.filter((entry) => !table.some((inv) => isOf(inv, entry.name))).map((entry) => entry.name)).toEqual([])
  })

  it("cover every verb a usage line takes after its command in the Scripts table (`settings init`, `settings set`)", () => {
    const table = invocations.filter(({ file }) => file === 'docs/architecture.md (Scripts)')
    const missing: string[] = []
    for (const entry of COMMAND_REGISTRY) {
      const tokens = entry.usage.replace(/[[\]()]/g, ' ').split(/\s+/).filter(Boolean)
      // A bare word is a verb, unless it's a flag's value (`--host claude|codex`).
      const verbs = tokens.filter((token, i) => /^[a-z][a-z-]*$/.test(token) && !(tokens[i - 1] ?? '').startsWith('--') && !entry.name.split(' ').includes(token))
      const [name] = entry.name.split(' ')
      for (const verb of new Set(verbs)) if (!table.some((inv) => inv.words[0] === name && subsOf(inv).includes(verb))) missing.push(`${name} ${verb}`)
    }
    expect(missing).toEqual([])
  })

  it('show every flag a user command names in its usage line', () => {
    const missing: string[] = []
    for (const entry of COMMAND_REGISTRY.filter((each) => each.audience === 'user')) {
      const shown = invocations.filter((inv) => isOf(inv, entry.name))
      for (const flag of flagsOf(entry.usage)) {
        if (!shown.some((inv) => flagsOf(inv.text).includes(flag))) missing.push(`${entry.name} --${flag}`)
      }
    }
    expect(missing).toEqual([])
  })
})

describe('architecture.md', () => {
  it("gives each stage the prerequisites runs.ts's PREREQUISITES does", () => {
    const documented = Object.fromEntries(tableRows(architecture, '| Stage | Needs done or skipped first |').map(([stage, needs]) => {
      // What a stage needs is listed before any `:` that explains it.
      const list = needs.split(':')[0]
      return [stage, list === 'nothing' ? [] : list.split(', ')]
    }))
    expect(Object.keys(documented)).toEqual([...STAGES])
    expect(documented).toEqual(Object.fromEntries(STAGES.map((stage) => [stage, [...PREREQUISITES[stage]]])))
  })

  it('names every table of the state database, and only those', () => {
    const tables = [...read('scripts/review/db.ts').matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)/g)].map((m) => m[1]).sort()
    expect(tables.length).toBeGreaterThan(10)
    const listed = architecture.split('\n').find((line) => line.startsWith('- **Tables:**'))!
    // A table is named as the subject of its sentence: "`runs` holds …", "`a`, `b` and `c` hold …".
    const named = [...listed.matchAll(/`(\w+)`(?=(?:, `\w+`)*(?: and `\w+`)? (?:holds?|gives) )/g)].map((m) => m[1])
    expect([...new Set(named)].sort()).toEqual(tables)
  })

  it('maps every module of scripts/review/ and scripts/tui/ in the pieces, the Scripts table or the library modules, and names no module that is gone', () => {
    const dirs = ['scripts/review', 'scripts/tui', 'scripts/install']
    const modules = ['scripts/review', 'scripts/tui'].flatMap((dir) => readdirSync(join(root, dir)).filter((name) => /\.tsx?$/.test(name)))
    const map = section(architecture, '## The pieces') + section(architecture, '## Scripts')
    expect(modules.filter((name) => !new RegExp(`\`(?:scripts/(?:review|tui)/)?${name.replace(/\./g, '\\.')}\``).test(map))).toEqual([])
    const named = [...architecture.matchAll(/`((?:[\w-]+\/)*[\w-]+\.tsx?)`/g)].map((m) => m[1])
    const exists = (path: string) => path.includes('/') ? existsSync(join(root, path)) : dirs.some((dir) => existsSync(join(root, dir, path)))
    expect([...new Set(named.filter((path) => !exists(path)))]).toEqual([])
  })
})

describe('configuration.md', () => {
  const configuration = read('docs/configuration.md')
  const settings = section(configuration, '## Your settings')

  it('shows the default settings as DEFAULT_SETTINGS has them', () => {
    const json = JSON.parse(settings.match(/```json\n([\s\S]*?)```/)![1])
    const { subagents, liteFastApproval, stages } = DEFAULT_SETTINGS
    expect(json).toEqual({ subagents, liteFastApproval, stages })
  })

  it('describes every setting', () => {
    const keys = [...Object.keys(DEFAULT_SETTINGS).filter((key) => key !== 'stages'), 'rates', ...Object.keys(DEFAULT_SETTINGS.stages).map((key) => `stages.${key}`)]
    expect(keys.filter((key) => !configuration.includes(`\`${key}\``))).toEqual([])
  })

  it("gives each host's default models, in each host's column", () => {
    const rows = tableRows(settings, '| Setting | Used for | Claude | Codex |')
    const table = Object.fromEntries(rows.map(([setting, , claude, codex]) => [setting.replace(/`/g, ''), { claude: claude.replace(/`/g, ''), codex: codex.replace(/`/g, '') }]))
    const expected = Object.fromEntries(Object.keys(DEFAULT_SETTINGS.models.claude).map((role) => [role, {
      claude: DEFAULT_SETTINGS.models.claude[role as keyof typeof DEFAULT_SETTINGS.models.claude],
      codex: DEFAULT_SETTINGS.models.codex[role as keyof typeof DEFAULT_SETTINGS.models.codex],
    }]))
    expect(table).toEqual(expected)
  })

  it('lists the project.md sections the scripts read, each read by a stage, run start or a person', () => {
    const rows = tableRows(section(configuration, '## Project notes'), '| Section | Read by | Holds |')
    const sections = rows.map(([name]) => name)
    for (const name of [...PATH_RULE_SECTIONS, 'Review rules', 'Rules by change type', 'Running the app']) expect(sections).toContain(name)
    const readers = (cell: string) => cell.startsWith('`run start`') ? [] : cell.split(', ').map((reader) => reader.replace('hand-off', 'handoff'))
    const known = new Set<string>([...STAGES, 'every stage', 'the maintainer'])
    // `context` was a command once: nothing reads a section by that name now.
    expect(rows.flatMap(([name, by]) => readers(by).filter((reader) => !known.has(reader)).map((reader) => `${name}: ${reader}`))).toEqual([])
  })
})

it("how-it-works.md states routing's thresholds as depth.ts and routing-signals.ts have them", () => {
  const routing = section(read('docs/how-it-works.md'), '## Review depth and budget')
  expect(routing).toContain(`at most ${REGION_GAP} lines apart`)
  expect(routing).toContain(`more than ${REGION_LINES} non-trivial changed lines counts once per ${REGION_LINES}`)
  expect(routing).toContain(`at most ${REGION_CAP} regions`)
  expect(routing).toContain(`at least ${DEEP_CHANGES} changes`)
  expect(routing).toContain(`up to ${LITE_CHANGES} changes and at most ${LITE_LINES} non-trivial changed lines`)
})

it("the-report.md's example header has the counts line report.md prints", () => {
  const example = section(read('docs/the-report.md'), '## The header').match(/```\n([\s\S]*?)```/)![1].split('\n')[1]
  const [blockers, asks, tests, followUps] = example.match(/\d+/g)!.map(Number)
  const review = structuredClone(fixture) as Review
  review.verdict = { ...review.verdict, blocking: blockers > 0, counts: { Blocker: blockers, 'Should fix': asks, 'Test improvement': tests, 'Follow-up': followUps } }
  expect(renderReview(review).split('\n')).toContain(example)
})

describe('the docs carry no merge leftovers', () => {
  it('has no conflict marker in any doc or skill', () => {
    const skills = readdirSync(join(root, 'skills'), { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.md')).map((name) => join('skills', name))
    for (const file of [...docs.map((name) => join('docs', name)), ...skills, 'README.md']) {
      const marked = readFileSync(join(root, file), 'utf8').split('\n').findIndex((line) => /^(?:<{7}|>{7})(?: |$)|^={7}$/.test(line))
      expect(marked, `${file}:${marked + 1}`).toBe(-1)
    }
  })
})
