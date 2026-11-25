import { defineConfig } from 'vitest/config'

export default defineConfig({
  // The TUI's components (scripts/tui, tests/unit/tui) use React's automatic JSX runtime, as tsconfig and the build do.
  esbuild: { jsx: 'automatic' },
  test: { globals: true, environment: 'node', include: ['tests/**/*.test.{ts,tsx}'] },
})
