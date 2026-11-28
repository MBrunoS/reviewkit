# ReviewKit review spec v0.1–v0.8

A review describes one GitHub pull request, commit, commit range or uncommitted change at one reviewed commit. The machine-readable contract is [review.schema.json](../spec/review.schema.json). See the [example review](../tests/fixtures/review.json).

| Field | Meaning |
| --- | --- |
| `specVersion` | Version of this interchange format |
| `reviewId` | Run ID scoped to the repository and target: `42-2` for a pull request, `commit-<sha12>-1` or `range-<base12>-<head12>-1` otherwise |
| `subject` | Repository in `owner/name` form, base SHA and head SHA. From v0.6, `kind` says what was reviewed: `pullRequest`, `commit`, `range` or `uncommitted`, and `pullRequest` (the PR number) is present exactly when `kind` is `pullRequest`. Earlier versions review pull requests only and always carry `pullRequest`. A commit's base is its first parent; a range's base is the merge base of its two ends. The optional HTTPS `origin` defaults to `https://github.com`. An incremental run uses the earlier reviewed head as its base |
| `phase` | `draft` after Phase A or `final` once the run is finished |
| `mode`, `confirmedBy` | Interactive or headless, and the person who confirmed manual results when known. A headless run finished without a person's confirmation (#158) keeps `mode: headless` in its final review, with no `confirmedBy`; one a person confirmed carries `mode: interactive` and `confirmedBy` |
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

A settled non-finding or review thread stays outside findings and the verdict. From v0.7, presentation.settled carries it so every view can render Also noted without transient files.

## Expected scope

Add an `Expected paths` heading to the PR description or a linked closing issue, followed by a bullet list. Use the same repository-relative path syntax as rule selectors.

```markdown
## Expected paths

- `db/migrations/**`
- `tests/migrations/`
```

The PR description takes precedence. Without a PR section, linked closing issues that supply a list must agree. The CLI compares the list with the full diff from the PR merge base to the reviewed head, including removals and both sides of a rename. If no unambiguous list is available, the report says scope could not be checked and the export omits `scope`.

Earlier releases wrote v0.1 for unscoped reviews, v0.2 for scoped reviews and v0.3 with verification. v0.4 added `coverage`. v0.5 added `level` and `coverage.skipped`. v0.6 added `subject.kind` and makes `subject.pullRequest` PR-only, and otherwise follows v0.5, with `scope` present when measured. New exports use v0.7, described below. A scope mismatch produces one medium-risk **Should fix** with `rule: "scope:expected-paths"`. Its proof is the path-list comparison in `scope`. The finding has no source line or quote because a changed path may have been deleted or may be binary. It counts in the verdict and has a stable ID for the PR.

## Complete review content (v0.7)

The JSON is the delivery source. `report-prose.json` remains an authoring input; report.md is its generated view. Every v0.7 review carries:

| Field | Contract |
| --- | --- |
| `title` | Reviewed change's title |
| `summary` | What this PR does, as an array of Markdown bullet bodies |
| `changes` | Each change has `change`, `explainedBy` and non-empty `locations`. A location has repository-relative `path`, inclusive `startLine`/`endLine`, and `revision` (`head` or `base`) pinned through subject's SHAs |
| `readingGuide` | Ordered Read closely/Skim/Safe to skip entries from the script: path, kind, first line, head/base, changed-line count, risk/removal/exclusion flags, the net lines a removal takes away (`removedLines`, optional), group, evidence and optional why. Paths are unique; every Skip entry has evidence; a file with a finding requires Read closely. `removed` means the file is deleted or a hunk takes lines away (it removes more non-blank lines than it adds); an edit in place that keeps the line count is not a removal |
| `manualChecks` | Checks with ID, title, risk, kind, starting state, steps, expected result and broken condition. Every check retains a `result` with status pending/pass/fail/skip, notes and optional checkedBy. Completed checks remain in the JSON; only pending/skipped checks appear under Check manually |
| `presentation` | Remaining self-contained report inputs: header, stageNotes, scopeUnknown, exclusions, localHead, mechanical-change notes, Verified/Checked by hand notes, settled points, explainer disagreements, usage and the optional trivial line. No database lookup or transient stage file is needed |

Every Blocker and Should fix has **title, what, reason and fix**, including disputed findings and those past the Markdown caps. Other categories may carry the same fields. Generated scope findings carry complete prose even though they have no source location. Disputed findings remain in the source, but do not produce active adapter findings or asks.

```sh
reviewkit render ./review.json
reviewkit render ./review.json --out ./report.md
reviewkit closeout ./review.json
reviewkit closeout 42-2
```

The run and standalone command use the same renderer. `check review` validates the source and, for a run, its binding and rendered artifacts. `check report` validates the view and its equality with v0.7 JSON. Stages read JSON instead of reading Markdown back. Finish relays the fixed CLI closeout: verdict, active asks, report path and full-report command. `--post` still publishes the full Markdown view after explicit authorization.

Legacy v0.1–v0.6 exports remain valid. They lack enough prose for standalone rendering, so render/export return a clear error instead of inventing missing content. Their saved reports remain available through `reviewkit report <run> --show`.

### Schema URL and compatibility

The schema's stable `$id` is [review.schema.json](https://raw.githubusercontent.com/MBrunoS/reviewkit/main/spec/review.schema.json). It validates every supported declared version locally; validation does not require network access. Consumers select the declared specVersion and tolerate additive fields. Additive changes use minor versions; breaking changes require a major version. v0.7 is the complete pre-1.0 contract; declaration of 1.0 follows adapter field use.

Examples double as render fixtures: [PR](../tests/fixtures/reviews-v0.7/pr.json), [commit](../tests/fixtures/reviews-v0.7/commit.json), [Lite](../tests/fixtures/reviews-v0.7/lite.json), and [final hand-off with results](../tests/fixtures/reviews-v0.7/final-handoff.json). Each has a matching Markdown fixture tested byte-for-byte.

### Delivery adapters

```sh
reviewkit export 42-2 --sarif --out review.sarif
reviewkit export ./review.json --github-check --out check.json
reviewkit export ./review.json --inline-review --out pending-review.json
# External writes are explicit:
reviewkit export 42-2 --github-check --publish
reviewkit export 42-2 --inline-review --publish
```

SARIF 2.1.0 maps Blocker to error, Should fix to warning, and Test improvement/Follow-up to note. Rules use the finding's rule ID; locations use encoded repository-relative paths and head line ranges. The export records the reviewed revision and stable finding fingerprints. Scope findings have no fabricated source location. GitHub displays code-scanning annotations only where its PR diff and code-scanning support allow them; results are advisory evidence, not an approval.

The check's summary contains the verdict, counts and reading guide. Its conclusion is always **neutral**. Publishing needs an appropriate GitHub App/Actions token with checks:write; a personal token is not sufficient for the Checks API. The inline adapter omits event, creating a **pending** PR review for the reviewer to edit and submit. It verifies an open PR's current head and actual right-side diff ranges first; stale or unplaceable findings are refused rather than silently dropped. Scope findings go in the review body. It never submits, approves or requests changes automatically. Publishing must run from a checkout whose origin matches the JSON repository and host, with gh authentication and the appropriate write permission; unpublished local heads cannot be published.

GitHub contracts: [pending reviews](https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request), [neutral checks and permissions](https://docs.github.com/en/rest/checks/runs#create-a-check-run), and [SARIF support](https://docs.github.com/en/code-security/reference/code-scanning/sarif-files/sarif-support). Deferred live measurements have one tracker: [the #79 comment](https://github.com/MBrunoS/reviewkit/issues/79#issuecomment-6981882094).

## Testing reviews (v0.8)

A [QA mode](testing-a-change.md) run tests a change without reviewing its code. Its review is v0.8. v0.8 is v0.7 plus a required `purpose`: `codeReview` or `testing`. ReviewKit writes v0.8 only for testing reviews, and code reviews stay v0.7. The version is bumped, not extended with an optional field, because a v0.7 consumer tolerates fields it doesn't know: it would read a testing review's empty findings as a clean code review. A consumer that doesn't know v0.8 refuses instead.

A testing review (`purpose: "testing"`) carries:

| Field | Contract |
| --- | --- |
| `testing.cases` | The plan's cases, highest risk first. Each has a unique `id` (C1, C2, …), `title`, `risk`, `scenario` (Given/When/Then in words) and `probe`: `confirmed`, `defect`, `inconclusive` or `notProbed`. `evidence`, what the probe showed, is required unless `notProbed`. `manualCheck` names the M-check a person uses for the case |
| `findings` | Always empty: a probe's defect is a case result, and a failed manual check stays a check |
| `verdict` | Present for every reader, with zero counts. It carries no meaning for a testing review: read `testing` and `manualChecks` instead |
| `summary` | What the change should do, as plain bullets |
| `changes`, `readingGuide` | Empty |
| `level` | `standard` or `deep` |
| `manualChecks`, `presentation`, `coverage` | As in v0.7. `coverage.skipped` lists explain, audit and nearby |

No view of a testing review prints a verdict: the report, `render`, `closeout` and the check all say it is not a code review. `export --github-check` produces a neutral check named "ReviewKit QA", separate from the code review's check. `--sarif` and `--inline-review` refuse a testing review: an empty SARIF upload reads as clean and can close earlier alerts, and inline comments need code findings. Examples: [draft](../tests/fixtures/reviews-v0.8/testing.json) and [final with results](../tests/fixtures/reviews-v0.8/testing-final.json), each with its Markdown view.

Testing runs stay out of code-review history. Incremental reviews, reviewed-head checks, finding lifecycle, Lite escalation, estimates and stage yield ignore them.
