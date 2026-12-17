// The TUI is its own bundle (#124): the CLI (dist/reviewkit-core.mjs, behind the dist/reviewkit.mjs
// launcher) holds no Ink, React or Yoga, and imports dist/reviewkit-tui.mjs only when the TUI opens,
// so plain commands get no slower.
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { helpText } from '../../../scripts/review/cli'

const dist = join(__dirname, '..', '..', '..', 'dist')
const cli = readFileSync(join(dist, 'reviewkit-core.mjs'), 'utf8')
const tui = readFileSync(join(dist, 'reviewkit-tui.mjs'), 'utf8')
/** esbuild marks each bundled module with a `// node_modules/.pnpm/<package>@<version>/…` comment. */
const bundled = (code: string, name: string) => new RegExp(`^// node_modules/\\.pnpm/${name.replace('/', '\\+')}@`, 'm').test(code)
const TUI_PACKAGES = ['ink', 'react', 'react-reconciler', 'yoga-layout', 'scheduler', 'chalk']
/** Tokens from the libraries' code itself, comments aside, so the check can't pass just because esbuild stopped writing module comments. */
const TUI_TOKENS = [/react\.transitional\.element/, /ReactSharedInternals/, /ink-root/, /alternateScreen/, /yoga/i, /react-reconciler/]
const withoutComments = (code: string) => code.split('\n').filter((line) => !line.trimStart().startsWith('//')).join('\n')

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-bundle-'))
  execFileSync('git', ['init', '--quiet', dir])
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const env = () => ({ ...process.env, REVIEWKIT_STATE_DB: join(dir, 'state.db'), REVIEWKIT_CONFIG_DIR: join(dir, 'config'), TMPDIR: dir })
const reviewkit = (bundle: string, ...args: string[]) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, ...args], { encoding: 'utf8', cwd: dir, env: env() })

describe('the two bundles', () => {
  it('keeps Ink, React and Yoga out of the CLI bundle, and in the TUI bundle', () => {
    for (const name of TUI_PACKAGES) {
      expect(bundled(cli, name), name).toBe(false)
      expect(bundled(tui, name), name).toBe(true)
    }
    for (const token of TUI_TOKENS) {
      expect(withoutComments(cli), String(token)).not.toMatch(token)
      expect(withoutComments(tui), String(token)).toMatch(token)
    }
    // The only way in: a dynamic import, never a static one esbuild would hoist.
    expect(cli.match(/["']\.\/reviewkit-tui\.mjs["']/g)).toHaveLength(1)
    expect(cli).toMatch(/\bimport\(["']\.\/reviewkit-tui\.mjs["']\)/)
    expect(cli).not.toMatch(/from ["']\.\/reviewkit-tui\.mjs["']/)
  })

  it('builds the TUI for production, with the devtools stub and a require for CommonJS dependencies', () => {
    expect(tui).not.toMatch(/react\.development|react-reconciler\.development/)
    expect(bundled(tui, 'react-devtools-core')).toBe(false)
    expect(tui.split('\n')[1]).toMatch(/^import \{ createRequire as __reviewkitRequire \} from 'node:module'; const require = /)
  })

  it('runs every plain command without the TUI bundle, and plain reviewkit without a terminal prints the help', () => {
    const alone = join(dir, 'alone')
    mkdirSync(alone)
    for (const file of ['reviewkit.mjs', 'reviewkit-core.mjs']) copyFileSync(join(dist, file), join(alone, file))
    const help = reviewkit(join(alone, 'reviewkit.mjs'))
    expect(help).toMatchObject({ status: 0, stdout: helpText() + '\n' })
    expect(reviewkit(join(alone, 'reviewkit.mjs'), 'status')).toMatchObject({ status: 0, stderr: '' })
    expect(reviewkit(join(alone, 'reviewkit.mjs'), 'status').stdout).toBe(reviewkit(join(dist, 'reviewkit.mjs'), 'status').stdout)
    // ui needs a terminal, and says what to use instead.
    const ui = reviewkit(join(dist, 'reviewkit.mjs'), 'ui')
    expect(ui.status).toBe(2)
    expect(ui.stderr).toMatch(/reviewkit ui needs an interactive terminal; `reviewkit status` lists the finished reviews/)
  })

  it('starts status and --help within a generous budget over bare Node', () => {
    // Medians, so one slow run on a busy CI machine doesn't fail it. The budget catches a
    // command that starts loading the TUI (hundreds of ms); the test above catches the rest.
    const median = (args: string[]) => {
      const times = Array.from({ length: 7 }, () => {
        const start = performance.now()
        const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { cwd: dir, env: env(), stdio: 'ignore' })
        expect(result.status).toBe(0)
        return performance.now() - start
      }).sort((a, b) => a - b)
      return times[3]
    }
    const node = median(['-e', ''])
    for (const args of [['--help'], ['status']]) {
      const took = median([join(dist, 'reviewkit.mjs'), ...args])
      expect(took - node, `reviewkit ${args.join(' ')}: ${Math.round(took)} ms, bare node ${Math.round(node)} ms`).toBeLessThan(500)
    }
  }, 60_000)
})
