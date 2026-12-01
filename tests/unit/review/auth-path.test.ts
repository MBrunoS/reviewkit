import { describe, expect, it } from 'vitest'
import { apiKeyVar, authPath, describeAuthPath, detectAuthPath, parseClaudeAuthStatus, parseCodexLoginStatus } from '../../../scripts/review/auth-path'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readBill } from '../../../scripts/tui/start-preview'

const claudePlan = JSON.stringify({
  loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'me@example.com', orgId: 'org', subscriptionType: 'pro',
})

describe('parseClaudeAuthStatus', () => {
  it('keeps only the fields that decide the bill', () => {
    expect(parseClaudeAuthStatus(claudePlan)).toEqual({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'pro' })
  })

  it('reads a signed-out answer', () => {
    expect(parseClaudeAuthStatus('{"loggedIn": false}')).toEqual({ loggedIn: false })
  })

  it('refuses anything that is not the JSON it prints', () => {
    expect(parseClaudeAuthStatus('Logged in')).toBeUndefined()
    expect(parseClaudeAuthStatus('[]')).toBeUndefined()
    expect(parseClaudeAuthStatus('{"authMethod":"claude.ai"}')).toBeUndefined()
  })
})

describe('parseCodexLoginStatus', () => {
  it('reads the three answers, never keeping the masked key', () => {
    expect(parseCodexLoginStatus('Logged in using ChatGPT\n')).toBe('chatgpt')
    expect(parseCodexLoginStatus('Logged in using an API key - sk-proj-***abcd')).toBe('api-key')
    expect(parseCodexLoginStatus('Not logged in')).toBe('signed-out')
    expect(parseCodexLoginStatus('error: unknown command')).toBeUndefined()
  })
})

describe('apiKeyVar', () => {
  it('names the first set variable, ignoring empty ones', () => {
    expect(apiKeyVar('claude', { ANTHROPIC_API_KEY: 'x' })).toBe('ANTHROPIC_API_KEY')
    expect(apiKeyVar('claude', { ANTHROPIC_API_KEY: '  ' })).toBeUndefined()
    expect(apiKeyVar('codex', { OPENAI_API_KEY: 'x', CODEX_API_KEY: 'y' })).toBe('CODEX_API_KEY')
    expect(apiKeyVar('codex', { OPENAI_API_KEY: 'x' })).toBe('OPENAI_API_KEY')
    expect(apiKeyVar('codex', { ANTHROPIC_API_KEY: 'x' })).toBeUndefined()
  })
})

describe('authPath', () => {
  it('Claude signed in to a plan bills the plan', () => {
    const path = authPath('claude', claudePlan, {})
    expect(path).toEqual({ host: 'claude', kind: 'plan', plan: 'pro' })
    expect(describeAuthPath(path)).toBe('your Claude plan (signed in, pro)')
  })

  it('an ANTHROPIC_API_KEY in the environment wins over the login', () => {
    const path = authPath('claude', claudePlan, { ANTHROPIC_API_KEY: 'sk-ant' })
    expect(path).toMatchObject({ kind: 'api-key', envVar: 'ANTHROPIC_API_KEY' })
    expect(describeAuthPath(path)).toBe('API key (ANTHROPIC_API_KEY is set): billed per token')
  })

  it('on Max or Ultra, says a key from the linked Console organization draws from the monthly API credits', () => {
    const max = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' })
    expect(describeAuthPath(authPath('claude', max, { ANTHROPIC_API_KEY: 'k' }))).toMatch(/billed per token; a key from your max plan's linked Console organization draws from its monthly API credits$/)
    expect(describeAuthPath(authPath('claude', max, {}))).toBe('your Claude plan (signed in, max)')
  })

  it('a key even when the status command failed or is signed out', () => {
    expect(authPath('claude', undefined, { ANTHROPIC_API_KEY: 'k' }).kind).toBe('api-key')
    expect(authPath('claude', '{"loggedIn":false}', { ANTHROPIC_API_KEY: 'k' }).kind).toBe('api-key')
  })

  it('Claude signed in with a Console key, a cloud provider, signed out, or unknown', () => {
    expect(authPath('claude', '{"loggedIn":true,"authMethod":"console","apiProvider":"firstParty"}', {})).toEqual({ host: 'claude', kind: 'api-key' })
    expect(describeAuthPath({ host: 'claude', kind: 'api-key' })).toBe('API key (claude is signed in with one): billed per token')
    const bedrock = authPath('claude', '{"loggedIn":true,"apiProvider":"bedrock"}', { ANTHROPIC_API_KEY: 'k' })
    expect(bedrock).toEqual({ host: 'claude', kind: 'cloud', provider: 'bedrock' })
    expect(describeAuthPath(bedrock)).toBe('bedrock (cloud provider): billed to that account')
    expect(authPath('claude', '{"loggedIn":false}', {}).kind).toBe('signed-out')
    expect(describeAuthPath(authPath('claude', '{"loggedIn":false}', {}))).toBe('not signed in, and no API key (ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN) is set')
    expect(authPath('claude', undefined, {}).kind).toBe('unknown')
    // A gateway's bearer token bills per token too, as the launcher's CI check counts it (#174).
    expect(authPath('claude', '{"loggedIn":true,"authMethod":"claude.ai"}', { ANTHROPIC_AUTH_TOKEN: 't' })).toMatchObject({ kind: 'api-key', envVar: 'ANTHROPIC_AUTH_TOKEN' })
    expect(authPath('claude', '{"loggedIn":true,"authMethod":"oauth_token","apiProvider":"firstParty"}', {}).kind).toBe('unknown')
    expect(authPath('claude', 'not json', {}).kind).toBe('unknown')
  })

  it('Codex: ChatGPT plan, an API key login, or a key in the environment', () => {
    expect(describeAuthPath(authPath('codex', 'Logged in using ChatGPT', {}))).toBe('your ChatGPT plan (signed in)')
    expect(authPath('codex', 'Logged in using an API key - sk-***', {})).toEqual({ host: 'codex', kind: 'api-key' })
    const env = authPath('codex', 'Logged in using ChatGPT', { OPENAI_API_KEY: 'k' })
    expect(describeAuthPath(env)).toBe('API key (OPENAI_API_KEY is set): billed per token')
    expect(describeAuthPath(authPath('codex', 'Not logged in', {}))).toBe('not signed in, and no API key (CODEX_API_KEY or OPENAI_API_KEY) is set')
    expect(authPath('codex', undefined, {}).kind).toBe('unknown')
  })
})

describe('detectAuthPath', () => {
  it('runs only the host status command, and reads a failing command that still answers', () => {
    const calls: string[] = []
    const run = (file: string, args: string[]) => {
      calls.push([file, ...args].join(' '))
      return { ok: false, out: 'Not logged in' }
    }
    expect(detectAuthPath('codex', {}, run).kind).toBe('signed-out')
    expect(calls).toEqual(['codex login status'])
    expect(detectAuthPath('claude', {}, () => ({ ok: false, out: '' })).kind).toBe('unknown')
  })
})

describe('readBill (#161)', () => {
  const tools = (scripts: Record<string, string>) => {
    const bin = mkdtempSync(join(tmpdir(), 'reviewkit-bill-'))
    for (const [name, body] of Object.entries(scripts)) writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    return bin
  }

  it('asks the host review --headless would pick, Claude Code first, without blocking', async () => {
    const bin = tools({ claude: `echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'`, codex: 'exit 9' })
    expect(await readBill({ PATH: bin })).toEqual({ host: 'claude', kind: 'plan', text: 'your Claude plan (signed in, max)' })
    expect(await readBill({ PATH: bin, ANTHROPIC_API_KEY: 'k' })).toMatchObject({ host: 'claude', kind: 'api-key' })
  })

  it('reads Codex signed out from its non-zero exit, and nothing when no host is on PATH', async () => {
    const bin = tools({ codex: 'echo "Not logged in" >&2; exit 1' })
    expect(await readBill({ PATH: bin })).toMatchObject({ host: 'codex', kind: 'signed-out' })
    expect(await readBill({ PATH: tools({}) })).toBeUndefined()
  })
})
