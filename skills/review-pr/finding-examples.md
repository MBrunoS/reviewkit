# Finding examples and caps

For the stages that write the final, copyable findings: the report and Lite. The rules are in `categories.md`, "Write findings as comments a developer can copy"; these show them applied. **What happens** is the `what` you write, **Why …** the `reason`, **Fix** the `fix`, and **Evidence** the finding's own `evidence`: one or two plain sentences each, and none repeats another.

Example Blocker (illustrative; replace the location with the verified GitHub link):

```markdown
1. **[H] A user can delete another organization's task.**
   **What happens:** When a user submits a task ID belonging to another organization, the request deletes that task instead of rejecting it.
   **Evidence:** The delete query at the linked task-storage location filters by task ID only, so it also matches tasks owned by other organizations.
   **Why this is a blocker:** A user can destroy another organization's data by submitting its task ID.
   **Fix:** Filter by both task ID and organization ID, and add a test proving that a foreign task remains unchanged.
```

Example Should fix:

```markdown
1. **[H] Verify that retrying task creation cannot create two tasks.**
   **What happens:** A client that loses the response retries, and it is unknown whether that second request creates a second task.
   **Evidence:** The linked creation test sends the request only once, so it cannot detect duplicates caused by retries.
   **Why ask before approving:** Duplicate tasks could cause a worker to repeat a job. This is an unverified risk, not a reproduced defect.
   **Fix:** Send the same request twice in an integration test and assert that only one task exists.
```

## Caps (report only)

| Category | Cap |
|---|---|
| Blocker | None. The evidence bar limits it. |
| Should fix | 5 |
| Test improvement | 3 |
| Follow-up | 3 |

A finding over its cap isn't dropped: it moves to the report's **Also noted** list as a single line with its location. Only L-risk items beyond about 8 lines there are collapsed into a count. The report is the only file that survives the review, so a finding that isn't in it is gone.
