# The Review Spec (`review.json`)

A review describes one pull request, commit, range, stack of pull requests or uncommitted change at one reviewed commit. The contract is [review.schema.json](../spec/review.schema.json) (stable `$id` on `raw.githubusercontent.com/MBrunoS/reviewkit/main/spec/`; it validates every supported version offline); an [example](../tests/fixtures/review.json) is in the tests. `reviewkit check review ./review.json` checks the schema and cross-field rules; pass a run ID to also check the run's files and findings. The current version is 0.9. Additive changes bump the minor version and breaking ones the major, so consumers should pick the schema for the declared version and tolerate unknown fields. A run's draft and final share a review ID; prefer the final. A push makes a review stale: compare its head with the PR's before acting on it.

## Fields

| Field | Meaning |
| --- | --- |
| `specVersion`, `reviewId`, `phase` | The format version; the run ID (`42-2`, `commit-<sha12>-1`); `draft` or `final` |
| `purpose` | `codeReview`, or `testing` for QA (v0.8+) |
| `subject` | Repository, base and head SHA, `kind` (`pullRequest`, `commit`, `range`, `stack`, `uncommitted`) and the PR number |
| `level`, `mode`, `supersedes` | `lite`, `standard` or `deep`; the run mode; the review an incremental one builds on |
| `verdict` | Whether a Blocker exists, counts by category, highest risk, tool, version, models. Disputed findings aren't counted |
| `findings` | Structured findings, including those under **Also noted**: ID, category, risk, path, inclusive 1-based lines at `subject.head`, a short quote, rule, evidence; optionally `sourceModels`, `sourceStages`, `removedBehaviour`, `pullRequest` (a stack review: the PR of the stack the finding is on), `verification`. IDs carry over between incremental runs when path, rule and quote match |
| `verification` | `checked` and `refuted` counts, the verifier `model`, `notRun`, and `excluded` claims |
| `scope`, `coverage` | Expected and outside paths; `unchecked` work, `complete`, `budget`, `skipped` stages with reasons |
| `title`, `summary`, `changes`, `readingGuide` | What the PR does, each change with `explainedBy` and its `locations`, and the ordered Read closely/Skim/Safe to skip entries |
| `manualChecks` | ID, title, risk, starting state, steps, expected and broken results, and a `result` (pending/pass/fail/skip, notes, checkedBy) |
| `presentation` | Everything else the report needs (header, stage notes, settled points…), so rendering needs no database |

The JSON is the delivery source; `report.md` is generated from it. Every Blocker and Should fix has title, what, reason and fix. `reviewkit render ./review.json` renders it; v0.1–v0.6 exports stay valid but can't be rendered standalone (`reviewkit report <run> --show` has their saved reports).

## Project inputs

`.reviewkit/org/rules.md` (one `##` heading per rule, the heading being its ID), `misses.md` and `non-findings.md` ([Configuration](configuration.md#project-notes-projectmd)) are read by reviews. A finding's `rule` is the winning ID prefixed `org:`, `project:` or `change:`.

**Expected scope.** An `## Expected paths` bullet list in the PR description (or a linked closing issue) lists the paths a PR may touch, in rule-selector syntax. The description wins; without a clear list scope isn't checked. A changed path outside the list gives one medium-risk **Should fix** with `rule: "scope:expected-paths"`.

## Delivery adapters

```sh
reviewkit export 42-2 --sarif --out review.sarif
reviewkit export ./review.json --github-check --out check.json
reviewkit export 42-2 --inline-review --publish    # external writes are explicit
```

**SARIF 2.1.0:** Blocker is error, Should fix warning, the rest note. **GitHub check:** verdict, counts and reading guide, always **neutral**; publishing needs `checks:write`. **Inline review:** a **pending** PR review for you to submit; findings it can't place on the current diff are refused. It never approves or requests changes. Publishing needs a checkout of the same repository and `gh` with write access.

## Testing reviews (v0.8, v0.9)

A [QA](running-the-app.md#qa-mode) run writes `purpose: "testing"`: a new version, because a v0.7 consumer would read its empty findings as a clean code review. v0.9 differs from v0.8 only in the Markdown view, and each renders its own layout.

| Field | Contract |
| --- | --- |
| `testing.cases` | The plan's cases, highest risk first: `id`, `title`, `risk`, `scenario` (Given/When/Then), `probe` (`confirmed`, `defect`, `inconclusive` or `notProbed`), `evidence`, `manualCheck` |
| `findings`, `changes`, `readingGuide` | Always empty: a defect is a case result |
| `verdict` | Present with zero counts, and meaningless: read `testing` and `manualChecks` |
| `coverage.skipped` | Explain, audit and nearby |

No view prints a verdict. `--github-check` makes a neutral check named "ReviewKit QA"; `--sarif` and `--inline-review` refuse it. Testing runs aren't code-review history: incremental reviews, finding lifecycle, estimates and stage yield ignore them.
