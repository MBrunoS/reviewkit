---
name: review-nearby
description: Reviewer-side triage of pre-existing bugs near a PR. Takes the leads the planner and explainer noticed, keeps only those proven at the merge base, searches for existing issues, and drafts the rest. Requires review-plan and review-explain to have run first.
user-invocable: false
disable-model-invocation: true
argument-hint: <run-id | pr-number>
---

# Review: bugs found near PR $ARGUMENTS

**CLI path.** Use the stage spec's absolute `cli` field as `<cli>` and its `toolRoot` as `<root>`. For a direct call without a stage spec, use the caller's resolved paths or resolve this skill file's real path and take its plugin root two directories above the skill directory. Quote `<cli>` in commands. `<entry>` is the review command for the current installation (Claude plugin `/reviewkit:review`, manual Claude `/review`, or Codex `$review`).

The planner and the explainer each noted problems in code they read that look older than this PR. They are leads, not findings. You decide which ones are real, prove each one at the merge base, and draft an issue for the ones nobody filed yet. None of them counts against the author.



## 0. Preconditions

- **The run.** In a coordinated review, or as a background agent, `$ARGUMENTS` is a run id such as `42-3`: PR 42, its third run. It's **`<run>`** below, and **`<ws>`** is the run's own folder, `.review/pr-42/runs/3/`. Every file named below is in `<ws>`, and **`<N>`** is the PR number (for a commit or range review, the run id names a target key such as `commit-0123456789ab`: use that key, and in drafts write "commit 0123456789ab" instead of "#<N>"). Run on its own with a PR number, find the run with `"<cli>" status <N>`: use the newest `active` run, its id and its `workspace`. If the PR has no active run, stop and say which stage to run first.
- Run `"<cli>" stage begin <run> nearby` before reading leads. If it refuses, stop and report why: it waits for this run's audit, and for execute to finish or be skipped.
- `<ws>/plan.md` and `explain.md` must exist. If either is missing, stop and say which stage to run first.
- Read only these: `plan.md` "Noticed nearby (not this PR)", `explain.md` "Nearby leads", `execute.md` "Nearby leads" if present, and `meta.json` for `mergeBase` (fall back to `base` for older workspaces). You don't need the diffs or any test file.

If all available lead sections are empty or say "none", write `nearby.md` with one line saying so, run `"<cli>" stage done <run> nearby`, and stop.

## 1. Keep only proven leads

Keep a lead only if **all** of these hold:

- **It predates the PR.** Show it at the merge base: `git show <base>:<path>` with the line, or `git blame <base> -- <path>` dating it before the PR. No proof, no finding.
- **It's in the blast radius:** code the PR touches, calls, or is called by. Don't crawl the repo.
- **It's a real bug or risk with a concrete failure scenario.** "Old code has no tests" counts only for high-risk paths. Style and refactor wishes never count.
- **It's our code.** A library bug counts only when our code fails to guard against it, or a file in `patches/` is wrong.

Deduplicate leads and rank by risk. Investigate at most `budget.limits.leads` concrete leads (the stage spec's limit; two without a spec). Record each lead left uninvestigated with `evidence add` as kind `unchecked`, reason `limit`, and the merge-base excerpts that prove a kept lead as `source` evidence with `"at": "mergeBase"` (`<root>/skills/review-pr/evidence.md`). For each, make one focused, batched read at the merge base to check the failure scenario. If that read leaves the proof unclear, record the lead as unproven and move on. Leave remaining leads in the notes for the reviewer.

## 2. Draft

For each proven lead:

1. Search for an existing issue: `gh issue list --state all --search "<key terms>" --limit 5`. If one matches, link it and write no draft.
2. Otherwise write `<ws>/issues/<short-slug>.md`. The first line is `# <issue title>`, then:
   - **What fails:** a scenario
   - **Evidence:** base-revision `path:line`, quoted
   - **Suggested fix:** one paragraph
   - **Found while reviewing #<N>**
3. If the bug sits inside a function this PR already modifies, say "cheaper to fix in this PR", and let the reviewer choose.

Never create issues yourself. The coordinator offers to file them at the end, one by one, with confirmation.

## 3. Write `<ws>/nearby.md`

Once it's written, run `"<cli>" stage done <run> nearby`.

Every kept lead is a **Follow-up** (`<root>/skills/review-pr/categories.md`), written as that file's "Write findings as comments a developer can copy" asks:

```markdown
# PR #N: found nearby, not introduced by this PR
- **Follow-up [H]: <failure, in words>**: <scenario, base-revision GitHub link, consequence, suggested fix>. Draft: `issues/<slug>.md` (or "already #1234"). <"Cheaper to fix in this PR." when it applies>

## Dropped leads
- <lead, in a few words>: <why: no base proof, outside the blast radius, library behaviour, not a real failure>
```

Keep dropped leads to one line each, so the coordinator can see nothing was lost.

When run on its own, print `nearby.md` in full. **Do not post or file anything.**

