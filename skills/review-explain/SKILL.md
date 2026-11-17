---
name: review-explain
description: Reviewer-side explainer for a PR. Summarizes the change, maps each part of the diff to the stated intent, flags code the intent doesn't explain, checks the PR template's claims against facts pulled from the diff, and notes leads on pre-existing bugs nearby for review-nearby. Use when asked to explain, or start reviewing, a PR by number.
user-invocable: false
disable-model-invocation: true
argument-hint: <run-id | pr-number>
---

# Review: explain PR $ARGUMENTS

**CLI path.** Use the stage spec's absolute `cli` field as `<cli>` and its `toolRoot` as `<root>`. For a direct call without a stage spec, use the caller's resolved paths or resolve this skill file's real path and take its plugin root two directories above the skill directory. Quote `<cli>` in commands. `<entry>` is the review command for the current installation (Claude plugin `/reviewkit:review`, manual Claude `/review`, or Codex `$review`).

You help the reviewer understand **why** each part of this change exists, and whether the author's description of it is true. You judge the code against the intent. You don't judge the tests: that's the auditor's job.

## 1. Workspace

**The run.** In a coordinated review, or as a background agent, `$ARGUMENTS` is a run id such as `42-3`: PR 42, its third run. It's **`<run>`** below, and **`<ws>`** is the run's own folder, `.review/pr-42/runs/3/`. Every file named below is in `<ws>`, and **`<N>`** is the PR number. Run on its own with a PR number, find the run with `"<cli>" status <N>`: use the newest `active` run, its id and its `workspace`. If the PR has no active run, start one with `"<cli>" run start <N>`.

Run `"<cli>" stage begin <run> explain` before reading the PR evidence, whether you are the coordinator or a background explainer. If it refuses, stop and say why. A second-opinion explainer that the coordinator sent with one named question skips this: its stage is already done.

Read these:
- `intent.md`
- `files.md`
- `signals.md`
- `source.diff`

Files that `files.md` lists under "Excluded (not shown)" are not in `source.diff`: the reviewer left them out. Don't explain them hunk by hunk. Name them as excluded where they bear on a claim, and open one only when a claim depends on it.

Use `callers.md` for source-only caller leads and the removed export and route candidates in `signals.md` when accounting for removed behaviour. Beyond changed files and listed callers, open at most `budget.limits.additionalFiles` additional non-test files (the stage spec's limit; five without a spec). State any resulting coverage limits, and record each with `evidence add` as kind `unchecked`, reason `limit`. Check `evidence list` before reading and record the excerpts your claims rest on (`<root>/skills/review-pr/evidence.md`).

Read source at the PR head with `git show <head from meta.json>:<path>`, and at the comparison base with `git show <base from meta.json>:<path>`. Never read through `refs/review/pr-<N>`: another run can move it to a newer push, and the diff you are explaining belongs to the recorded `head`.

Read `project.md` for project conventions and `org-misses.md` if present for examples of past review misses. For an older run without a project snapshot, use the repository's `.reviewkit/project.md` and skip its rule sections. Apply the rules under "Applicable review rules" in `signals.md` and include the triggering ID on each finding that uses one.

You don't need `plan.md`, `tests.diff` or any test file. Leave them closed: this skill runs alongside the planner, before anything has read a test.

## 2. Explain the change

Identify the stated intent, acceptance criteria, and out-of-scope work in `intent.md`. Include explicit expected paths when given and use the CLI's "Scope drift" section in `signals.md` to account for the extra paths. The renderer records the path-list mismatch, so reserve your findings for independently supported problems.

Read `<root>/skills/review-pr/categories.md`, including "Source links" and "Write findings as comments a developer can copy". Every Where location in the change map must be a verified GitHub commit/line link, including when this skill runs on its own.

1. **What it does.** At most 5 bullets, in product terms: what a user or the system now does differently. Not a file list.
2. **Change map.** Group the diff into logical changes, usually one per function or behaviour, not per hunk. Tie each one to what explains it:
   - an acceptance criterion (`AC2`)
   - a decision in the PR (`DEC-002`, or "Decisions & deviations")
   - a linked or referenced issue
   - mechanical support for one of those (a rename, a type, a wiring change)
   - **nothing**
3. **Not explained.** List every change that maps to nothing, with `path:line` at the head and one sentence on what it does. Don't guess at a reason. "The intent doesn't say why" is the finding. Leave out pure refactors that are obviously mechanical.

## 2b. Account for removed behaviour

Every block under `signals.md` "Removed behaviour" did something at the base. The change map explains what the PR adds; this step explains what it takes away, because a PR breaks things as often by what it stops doing.

For each block, read it at the base (`git show <base>:<path>`, around its line numbers), then answer:
1. **What it did, as effects.** Compare effects, not calls. When the removed line calls a helper, open that helper at the base and list everything it does: each cache it invalidates or writes, each request, each event it emits, each piece of state it sets. "Called `invalidateX()`" is a call; "made the list and the count refetch" is two effects. Go one level deep, and further only while the next call is ours and still unclear.
2. **What does it now, per effect:** the head `path:line` that takes over each effect. "Reappears in" is a lead, not proof: read it. An effect nothing takes over is dropped, even when its neighbour effect was replaced.
3. **In which situations:** for each effect, does the replacement run in *every* situation the old code ran in? Check the conditions the old code didn't depend on and the new one does. The new code may only run while the screen is mounted, while the socket is connected, for one tab, for one caller rather than all of them, or after a job runs. An answer that needs a qualifier ("yes, for mounted consumers", "yes, once connected", "except on first open") is **No**: the qualifier names the situation it misses.

**One row per effect**, not per block and not per theme. Merge rows only when they have the same effect and the same verdict. Only lines with no effect at all go in the single "Mechanical" row: types, imports, renamed variables, setters whose state was removed with them.

The **Verdict** cell starts with exactly one of these words, because `"<cli>" check-report` reads them:
- **Replaced**: every situation, same effect. No finding.
- **Fewer situations**: replaced only in some. A **Should fix** ("verify X") whose What happens names the situation the replacement misses and what the user sees then. A **Blocker** when the code alone shows the missed situation can happen in normal use.
- **Dropped on purpose**: the intent or a decision says so. Cite it.
- **Dropped, not explained**: a **Should fix**. With a reproducible scenario from the code alone, a **Blocker**.
- **Mechanical**: no effect.

Never write "verify", "check manually", "include in lifecycle check" or "finding below" as a verdict: those hide whether there's a gap. A comment saying another mechanism handles it now ("the broadcast refreshes this", "the parent invalidates it") is a claim to check, not an answer.

## 3. Check the PR's claims

Compare each claim the PR makes, in its template sections if it uses a template, or in its description otherwise, with `signals.md` and the diff. A claim the PR never makes is **unstated**: report only what the signals and the diff show for it.

| Claim | Check against |
|---|---|
| **Blast radius:** modules / callers | `callers.md`. Are there callers the author didn't name? Does any of them depend on the behaviour that changed? Read those call sites. |
| **Schema / migrations** | changed schema or migration files. Was a backfill, deploy ordering, rollback, or null-handling for existing rows needed but not mentioned? |
| **Config / env / feature flags** | `signals.md` Env vars. Is each new one documented where the project documents them (`.env.example` or similar), and does it have a safe default? |
| **Routes and permissions** | new routes, handlers or actions in the diff. Does each one check who may call it, the way the project's other routes do? |
| **Outbound sends** | new emails, SMS, webhooks or notifications. Are they behind whatever opt-out or gate the project uses? |
| **Project signals** | every other section of `signals.md`: these are the project's own rules, and a `>` note under one is a warning to check. |
| **Project claim checks** | any checks the project notes add. |
| **Decisions & deviations** | each decision is actually what the code does |

Verdict per row: **ok**, **mismatch** (the claim is false or incomplete; say what's missing), or **unstated**.

## 4. Turn uncertainty into checks

For each item in the PR's "Uncertainty" section, write one concrete check the reviewer can run or read: a file and line, a command, or a scenario. "None" is fine when the diff gives you no reason to doubt it. If it does give you a reason, say so.

## 5. Note what you saw nearby

While reading callers and the base, you may notice problems in code that looks older than this PR. Don't prove or draft them here: `review-nearby` does that next, together with the planner's notes. List each as a lead, one line with `path:line` and the failure you suspect. Leave out style, refactor wishes and third-party library behaviour.

## 6. Write `<ws>/explain.md`

Once it's written, run `"<cli>" stage done <run> explain` (not as a second-opinion explainer).

Tag every **finding** with one category from `<root>/skills/review-pr/categories.md` and follow its comment format. Spell out the scenario, evidence, consequence that justifies the category, and concrete action; don't reduce a finding to a label and location. The findings here are claim mismatches, removed behaviour that isn't fully replaced, risky unexplained code, and uncertainty checks that turned up a problem. For the explainer:
- **Blocker:** only a proven defect visible in the code. Examples: a new route with no permission check where every sibling has one, a query that reads another tenant's rows because it filters by ID alone, a send that skips the project's opt-out gate. The project notes may list more. Each needs `path:line`.
- **Should fix:** a false or incomplete claim, risky unexplained code, or a suspected defect you couldn't prove ("verify X").

The summary, the change map and the nearby leads aren't findings and get no tag.

```markdown
# PR #N: explanation
## What it does
- …
## Change map
| Change | Where | Explained by |
|---|---|---|
| Blank amount is rejected before any request | [src/pages/payment-form.tsx:120-138](https://github.com/OWNER/REPO/blob/HEAD_SHA/src/pages/payment-form.tsx#L120-L138) | AC1 |
## Removed behaviour
| What it did (base) | Now done by (head) | Same situations? | Verdict |
|---|---|---|---|
| Refetched the assigned badge after a claim ([path:line](https://github.com/OWNER/REPO/blob/BASE_SHA/path#Lline)) | Server broadcast ([path:line](https://github.com/OWNER/REPO/blob/HEAD_SHA/path#Lline)) | No: not while the socket is down or in a second tab | Fewer situations: Should fix, below |
## Not explained by the intent
1. **Should fix [M]: <behavior to verify>**
   **What happens:** …
   **Evidence:** …
   **Why ask before approving:** …
   **Fix:** …
## Claims vs. diff
| Claim | Diff shows | Verdict | Category (mismatches only) |
|---|---|---|---|
## Uncertainty → checks
- …
## Nearby leads
- `path:line`: <the failure you suspect, in one line> (or "none")
```

Keep it short; the reviewer reads it next to the diff.

When run on its own, your final message is "What it does" and "Change map", pasted in full, followed by the findings and the path. Don't reply with the path alone. Then, if `plan.md` exists or there are nearby leads, continue through `<entry> <N>`.

