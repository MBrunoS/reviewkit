import { describe, expect, it } from 'vitest'
import { diagnose, render, type Probe } from '../../../scripts/review/doctor'

type Programs = Record<string, { ok: boolean; out: string }>

function probe(overrides: { programs?: Programs; files?: Record<string, string>; node?: string; settings?: ReturnType<Probe['settings']> } = {}): Probe {
  const programs: Programs = {
    'git --version': { ok: true, out: 'git version 2.47.0' },
    'git rev-parse --show-toplevel': { ok: true, out: '/repo' },
    'git remote get-url origin': { ok: true, out: 'git@github.com:acme/shop.git' },
    'gh --version': { ok: true, out: 'gh version 2.60.0 (2026-10-01)\nhttps://github.com/cli/cli' },
    'gh auth status': { ok: true, out: '' },
    'claude --version': { ok: true, out: '2.1.0' },
    'codex --version': { ok: false, out: '' },
    ...overrides.programs,
  }
  const files = overrides.files ?? { '/repo/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }) }
  return {
    nodeVersion: overrides.node ?? 'v24.1.0',
    cwd: '/repo',
    run: (file, args) => programs[[file, ...args].join(' ')] ?? { ok: false, out: '' },
    exists: (path) => path in files,
    read: (path) => files[path],
    settings: () => overrides.settings ?? { path: '/home/me/.config/reviewkit/settings.json', exists: true },
  }
}

const byName = (checks: ReturnType<typeof diagnose>) => Object.fromEntries(checks.map((c) => [c.name, c]))

describe('diagnose', () => {
  it('passes a ready machine and names what it found', () => {
    const checks = byName(diagnose(probe()))
    expect(Object.values(checks).filter((c) => c.status === 'fail' || c.status === 'warn')).toEqual([])
    expect(checks.git.detail).toBe('git 2.47.0, in /repo')
    expect(checks.origin.detail).toBe('github.com/acme/shop')
    expect(checks.gh.detail).toBe('gh 2.60.0, logged in')
    expect(checks.agents.detail).toBe('claude on PATH')
    expect(checks.tests.detail).toBe('vitest, from the test script')
    expect(checks.project.status).toBe('note')
  })

  it('fails an old Node, a missing gh login, and says what to do', () => {
    const checks = byName(diagnose(probe({ node: 'v22.12.0', programs: { 'gh auth status': { ok: false, out: '' } } })))
    expect(checks.node.status).toBe('fail')
    expect(checks.gh).toMatchObject({ status: 'fail', fix: 'run `gh auth login`' })
  })

  it('warns outside a repository and skips the repository checks', () => {
    const checks = byName(diagnose(probe({ programs: { 'git rev-parse --show-toplevel': { ok: false, out: '' } } })))
    expect(checks.git.status).toBe('warn')
    expect(checks.origin).toBeUndefined()
    expect(checks.tests).toBeUndefined()
  })

  it('fails a broken .reviewkit/config.json and points at check config', () => {
    const checks = byName(diagnose(probe({ files: { '/repo/.reviewkit/config.json': '{"paths":{"test":["("]}}', '/repo/package.json': '{}' } })))
    expect(checks.project.status).toBe('fail')
    expect(checks.project.detail).toMatch(/paths\.test\[0\] is not a valid regex/)
    expect(checks.project.fix).toMatch(/check config/)
    expect(checks.tests.status).toBe('note')
  })

  it('warns when the repository is not JavaScript or TypeScript', () => {
    expect(byName(diagnose(probe({ files: {} }))).tests.status).toBe('warn')
  })

  it('fails unreadable settings', () => {
    const settings = { path: '/s.json', exists: true, error: '/s.json is not valid JSON: Unexpected token' }
    expect(byName(diagnose(probe({ settings }))).settings.status).toBe('fail')
  })
})

describe('which bill each host uses (#161)', () => {
  const both = { 'claude --version': { ok: true, out: '2.1.0' }, 'codex --version': { ok: true, out: 'codex 0.50' } }
  const plan = '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"pro"}'

  it('says each installed host bills your plan when signed in', () => {
    const p = { ...probe({ programs: both }), env: {}, runAll: (file: string, args: string[]) => ({ ok: true, out: file === 'claude' ? plan : 'Logged in using ChatGPT' }) }
    const checks = byName(diagnose(p))
    expect(checks.claude).toEqual({ name: 'claude', status: 'ok', detail: 'your Claude plan (signed in, pro)' })
    expect(checks.codex).toEqual({ name: 'codex', status: 'ok', detail: 'your ChatGPT plan (signed in)' })
    expect(render(diagnose(p))).toMatch(/claude\s+your Claude plan \(signed in, pro\)/)
  })

  it('calls out an API key in the environment, billed per token', () => {
    const p = { ...probe({ programs: both }), env: { ANTHROPIC_API_KEY: 'k', CODEX_API_KEY: 'k' }, runAll: (file: string) => ({ ok: true, out: file === 'claude' ? plan : 'Logged in using ChatGPT' }) }
    const checks = byName(diagnose(p))
    expect(checks.claude).toMatchObject({ status: 'note', detail: 'API key (ANTHROPIC_API_KEY is set): billed per token', fix: 'unset ANTHROPIC_API_KEY to use your plan instead' })
    expect(checks.codex).toMatchObject({ status: 'note', detail: 'API key (CODEX_API_KEY is set): billed per token' })
    const text = render(diagnose(p))
    expect(text).toContain('API key (ANTHROPIC_API_KEY is set): billed per token')
    expect(text).toContain('→ unset ANTHROPIC_API_KEY to use your plan instead')
    expect(text).not.toContain('k)')
  })

  it('warns when a host is signed out with no key, and checks only installed hosts', () => {
    const p = { ...probe(), runAll: () => ({ ok: false, out: '{"loggedIn":false}' }) }
    const checks = byName(diagnose(p))
    expect(checks.claude).toMatchObject({ status: 'warn', fix: 'run `claude` and sign in, or set ANTHROPIC_API_KEY' })
    expect(checks.codex).toBeUndefined()
  })

  it('falls back to run and says it could not tell', () => {
    expect(byName(diagnose(probe())).claude).toMatchObject({ status: 'note', fix: 'run `claude auth status` yourself to see how it is signed in' })
  })
})

describe('render', () => {
  it('lists the runs a cleanup would settle, and says none when there are none (#153)', () => {
    const quiet = byName(diagnose({ ...probe(), unsettled: () => [] }))
    expect(quiet.runs).toMatchObject({ status: 'ok', detail: 'no run left unfinished' })
    const stuck = byName(diagnose({ ...probe({ files: {} }), unsettled: () => ['run 42-1: would finish: nothing needed the reviewer', 'run 85-1: would abandon as stale: its estimate waited 9 days for confirmation'] }))
    expect(stuck.runs).toMatchObject({
      status: 'warn',
      detail: '2 unfinished runs to settle: 42-1: would finish: nothing needed the reviewer; 85-1: would abandon as stale: its estimate waited 9 days for confirmation',
      fix: expect.stringContaining('reviewkit cleanup'),
    })
    const broken = byName(diagnose({ ...probe(), unsettled: () => { throw new Error('database is locked') } }))
    expect(broken.runs).toMatchObject({ status: 'warn', detail: "unfinished runs can't be checked: database is locked" })
    // Without the probe (a fake machine), nothing is checked.
    expect(byName(diagnose(probe())).runs).toBeUndefined()
  })

  it('lists each check with its fix, then a one-line verdict', () => {
    const text = render(diagnose(probe({ programs: { 'gh auth status': { ok: false, out: '' } } })))
    expect(text).toContain('✗ gh')
    expect(text).toContain('→ run `gh auth login`')
    expect(text.split('\n').at(-1)).toBe('1 problem to fix before a review')
    expect(render(diagnose(probe())).split('\n').at(-1)).toMatch(/^Ready\. Review a PR with reviewkit review <N> --headless/)
  })
})

describe('the reviewkit skill (#158)', () => {
  const withSkills = (skills: ReturnType<NonNullable<Probe['skills']>>) => byName(diagnose({ ...probe(), skills: () => skills }))

  it('is ok when it is this installation\'s for a host, a note when it is nowhere, and a warning when another version\'s', () => {
    expect(withSkills([
      { host: 'claude', path: '/home/me/.claude/skills/reviewkit', state: 'current' },
      { host: 'codex', path: '/home/me/.agents/skills/reviewkit', state: 'current' },
    ]).skill).toMatchObject({ status: 'ok', detail: "reviewkit skill for Claude Code and Codex, this version's" })
    expect(withSkills([
      { host: 'claude', path: '/plugin/skills/reviewkit', state: 'current', plugin: true },
      { host: 'codex', path: '/home/me/.agents/skills/reviewkit', state: 'missing' },
    ]).skill).toMatchObject({ status: 'ok', detail: "reviewkit skill for Claude Code (in the plugin), this version's; not installed for Codex" })
    const missing = withSkills([
      { host: 'claude', path: '/home/me/.claude/skills/reviewkit', state: 'missing' },
      { host: 'codex', path: '/home/me/.agents/skills/reviewkit', state: 'missing' },
    ]).skill
    expect(missing).toMatchObject({ status: 'note' })
    expect(missing.detail).toContain('reviewkit guide agent')
    const stale = withSkills([
      { host: 'claude', path: '/home/me/.claude/skills/reviewkit', state: 'current' },
      { host: 'codex', path: '/home/me/.agents/skills/reviewkit', state: 'stale' },
    ]).skill
    expect(stale).toMatchObject({ status: 'warn', detail: "the reviewkit skill for Codex isn't this installation's: /home/me/.agents/skills/reviewkit" })
    expect(stale.fix).toMatch(/install\.sh/)
  })

  it('is not checked without a probe for it', () => {
    expect(byName(diagnose(probe())).skill).toBeUndefined()
  })
})
