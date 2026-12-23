# QA: PR #7, Save tasks
**6 cases · 1 failed · 1 worked · 1 couldn't tell · 2 left for a person · 1 not tested**

Manual checks: 2 (0 failed, 0 passed, 2 pending or skipped). [Manual testing checklist](checklist.md)

Not a code review: the code and its tests were not reviewed, and no code findings were looked for.

**Hand-off:** pending, 2 checks for the reviewer

## Failed
- **[H] Two timeouts report failure**
  **Scenario:** Given a save that times out twice, when the user saves, then an error is returned and nothing is stored.
  **What happened:** POST /tasks returned 201 after two timeouts and two rows exist; expected 504 and no row.

## Needs you
- **[H] M1: Offline retry** (web). Expected: One task appears after the retry. Covers: Offline save retries on reconnect.
- **[L] M2: Saved banner wording** (web). Expected: The banner says Saved. Covers: Saved banner.

The starting state and steps for each are in the checklist.

## What was tried
- **[H] A timeout retries once**: Worked. POST /tasks with a forced timeout returned 201 once; one row for the probe user.
- **[H] Another tenant cannot read the task**: Couldn't tell. The seed script cannot create a second tenant locally.

## Not tested
- **[M] Retry is logged**: no reason was recorded

## What it should do
- Saving a task retries once after a timeout.
- A retried save never creates a second task.

## Coverage
Not checked: Probe the archive filter with a second tenant (execute, limit)
