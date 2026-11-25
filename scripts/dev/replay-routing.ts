/**
 * Replay routing (#120): the level each target routes to before and after
 * change regions, as a Markdown table. Not part of the CLI bundle.
 *
 *   pnpm exec tsx scripts/dev/replay-routing.ts --repo DIR --first-parent 40
 *       the last 40 first-parent commits of HEAD, each against its first parent
 *   pnpm exec tsx scripts/dev/replay-routing.ts --repo DIR --commits 150
 *       the last 150 non-merge commits of HEAD, each against its parent
 *   pnpm exec tsx scripts/dev/replay-routing.ts --repo DIR --runs export.json
 *       the runs in a `reviewkit status --json --all-repos` export that recorded
 *       routing and belong to DIR's repository: the run's base to its head, with
 *       the recorded automatic level and reason as "before"
 *   pnpm exec tsx scripts/dev/replay-routing.ts --repo DIR BASE..HEAD ...
 *
 * It follows `run start`'s routing: the same path classes, exclusions from the
 * repository's config, rename collapsing, workspace units, shared paths and
 * risk paths from `.reviewkit/project.md` at the head. Without --runs,
 * "before" is the raw-hunk router with `schema` as a risk word, rebuilt here.
 * Exclusions passed with --exclude at run time aren't known, so a run that
 * used them can replay differently.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { loadConfig, PROJECT_NOTES_PATH } from '../review/config'
import { chooseDepth, renameReason, riskPathRules, type ReviewLevel } from '../review/depth'
import { mechanicalChanges } from '../review/mechanical'
import { classifyPath, excludePatterns, isExcluded } from '../review/paths'
import { repoKey } from '../review/repo'
import { changeSignals } from '../review/routing-signals'
import { sharedPathRules, sharedPaths } from '../review/shared-paths'
import { discoverWorkspaces, workspaceFiles, workspaceUnit } from '../review/workspaces'

interface Target { label: string; base: string; head: string; before?: { level: string; reason: string } }
interface Route { level: string; reason: string }

const OLD_RISK = /(?:^|[/._-])(?:auth|authentication|authorization|permissions?|tenancy|migrations?|schema|payments?)(?:[/._-]|$)/i

export function replay(root: string, target: Target): { before: Route; after: Route } {
  const git = (args: string[], trim = true) => {
    const out = execFileSync('git', ['--literal-pathspecs', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
    return trim ? out.trim() : out
  }
  const { base, head } = target
  const cfg = loadConfig(root)
  const excluded = excludePatterns(cfg)
  const numstat = git(['diff', '--no-renames', '--numstat', '-z', base, head], false).split('\0').filter(Boolean)
    .map((line) => /^(\S+)\t(\S+)\t([\s\S]+)$/.exec(line)![3])
    .map((path) => ({ path, kind: classifyPath(path, cfg), excluded: isExcluded(path, excluded, cfg) }))
  const routedPaths = numstat.filter((f) => f.kind !== 'generated' && !f.excluded).map((f) => f.path)
  const routingDiff = routedPaths.length ? git(['diff', '--find-renames', '--ignore-all-space', '--unified=0', base, head, '--', ...routedPaths], false) : ''
  const newName = (name: string) => {
    try {
      git(['grep', '-q', '-w', '-F', '-e', name, base, '--'])
      return false
    } catch (error) {
      return (error as { status?: number }).status === 1
    }
  }
  const mechanical = mechanicalChanges(routingDiff, routedPaths, newName)
  let notes = ''
  try { notes = git(['show', `${head}:${PROJECT_NOTES_PATH}`], false) } catch { /* no notes at the head */ }
  const patterns = riskPathRules(notes).patterns

  const kept = new Set(mechanical.riskPaths)
  const candidates = numstat.filter(({ path, kind, excluded }) => !excluded && (kind === 'source' || kind === 'config') && kept.has(path))
  const headInventory = candidates.length ? workspaceFiles(root, head) : []
  const headPaths = new Set(headInventory)
  const workspaces = discoverWorkspaces(root, headInventory, cfg.paths.units, head)
  const baseWorkspaces = candidates.some(({ path }) => !headPaths.has(path))
    ? discoverWorkspaces(root, workspaceFiles(root, base), cfg.paths.units, base)
    : workspaces
  const units = [...new Set(candidates.map(({ path }) => workspaceUnit(path, headPaths.has(path) ? workspaces : baseWorkspaces)))].sort()
  const rules = sharedPathRules(notes)
  const shared = [
    ...sharedPaths(candidates.filter(({ path }) => headPaths.has(path)).map(({ path }) => path), workspaces, rules),
    ...(baseWorkspaces === workspaces ? [] : sharedPaths(candidates.filter(({ path }) => !headPaths.has(path)).map(({ path }) => path), baseWorkspaces, rules)),
  ]

  const after = chooseDepth(changeSignals(mechanical), mechanical.riskPaths, patterns, undefined, mechanical.groups, units, shared)
  if (target.before) return { before: target.before, after }
  // The router before #120: raw hunks, and `schema` anywhere as a risk word.
  const { places } = mechanical
  const risk = mechanical.riskPaths.find((path) => OLD_RISK.test(path) || patterns.some((pattern) => pattern.test(path)))
  const level: ReviewLevel = risk || places >= 16 ? 'deep' : places <= 3 && units.length <= 1 && !shared.length ? 'lite' : 'standard'
  const collapsed = mechanical.groups.filter((group) => !group.boundary).length
  const locations = collapsed
    ? `${renameReason(mechanical.groups)}; ${places - collapsed || 'no'} other location${places - collapsed === 1 ? '' : 's'}`
    : `${places} separate diff locations`
  const unitReason = units.length > 1 ? ` across ${units.length} workspace units` : ''
  const sharedReason = shared.length ? `; shared path ${JSON.stringify(shared[0].path)}` : ''
  return { before: { level, reason: risk ? `risk path ${risk}` : locations + unitReason + sharedReason }, after }
}

function targets(root: string, values: { 'first-parent'?: string; commits?: string; runs?: string }, ranges: string[]): Target[] {
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  if (values['first-parent'] || values.commits) {
    const walk = values.commits ? ['--no-merges', `-n${Number(values.commits)}`] : ['--first-parent', `-n${Number(values['first-parent'])}`]
    return git(['log', ...walk, '--format=%H%x09%s', 'HEAD']).split('\n').filter(Boolean)
      .map((line) => {
        const [head, subject] = line.split('\t')
        return { label: `\`${head.slice(0, 8)}\` ${subject}`, base: `${head}^1`, head }
      })
  }
  if (values.runs) {
    const key = repoKey(root)
    const doc = JSON.parse(readFileSync(values.runs, 'utf8')) as { runs: { repository: string; id: string; base: string; head: string; routing: { automatic: string; reason: string } | null }[] }
    // `base` is what the run diffed from: the merge base, or the previous head for an incremental run.
    return doc.runs.filter((run) => run.routing && run.repository === key)
      .map((run) => ({ label: `run ${run.id}`, base: run.base, head: run.head, before: { level: run.routing!.automatic, reason: run.routing!.reason } }))
  }
  return ranges.map((range) => {
    const [base, head] = range.split('..')
    return { label: range, base, head }
  })
}

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\n/g, ' ')

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { repo: { type: 'string' }, 'first-parent': { type: 'string' }, commits: { type: 'string' }, runs: { type: 'string' } } })
  const root = values.repo ?? process.cwd()
  const rows = ['| Target | Before | After |', '| --- | --- | --- |']
  const changed = new Map<string, number>()
  for (const target of targets(root, values, positionals)) {
    try {
      const { before, after } = replay(root, target)
      if (before.level !== after.level) changed.set(`${before.level} → ${after.level}`, (changed.get(`${before.level} → ${after.level}`) ?? 0) + 1)
      rows.push(`| ${cell(target.label)} | **${before.level}**: ${cell(before.reason)} | **${after.level}**: ${cell(after.reason)} |`)
    } catch (error) {
      rows.push(`| ${cell(target.label)} | | not replayed: ${cell(String((error as Error).message).split('\n')[0])} |`)
    }
  }
  console.log(rows.join('\n'))
  console.log(`\nLevel changes: ${[...changed].map(([k, n]) => `${k}: ${n}`).join(', ') || 'none'}`)
}

if (process.argv[1]?.endsWith('replay-routing.ts')) main()
