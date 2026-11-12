---
name: review-finish
description: Merge reviewer results, validate and close out an existing review run.
user-invocable: false
disable-model-invocation: true
---

# Finish a review

**CLI path.** Use the stage spec's absolute `cli` field as `<cli>` and its `toolRoot` as `<root>`. For a direct call without a stage spec, use the caller's resolved paths or resolve this skill file's real path and take its plugin root two directories above the skill directory. Quote `<cli>` in commands. `<entry>` is the review command for the current installation (Claude plugin `/reviewkit:review`, manual Claude `/review`, or Codex `$review`).

R is the supplied run id, N its PR and <ws> its workspace. The coordinator owns the stage lifecycle.

Before checking for a hand-off, identify the draft format. A pre-upgrade draft has `report.md` and neither `report-prose.json` nor `review.json`. Keep that draft in Markdown throughout finish. Apply the edits below directly to `report.md` for a pre-upgrade draft and use `"<cli>" report R --final` to validate it. Run `"<cli>" check-review R` only for a structured draft.

If `report.md` is a single `Trivial: …` line, keep it as a one-line report through closeout. Record usage if available and leave it out of the Markdown.

When the stage spec has `mode: headless`, collect the human reviewer's results and identity in step 7.1, even when there is no checklist. If the reviewer has no results or cannot identify themselves, keep the draft available and stop. Record `confirmedBy` only for the person who reviewed and supplied results in this session.

For an interactive draft with no `**Hand-off:** pending` line, go to step 7.3.

**7.1 Collect the results.** Read `checklist.md`, then add what the reviewer said in this session. Where the two disagree, the chat wins, because it's newer. A check with no result counts as **not done**. Before merging, ask the reviewer once about any H-risk check left undone; then take their answer as it is.

**7.2 Merge the results into the draft.**

- **Pass:** goes under a `## Checked by hand` section: "**[H] <the check, in words>:** checked by the reviewer on the local app: <what they saw>". It answers the "Check manually" or "On device" item it came from, so remove that item. If it answered a Should fix ("verify X"), drop that finding, or downgrade it to a Test improvement if a test is still worth adding.
- **Fail:** a finding, with the reviewer's steps and what they saw as its **Evidence**. If the failing behaviour is the PR's own (an AC not met, or a regression on a path the diff changed), it meets the Blocker bar: the steps are the failing scenario. Otherwise it's a Should fix, phrased "verify X", or a Follow-up when it's older than the PR (the base-proof rules in `review-nearby` apply before drafting an issue).
- **Not done or skipped:** stays in "Check manually" / "On device", marked "not checked in this review".
- **Staging only:** stays in "Check manually", headed "On staging after deploy".
- For a structured draft, use `"<cli>" finding remove R ID` for a resolved finding and `"<cli>" finding update R ID --json` with its full object on stdin when revising it. Use `finding add` for new findings. When the reviewer supplies results and is identified, set `confirmedBy` in the structured prose.
- Remove the pending line from the prose header or legacy Markdown. If you edited legacy findings, update the Markdown verdict and counts.

The report still stands alone: never mention `checklist.md`, the seeded ids or the app's URLs, which all go away with the trim. Describe what was checked in words.

Run `"<cli>" report R --final`, then `"<cli>" check-review R` for a structured draft.

**7.3 Close out.** Do these in order. Anything posted to GitHub is visible to the whole team, so it happens only after the reviewer says yes in this session, having seen exactly what will be sent.

1. **Issue drafts.** If `issues/` has drafts, always offer to file them; no flag is needed. Go one at a time: show the title and first lines, and ask.
   - Check the label first: `gh label list --search found-in-review`. Add `--label found-in-review` only if it exists. If it doesn't, tell the reviewer, and don't create it.
   - On yes: `gh issue create --title "<title from line 1>" --body-file <the rest of the file>`. Put the URL in the finding’s `details[ID].draft` prose field or in the legacy Markdown finding, and append `Filed: <url>` as the draft's last line.
   - A declined draft stays next to the report until the PR closes, then goes with it.
2. **What the review cost.** Run once:

   ```bash
   "<cli>" usage R --line --record
   ```

   It reads the agent's session logs and prints one `Usage: …` line. For a standard report, put it in the `usage` field of `report-prose.json` or at the end of the legacy Markdown. If it fails, leave the line out and don't retry or investigate: it only reads logs, so there's nothing to fix.
For a requested same-head benchmark, compare the completed findings against the earlier run's `report.md` only after recording the new usage. Verify with `"<cli>" status N` that the earlier run has the same head, and call out earlier blockers that the new review omitted or downgraded. Keep this comparison separate from the review's findings and usage.

Rerun `"<cli>" report R --final` after updating the prose. For a structured draft, also rerun `"<cli>" check-review R`.

3. **`--post`** (only if passed): show the report and ask "Post this as a comment on #N?". The `Usage:` line is for the reviewer, so it isn't posted. On yes:

   ```bash
   grep -v '^Usage: ' "<ws>/report.md" | gh pr comment N --body-file -
   ```

4. **Trim the workspace:**

   ```bash
   "<cli>" cleanup --trim R --keep-review
   ```

   Then run `"<cli>" check-review R` again for a structured draft. Run `"<cli>" check-report R --final` for all drafts. It recognizes a single `Trivial: …` line and checks standard reports for surviving issue drafts and references to deleted files. The coordinator marks the finish stage done after all validation passes.

   The trim keeps `report.md`, `review.json`, `plan.md`, `explain.md` and any unfiled drafts: a later `--since-last` run starts from them. It deletes everything else: diffs, nearby, audit, execute, checklist, signals, callers, revert-check output, your probe files, and the git ref (unless another run of the PR is active). It also stops this PR's local app and removes its worktree. Those were inputs to the report, and a rerun rebuilds them. Once the coordinator completes `finish` the run is frozen: later reviews read its folder and never change it.
5. **Final message.** Paste the whole of `report.md`. If the reviewer requested a benchmark, append the comparison separately in chat.
- Don't shorten it to the verdict.
- Don't replace it with a path.
- Don't add a summary that leaves the explanation out. Long sessions lose this easily, so check it before you finish.

End with one line giving the folder path, for the details. If the repository has no `.reviewkit/` folder, add one more line: `<entry> init` drafts project notes that tailor future reviews to this repository.

Nobody cleans up by hand. The next review in this checkout removes the workspaces and recorded runs of PRs that have closed since (`"<cli>" run start` does it), and leftover revert worktrees over an hour old are pruned the same way. `"<cli>" cleanup` stays available for manual use (`--all`, `--dry-run`). If GitHub can't be reached, the script reports that cleanup was skipped and preserves the reviews. Git write failures stop cleanup instead of claiming success; use the environment's network/git escalation when needed, and never silently treat a failed cleanup as finished.

