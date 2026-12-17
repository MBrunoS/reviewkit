import { join } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // The TUI's components (scripts/tui, tests/unit/tui) use React's automatic JSX runtime, as tsconfig and the build do.
  esbuild: { jsx: 'automatic' },
  test: {
    globals: true, environment: 'node', include: ['tests/**/*.test.{ts,tsx}'],
    // One compile cache for every CLI the tests start (dist/reviewkit.mjs turns it on). Tests
    // give each run its own TMPDIR, so the default cache there would start cold every time.
    env: { NODE_COMPILE_CACHE: join(__dirname, 'node_modules', '.cache', 'node-compile-cache') },
  },
})
