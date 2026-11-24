# Review: PR #7, Save tasks
**0 blockers · 1 should fix · 0 test improvements · 0 follow-ups**: nothing blocks; **1 ask** before approving

## Reading guide
Read closely: 8 of 8 changed lines (added + removed; binary files count as 0).
### Read closely
- [src/task.ts:12](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/task.ts#L12) — Should fix finding
### Skim
_none_
### Safe to skip
_none_

---

## What this PR does
- Save tasks with retry handling.

## How it's built

| Change | Where | Explained by |
| --- | --- | --- |
| Retry saving | [src/task.ts:12](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/task.ts#L12) | Intent: recover from timeouts |

## Should fix
- **[H] A retry can save twice**
  **What happens:** Save again after a timeout.
  **Evidence:** [src/task.ts:12](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/task.ts#L12) · Two retries may save two tasks.
  **Why ask before approving:** The reviewer must verify deduplication.
  **Fix:** Deduplicate requests with a stable key.

## Checked by hand
The reviewer checked offline retries; one task appeared.
