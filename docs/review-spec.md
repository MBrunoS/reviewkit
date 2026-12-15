# ReviewKit review spec v0.1–v0.9

A review describes one pull request, commit, commit range or uncommitted change at one reviewed commit. The machine-readable contract is [review.schema.json](../spec/review.schema.json); see the [example review](../tests/fixtures/review.json).

| Field | Meaning |
| --- | --- |
| `specVersion` | Version of this format |
| `reviewId` | Run ID, unique per repository and target: `42-2` for a PR, `commit-<sha12>-1` or `range-<base12>-<head12>-1` otherwise |
| `subject` | Repository (`owner/name`), base and head SHA, optional `origin` (default `https://github.com`). From v0.6, `kind` (`pullRequest`, `commit`, `range` or `uncommitted`); `pullRequest`, the number, only for PRs |
| `phase` | `draft` before the run is finished, `final` after |
| `mode`, `confirmedBy` | Interactive or headless, and who confirmed manual results. A headless run finished without a person keeps `mode: headless` and has no `confirmedBy` |
| `level` | v0.5: `lite`, `standard` or `deep` (`quick` and `ultra` on older runs) |
| `supersedes` | ID of the review an incremental review builds on |
| `verdict` | Whether a Blocker exists, counts by category, highest risk, tool, version and models. From v0.3, disputed findings aren't counted |
| `findings` | Structured findings, including those shown under **Also noted** |
| `verification` | Required from v0.3. `checked` and `refuted` counts, the verifier `model` (`null` if none was independent), `notRun` if it never ran, and `excluded` claims (`unknownAttribution`, `modelOverlap`) |
| `provenance` | Author class, agent or session when known |
| `scope` | Expected paths and changed paths outside them, when measured |
| `coverage` | v0.4. `unchecked` work (`stage`, `what`, `reason`, `required`); `complete`, false when required work went unchecked; `budget` (`tokens`, `used`, `decision`). From v0.5, `skipped` stages with reasons |

A code finding has an ID, category, risk, path, inclusive 1-based line range at `subject.head`, a short quote (checked against the range), rule and evidence: a claim to verify, a proof, or red/green test evidence. Optional: `sourceModels`, `sourceStages`, `removedBehaviour` (rows of `explain.md`'s Removed behaviour table) and `verification`. IDs carry over between incremental runs when path, rule and quote match.

A push makes a review stale: compare its head with the PR's before acting on it.

## Validation and versioning

`reviewkit check review ./review.json` checks the schema and cross-field rules (ordered ranges, unique IDs, verdict counts). Pass a run ID to also check the run's recorded files and findings.

Additive changes bump the minor version; breaking changes bump the major. Consumers should pick the schema for the declared version and tolerate unknown fields. A run's draft and final share a review ID; prefer the final.

## Local review inputs

`.reviewkit/org/rules.md` has one level-two heading per rule. The heading is the rule's ID (lowercase letters, digits and hyphens, starting with a letter); the body describes the check.

```markdown
# Organization review rules

## rollback
Verify the change can roll back safely. See the deployment policy.
```

In `.reviewkit/project.md`, rule IDs are level-three headings under `## Review rules` and `## Rules by change type`. A change-type rule starts with a `Paths:` line, a `Signals:` line, or both, each with comma-separated values in backticks. A path is an exact file, a directory ending in `/`, or a glob such as `db/migrations/**/*.sql`. A signal is the exact title of a configured diff signal. A finding's `rule` is the winning ID prefixed with `org:`, `project:` or `change:`.

`.reviewkit/org/misses.md` has one level-two heading per past miss: what slipped through, why, and what would have caught it, with a link when there is one.

```markdown
# Past review misses

## Rollback lost pre-existing rows
The tests rolled back an empty database. A seeded-row rollback case would have shown the data loss.
```

`.reviewkit/org/non-findings.md` has the same format: the heading names what isn't a problem here, the body says why. Headings must be unique, since reports cite them. `reviewkit check config` reports an entry with no body or a repeated heading. How reviews use it: [Already settled](finding-lifecycle.md#already-settled).

```markdown
# Non-findings

## Unawaited saves in one-off scripts
Scripts under `scripts/` exit right after the save, so nothing reads its result. https://github.com/acme/app/issues/88
```

Settled points stay outside findings and the verdict; from v0.7 they're in `presentation`.

## Expected scope

Add an `Expected paths` heading with a bullet list to the PR description or a linked closing issue. Paths use the rule-selector syntax.

```markdown
## Expected paths

- `db/migrations/**`
- `tests/migrations/`
```

The PR description wins; otherwise linked issues must agree. Without a clear list, scope isn't checked. A changed path outside the list produces one medium-risk **Should fix** with `rule: "scope:expected-paths"` and no line or quote.

Version history: v0.1 unscoped, v0.2 scoped, v0.3 verification, v0.4 `coverage`, v0.5 `level` and `coverage.skipped`, v0.6 `subject.kind`, v0.7 complete content (below), v0.8 testing reviews, v0.9 the same with a QA report that leads with what to do (below).

## Complete review content (v0.7)

The JSON is the delivery source; `report.md` is generated from it (`report-prose.json` is an authoring input). Every v0.7 review carries:

| Field | Contract |
| --- | --- |
| `title` | Reviewed change's title |
| `summary` | What the PR does, as Markdown bullet bodies |
| `changes` | Each has `change`, `explainedBy` and non-empty `locations`: `path`, inclusive `startLine`/`endLine`, and `revision` (`head` or `base`) |
| `readingGuide` | Ordered Read closely/Skim/Safe to skip entries per path, with flags and evidence. A file with a finding is Read closely |
| `manualChecks` | ID, title, risk, kind, starting state, steps, expected and broken results, and a `result` (pending/pass/fail/skip, notes, checkedBy) |
| `presentation` | Everything else the report needs (header, stage notes, scope, exclusions, settled points, explainer disagreements, usage…), so rendering needs no database or stage file |

Every Blocker and Should fix has **title, what, reason and fix**, disputed ones included. Disputed findings stay in the JSON but produce no adapter findings or asks.

```sh
reviewkit render ./review.json
reviewkit render ./review.json --out ./report.md
reviewkit closeout ./review.json
reviewkit closeout 42-2
```

v0.1–v0.6 exports stay valid but lack the prose to render standalone, so `render` and `export` refuse them. Their saved reports are still available with `reviewkit report <run> --show`.

### Schema URL and compatibility

The schema's stable `$id` is [review.schema.json](https://raw.githubusercontent.com/MBrunoS/reviewkit/main/spec/review.schema.json). It validates every supported version offline. 1.0 will follow once adapters settle which fields they use.

Fixtures, each with a matching Markdown file tested byte for byte: [PR](../tests/fixtures/reviews-v0.7/pr.json), [commit](../tests/fixtures/reviews-v0.7/commit.json), [Lite](../tests/fixtures/reviews-v0.7/lite.json), [final hand-off with results](../tests/fixtures/reviews-v0.7/final-handoff.json).

### Delivery adapters

```sh
reviewkit export 42-2 --sarif --out review.sarif
reviewkit export ./review.json --github-check --out check.json
reviewkit export ./review.json --inline-review --out pending-review.json
# External writes are explicit:
reviewkit export 42-2 --github-check --publish
reviewkit export 42-2 --inline-review --publish
```

- **SARIF 2.1.0:** Blocker is error, Should fix warning, the rest note. Advisory, not an approval.
- **GitHub check:** verdict, counts and reading guide; always **neutral**. Publishing needs an App or Actions token with `checks:write`.
- **Inline review:** a **pending** PR review for you to submit. Findings it can't place on the current diff are refused. It never approves or requests changes.

Publishing needs a checkout of the same repository and `gh` with write access. GitHub references: [pending reviews](https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request), [check runs](https://docs.github.com/en/rest/checks/runs#create-a-check-run), [SARIF support](https://docs.github.com/en/code-security/reference/code-scanning/sarif-files/sarif-support).

## Testing reviews (v0.8, v0.9)

A [QA mode](testing-a-change.md) run tests a change without reviewing its code, and writes v0.9 (v0.8 before the QA report was reordered; both stay valid and each renders its own layout, so a saved v0.8 `report.md` still matches). The two differ only in the Markdown view. Where the text below says v0.8, it holds for v0.9 too. A v0.9 report reads: the outcome line, **Failed**, **Needs you** (each pending manual check with what to expect and the cases it covers), **What was tried** (one line per probed case, with what the probe showed), **Checked by hand**, **Not tested** (each case with its reason), **What it should do**, and coverage. A case's Given/When/Then stays in `review.json` and the TUI. Both are v0.7 plus a required `purpose` (`codeReview` or `testing`). Code reviews stay v0.7. It's a new version, not an optional field, because a v0.7 consumer would read a testing review's empty findings as a clean code review, so it must refuse v0.8 and v0.9 instead.

| Field | Contract |
| --- | --- |
| `testing.cases` | The plan's cases, highest risk first: `id` (C1, C2…), `title`, `risk`, `scenario` (Given/When/Then), `probe` (`confirmed`, `defect`, `inconclusive` or `notProbed`), `evidence` (required unless `notProbed`), and `manualCheck` |
| `findings` | Always empty: a defect is a case result |
| `verdict` | Present with zero counts, and meaningless: read `testing` and `manualChecks` |
| `summary` | What the change should do |
| `changes`, `readingGuide` | Empty |
| `level` | `standard` or `deep` |
| `manualChecks`, `presentation`, `coverage` | As in v0.7. `coverage.skipped` lists explain, audit and nearby |

No view of a testing review prints a verdict. `export --github-check` makes a neutral check named "ReviewKit QA". `--sarif` and `--inline-review` refuse it: an empty SARIF upload reads as clean. Fixtures: [draft](../tests/fixtures/reviews-v0.9/testing.json), [final with results](../tests/fixtures/reviews-v0.9/testing-final.json) (the v0.8 layout: [draft](../tests/fixtures/reviews-v0.8/testing.json), [final](../tests/fixtures/reviews-v0.8/testing-final.json)).

Testing runs aren't code-review history: incremental reviews, finding lifecycle, estimates and stage yield ignore them.
