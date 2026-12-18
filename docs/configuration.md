# Configuration

Three optional files in two layers; no setting lives in both.

| Layer | File | Decides | Written by |
| --- | --- | --- | --- |
| Your settings | `~/.config/reviewkit/settings.json` | Optional stages, subagents, models, budgets, retention | You (or `s` in the [TUI](tui.md#settings-and-doctor)) |
| Project notes | `<repo>/.reviewkit/project.md` | What the agents should know about this project | Set-up, then the maintainers |
| Project config | `<repo>/.reviewkit/config.json` | What the scripts need: path kinds, diff signals, test-runner overrides | Set-up, then the maintainers |

`run start` reads all three from your checkout, not the PR, and saves what it read: edits mid-review don't change a running review.

## Your settings

```json
{
  "subagents": true,
  "liteFastApproval": false,
  "stages": {
    "nearby": true, "verifyFindings": true, "revertCheck": true, "execute": true, "handoff": true
  }
}
```

These are the defaults. The file lives in `$REVIEWKIT_CONFIG_DIR`, else `$XDG_CONFIG_HOME/reviewkit`, else `~/.config/reviewkit`. Change it by editing the file, with `s` in the [TUI](tui.md#settings-and-doctor), or by piping a patch into `reviewkit settings set --json` (`null` clears a value). `reviewkit settings` prints what a review here will run, and why each stage that's off is off. Plan, explain, audit and the report always run.

| Field | Off means |
| --- | --- |
| `subagents` | Explain and nearby run in the main session. No finding verification |
| `stages.nearby`, `stages.verifyFindings` | No search for pre-existing bugs; unproven findings aren't independently checked |
| `stages.revertCheck` | No revert check |
| `stages.execute`, `stages.handoff` | No running-app probes, or no hand-off. Manual checks are still written |
| `liteFastApproval` | No quick-approval line on auto-routed Lite reviews |

- **`planReviews`** (default 3, at least 1): how many reviews ReviewKit may run at once on one host while it bills your plan. At the limit the TUI asks before starting another. An API key has no limit ([Who pays](../README.md#good-to-know)).
- **`rates`:** the absolute path of a rates file; `run start` then adds an API-equivalent amount to its estimate ([Measuring](measuring.md#cost-in-money)).
- **`models`:** each host has four. `inherit` uses the session's model.

  | Setting | Used for | Claude | Codex |
  | --- | --- | --- | --- |
  | `explain` | A candidate model for the finding verifier | `sonnet` | `gpt-6-luna` |
  | `explainDeep` | The explainer at Deep | `opus` | `gpt-6.1-sol` |
  | `nearby` | The nearby search | `haiku` | `gpt-6-luna` |
  | `verify` | The finding verifier | `haiku` | `gpt-6-luna` |

- **`retention`:** with no limits every finished review is kept. `retention.perPr` keeps the newest N per PR, `retention.days` expires older ones, and `retention.unfinishedDays` (default 7) is how long an unfinished run may sit idle before it's finished (if delivered) or abandoned. Starts apply it; `reviewkit cleanup --retention [--dry-run]` applies it now.

### Budgets

`budget` bounds optional work, settled when a review starts. `budget.limits` caps investigation, and the CLI tells each stage its limits; a stage ranks by risk, stops at its limit and records the rest as unchecked. They are instructions, since nothing can count the files an agent opens.

| Field | Default | Meaning |
| --- | --- | --- |
| `budget.limits.additionalFiles`, `.leads`, `.probes`, `.checks` | 5, 2, 6, 8 | Extra non-test files a stage may open; leads investigated; cases execute probes; checks the hand-off prepares |
| `budget.limits.intentChars`, `.signalsChars`, `.callersChars`, `.callerCandidates`, `.commentsChars` | 12000, 16000, 8000, 40, 12000 | Caps `run start` enforces on the inputs. A cut shows a notice and is listed under Not checked |
| `budget.limits.<level>` | `lite`: `{ "additionalFiles": 2 }`, `standard`: `{ "additionalFiles": 3, "leads": 1 }` | Per-level overrides |
| `budget.tokens.<level>` | `lite`: 200000 | A soft input-token budget. Unset: no budget and no mid-review measurement |
| `budget.headless` | `skip-optional` | Only for runs left by an older ReviewKit |

A limit of `0` means none of that kind of optional work. At a token budget a running stage can overshoot, and unmeasurable usage doesn't stop a review. When it's spent with optional work left, the run stops for you: in the TUI, `r` on the running screen asks, and `c` raises the budget by another budget's worth or `f` stops optional work; or run `reviewkit budget <run> --continue <tokens>` or `--finish`. Only nearby and execute are stopped. Plan, explain, audit and the report always run, and proven findings always reach the report. The header's **Review budget**, **Incomplete** and **Not checked** lines say what happened.

## Project notes (`project.md`)

Prose that every stage reads on every review, so keep it short (about 80 lines). It adds to the skills' generic rules; it never replaces them. Every rule cites the file or doc it comes from.

| Section | Read by | Holds |
| --- | --- | --- |
| Where things live | every stage | Apps and packages, where routes and permissions are defined, the schema |
| Risk paths | `run start` (routing) | One backticked regex per bullet, such as `^src/outbound/`. A match selects Deep |
| Shared paths | `run start` (routing) | Same format. A match needs at least Standard |
| Not shared | `run start` (routing) | Same format. Removes the built-in directory match for those paths |
| Review rules | `run start`, which puts the rules that apply in `signals.md` | Project-wide rules, by ID (below) |
| Rules by change type | `run start`, which puts the rules that apply in `signals.md` | Rules for when a matching path or signal changes |
| Risk checklist | plan | Rows for the planner's table in this project's terms |
| Test levels | plan, audit | The project's kinds of test, and which ones CI runs |
| Claim checks | explain | Project-specific claims to verify |
| Blockers specific to the project | explain, audit, report | Defects that always warrant requesting changes here |
| Third-party code | plan, audit | Libraries whose own behaviour is never a test gap |
| Running the app | execute, hand-off | How to start the app, sign in and flag ([Running the app](running-the-app.md#the-projects-notes)) |
| Open questions | the maintainer | What set-up couldn't tell from the code |

Path sections start at a `#` or `##` heading with their exact name; a regex that doesn't compile is skipped with a warning.

**Review rules.** A rule asks the agent to check a convention; a finding names the rule that raised it. Layers, least to most specific, where a later rule replaces an earlier one with the same ID: `.reviewkit/org/rules.md`, then `## Review rules`, then `## Rules by change type` in `project.md`. A rule is a heading whose text is its ID (lowercase letters, digits, hyphens). A change-type rule starts with a `Paths:` line (files, directories ending in `/`, or globs), a `Signals:` line (exact titles of `config.json` signals), or both, each value in backticks:

```markdown
## Rules by change type

### rollback
Paths: `db/migrations/**`, `packages/db/schema.sql`
Signals: `Schema change`

Check that the deploy can roll back without losing data. See `docs/migrations.md`.
```

**Organization history** in `.reviewkit/org/` (written by hand or a tool): `misses.md` has one heading per past miss (what slipped through, why, what would have caught it), which the planner and explainer read; `non-findings.md` has one heading per thing that isn't a problem here, and why, so a matching finding isn't raised again without new evidence. Headings must be unique, since reports cite them.

## Project config (`config.json`)

Every field is optional. Regexes are JSON strings, so a backslash is written twice; only `exclude` takes globs. The type is `ReviewConfig` in `scripts/review/config.ts`.

| Field | What it does |
| --- | --- |
| `paths.units` | Regexes grouping paths into workspace units for routing. Overrides detected units; first match wins |
| `paths.test`, `paths.generated`, `paths.docs`, `paths.config` | Extra path regexes per kind, added to the built-in ones |
| `exclude` | Globs for changed files to leave out of the diffs to save tokens (`["vendor/**", "tests/fixtures/", "**/*.min.js"]`). A trailing `/` matches everything under it. An excluded file stays listed and keeps its kind; `--exclude` on `run start` does it for one run |
| `signals` | Rules for `signals.md` (below) |
| `neverTrivial` | Paths that make a PR ticked "trivial" not trivial |
| `trivialCheckbox` | Regex for the [PR template](pr-template.md)'s trivial box. `""` turns the trivial path off |
| `mobileRoot` | The mobile app's folder (`"apps/mobile/"`). Turns on iOS/Android platform requirements |
| `revert.runners` | Test runner overrides for the revert check (below) |

### Path kinds

Every changed file is one of five kinds. Built-in patterns are in `scripts/review/paths.ts`; migrations count as **source**, so add them to `paths.generated` if your CI generates them.

| Kind | The planner sees it | The revert check |
| --- | --- | --- |
| `test` | never (it's in `tests.diff`, for the auditor) | keeps it at the head |
| `generated` | never (left out of every diff) | keeps it at the head |
| `docs`, `config` | yes | keeps it at the head |
| `source` | yes | reverts it to the base |

### Revert check runners

An entry overrides the runner the [revert check](revert-check.md) detects, for files its `match` regex matches (first match wins). `runner` is `vitest`, `jest`, `node`, `mocha` or `bun`; `config` names a config file for vitest, jest or mocha; or `command` runs any runner that writes JUnit XML from the repository root (`{files}` becomes the test paths, `{report}` the XML path).

```json
{ "revert": { "runners": [
  { "match": "^\\.github/scripts/", "runner": "vitest", "config": "vitest.scripts.config.ts" },
  { "match": "^packages/api/", "command": "pnpm exec mocha {files} --reporter mocha-junit-reporter --reporter-options mochaFile={report}", "format": "junit" }
] } }
```

### Signal rules

```json
{
  "title": "Server routes added",
  "files": "^apps/api/src/routes/",
  "added": "\\bapp\\.(get|post|put|patch|delete)\\(",
  "unlessFiles": "config/permissions\\.ts$",
  "note": "**`config/permissions.ts` is unchanged.** New routes 403 for everyone unless a wildcard covers them."
}
```

`files` alone reports every changed file that matches; `added` reports matching added lines in those files instead. `note` is printed as a warning unless `unlessFiles` matches a changed file or `unlessLines` a changed line. Each rule becomes a section of `signals.md`, which the explainer checks the PR's claims against.

## `reviewkit init` and `reviewkit check config`

Set-up is `i` in the terminal UI's inbox (offered while `.reviewkit/` is missing; **Update the setup** in the ⚙ menu afterwards), or `reviewkit init [--update]` from a terminal in the repository. It starts Claude Code or Codex (`--host claude|codex` picks) with the review-init skill, to draft `config.json`, `project.md` and, if missing, a [PR template](pr-template.md). It writes only after your yes and never commits; `--update` proposes changes to existing files. `reviewkit check config [--json] [--config <file>]` validates them: errors (invalid JSON, unknown fields, bad regexes or globs, a broken rule or non-findings entry), how every tracked file is classified, and warnings (patterns that match nothing, likely tests classed as source).
