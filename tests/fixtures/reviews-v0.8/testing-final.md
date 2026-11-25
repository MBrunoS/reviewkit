# QA: PR #7, Save tasks
**6 cases · 2 failed · 2 worked · 1 couldn't tell · 0 left for a person · 1 not tested**

Manual checks: 2 (1 failed, 1 passed, 0 pending or skipped)

Not a code review: the code and its tests were not reviewed, and no code findings were looked for.

## Failed
- **[H] Two timeouts report failure**
  **Scenario:** Given a save that times out twice, when the user saves, then an error is returned and nothing is stored.
  **What happened:** POST /tasks returned 201 after two timeouts and two rows exist; expected 504 and no row.
- **[H] Offline save retries on reconnect**
  **Scenario:** Given the editor offline, when the user saves and reconnects, then one task appears.
  **What happened:** Two tasks appeared after reconnecting.

## What it should do
- Saving a task retries once after a timeout.
- A retried save never creates a second task.

## Cases
| Risk | Case | How | Result |
| --- | --- | --- | --- |
| H | **A timeout retries once**: Given a save that times out once, when the user saves, then one task is stored. | Probe on the local app | Worked: POST /tasks with a forced timeout returned 201 once; one row for the probe user. |
| H | **Two timeouts report failure**: Given a save that times out twice, when the user saves, then an error is returned and nothing is stored. | Probe on the local app | Failed: POST /tasks returned 201 after two timeouts and two rows exist; expected 504 and no row. |
| H | **Another tenant cannot read the task**: Given a task of tenant A, when tenant B requests it, then 404. | Probe on the local app | Couldn't tell: The seed script cannot create a second tenant locally. |
| H | **Offline save retries on reconnect**: Given the editor offline, when the user saves and reconnects, then one task appears. | By hand (M1) | Failed: Two tasks appeared after reconnecting. |
| M | **Retry is logged**: Given a retried save, then one retry line is logged. | Not tested | Not tested |
| L | **Saved banner**: Given a save, then the banner says Saved. | By hand (M2) | Worked: Banner says Saved. |

## Check by hand
[Manual testing checklist](checklist.md): 2 checks, 0 pending or skipped.

## Coverage
Not checked: Probe the archive filter with a second tenant (execute, limit)
