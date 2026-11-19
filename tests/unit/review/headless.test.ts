import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { agentLaunch } from '../../../scripts/review/headless'
import type { Run } from '../../../scripts/review/state'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-headless-'))
  mkdirSync(join(dir, '.review', 'pr-42', 'runs', '1'), { recursive: true })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const run = (): Run => ({
  key: 1, repo: 1, id: '42-1', pr: 42, seq: 1, root: dir, workspace: '.review/pr-42/runs/1', base: 'b', mergeBase: 'b', head: 'h',
  level: 'standard', incremental: false, mode: 'headless', previous: null, state: 'active', coordinatorSession: 's',
} as Run)

it('launches headless Claude with user settings but without the advisor tool (#86)', () => {
  const { args, env } = agentLaunch(run(), 'claude', join(dir, 'state.db'))
  expect(args).toEqual(expect.arrayContaining(['--print', '--setting-sources', 'user', '--strict-mcp-config']))
  expect(args[args.indexOf('--tools') + 1]).toBe('Bash,Read,Glob,Grep,Write,Edit,Agent')
  // Documented: "Set to 1 to disable the advisor tool ... any configured advisorModel is ignored."
  expect(env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe('1')
  expect(env.REVIEWKIT_HEADLESS_RUN).toBe('42-1')
})

it('leaves the Codex launch alone', () => {
  const { args, env } = agentLaunch(run(), 'codex', join(dir, 'state.db'))
  expect(args.slice(0, 3)).toEqual(['-a', 'never', 'exec'])
  expect(env).not.toHaveProperty('CLAUDE_CODE_DISABLE_ADVISOR_TOOL')
})

it('runs headless Claude at medium effort for Standard and keeps the user\'s effort otherwise (#86)', () => {
  const effort = (level: string) => {
    const { args } = agentLaunch({ ...run(), level }, 'claude', join(dir, 'state.db'))
    return args.includes('--effort') ? args[args.indexOf('--effort') + 1] : undefined
  }
  expect(effort('standard')).toBe('medium')
  for (const level of ['lite', 'deep', 'ultra']) expect(effort(level), level).toBeUndefined()
  // The prompt stays last, after `--`.
  const { args } = agentLaunch(run(), 'claude', join(dir, 'state.db'))
  expect(args.at(-2)).toBe('--')
  expect(agentLaunch(run(), 'codex', join(dir, 'state.db')).args).not.toContain('--effort')
})
