/**
 * The shell of every self-contained page: the analytics page (analytics.ts)
 * and a review's page (review-page.ts).
 *
 *   selfContainedPage(page)  one HTML file: the data as JSON, inline CSS and script
 *   reviewPagePath(...)      where a run's review page goes by default
 *   writePage(out, html)     write it outside the checkout, and with --open show it
 *   openFile(path, ...)      the platform opener, or why it could not run
 *
 * Nothing loads from the network: no CDN, no fonts, no images. A
 * Content-Security-Policy meta tag also blocks every request.
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { usageError } from './args'
import { dataDir } from './repo'

/**
 * JSON for a `<script type="application/json">` element. `<`, `>` and `&` are
 * escaped as \u003c and friends, so `</script>` or `<!--` in a quote cannot end
 * the element, and U+2028 and U+2029 cannot end a line.
 */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}

const STYLE = `
:root { color-scheme: light dark;
  --surface: #fcfcfb; --raised: #f4f3f0; --text: #0b0b0b; --muted: #52514e; --rule: #d9d8d3; --link: #1c5cab;
  --s0: #2a78d6; --s1: #eb6834; --s2: #1baf7a; --s3: #eda100; --s4: #e87ba4; --s5: #008300; --s6: #6250d6; --s7: #e34948; }
@media (prefers-color-scheme: dark) { :root {
  --surface: #1a1a19; --raised: #242423; --text: #f0efec; --muted: #c3c2b7; --rule: #3c3c39; --link: #86b6ef;
  --s0: #3987e5; --s1: #d95926; --s2: #199e70; --s3: #c98500; --s4: #d55181; --s5: #0ca30c; --s6: #9085e9; --s7: #e66767; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--surface); color: var(--text); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
header, main { max-width: 1040px; margin: 0 auto; padding: 0 20px; }
header { padding-top: 24px; }
h1 { font-size: 1.6rem; margin: 0 0 4px; }
h2 { font-size: 1.25rem; margin: 40px 0 8px; padding-top: 16px; border-top: 1px solid var(--rule); }
h3 { font-size: 1.05rem; margin: 24px 0 8px; }
a { color: var(--link); }
code { font: 0.9em ui-monospace, SFMono-Regular, Menlo, monospace; }
.counts, .gaps { color: var(--muted); max-width: 75ch; }
.gaps ul { margin: 4px 0 0; padding-left: 20px; }
.empty { font-style: italic; color: var(--muted); }
dl.about { display: grid; grid-template-columns: max-content 1fr; gap: 2px 16px; }
dl.about dt { color: var(--muted); }
dl.about dd { margin: 0; }
figure { margin: 8px 0 12px; }
svg { display: block; max-width: 100%; height: auto; font: 12px system-ui, sans-serif; }
svg .label, svg .value { fill: var(--text); }
svg .missing { fill: var(--muted); font-style: italic; }
svg .axis { stroke: var(--rule); }
.s0 { fill: var(--s0); background: var(--s0); } .s1 { fill: var(--s1); background: var(--s1); }
.s2 { fill: var(--s2); background: var(--s2); } .s3 { fill: var(--s3); background: var(--s3); }
.s4 { fill: var(--s4); background: var(--s4); } .s5 { fill: var(--s5); background: var(--s5); }
.s6 { fill: var(--s6); background: var(--s6); } .s7 { fill: var(--s7); background: var(--s7); }
.legend { list-style: none; display: flex; flex-wrap: wrap; gap: 4px 16px; padding: 0; margin: 4px 0 0; color: var(--muted); font-size: 13px; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 6px; vertical-align: baseline; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; margin: 8px 0 16px; font-size: 13px; }
caption { text-align: left; color: var(--muted); padding-bottom: 4px; }
th, td { border-bottom: 1px solid var(--rule); padding: 4px 10px; text-align: left; vertical-align: top; }
thead th { background: var(--raised); }
td.num { text-align: right; font-variant-numeric: tabular-nums; }
.sub { display: block; color: var(--muted); font-weight: normal; font-size: 12px; }
.reason { display: block; color: var(--muted); font-size: 12px; max-width: 32ch; }
td.none { color: var(--muted); font-style: italic; }
td.status { border-left: 4px solid var(--rule); }
td.st-new { border-left-color: var(--s0); } td.st-still-there { border-left-color: var(--s3); }
td.st-resolved { border-left-color: var(--s2); } td.st-filed { border-left-color: var(--s6); }
td.st-dismissed { border-left-color: var(--s1); }
details { margin: 4px 0 12px; }
summary { cursor: pointer; color: var(--link); }
@media (forced-colors: active) { .swatch { forced-color-adjust: none; } }
`

/** What every self-contained page carries: a title, a heading, its data and the script that draws it. */
export interface SelfContainedPage {
  /** The `<title>`, as text. */
  title: string
  /** ReviewKit's version, for the generator meta tag. */
  version: string
  /** Extra CSS after the shared style. */
  style?: string
  /** The `<header>` contents, as HTML. */
  header: string
  /** What the page says with JavaScript turned off, as HTML. */
  noscript: string
  /** Embedded as JSON in the `reviewkit-data` element. */
  data: unknown
  /** The inline script: reads `reviewkit-data` and fills `reviewkit-report`. */
  script: string
}

/** HTML-escaped text. */
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/**
 * One HTML file with no external references: the data embedded as JSON, inline
 * CSS and JavaScript, light and dark themes, and a Content-Security-Policy that
 * blocks every request. The analytics page and a review's page share it.
 */
export function selfContainedPage({ title, version, style = '', header, noscript, data, script }: SelfContainedPage): string {
  // The script must not be able to close its own element.
  if (/<\/script|<!--/i.test(script)) throw new Error('page script contains a closing script tag or comment opener')
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="color-scheme" content="light dark">
<meta name="generator" content="ReviewKit ${escapeHtml(version)}">
<title>${escapeHtml(title)}</title>
<style>${STYLE}${style}</style>
</head>
<body>
<header>${header}</header>
<main id="reviewkit-report"><noscript>${noscript}</noscript></main>
<script type="application/json" id="reviewkit-data">${scriptJson(data)}</script>
<script>${script}</script>
</body>
</html>
`
}

/** A repository key as a file-name part. */
export const fileName = (repository: string) => repository.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'repository'

/**
 * Where a run's review page goes by default (`reviewkit report <run> --html`): beside the analytics page, so it can link there.
 * A short hash of the repository key keeps keys that differ only in punctuation (`a/b`, `a-b`) apart.
 */
export function reviewPagePath(repository: string, run: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = createHash('sha256').update(repository).digest('hex').slice(0, 8)
  return join(dataDir(env), 'reports', `review-${fileName(repository)}-${key}-${fileName(run)}.html`)
}

/** `path` with its deepest existing folder resolved through symlinks. */
function realTarget(path: string): string {
  let dir = dirname(path)
  const rest = [basename(path)]
  while (!existsSync(dir) && dirname(dir) !== dir) {
    rest.unshift(basename(dir))
    dir = dirname(dir)
  }
  return join(realpathSync(dir), ...rest)
}

/**
 * Why `path` may not be written: it lies inside the checkout at `root` and git
 * does not ignore it, so it would land in the reviewed repository's tree.
 * Undefined when it is outside, or ignored.
 */
export function trackedTreeProblem(path: string, root: string | undefined): string | undefined {
  if (!root) return undefined
  const target = realTarget(path)
  const inside = relative(realpathSync(root), target)
  if (inside.startsWith('..') || isAbsolute(inside)) return undefined
  const ignored = spawnSync('git', ['check-ignore', '--quiet', '--no-index', '--', inside], { cwd: root, stdio: 'ignore' })
  if (ignored.status === 0) return undefined
  return `${path} is inside this repository and git does not ignore it. Write the page outside the checkout (the default is the data folder), or to an ignored path`
}

export interface Opener { command: string; args: string[]; verbatim?: boolean }

/**
 * The platform's file opener: `open` on macOS, `start` on Windows, `xdg-open`
 * elsewhere when a display is available. REVIEWKIT_OPENER names another
 * program, for tests or an unusual desktop; set it empty for none.
 */
export function platformOpener(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Opener | undefined {
  if (env.REVIEWKIT_OPENER !== undefined) return env.REVIEWKIT_OPENER ? { command: env.REVIEWKIT_OPENER, args: [] } : undefined
  if (platform === 'darwin') return { command: 'open', args: [] }
  if (platform === 'win32') return { command: 'cmd', args: ['/c', 'start', '""'], verbatim: true }
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return undefined
  return { command: 'xdg-open', args: [] }
}

type Spawn = (command: string, args: string[], options: { stdio: 'ignore'; timeout: number; windowsVerbatimArguments?: boolean }) => Pick<SpawnSyncReturns<Buffer>, 'status' | 'error' | 'signal'>

/** Open `path` with the platform opener. Says why not when there is none, or it failed. */
export function openFile(path: string, { platform = process.platform, env = process.env, spawn = spawnSync as unknown as Spawn } = {}): { opened: true } | { opened: false; why: string } {
  const opener = platformOpener(platform, env)
  if (!opener) return { opened: false, why: env.REVIEWKIT_OPENER === '' ? 'REVIEWKIT_OPENER is empty' : 'no display to open a browser on' }
  const target = opener.verbatim ? `"${path}"` : path
  const result = spawn(opener.command, [...opener.args, target], { stdio: 'ignore', timeout: 15_000, ...(opener.verbatim ? { windowsVerbatimArguments: true } : {}) })
  if (result.error) return { opened: false, why: `${opener.command} could not run (${(result.error as NodeJS.ErrnoException).code ?? result.error.message})` }
  if (result.status !== 0) return { opened: false, why: `${opener.command} exited with ${result.status ?? result.signal}` }
  return { opened: true }
}

/**
 * Write a page to `out`, refusing a path in the checkout at `root` that git
 * doesn't ignore, and with `open` show it. Logs where it went, with `what`.
 */
export function writePage(out: string, html: string, { root, open = false, what, command, log, opener = openFile }: {
  root: string | undefined; open?: boolean; what: string; command: string; log: (line: string) => void; opener?: typeof openFile
}): void {
  const problem = trackedTreeProblem(out, root)
  if (problem) usageError(`${command}: ${problem}`)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, html)
  log(`Wrote ${out} (${what})`)
  if (!open) return
  const opened = opener(out)
  if (!opened.opened) log(`Could not open a browser: ${opened.why}. Open the file yourself: ${out}`)
}
