/**
 * Which bill a launched agent would use (#161 part c): the person's plan,
 * through their own signed-in CLI, or an API key, billed per token.
 *
 * Detection uses only what the host's CLI says about itself (`claude auth
 * status`, `codex login status`) and whether an API key variable is set in
 * the environment. It never reads credential files (`~/.claude`, the
 * keychain, `~/.codex/auth.json`), never reads a key's value, and never keeps
 * any of the status output beyond the fields below.
 *
 * The parsers and `authPath` are pure; `detectAuthPath` runs the command,
 * and `readAuthPath` runs it without blocking (the TUI's New review).
 */
import { execFile } from 'node:child_process'

export type AuthHost = 'claude' | 'codex'

/** The command each host answers "how are you signed in?" with. */
export const AUTH_COMMAND: Record<AuthHost, string[]> = {
  claude: ['auth', 'status'],
  codex: ['login', 'status'],
}

/**
 * API key variables, in the order the host prefers them. Only their presence
 * is checked. Claude in print mode (`claude -p`, which the launcher runs) uses
 * `ANTHROPIC_API_KEY` over the signed-in plan whenever it is set.
 */
export const API_KEY_VARS: Record<AuthHost, string[]> = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
}

export type AuthKind =
  /** Signed in to a consumer plan: a review counts against its limits. */
  | 'plan'
  /** An API key, from the environment or the CLI's own login: billed per token. */
  | 'api-key'
  /** A cloud provider (Bedrock, Vertex, Foundry): billed by that account. */
  | 'cloud'
  /** Neither signed in nor a key: a launch would fail. */
  | 'signed-out'
  /** The status command failed or said something we don't recognise. */
  | 'unknown'

export interface AuthPath {
  host: AuthHost
  kind: AuthKind
  /** The environment variable that decided it, for `api-key` from the environment. */
  envVar?: string
  /** The plan's name when the host says it (Claude's `subscriptionType`: pro, max, ...). */
  plan?: string
  /** Claude's `apiProvider` when it is not first party (bedrock, vertex, ...). */
  provider?: string
}

export interface ClaudeAuthStatus {
  loggedIn: boolean
  authMethod?: string
  apiProvider?: string
  subscriptionType?: string
}

/** `claude auth status` prints JSON. Keeps only the fields that decide the bill. */
export function parseClaudeAuthStatus(out: string): ClaudeAuthStatus | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(out)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object') return undefined
  const o = parsed as Record<string, unknown>
  if (typeof o.loggedIn !== 'boolean') return undefined
  const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
  return { loggedIn: o.loggedIn, authMethod: text(o.authMethod), apiProvider: text(o.apiProvider), subscriptionType: text(o.subscriptionType) }
}

export type CodexLogin = 'chatgpt' | 'api-key' | 'signed-out'

/**
 * `codex login status` prints one line, on stderr: `Logged in using ChatGPT`,
 * `Logged in using an API key - sk-…` (masked; never kept), or `Not logged in`.
 */
export function parseCodexLoginStatus(out: string): CodexLogin | undefined {
  const text = out.trim()
  if (/not logged in/i.test(text)) return 'signed-out'
  if (/logged in using chatgpt/i.test(text)) return 'chatgpt'
  if (/logged in using (an )?api key/i.test(text)) return 'api-key'
  return undefined
}

/** The first API key variable for this host that is set and not empty. Never its value. */
export function apiKeyVar(host: AuthHost, env: Record<string, string | undefined>): string | undefined {
  return API_KEY_VARS[host].find((name) => Boolean(env[name]?.trim()))
}

/**
 * Which bill a launch would use, from the status command's output (undefined
 * when it failed) and the environment. An API key in the environment wins.
 */
export function authPath(host: AuthHost, status: string | undefined, env: Record<string, string | undefined>): AuthPath {
  const envVar = apiKeyVar(host, env)
  if (host === 'claude') {
    const s = status === undefined ? undefined : parseClaudeAuthStatus(status)
    const plan = s?.subscriptionType
    if (s?.apiProvider && s.apiProvider !== 'firstParty') return { host, kind: 'cloud', provider: s.apiProvider }
    // `claude auth status` still says `claude.ai` with a key set, but `claude -p` uses the key.
    if (envVar) return { host, kind: 'api-key', envVar, ...(plan ? { plan } : {}) }
    if (!s) return { host, kind: 'unknown' }
    if (!s.loggedIn) return { host, kind: 'signed-out' }
    if (s.authMethod === 'claude.ai') return { host, kind: 'plan', ...(plan ? { plan } : {}) }
    // Only methods that are plainly a key; any other (a token, a gateway) may not bill per token.
    return s.authMethod && /api.?key|console/i.test(s.authMethod) ? { host, kind: 'api-key' } : { host, kind: 'unknown' }
  }
  if (envVar) return { host, kind: 'api-key', envVar }
  const login = status === undefined ? undefined : parseCodexLoginStatus(status)
  if (login === 'chatgpt') return { host, kind: 'plan' }
  if (login === 'api-key') return { host, kind: 'api-key' }
  if (login === 'signed-out') return { host, kind: 'signed-out' }
  return { host, kind: 'unknown' }
}

const PLAN_NAME: Record<AuthHost, string> = { claude: 'Claude', codex: 'ChatGPT' }

/** Plans whose linked Console organization gets monthly API credits. */
const CREDIT_PLANS = new Set(['max', 'ultra', 'team'])

/** One line saying which bill a review would use, for doctor and New review. */
export function describeAuthPath(path: AuthPath): string {
  switch (path.kind) {
    case 'plan':
      return `your ${PLAN_NAME[path.host]} plan (signed in${path.plan ? `, ${path.plan}` : ''})`
    case 'api-key': {
      const where = path.envVar ? `${path.envVar} is set` : `${path.host} is signed in with one`
      const credits = path.host === 'claude' && path.plan && CREDIT_PLANS.has(path.plan.toLowerCase())
        ? `; a key from your ${path.plan} plan's linked Console organization draws from its monthly API credits`
        : ''
      return `API key (${where}): billed per token${credits}`
    }
    case 'cloud':
      return `${path.provider} (cloud provider): billed to that account`
    case 'signed-out':
      return `not signed in, and no API key (${API_KEY_VARS[path.host].join(' or ')}) is set`
    case 'unknown':
      return `couldn't tell: \`${path.host} ${AUTH_COMMAND[path.host].join(' ')}\` gave no answer ReviewKit knows`
  }
}

/** Run the host's status command and decide. `run` returns stdout and stderr together. */
export function detectAuthPath(
  host: AuthHost,
  env: Record<string, string | undefined>,
  run: (file: string, args: string[]) => { ok: boolean; out: string },
): AuthPath {
  const result = run(host, AUTH_COMMAND[host])
  // `codex login status` exits non-zero when signed out, and still says so.
  return authPath(host, result.out || (result.ok ? '' : undefined), env)
}

/**
 * `detectAuthPath` without blocking: the TUI's keys keep answering while the
 * host's status command runs. Never rejects; a command that fails or hangs
 * reads as `unknown`.
 */
export function readAuthPath(host: AuthHost, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<AuthPath> {
  return new Promise((resolve) => {
    execFile(host, AUTH_COMMAND[host], { encoding: 'utf8', timeout: 15_000, env, signal }, (error, stdout, stderr) => {
      // Not started, timed out or stopped: no answer. A non-zero exit still answers (`codex login status` signed out).
      const noAnswer = error && (typeof (error as { code?: unknown }).code === 'string' || (error as { killed?: boolean }).killed)
      const out = `${stdout ?? ''}${stderr ?? ''}`.trim()
      resolve(authPath(host, noAnswer ? undefined : out || (error ? undefined : ''), env))
    })
  })
}
