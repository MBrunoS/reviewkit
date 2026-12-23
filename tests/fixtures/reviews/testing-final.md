# QA: PR #7, Save tasks
**6 cases · 2 failed · 2 worked · 1 couldn't tell · 0 left for a person · 1 not tested**

Manual checks: 2 (1 failed, 1 passed, 0 pending or skipped). [Manual testing checklist](checklist.md)

Not a code review: the code and its tests were not reviewed, and no code findings were looked for.

## Failed
- **[H] Two timeouts report failure**
  **Scenario:** Given a save that times out twice, when the user saves, then an error is returned and nothing is stored.
  **What happened:** POST /tasks returned 201 after two timeouts and two rows exist; expected 504 and no row.
- **[H] Offline save retries on reconnect**
  **Scenario:** Given the editor offline, when the user saves and reconnects, then one task appears.
  **What happened:** Two tasks appeared after reconnecting.

## What was tried
- **[H] A timeout retries once**: Worked. POST /tasks with a forced timeout returned 201 once; one row for the probe user.
- **[H] Another tenant cannot read the task**: Couldn't tell. The seed script cannot create a second tenant locally.

## Checked by hand
- **[L] Saved banner**: Worked. Banner says Saved.

## Not tested
- **[M] Retry is logged**: no reason was recorded

## What it should do
- Saving a task retries once after a timeout.
- A retried save never creates a second task.

## Coverage
Not checked: Probe the archive filter with a second tenant (execute, limit)
