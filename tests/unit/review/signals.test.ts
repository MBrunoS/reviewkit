import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { extractSignals, parseDiff, removedBlocks, removedSurfaces } from '../../../scripts/review/signals'

const PP_RULES = JSON.parse(readFileSync(join(__dirname, '../../fixtures/review-config.json'), 'utf8')).signals
const rule = (s: ReturnType<typeof extractSignals>, title: string) => s.rules.find((r) => r.title === title)!

const diff = (path: string, body: string) =>
  `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n${body}`

describe('parseDiff', () => {
  it('splits files and keeps hunk contexts', () => {
    const files = parseDiff(
      diff('a.ts', '@@ -1,2 +1,2 @@ export function foo(x: number) {\n-  return 1\n+  return 2\n') +
        '\n' +
        diff('b.ts', '@@ -0,0 +1 @@\n+export const bar = 1\n'),
    )
    expect(files.map((f) => f.path)).toEqual(['a.ts', 'b.ts'])
    expect(files[0]).toMatchObject({ added: ['  return 2'], removed: ['  return 1'] })
    expect(files[0].hunkContexts).toEqual(['export function foo(x: number) {'])
  })
})

describe('extractSignals', () => {
  it('reports env vars that are new, not ones merely moved', () => {
    const s = extractSignals(
      parseDiff(
        diff(
          'packages/server/src/lib/x.ts',
          '@@ -1 +1,2 @@\n-const a = process.env.OLD_KEY\n+const a = process.env.OLD_KEY ?? ""\n+const b = process.env.NEW_KEY\n',
        ),
      ),
    )
    expect(s.envVarsAdded).toEqual(['NEW_KEY'])
    expect(s.envVarsRemoved).toEqual([])
  })

  it('flags a new route while permissions.ts is untouched (project rules)', () => {
    const route = diff('packages/server/src/routes/orders.ts', "@@ -1 +1 @@\n+app.post('/api/orders/:id/archive', async (c) => {\n")
    const alone = rule(extractSignals(parseDiff(route), PP_RULES), 'Server routes added')
    expect(alone.hits).toHaveLength(1)
    expect(alone.warning).toMatch(/permissions\.ts/)
    const withPolicy = rule(
      extractSignals(parseDiff(route + '\n' + diff('packages/server/src/config/permissions.ts', '@@ -1 +1 @@\n+x\n')), PP_RULES),
      'Server routes added',
    )
    expect(withPolicy.hits).toHaveLength(1)
    expect(withPolicy.warning).toBeUndefined()
  })

  it('finds new outbound sends and whether the messaging gate was touched (project rules)', () => {
    const s = extractSignals(
      parseDiff(diff('packages/worker/src/handlers/x.ts', '@@ -1 +1 @@\n+  await sendNotificationSms(orgId, phone, body)\n')),
      PP_RULES,
    )
    expect(rule(s, 'Outbound messages added').hits).toHaveLength(1)
    expect(rule(s, 'Outbound messages added').warning).toMatch(/messaging gate/)
  })

  it('ignores staff-only email helpers (project rules)', () => {
    const s = extractSignals(parseDiff(diff('packages/server/src/lib/x.ts', '@@ -1 +1 @@\n+  await sendSystemEmail(admin, msg)\n')), PP_RULES)
    expect(rule(s, 'Outbound messages added').hits).toEqual([])
  })

  it('has no project rules without a config', () => {
    expect(extractSignals(parseDiff(diff('packages/server/src/routes/orders.ts', "@@ -1 +1 @@\n+app.post('/x', h)\n"))).rules).toEqual([])
  })

  it('reads env vars in other languages', () => {
    const s = extractSignals(
      parseDiff(
        diff('app/settings.py', '@@ -1 +1,2 @@\n+KEY = os.environ.get("PY_KEY")\n+X = os.getenv("PY_OTHER")\n') +
          '\n' +
          diff('cmd/main.go', '@@ -1 +1 @@\n+\tport := os.Getenv("GO_PORT")\n'),
      ),
    )
    expect(s.envVarsAdded).toEqual(['GO_PORT', 'PY_KEY', 'PY_OTHER'])
  })

  it('collects top-level Python and Go declarations', () => {
    const s = extractSignals(
      parseDiff(
        diff('app/billing.py', '@@ -1 +1 @@\n+def charge_customer(id):\n') +
          '\n' +
          diff('pkg/x.go', '@@ -1 +1 @@\n+func (s *Server) HandleLogin(w http.ResponseWriter) {\n'),
      ),
    )
    expect(s.changedSymbols.map((c) => c.name).sort()).toEqual(['HandleLogin', 'charge_customer'])
  })

  it('collects changed symbols from declarations and hunk contexts', () => {
    const s = extractSignals(
      parseDiff(
        diff(
          'packages/shared/src/x.ts',
          '@@ -10,2 +10,2 @@ export async function createInvoice(input) {\n-  a\n+  b\n@@ -40 +40 @@\n+export type InvoiceDraft = {}\n',
        ),
      ),
    )
    expect(s.changedSymbols.map((c) => c.name).sort()).toEqual(['InvoiceDraft', 'createInvoice'])
  })

  it('notices schema changes (project rules)', () => {
    const s = extractSignals(parseDiff(diff('packages/shared/src/database/schema-generated.ts', '@@ -1 +1 @@\n+x\n')), PP_RULES)
    expect(rule(s, 'Schema').hits).toEqual(['packages/shared/src/database/schema-generated.ts'])
  })
})

describe('removedBlocks', () => {
  it('keeps removed code with its base line numbers and enclosing declaration', () => {
    const blocks = removedBlocks(
      parseDiff(
        diff(
          'packages/client/src/a.ts',
          '@@ -10,4 +10,2 @@ export function useThing() {\n   const x = 1\n-  queryClient.invalidateQueries({ queryKey: KEY })\n-  refresh()\n   return x\n',
        ),
      ),
    )
    expect(blocks).toEqual([
      {
        path: 'packages/client/src/a.ts',
        from: 11,
        to: 12,
        context: 'export function useThing() {',
        lines: ['  queryClient.invalidateQueries({ queryKey: KEY })', '  refresh()'],
        reappearsIn: [],
      },
    ])
  })

  it('drops a line only rewritten in place (same file, same declaration)', () => {
    const blocks = removedBlocks(
      parseDiff(diff('a.ts', '@@ -1,1 +1,1 @@ export function f() {\n-  doThing(a,b);\n+  doThing(a,b)\n')),
    )
    // whitespace/semicolon reformat → not removed behaviour
    expect(blocks).toEqual([])
  })

  it('keeps a line that moved elsewhere, and says where it went', () => {
    const blocks = removedBlocks(
      parseDiff(
        diff('a.ts', '@@ -5,1 +5,0 @@ export function onClaim() {\n-  refreshUnreadCount();\n') +
          '\n' +
          diff('b.ts', '@@ -1,0 +1,1 @@ export function onRead() {\n+  refreshUnreadCount();\n'),
      ),
    )
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({ path: 'a.ts', from: 5, reappearsIn: ['b.ts › onRead'] })
  })

  it('skips braces, comments and imports, and ignores non-code files', () => {
    const blocks = removedBlocks(
      parseDiff(
        diff('a.ts', "@@ -1,4 +1,0 @@\n-import { x } from './x'\n-// old comment\n-  });\n-}\n") +
          '\n' +
          diff('docs/a.md', '@@ -1,1 +1,0 @@\n-Some removed prose\n'),
      ),
    )
    expect(blocks).toEqual([])
  })

  it('reports a deleted file as one block', () => {
    const deleted =
      'diff --git a/old.ts b/old.ts\ndeleted file mode 100644\nindex 1..0\n--- a/old.ts\n+++ /dev/null\n' +
      '@@ -1,3 +0,0 @@\n-export function legacy() {\n-  return sync()\n-}\n'
    expect(removedBlocks(parseDiff(deleted))).toEqual([
      { path: 'old.ts', from: 1, to: 3, context: '(file deleted)', lines: ['export function legacy() {', '  return sync()'], reappearsIn: [] },
    ])
  })
})

describe('removedSurfaces', () => {
  it('lists removed exports and route candidates at their original lines', () => {
    const files = parseDiff(diff('routes.ts', [
      '@@ -10,3 +10 @@',
      '-export const obsolete = true',
      "-router.delete('/obsolete', remove)",
      '-export const kept = true',
      '+export const kept = true',
    ].join('\n')))

    expect(removedSurfaces(files)).toEqual([
      '`routes.ts:10` `export const obsolete = true`',
      "`routes.ts:11` `router.delete('/obsolete', remove)`",
    ])
  })
})
