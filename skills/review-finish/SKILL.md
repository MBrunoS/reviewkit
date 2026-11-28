---
name: review-finish
description: Merge reviewer results, validate and close out an existing review run.
user-invocable: false
disable-model-invocation: true
---

# Finish a review

**CLI path.** Use the stage spec's absolute `cli` field as `<cli>` and its `toolRoot` as `<root>`. For a direct call without a stage spec, use the caller's resolved paths or resolve this skill file's real path and take its plugin root two directories above the skill directory. Quote `<cli>` in commands. `<entry>` is the review command for the current installation (Claude plugin `/reviewkit:review`, manual Claude `/review`, or Codex `$review`).

R is the supplied run id, N its PR and <ws> its workspace. The coordinator owns the stage lifecycle.

Before checking for a hand-off, identify the draft format. A pre-upgrade draft has `report.md` and neither `report-prose.json` nor `review.json`. Keep that draft in Markdown throughout finish. Apply the edits below directly to `report.md` for a pre-upgrade draft and use `"<cli>" report R --final` to validate it. Run `"<cli>" check review R` only for a structured draft.

If review.json has presentation.trivial (or a legacy draft is a single Trivial line), keep it as a one-line report through closeout. Record usage if available and leave it out of the Markdown.

When the stage spec has `mode: headless`, use the `confirmedBy` and `humanResults` supplied by the human reviewer and recorded in `report-prose.json` before the stage began. Use their observations in steps 7.1 and 7.2 even when there is no checklist. Keep both fields through closeout.

Run `"<cli>" manual R --json` first: its `checks` list each check's result now, and those with `"from": "recorded"` were recorded after the report with `reviewkit manual` or the TUI (`by.via` says from where). They count as supplied manual results. Finish runs only for a pending hand-off, a headless draft or an older report: a run whose only open tasks are manual checks, issue drafts or a requested post finished on delivery, and those are done on the finished run (#158).

For an interactive draft with no `**Hand-off:** pending` line and no supplied manual results, go to step 7.3. Otherwise collect results even if the checklist was written without app preparation.

**7.1 Collect the results.** Take each check's result from `manual R --json` (it already reads `review.json`, `checklist.md` and the recorded results, the newer winning), then add what the reviewer said in this session. Where they disagree, the chat wins, because it's newer. A check with no result counts as **not done**. Before merging, ask the reviewer once about any H-risk check left undone; then take their answer as it is.

With `purpose: "testing"` in the spec, merge results this way instead of the list below: each pass, fail or skip only sets that check's `result` in `manualChecks`, and a failed check stays a check, never a finding. There are no findings, dismissals or issue drafts. Then continue with `report R --final` and 7.3.

**7.2 Merge the results into the draft.**

- **Pass:** goes under a `## Checked by hand` section in `notes`: "**[H] <the check, in words>:** checked by the reviewer on the local app: <what they saw>". It answers the manual check it came from, so remove that check from `manualChecks`. If it answered a Should fix ("verify X"), drop that finding, or downgrade it to a Test improvement if a test is still worth adding.
- **Fail:** a finding, with the reviewer's steps and what they saw as its **Evidence**. If the failing behaviour is the PR's own (an AC not met, or a regression on a path the diff changed), it meets the Blocker bar: the steps are the failing scenario. Otherwise it's a Should fix, phrased "verify X", or a Follow-up when it's older than the PR (the base-proof rules in `review-nearby` apply before drafting an issue).
- **Not done or skipped:** stays in `manualChecks` unchanged; the renderer lists it under Check manually and links the checklist, where its Result stays pending or skip. Never write a `## Check manually` or `## On device` section in `notes`: the renderer refuses it.
- **Staging only:** stays in `manualChecks` with kind `staging`, its steps written for after deployment.
- **Dismissed:** when the reviewer rejects a finding, record it with `"<cli>" finding dismiss R ID --kind <kind> --reason "<their reason>"` before removing or keeping it in the report. Always give a `--kind`, from what the reviewer said:
  - `contradicted`: the code shows it's handled. The reason must cite that code as `path:line`, such as `src/queue.ts:12`; the CLI refuses it otherwise. If the reviewer didn't say where, find the line, or ask.
  - `decided`: settled outside the code (a design doc, an issue, a team decision). The reason says where: a link or a short note.
  - `not-worth-it`: valid, but not worth acting on. The reason is optional.

  If you can't tell which, ask the reviewer rather than guess. A later incremental review sees the dismissal and its kind, and won't raise it again without new evidence. Don't dismiss a finding the reviewer only answered with a passing check: that one is resolved.

  When `finding dismiss` prints a suggested entry for `.reviewkit/org/non-findings.md` (the same point dismissed on another PR), show the entry to the reviewer as printed, and say they can add it to that file if it holds. Don't edit the file yourself.
- For a structured draft, use `"<cli>" finding remove R ID` for a resolved finding and `"<cli>" finding update R ID --json` with its full object on stdin when revising it. Use `finding add` for new findings. When the reviewer supplies results and is identified, set `confirmedBy` in the structured prose.
- Remove the pending line from the prose header or legacy Markdown. Only legacy pre-v0.7 runs may update their saved Markdown directly. For v0.7, use review.json to understand the review and edit the authored prose/findings; never read report.md back as source or edit it.

In structured prose, retain every `manualChecks` entry and set its `result` to `{"status":"pass|fail|skip|pending","notes":"<observations>","checkedBy":"<reviewer when known>"}`. Describe completed checks under Checked by hand. The export carries their results, and only pending/skipped checks appear under Check manually. The renderer links the durable checklist for remaining checks. The report still stands alone: describe checked behavior in words and omit temporary seeded IDs, app URLs and passwords.

Run `"<cli>" report R --final`, then `"<cli>" check review R` for a structured draft.

**7.3 Close out.** Do these in order. Anything posted to GitHub is visible to the whole team, so it happens only after the reviewer says yes in this session, having seen exactly what will be sent.

1. **Issue drafts.** A testing run has none: skip this step. If `issues/` has drafts (`"<cli>" issue R` lists them), always offer to file them; no flag is needed. Go one at a time:
   - Run `"<cli>" issue R <draft>`. It prints the exact title and body it would file, says whether it adds the `found-in-review` label (only when the repository has it: it is never created), and ends with a `--confirm <token>` command. Show the reviewer the title and body as printed, and ask.
   - On yes to that exact text, run the printed `"<cli>" issue R <draft> --confirm <token>`. It files the issue, appends `Filed: <url>` to the draft, and records the findings that link to the draft as filed there. Put the URL in the finding’s `details[ID].draft` prose field or in the legacy Markdown finding. A legacy draft (Markdown-only or an older JSON export) links no findings to its drafts, so for it run `"<cli>" finding file R <ID> --reason <url>` for each finding the draft covers. If the confirm says GitHub may have received it (a timeout or lost answer), confirm the same token again: it looks for the issue first and files only if it isn't there. If the reviewer wants other wording, change the draft, preview it again and confirm the new token: a token only files the text it was printed with.
   - On no, run `"<cli>" issue R <draft> --decline`: it sends nothing and records the decline, so closeout and the TUI stop listing the draft as waiting for the reviewer. The draft stays next to the report until the PR closes, then goes with it.
2. **What the review cost.** Run once:

   ```bash
   "<cli>" status R --verbose --line --record
   ```

   It reads the agent's session logs and prints one `Usage: …` line. For a standard report, put it in the `usage` field of `report-prose.json` or at the end of the legacy Markdown. If it fails, leave the line out and don't retry or investigate: it only reads logs, so there's nothing to fix.
For a requested same-head benchmark, compare the completed findings against the earlier run's `review.json` (use saved Markdown only for a legacy run) only after recording the new usage. Verify with `"<cli>" status N` that the earlier run has the same head, and call out earlier blockers that the new review omitted or downgraded. Keep this comparison separate from the review's findings and usage.

Rerun `"<cli>" report R --final` after updating the prose. For a structured draft, also rerun `"<cli>" check review R`.

3. **`--post`** (only if passed, and only for a PR: a stage spec without `pr` reviewed a commit or range, so say there's no PR to post on and skip this step): run `"<cli>" post R`. It prints the comment exactly as it would be posted: the report without its `Usage:` line (that line is for the reviewer), then a `## Resolved since run …` section when an earlier run of the PR raised findings this run no longer raises, with any manual check results recorded since the report rendered into it. It ends with a `--confirm <token>` command. Show the comment as printed and ask "Post this as a comment on #N?". On yes to that exact text, run the printed `"<cli>" post R --confirm <token>`; on no, run `"<cli>" post R --decline`, which sends nothing and stops the requested post being listed as waiting. It posts once, and records the findings the comment shows as filed (`PR comment <url>`); a testing run has none. A legacy draft (Markdown-only or an older JSON export) posts its saved report.md the same way. A token that no longer matches the text, or the findings it records, is refused: preview again and ask again. If the confirm says GitHub may have received it, confirm the same token again: it looks for the comment first and posts only if it isn't there. Never post with `gh` yourself.

4. **Trim the workspace:**

   ```bash
   "<cli>" cleanup --trim R --keep-review
   ```

   Then run `"<cli>" check review R` again for a structured draft. Run `"<cli>" check report R --final` for all drafts. It recognizes a single `Trivial: …` line and checks standard reports for surviving issue drafts and references to deleted files. The coordinator marks the finish stage done after all validation passes.

   The trim keeps `report.md`, `review.json`, `checklist.md`, `plan.md`, `explain.md` and any unfiled drafts: a later incremental review starts from them. It deletes everything else: diffs, nearby, audit, execute, signals, callers, revert-check output, your probe files, and the git ref (unless another run of the PR is active). It also stops this PR's local app and removes its worktree. Those were inputs to the report, and a rerun rebuilds them. Once the coordinator completes `finish`, later reviews can use its stored report and structured findings even if the run folder is gone.
5. **Final message.** Run `"<cli>" closeout R` after the final checks. Relay those lines exactly: verdict, every active ask once, and the full report path/command. Do not retype, summarize or paste the full report. If --post produced a comment link, append that URL. A requested benchmark comparison follows separately. Older pre-v0.7 runs can show their stored report with `report R --show`; do not invent missing JSON content. If the repository has no `.reviewkit/` folder, end with one more line: `reviewkit init`, run in a terminal here, drafts project notes that tailor future reviews to this repository.

Interactive and headless review starts clean up closed PR workspaces and unfinished runs. Finished reviews stay in the database subject to the reviewer's retention settings. Use `"<cli>" runs` to find them and `"<cli>" report R --show` to read one. For manual cleanup, use `"<cli>" cleanup` with the requested target and add `--history` only when the reviewer asks to delete finished reviews. Git write failures stop cleanup. A failure to list open PRs skips closed-PR cleanup and retention.
