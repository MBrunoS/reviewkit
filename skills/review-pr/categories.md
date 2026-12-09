# Finding categories

Every finding from `review-explain`, `review-nearby`, `review-audit`, `review-execute` and `review-pr` gets exactly one category. The category says **what the reviewer should do**. Risk (H/M/L) only orders findings inside a category.

The whole review is advisory. "Blocker" means *the tool recommends requesting changes*; nothing here ever blocks a merge.

| Category | Means | Reviewer action |
|---|---|---|
| **Blocker** | Evidence that the change is wrong or unsafe. | Request changes |
| **Should fix** | The change may be right, but it isn't proven, or its description isn't true. | Ask before approving. The author may waive it with a stated reason. |
| **Test improvement** | Tests exist and cover the risk, but they could be stronger. | The author's call. Non-blocking. |
| **Follow-up** | Real, but not this PR's job. | File separately |

## Blocker: the evidence bar

A Blocker needs **proof**: a concrete failing scenario tied to `path:line`, a revert-check result, or a quoted line of code showing the defect. Typical Blockers:

- A bug in the PR's own code, with the input that triggers it.
- A tenancy or permission hole: a query not scoped to the caller's tenant or user, or a permission check missing.
- An outbound send (email, SMS, webhook) that skips the project's opt-out or gate.
- Existing rows break after a schema change, or a needed backfill is missing.
- A rule the project notes (`.reviewkit/project.md`) name as a Blocker.
- An acceptance criterion the code demonstrably doesn't meet.

**A suspicion is never a Blocker.** "This might double-charge", without a proven path, is a **Should fix** phrased as "verify X". Crying wolf is the fastest way to lose reviewers' trust.

## Should fix

- An H-risk plan case with no test, a test only at the wrong level (a UI test mocking the server can't prove a server rule), or a test that still passes with the change reverted.
- A new test that claims to test the change but still passes with the change reverted, and isn't a deliberate negative control.
- A required device platform that nobody ran. When the PR has no Mobile section, "no device evidence" is still a Should fix, but at M risk.
- Behaviour the PR removed that nothing replaces, or that is replaced only in some of the situations the old code covered (the screen open, the connection up, one tab, one caller).
- Code the intent doesn't explain, when it carries risk. Mechanical or harmless unexplained code is a Test improvement, or gets left out.
- A template claim that's false or incomplete. For example, "Schema: none" when the schema changed, or a Blast radius that misses a caller depending on the changed behaviour.
- A suspected defect without proof ("verify X").

## "Check manually" is not a category

Manual checks (`manualChecks`, rendered under "Check manually" with their checklist, kind web, device or staging) hold only what **a person has to observe**: how a screen looks or behaves, a flow on a device, something only staging can show. They are not a place to park a gap.

When reading the code, a test result or a probe already shows that something isn't handled in some situation, that's a finding (Should fix at least), even if a person could also confirm it by hand. "No test covers this H case" is a Should fix. "The replacement doesn't run while the socket is down" is a Should fix or a Blocker. Add the manual step to the finding's Fix if it helps; don't move the finding into "Check manually".

## Test improvement

- An H-risk plan case a test proves at the right level, but only partly: a situation, input or path of it left out. Name what's left out and the test to add.
- Weak patterns from the audit list: asserting the mock, a tautology, snapshot spam, sleeps.
- Partial assertions on an M or L case.
- Missing M or L plan cases.
- A test that only `crashed` after the revert, when other tests already prove the behaviour.

## Follow-up

- Pre-existing bugs found nearby, with drafts in `issues/`.
- Gaps the PR explicitly scoped out.
- Third-party problems are never findings. See the audit skill.

## Mixed findings

One finding, one category: use the **most severe category the evidence supports**.
- An untested path with a *proven* bug is a Blocker.
- The same path with only a *suspected* bug is Should fix.

Mention the other side in a few words. Don't list the finding twice.

## Source links

Every **Where** location in a change map or the final "How it's built" table is a Markdown link to GitHub source at the reviewed commit, with the full repository-relative `path:line` as its label. Use the repository URL from `intent.md` (remove `/pull/N`) and `head` from `meta.json`: `[src/routes/tasks.ts:120](https://github.com/OWNER/REPO/blob/HEAD_SHA/src/routes/tasks.ts#L120)`. Substitute the actual repository and full 40-character SHA; never leave placeholders or use a moving branch like `main`. A head GitHub doesn't have is the exception: uncommitted work (a local snapshot, never pushed), or a commit or range not pushed yet. A GitHub link to it can't resolve, and `check report` refuses it. Write each location there as the full path and lines in backticks, `` `src/routes/tasks.ts:120` `` (or `:120-124`), and link only removed code, at the base commit.

Verify the line against `git show <head>:<path>`, rather than the local checkout or a diff's line number. For a deleted file or removed code, use `base` and its line, and say "removed" in the Change column. Encode URL path segments when needed. A range uses `path:120-138` and `#L120-L138`; several locations each get a link, separated by commas. Use the same links for code evidence in findings so a copied comment keeps its evidence.

## Write findings as comments a developer can copy

Each finding must make sense on its own, without the plan, another finding, or the category heading. Title it with the behavior or consequence ("A user can delete another organization's task"), not reviewer shorthand ("Tenant guard gap"). Write complete sentences in plain language; explain technical terms when they are needed. Name the input or user action, the affected behavior, and the consequence. Avoid unexplained phrases such as "asserts the mock", "still-passes", "H-risk case", or "invariant drift".

For **Blocker** and **Should fix**, use a numbered item with a short title and these four fields. Each says one thing, in one or two plain sentences, and none repeats another; the TUI and a posted finding show them in the order What, Why, Where, Fix, Evidence:

- **What happens** (`what`): what is wrong: the trigger and what goes wrong, in one or two plain sentences. For an unverified risk, say what is unknown; don't describe a suspected bug as reproduced. Don't restate the evidence here.
- **Evidence** (the finding's `evidence`): a GitHub source link and what that code does, a test failure, or a command and its observed result. A location alone doesn't explain the problem. This is the only place for the proof: the other fields don't repeat it.
- **Why this is a blocker** (`reason`): why it matters to the person or the user (data, security, money, a broken promise), in one or two sentences, enough to justify requesting changes. For Should fix, use **Why ask before approving:** and explain the risk or missing proof. "High risk" or "no test" is not a reason by itself.
- **Fix** (`fix`): the concrete change, in one or two sentences: the smallest code change or verification step, and the expected result. For a suspected defect, ask for a test or check that will settle it; don't demand a speculative implementation change.

Use the same four questions for **Test improvement** and **Follow-up**, in a shorter paragraph if sufficient. Explain why the test is optional or why the bug belongs in a separate issue. Include enough context to copy the finding directly into a PR comment or issue; never refer to "the case above" or a plan ID. Keep **Also noted** entries short but include the consequence and action, not just a label and location.

Over the caps, the report moves a finding to **Also noted**; it never drops one. The report and Lite read `finding-examples.md` for a worked Blocker and Should fix, and the caps.
