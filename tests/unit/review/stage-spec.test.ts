import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { STAGES } from '../../../scripts/review/runs'
import { mergeSettings } from '../../../scripts/review/settings'
import { stageSpec } from '../../../scripts/review/stage-spec'
import type { Run } from '../../../scripts/review/state'

const root = resolve(__dirname, '../../..')
const run: Run = { key: 1, repo: 1, id: '42-1', pr: 42, seq: 1, root: '/repo with spaces', workspace: '.review/pr-42/runs/1', base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, mode: 'interactive', previous: null, state: 'active', createdAt: '', finishedAt: null }

it('all stage contracts resolve to shipped skills and share the same pinned workspace and CLI', () => {
  for (const host of ['claude', 'codex'] as const) {
    for (const stage of STAGES) {
      const spec = stageSpec(run, stage, host, mergeSettings({}), root, 100_000)
      expect(existsSync(spec.skillPath)).toBe(true)
      expect(spec.cli).toBe(join(root, 'bin/reviewkit'))
      expect(spec.workspace).toBe('/repo with spaces/.review/pr-42/runs/1')
      expect(spec.head).toBe(run.head)
      expect(readFileSync(spec.skillPath, 'utf8')).toMatch(/^name: review/m)
    }
  }
})

it('routes quick and small deep work inline, respects opt-out, and resolves host models for eligible workers', () => {
  for (const stage of ['explain', 'nearby'] as const) {
    for (const host of ['claude', 'codex'] as const) {
      const spec = (over: Partial<Run>, bytes = 100_000, settings = mergeSettings({})) => stageSpec({ ...run, ...over }, stage, host, settings, root, bytes)
      expect(spec({ level: 'quick' }).execution.mode).toBe('inline')
      expect(spec({ level: 'deep' }, 64 * 1024).execution.mode).toBe('inline')
      expect(spec({ level: 'deep' }, 64 * 1024 + 1).execution.mode).toBe('subagent')
      expect(spec({}, 100_000, mergeSettings({ subagents: false })).execution).toEqual({ mode: 'inline', model: 'inherit' })
      const custom = mergeSettings({ models: { [host]: { explain: 'my-explainer', explainDeep: 'my-deep', nearby: 'my-scout' } } })
      expect(spec({}, 100_000, custom).execution.model).toBe(stage === 'explain' ? 'my-explainer' : 'my-scout')
      expect(spec({ level: 'deep' }, 100_000, custom).execution.model).toBe(stage === 'explain' ? 'my-deep' : 'my-scout')
    }
  }
})


it('keeps a trivial candidate inline and gives only its planner the conditional skip instruction', () => {
  const explain = stageSpec(run, 'explain', 'claude', mergeSettings({}), root, 100_000, true)
  expect(explain.execution.mode).toBe('inline')
  expect(explain.instructions.join(' ')).not.toContain('stage skip')
  const plan = stageSpec(run, 'plan', 'codex', mergeSettings({}), root, 100_000, true)
  expect(plan.instructions.join(' ')).toContain('stage skip 42-1 explain audit execute nearby handoff --reason trivial')
})

it('resolves an incremental baseline to its recorded worktree, without preloading previous findings', () => {
  const previous = { ...run, root: '/other worktree', workspace: '.review/pr-42/runs/1' }
  const current = { ...run, id: '42-2', seq: 2, workspace: '.review/pr-42/runs/2', incremental: true, previous: previous.id }
  const spec = stageSpec(current, 'plan', 'codex', mergeSettings({}), root, 1000, false, previous)
  expect(spec.previousWorkspace).toBe('/other worktree/.review/pr-42/runs/1')
  expect(spec.inputs.some((p) => p.endsWith('review.json'))).toBe(false)
})
