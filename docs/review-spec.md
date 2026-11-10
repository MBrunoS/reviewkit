# ReviewKit review spec v0.1

A review describes one GitHub pull request at one reviewed commit. The machine-readable contract is [review.schema.json](../spec/review.schema.json). See the [example review](../tests/fixtures/review.json).

| Field | Meaning |
| --- | --- |
| `specVersion` | Version of this interchange format |
| `reviewId` | Run ID scoped to the repository and pull request |
| `subject` | Repository in `owner/name` form, PR number, base SHA and head SHA. The optional HTTPS `origin` defaults to `https://github.com`. An incremental run uses the earlier reviewed head as its base |
| `phase` | `draft` after Phase A or `final` after Phase B |
| `mode`, `confirmedBy` | Interactive or headless, and the person who confirmed manual results when known |
| `supersedes` | ID of the earlier review this incremental review builds on |
| `verdict` | Whether a Blocker exists, counts by category, highest finding risk (L with no findings), tool and version, and model and independent-review details when known |
| `findings` | Structured findings, including any shown under **Also noted** in Markdown |
| `provenance` | Author class, agent or session when known |
| `scope` | Expected paths and changed paths outside that scope, when measured |

A finding carries its ID, category, risk, repository-relative path, inclusive one-based line range, short code quote, triggering rule and evidence. Evidence can be a claim for verification, proof such as a failing scenario, or red/green evidence with pinned base and head SHAs where the test fails on base and passes on head. A finding can also carry an independent verifier's model and outcome.

The quote and line range refer to `subject.head`. The CLI checks that the quote occurs in the cited range, ignoring differences in whitespace. Keep quotes and evidence short and omit secrets. A push makes the review stale. Consumers should compare its head with the current PR head before acting on it.

Finding IDs stay the same when an incremental run matches the path, rule and quote to an unambiguous finding from its baseline. Exact line ranges break ties when the same excerpt appears more than once. The ID is unique within a review.

## Validation and versioning

Run `reviewkit check-review ./review.json` for a standalone export. The validator checks the schema and cross-field rules such as ordered ranges, unique IDs and verdict counts. Pass a run ID to also check the recorded artifact pair and current findings in the repository.

Backward-compatible additions bump the minor version. Breaking changes bump the major version. Consumers should select the schema for the declared version and tolerate additive fields in versions they support. A draft and final export from the same run share a review ID. Consumers should use the final export when both are available.
