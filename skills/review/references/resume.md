Use `reviewkit status R --json` to inspect the run's activity, coordinator session and stages. If the run is waiting for confirmation, show the estimate saved in its `meta.json` and wait for explicit acceptance. For the current session, use `reviewkit run resume R` with its session prefix to clear the wait after the reviewer accepts. Wait for workers only on handles observable in this session. An unowned run with no running stages can be claimed by `run resume R`.

For a different coordinator, or an unowned run with a running stage, ask the reviewer to confirm the previous coordinator and its workers stopped. Use an explicit confirmation already provided. After confirmation, use your fresh session UUID and run `reviewkit run resume R --recover <previous-session>`, passing the session id from status or `unowned` for an older run. Recovery fails if ownership changed since that status. The CLI marks only running stages interrupted and leaves completed stages intact. Claim each interrupted stage by name with `work R --host <host> --stage <stage>`: a plain `work` holds failed stages back. If the reviewer cannot confirm that the workers stopped, leave the run as it is and show its id. In a retried stage, verify outputs against the current attempt and check for completed external actions before offering them again.

An unpublished headless run with an expired lease or failed attempt can be resumed with `reviewkit review N --headless --resume R --host <host>` after the operator confirms the previous worker has stopped. It uses the run's pinned revisions. A published draft uses interactive finish instead.

Before beginning `finish` on a headless run, collect the human reviewer's results and identity. If either is missing, show the draft path and leave the run available for later. Once the reviewer supplies both, add `confirmedBy` (their identity) and `humanResults` (their observations as text) to `report-prose.json` before claiming finish with `reviewkit work R --host <host> --stage finish`. Preserve the existing fields.

If human results are missing after you claimed the draft, mark the run waiting with `reviewkit run wait R --reason reviewer`. Once the results are ready, resume the run and claim finish; `work` refuses it while the results are missing.

## Post a finished review

A review that needed nothing more from the reviewer finishes when its report is delivered, so "post it" can come after its run finished. Posting needs no open run. For the PR's newest finished code review R (from `reviewkit status N --json`; a QA run posts the same way), with the reviewer's explicit yes after they see exactly what will be sent:

1. Show the body: `reviewkit report R --show`, then `reviewkit finding resolved R`, which prints a `## Resolved since run …` section or nothing. Ask "Post this as a comment on #N?". The `Usage:` line is for the reviewer and isn't posted.
2. On yes:

   ```bash
   body=$(mktemp) && { reviewkit report R --show && reviewkit finding resolved R; } > "$body" && grep -v '^Usage: ' "$body" | gh pr comment N --body-file -
   ```

3. For a code review, record the findings the comment shows as filed: `reviewkit finding file R ID… --reason "PR comment"` (`reviewkit finding status R` lists their IDs). Filing works on a finished run.

Unfiled issue drafts of a finished run are offered the same way as in closeout: one at a time, with `gh issue create` only after a yes, then `reviewkit finding file R ID --reason <url>`.

## Results for a run that already finished

A delivered run left waiting a week (`retention.unfinishedDays`), or whose PR closed, is finished with what it left undone: `reviewkit status N` shows its finish reason ("finished as stale (…); left undone: hand-off pending"). When the reviewer brings manual check results for one, record each with `reviewkit manual R <M#> --result pass|fail|skip --note "<what they saw>"` (a fail needs the note); `reviewkit manual R` lists the checks. Other answers can't change it any more: say so in one line with that reason, then offer what still helps: a review of the new commits (`run start N`), which rechecks the run's open findings, or posting their results with the report ("Post a finished review" above, the results added under the report only after they approve the exact text).
