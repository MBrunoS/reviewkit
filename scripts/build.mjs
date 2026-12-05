// `pnpm build`: two bundles, so plain commands never parse the TUI (#124).
//   dist/reviewkit.mjs      scripts/review/entry.ts, the CLI (cli.ts). Only Node's built-in modules stay outside it.
//   dist/reviewkit-tui.mjs  scripts/tui/index.tsx: Ink, React and Yoga, plus the review modules it reads with.
// cli.ts imports ../tui/index only when the TUI opens; here that import becomes
// import('./reviewkit-tui.mjs'), next to the CLI bundle. Both are committed.
import { build } from 'esbuild'

const common = { bundle: true, platform: 'node', format: 'esm', target: 'node22', legalComments: 'none', logLevel: 'warning' }

await build({
  ...common,
  entryPoints: ['scripts/review/entry.ts'],
  outfile: 'dist/reviewkit.mjs',
  banner: { js: '// Generated from scripts/review by pnpm build. Do not edit.' },
  plugins: [{
    name: 'tui-apart',
    setup(b) {
      b.onResolve({ filter: /^\.\.\/tui\/index$/ }, () => ({ path: './reviewkit-tui.mjs', external: true }))
    },
  }],
})

await build({
  ...common,
  entryPoints: ['scripts/tui/index.tsx'],
  outfile: 'dist/reviewkit-tui.mjs',
  jsx: 'automatic',
  // See devtools-stub.ts.
  alias: { 'react-devtools-core': './scripts/tui/devtools-stub.ts' },
  // React's production build: the development one adds 0.8 MB and slows rendering.
  define: { 'process.env.NODE_ENV': '"production"' },
  // signal-exit (through Ink) calls require('assert'), which an ES module lacks.
  banner: { js: "// Generated from scripts/tui by pnpm build. Do not edit.\nimport { createRequire as __reviewkitRequire } from 'node:module'; const require = __reviewkitRequire(import.meta.url);" },
})
