# Review: PR #7, Save tasks
**1 blockers · 2 should fix · 1 test improvements · 1 follow-ups**: recommend requesting changes

## Reading guide
Read closely: 50 of 109 changed lines (added + removed; binary files count as 0).
### Read closely
- [src/api/tasks.ts:41](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/api/tasks.ts#L41) — Blocker finding; Touches tenant isolation
- [src/task.ts:12](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/task.ts#L12) — Should fix finding
- [tests/task.test.ts:18](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/tests/task.test.ts#L18) — Test improvement finding
- [src/log.ts:7](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/log.ts#L7) — Follow-up finding
### Skim
- [src/util/retry.ts:4](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/util/retry.ts#L4) — Small helper, no finding
- [docs/tasks.md:1](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/docs/tasks.md#L1) — Docs for the retry
### Safe to skip
- [package.json:3](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/package.json#L3) — Version bump only
- [pnpm-lock.yaml:1](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/pnpm-lock.yaml#L1) — Lockfile

---

## Blockers
- **[H] Tenant check is skipped on the retry path**
  **What happens:** Save again after a timeout.
  **Evidence:** [src/api/tasks.ts:41](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/api/tasks.ts#L41) · Reproduced: tenant B read tenant A task after a forced timeout (pnpm vitest run tests/tenant.test.ts).
  **Why this is a blocker:** The reviewer must verify deduplication.
  **Fix:** Call assertTenant() before the retry branch, and add a test with two tenants.

## Should fix
- **[H] A retry can save twice**
  **What happens:** Save again after a timeout.
  **Evidence:** [src/task.ts:12](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/task.ts#L12) · Two retries may save two tasks.
  **Why ask before approving:** The reviewer must verify deduplication.
  **Fix:** Deduplicate requests with a stable key.
- **[M] Timeout error is swallowed**
  **What happens:** Save again after a timeout.
  **Evidence:** [src/task.ts:30](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/task.ts#L30) · catch {} drops the TimeoutError, so a second timeout reports success to the caller.
  **Why ask before approving:** The reviewer must verify deduplication.
  **Fix:** Rethrow after the second attempt and return 504.

## What this PR does
- Save tasks with retry handling.
- A timed-out save is retried once with the same idempotency key.

## How it's built

| Change | Where | Explained by |
| --- | --- | --- |
| Retry saving | [src/task.ts:12](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/task.ts#L12) | Intent: recover from timeouts |

## Test improvements
- **[L] The retry test never times out twice**: [tests/task.test.ts:18](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/tests/task.test.ts#L18) · Only the single-timeout path is exercised; the double-timeout branch has no test.

## Follow-ups
- **[L] Retry log line has no request id**: [src/log.ts:7](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/log.ts#L7) · The log line cannot be correlated with the request that retried.
