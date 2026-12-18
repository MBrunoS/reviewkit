/**
 * What the TUI knows about setting the repository up (`reviewkit init`): whether
 * `.reviewkit/` exists, whether you said "don't ask again" for this repository,
 * and the prompt that starts the setup agent.
 *
 * "Set up" is the test `reviewkit doctor` uses: `.reviewkit/config.json` or
 * `.reviewkit/project.md` exists (either one counts). Two file checks, so the
 * inbox can ask each time it draws.
 *
 * "Don't ask again" lives in the config folder (`init-offer.json` beside
 * settings.json), keyed by the repository (repoKey), for the reason the PR-code
 * consent does (pr-code-consent.ts): it is a person's answer, and an agent
 * session can't write that folder. It only hides the offer on the inbox; the
 * ⚙ menu can still set up. If the file can't be written the choice lasts until
 * the TUI quits.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_PATH, PROJECT_NOTES_PATH } from '../../review/config'
import { initPrompt } from '../../review/init'
import { repoKey } from '../../review/repo'
import { configDir, setupSettings } from '../../review/settings'

/** `offer`: not set up, show the block; `hidden`: not set up, you said don't ask again; `ready`: set up. */
export type InitState = 'offer' | 'hidden' | 'ready'

export interface InitSource {
  state(): InitState
  /** The `.reviewkit/` files that exist, as paths from the repository root. */
  files(): string[]
  /** Don't offer again for this repository. False when it could only be kept until the TUI quits. */
  hide(): boolean
  /** What the agent starts with, as `reviewkit init` gives it. */
  prompt(update: boolean): string
  /** What the CLI does before it starts the agent: reviews need your settings file too. */
  prepare(): void
}

export const initOfferPath = (env: NodeJS.ProcessEnv = process.env): string => join(configDir(env), 'init-offer.json')

/** What the file says, `damaged` when it exists but is not a JSON object. Throws when it exists and can't be read: then nothing may overwrite it. */
function read(env: NodeJS.ProcessEnv): { hidden: Record<string, string>; damaged: boolean } {
  let text: string
  try { text = readFileSync(initOfferPath(env), 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { hidden: {}, damaged: false }
    throw error
  }
  try {
    const parsed = JSON.parse(text) as { hidden?: unknown } | null
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { hidden: parsed.hidden && typeof parsed.hidden === 'object' && !Array.isArray(parsed.hidden) ? parsed.hidden as Record<string, string> : {}, damaged: false }
    }
  } catch { /* damaged */ }
  return { hidden: {}, damaged: true }
}

/** The state read for an answer: a file that can't be read is "never said". */
const hiddenIn = (env: NodeJS.ProcessEnv): Record<string, string> => {
  try { return read(env).hidden } catch { return {} }
}

export function openInit(root: string, env: NodeJS.ProcessEnv = process.env): InitSource {
  let key: string | undefined
  // When git can't name the repository the key is the same for every such folder: the folder itself then.
  const repo = () => (key ??= ((name) => (name && name !== 'gitdir:' ? name : (() => { try { return realpathSync(root) } catch { return root } })()))(repoKey(root)))
  let sessionHidden = false
  const files = () => [CONFIG_PATH, PROJECT_NOTES_PATH].filter((path) => existsSync(join(root, path)))
  return {
    files,
    state: () => (files().length ? 'ready' : sessionHidden || Object.hasOwn(hiddenIn(env), repo()) ? 'hidden' : 'offer'),
    hide() {
      sessionHidden = true
      const path = initOfferPath(env)
      const temporary = `${path}.${process.pid}.tmp`
      try {
        const { hidden, damaged } = read(env)
        mkdirSync(configDir(env), { recursive: true })
        // A file that is not JSON is kept aside, not overwritten.
        if (damaged) renameSync(path, `${path}.damaged`)
        writeFileSync(temporary, JSON.stringify({ hidden: { ...hidden, [repo()]: new Date().toISOString() } }, null, 2) + '\n', { mode: 0o600 })
        renameSync(temporary, path)
        return true
      } catch {
        try { rmSync(temporary, { force: true }) } catch { /* nothing was written */ }
        return false
      }
    },
    prompt: (update) => initPrompt({ update, repo: root }),
    prepare() { setupSettings(env) },
  }
}
