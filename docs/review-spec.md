# ReviewKit review spec v0.1–v0.6

A review describes one GitHub pull request, commit, commit range or uncommitted change at one reviewed commit. The machine-readable contract is [review.schema.json](../spec/review.schema.json). See the [example review](../tests/fixtures/review.json).

| Field | Meaning |
| --- | --- |
| `specVersion` | Version of this interchange format |
| `reviewId` | Run ID scoped to the repository and target: `42-2` for a pull request, `commit-<sha12>-1` or `range-<base12>-<head12>-1` otherwise |
| `subject` | Repository in `owner/name` form, base SHA and head SHA. From v0.6, `kind` says what was reviewed: `pullRequest`, `commit`, `range` or `uncommitted`, and `pullRequest` (the PR number) is present exactly when `kind` is `pullRequest`. Earlier versions review pull requests only and always carry `pullRequest`. A commit's base is its first parent; a range's base is the merge base of its two ends. The optional HTTPS `origin` defaults to `https://github.com`. An incremental run uses the earlier reviewed head as its base |
| `phase` | `draft` after Phase A or `final` after Phase B |
| `mode`, `confirmedBy` | Interactive or headless, and the person who confirmed manual results when known |
| `level` | v0.5. The review level the run used: `lite`, `standard`, `deep` or `ultra`. `quick` appears only on runs from before Lite |
| `supersedes` | ID of the earlier review this incremental review builds on |
| `verdict` | Whether a Blocker exists, counts by category, highest finding risk (L with no active findings), tool and version, and model and independent-review details when known. v0.1 and v0.2 count disputed findings. v0.3 and later exclude them |
| `findings` | Structured findings, including any shown under **Also noted** in Markdown |
| `verification` | Required from v0.3. `checked` counts completed decisions and `refuted` counts disputed findings. `model` names the selected verifier (`null` when no configured model was independent of a claim's producers); every finding's verification comes from it. When verification never ran, `model` is absent and `notRun` gives the reason. `excluded`, when present, counts claims skipped for `unknownAttribution` and, once a verifier was selected, `modelOverlap`. Both counts must match the findings exactly |
| `provenance` | Author class, agent or session when known |
| `scope` | Expected paths and changed paths outside that scope, when measured |
| `coverage` | v0.4. `unchecked` lists work a stage did not do: its `stage`, `what`, `reason` (`limit`, `budget`, `blocked` or `headless`) and whether it was `required`. `complete` is false exactly when required work went unchecked. `budget`, when the run had a token budget, gives the soft `tokens` budget, input tokens `used` (null when unmeasured) and the `decision` taken when it was spent. From v0.5, `skipped` lists the stages the run did not run, each with its `stage` and the `reason` the report header gives; a Lite review lists every stage but the report and closeout |

A code finding carries its ID, category, risk, repository-relative path, inclusive one-based line range, short code quote, triggering rule and evidence. Evidence can be a claim for verification, proof such as a failing scenario, or red/green evidence with pinned base and head SHAs where the test fails on base and passes on head. `sourceModels` lists the models that raised the claim when known. `sourceStages` lists the stages whose output raised the finding when known: `plan`, `audit`, `explain`, `nearby`, `execute` or `report`. A finding without it is unattributed. `removedBehaviour` lists the 1-based rows of `explain.md`'s "Removed behaviour" table whose gap the finding covers, so a refuted finding can still account for its gap after the run is trimmed. A finding's optional `verification` records the verifier's model, outcome and reason. Disputed findings retain their original category in the export.

For code findings, the quote and line range refer to `subject.head`. The CLI checks that the quote occurs in the cited range, ignoring differences in whitespace. Keep quotes and evidence short and omit secrets. A push makes the review stale. Consumers should compare its head with the current PR head before acting on it.

Finding IDs stay the same when an incremental run matches the path, rule and whitespace-normalized quote to an unambiguous finding from its baseline. Exact line ranges break ties when the same excerpt appears more than once. The ID is unique within a review.

## Validation and versioning

Run `reviewkit check review ./review.json` for a standalone export. The validator checks the schema and cross-field rules such as ordered ranges, unique IDs and verdict counts. Pass a run ID to also check the recorded artifact pair and current findings in the repository.

Backward-compatible additions bump the minor version. Breaking changes bump the major version. Consumers should select the schema for the declared version and tolerate additive fields in versions they support. A draft and final export from the same run share a review ID. Consumers should use the final export when both are available.

## Local review inputs

`.reviewkit/org/rules.md` is Markdown with one level-two heading per rule. The heading is its stable ID and the body describes the check. Use IDs that start with a lowercase letter and contain lowercase letters, digits, or hyphens.

```markdown
# Organization review rules

## rollback
Verify the change can roll back safely. See the deployment policy.
```

In `.reviewkit/project.md`, use level-three headings for rule IDs under `## Review rules` and `## Rules by change type`. A change-type rule starts with a `Paths:` line, a `Signals:` line, or both. Each line takes comma-separated values in backticks. A path can be an exact repository-relative file, a directory ending in `/`, or a glob such as `db/migrations/**/*.sql`. A signal is the exact title of a configured diff signal. The finding's `rule` field uses the winning rule's ID prefixed with `org:`, `project:` or `change:`.

`.reviewkit/org/misses.md` is Markdown with one level-two heading per past miss. Use a short descriptive heading and summarize what slipped through, why the review missed it, and what would have exposed it. Include a link to the review or issue when available.

```markdown
# Past review misses

## Rollback lost pre-existing rows
The tests rolled back an empty database. A seeded-row rollback case would have shown the data loss.
```

`.reviewkit/org/non-findings.md` has the same format: one level-two heading per entry. The heading names what isn't a problem here, and the body says why, with a link to the decision or discussion when there is one. Headings must be unique, since a report refers to an entry by its exact heading. `reviewkit check config` reports an entry with no body or a repeated heading. Only the report and the verifier read the file: a finding matching an entry isn't raised again without new evidence ([Already settled](finding-lifecycle.md#already-settled)). ReviewKit suggests entries from points dismissed on two or more PRs, and leaves adding them to you ([Suggested non-findings](finding-lifecycle.md#suggested-non-findings)).

```markdown
# Non-findings

## Unawaited saves in one-off scripts
Scripts under `scripts/` exit right after the save, so nothing reads its result. https://github.com/acme/app/issues/88
```

Neither a non-finding nor a review thread the report didn't raise again is a finding, so `review.json` doesn't carry them; they appear only under **Also noted** in the Markdown.

## Expected scope

Add an `Expected paths` heading to the PR description or a linked closing issue, followed by a bullet list. Use the same repository-relative path syntax as rule selectors.

```markdown
## Expected paths

- `db/migrations/**`
- `tests/migrations/`
```

The PR description takes precedence. Without a PR section, linked closing issues that supply a list must agree. The CLI compares the list with the full diff from the PR merge base to the reviewed head, including removals and both sides of a rename. If no unambiguous list is available, the report says scope could not be checked and the export omits `scope`.

Earlier releases wrote v0.1 for unscoped reviews, v0.2 for scoped reviews and v0.3 with verification. v0.4 added `coverage`. v0.5 added `level` and `coverage.skipped`. New exports use v0.6, which adds `subject.kind` and makes `subject.pullRequest` PR-only, and otherwise follows v0.5, with `scope` present when measured. A scope mismatch produces one medium-risk **Should fix** with `rule: "scope:expected-paths"`. Its proof is the path-list comparison in `scope`. The finding has no source line or quote because a changed path may have been deleted or may be binary. It counts in the verdict and has a stable ID for the PR.
