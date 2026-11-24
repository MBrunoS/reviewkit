# Complete review JSON and delivery (#115)

Stacked on #116. Preserve ReviewKit's focus, consolidated review and manual
testing pillars. Export complete v0.7 reviews, then derive every delivery view
from that export without a database or transient stage files.

## Contract and implementation order

1. Export summary bullets, structured changes with pinned locations, the
   script-assigned reading guide, manual checks and results. Every Blocker
   and Should fix includes title, what, reason and fix, including overflow.
   Carry the remaining presentation notes so no prose is lost. Validate
   schema and cross-field consistency; continue reading v0.1–v0.6 records.
2. `reviewkit render <review.json> [--out <file>]` is the same pure rendering
   function run production uses. Legacy JSON without prose cannot be made
   complete by guessing; its saved report remains readable through --show.
3. `reviewkit closeout <run|file>` prints fixed verdict, active asks and the
   full report location. Finish relays these lines instead of rewriting the
   report. --post continues to send the full Markdown view.
4. `reviewkit export <run|file> --sarif|--github-check|--inline-review` emits
   adapter payloads. Publishing a neutral check or pending review requires
   explicit --publish; inline publishing verifies current head and diff
   locations. SARIF includes active findings, pinned revision, encoded file
   paths and stable fingerprints. All adapters preserve advisory semantics.
5. Add opt-in SARIF upload and neutral check to the headless composite Action.
   Document permissions and fork limitations. Publish a stable schema $id,
   v0.7 examples and compatibility promise. Keep 1.0 for after field use.

## Verification and boundaries

Use TypeScript in scripts/review, Vitest behavior tests in tests/unit/review,
examples in tests/fixtures/reviews-v0.7 and user docs in docs. Follow existing
two-space, single-quote, no-semicolon code. No new dependencies. Tests must
prove standalone render equality and adapter payload semantics, including
all categories, disputed findings, local subjects, pending/manual results,
stale heads and invalid locations. Run pnpm test, pnpm typecheck, pnpm build
and git diff --check. Do not submit a PR review, post findings or create a
check on real PRs merely to test the adapter. Deferred live measurements
belong exclusively in the #79 tracking comment.

## Verification

- `pnpm typecheck`, `pnpm build` and `git diff --check` pass.
- Full regression suite: 920 passed, 4 skipped, 2 known baseline failures
  (Bun's removed-symbol classification and the directory-output hashing-error
  assertion), already reproduced against untouched HEAD during #114.
- Final focused source/renderer/adapter tests pass, including the additional
  scope-prose regression and run-bound export integrity checks.
- Every v0.7 example renders byte-for-byte without a database. Tests execute
  the Action's actual export/summary shell scripts and mock GitHub publishing,
  including stale-head and wrong-host refusal and omitted submission event.
- Exported SARIF validates against the official OASIS 2.1.0 schema using an
  isolated draft-04 validator; no project dependency was added.
- Deferred live measurements are tracked only in the [#79 comment](https://github.com/MBrunoS/reviewkit/issues/79#issuecomment-6981882094).
