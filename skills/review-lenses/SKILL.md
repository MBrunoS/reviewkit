---
name: review-lenses
description: Run the configured security, data and migrations source-review passes for an existing Ultra review.
user-invocable: false
disable-model-invocation: true
---

# Review the enabled Ultra lenses

Use the stage spec's pinned base, head, inputs, and `lenses` array. Follow the shared output and untrusted-input rules. Inspect read-only source at the pinned revisions. Do not run PR code, contact external services, change state or data, or develop exploit instructions or proof-of-concept payloads.

Run a focused pass for each enabled lens, in the array's order. Follow changed paths to relevant owning code and validation, retaining the spec's total file limit across the passes.

- **Security:** Check whether changed boundaries enforce authorization, tenant isolation and input validation. Inspect handling of credentials, sensitive fields and output boundaries. Cite missing or misplaced controls and recommend repairs.
- **Data:** Inspect changed reads, writes and synchronization for invariant violations, transaction boundaries, stale updates, duplicate records, retry behavior and privacy of stored data.
- **Migrations:** Inspect schema and backfill changes for old and new application versions, upgrade and rollback order, existing rows, lost data, uniqueness, and locking or deployment risks.

Write `lenses.md` with exactly one level-two section per enabled lens, using its name from `lenses` as the heading, for example `## Security`. Under each heading, say which relevant area you reviewed or explain why the lens did not apply. State any actionable findings using the normal categories and source citations. Identify the affected behavior, consequence and repair. If a lens finds no actionable concern, say so. Record work you could not inspect as optional unchecked evidence, together with the reason. The report consolidates and deduplicates the findings. Leave the workspace intact and return the artifact path, finding counts and the model that did the work.
