// The facts the docs restate from the code, checked against it, so a change to
// one that forgets the other fails here instead of drifting (#42).
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Review } from '../../../scripts/review/check-review'
import { COMMANDS } from '../../../scripts/review/cli'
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

/** The first section of `text` under a heading that starts with `heading`, up to the next heading of that level or higher. */
function section(text: string, heading: string): string {
  const level = heading.match(/^#+/)![0].length
  const start = text.split('\n').findIndex((line) => line.startsWith(heading))
  if (start < 0) throw new Error(`no ${heading}`)
  const lines = text.split('\n').slice(start + 1)
  let fenced = false
  const end = lines.findIndex((line) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    return !fenced && new RegExp(`^#{1,${level}} `).test(line)
  })
  return lines.slice(0, end < 0 ? undefined : end).join('\n')
}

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
  // Spans in backticks, and lines of a code block, that start with `reviewkit <command>`.
  const invocations = userDocs.flatMap((file) => {
    const text = read(file)
    const spans = [...text.matchAll(/`(reviewkit [^`]+)`/g)].map((m) => m[1])
    const lines = [...text.matchAll(/^\s*(reviewkit [^#\n]+)/gm)].map((m) => m[1])
    return [...spans, ...lines].map((text) => ({ file, text: text.replace(/\\\|/g, '|').trim() }))
  })
  // Not commands of this version: `reviewkit context` is named as what older logs hold.
  const historical = new Set(['context'])

  it('finds the invocations it checks', () => {
    expect(invocations.length).toBeGreaterThan(100)
  })

  it('name a command, and a subcommand of a group, that the CLI has', () => {
    const unknown: string[] = []
    for (const { file, text } of invocations) {
      const [name, sub] = text.split(/\s+/).slice(1)
      if (name.startsWith('-') || name.startsWith('<') || name === 'help' || historical.has(name)) continue
      const command = COMMANDS[name]
      if (!command) unknown.push(`${file}: ${text}`)
      else if ('subcommands' in command && !(sub ?? '').split('|').every((each) => each.replace(/:$/, '') in command.subcommands)) unknown.push(`${file}: ${text}`)
    }
    expect(unknown).toEqual([])
  })

  it('pass only flags the command takes', () => {
    const wrong: string[] = []
    for (const { file, text } of invocations) {
      const [name, sub] = text.split(/\s+/).slice(1)
      const command = COMMANDS[name]
      if (!command) continue
      const entries = 'subcommands' in command
        ? (sub ?? '').split('|').map((each) => command.subcommands[each.replace(/:$/, '')]).filter(Boolean)
        : [command]
      for (const [, flag] of text.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)) {
        if (flag !== 'help' && !entries.some((entry) => flag in (entry.options ?? {}))) wrong.push(`${file}: --${flag} in ${text}`)
      }
    }
    expect(wrong).toEqual([])
  })
})

describe('architecture.md', () => {
  const architecture = read('docs/architecture.md')

  it("gives each stage the prerequisites runs.ts's PREREQUISITES does", () => {
    const lines = architecture.split('\n')
    const header = lines.findIndex((line) => line.trim() === '| Stage | Needs done or skipped first |')
    const rows = lines.slice(header + 2)
    const table = rows.slice(0, rows.findIndex((line) => !line.trim().startsWith('|')))
    const documented = Object.fromEntries(table.map((line) => {
      const [stage, needs] = line.split('|').slice(1, 3).map((cell) => cell.trim())
      // What a stage needs is listed before any `:` that explains it.
      const list = needs.split(':')[0]
      return [stage, list === 'nothing' ? [] : list.split(', ')]
    }))
    expect(Object.keys(documented)).toEqual([...STAGES])
    expect(documented).toEqual(Object.fromEntries(STAGES.map((stage) => [stage, [...PREREQUISITES[stage]]])))
  })

  it('names every table of the state database', () => {
    const tables = [...read('scripts/review/state.ts').matchAll(/CREATE TABLE (\w+)/g)].map((m) => m[1])
    expect(tables.length).toBeGreaterThan(10)
    const listed = architecture.split('\n').find((line) => line.startsWith('- **Tables:**'))!
    expect(tables.filter((table) => !listed.includes(`\`${table}\``))).toEqual([])
  })

  it('names every module of scripts/review/ and scripts/tui/', () => {
    const modules = ['scripts/review', 'scripts/tui'].flatMap((dir) =>
      readdirSync(join(root, dir)).filter((name) => /\.tsx?$/.test(name)))
    expect(modules.filter((name) => !architecture.includes(`\`${name}\``))).toEqual([])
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

  it("gives each host's default models", () => {
    for (const models of Object.values(DEFAULT_SETTINGS.models)) {
      for (const [role, model] of Object.entries(models)) expect(settings, role).toMatch(new RegExp(`\\| \`${role}\` \\|.*\\| \`${model.replace(/\./g, '\\.')}\` \\|`))
    }
  })

  it('lists the project.md sections the scripts read', () => {
    const table = section(configuration, '## Project notes')
    for (const name of [...PATH_RULE_SECTIONS, 'Review rules', 'Rules by change type', 'Running the app']) expect(table).toContain(`\n| ${name} |`)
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
