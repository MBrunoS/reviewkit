# Configuration

There are two layers, and no setting lives in both: **your settings** (personal) and **a project's files** (committed in the repository). All three files are optional.

| Layer | File | Decides | Written by |
| --- | --- | --- | --- |
| Your settings | `~/.config/reviewkit/settings.json` | Optional stages, subagents, models per host, budgets, retention, Lite fast approval | Setup creates it; you edit it |
| Project notes | `<repo>/.reviewkit/project.md` | What the agents should know about this project | `reviewkit init`, then the maintainers |
| Project config | `<repo>/.reviewkit/config.json` | What the scripts need: path kinds, diff signals, test-runner overrides | `reviewkit init`, then the maintainers |

`run start` reads all three from your checkout, not the PR, and saves what it read: edits mid-review don't change a running review. Only a subagent's model is read later, when its stage starts.

## Your settings

```json
{
  "subagents": true,
  "liteFastApproval": false,
  "stages": {
    "nearby": true, "verifyFindings": true, "revertCheck": true, "mutation": false, "secondExplain": false,
    "higherLimits": false, "fullCallChains": false, "mediumRiskVariants": false, "strongVerifier": false,
    "securityLens": false, "dataLens": false, "migrationsLens": false, "execute": true, "handoff": true
  }
}
```

These are the defaults (`DEFAULT_SETTINGS` in `scripts/review/settings.ts`). `models`, `budget`, `retention` and `rates` are below.

| Field | Off means |
| --- | --- |
| `subagents` | Explain and nearby run in the main session at every level. No finding verification |
| `stages.nearby` | No search for pre-existing bugs |
| `stages.verifyFindings` | Unproven findings aren't independently checked |
| `stages.revertCheck` | No revert check |
| `stages.mutation` | No diff-scoped mutation at Ultra (default off). Needs the revert check |
| `stages.secondExplain` | No second Ultra explanation (default off). Needs subagents and different `explainDeep` and `explain` models |
| `stages.higherLimits` | Normal limits at Ultra (default off). On: 10 files, 4 leads, 12 probes |
| `stages.fullCallChains` | Normal explainer scope (default off). On: Ultra traces full call chains |
| `stages.mediumRiskVariants` | Broken-condition variants for high-risk cases only (default off) |
| `stages.strongVerifier` | Normal verifier (default off). On: Ultra uses `models.<host>.verifyUltra` |
| `stages.securityLens`, `stages.dataLens`, `stages.migrationsLens` | No focused pass of that kind at Ultra (each default off) |
| `stages.execute`, `stages.handoff` | No running-app probes, or no hand-off. Manual checks are still written |
| `liteFastApproval` | No quick-approval line on auto-routed Lite reviews (default off) ([the header](the-report.md#the-header)) |

- **Reviews at once on a plan:** `planReviews` (default 3, at least 1) is how many reviews ReviewKit may run at once on one host while that host bills your plan. At the limit, the TUI lists them and asks before starting another; it never refuses. Only reviews ReviewKit runs (`run drive`, `review --headless`) count, in every repository; an API key or a cloud provider has no limit ([Who pays for a review](../README.md#who-pays-for-a-review)).

Plan, explain, audit and the report always run.

- **Location:** `$REVIEWKIT_CONFIG_DIR`, else `$XDG_CONFIG_HOME/reviewkit`, else `~/.config/reviewkit`.
- **Review records** live in a separate data folder ([The database](architecture.md#the-database)).
- **Changing it:** ask `review settings`, edit the file, use `s` in `reviewkit ui` ([tui.md](tui.md#settings-and-doctor)), or pipe a patch into `reviewkit settings set --json`. A `null` value clears a setting.
- **What's in force here:** `reviewkit settings` prints what a review here will run, and why each stage that's off is off.
- **Models:** each host has five model settings. `inherit` uses the session's model for explain and nearby. Lite has no explainer and no verifier. Where each stage runs: [How it works](how-it-works.md#models-and-parallelism).

  | Setting | Used for | Claude | Codex |
  | --- | --- | --- | --- |
  | `explain` | Ultra's second explainer | `sonnet` | `gpt-6-luna` |
  | `explainDeep` | The explainer at Deep and Ultra | `opus` | `gpt-6.1-sol` |
  | `nearby` | The nearby search | `haiku` | `gpt-6-luna` |
  | `verify` | The finding verifier | `haiku` | `gpt-6-luna` |
  | `verifyUltra` | Ultra's stronger verifier (`stages.strongVerifier`) | `sonnet` | `gpt-6.2-sol` |

- **Rates:** `rates` is the absolute path of a rates file in the `compare --rates` format ([Compare review runs](review-comparison.md)). When set, `run start` adds an API-equivalent amount to its estimate. A file that doesn't parse is reported and ignored.

```bash
printf '%s' '{"stages":{"verifyFindings":false}}' | reviewkit settings set --json
printf '%s' '{"stages":{"secondExplain":true}}' | reviewkit settings set --json
printf '%s' '{"rates":"/home/me/reviewkit-rates.json"}' | reviewkit settings set --json
```

### Review retention

With no limits set, every finished review is kept.

- `retention.perPr`: keep the newest N finished reviews per PR.
- `retention.days`: expire finished reviews older than N days.
- `retention.unfinishedDays` (default 7, at least 1): how long an unfinished run may wait or sit idle before it's settled: finished if delivered, else abandoned as stale ([Delivered runs](architecture.md#delivered-runs-finish-wait-or-expire)).

Retention keeps the newest finished review of an open PR and any run another builds on. Starts apply it; `reviewkit cleanup --retention` applies it now.

```bash
printf '%s' '{"retention":{"perPr":5,"days":90}}' | reviewkit settings set --json
reviewkit cleanup --retention --dry-run
```

### Review budgets

`budget` bounds optional work, settled when a review starts ([Budgets and evidence reuse](budgets.md)).

| Field | Default | Meaning |
| --- | --- | --- |
| `budget.tokens.lite` | 200000 | Soft input-token budget for a Lite review |
| `budget.tokens.standard`, `.deep`, `.ultra` | unset | Soft input-token budget at that level. Unset: no budget, no mid-review measurement |
| `budget.limits.<level>` | `lite`: `{ "additionalFiles": 2 }`, `standard`: `{ "additionalFiles": 3, "leads": 1 }` | Per-level overrides of the limits below |
| `budget.limits.additionalFiles` | 5 | Extra non-test files a stage may open |
| `budget.limits.leads` | 2 | Leads investigated |
| `budget.limits.probes` | 6 | Cases execute probes on the local app |
| `budget.limits.checks` | 8 | Checks the hand-off prepares |
| `budget.limits.intentChars` | 12000 | Characters of PR description and linked issue text |
| `budget.limits.signalsChars` | 16000 | Characters of generated signals |
| `budget.limits.callersChars` | 8000 | Characters of caller entries |
| `budget.limits.callerCandidates` | 40 | Symbol/caller pairs, changed callers first |
| `budget.limits.commentsChars` | 12000 | Characters of PR comments in `comments.md` |
| `budget.headless` | `skip-optional` | When a headless review's budget runs out: `skip-optional` skips nearby and execute; `continue` records the overrun |

A limit of `0` means no optional work or context of that kind. Only Lite has a token budget by default: measure with `reviewkit compare` before setting one for another level.

```bash
printf '%s' '{"budget":{"tokens":{"standard":800000,"deep":2000000}}}' | reviewkit settings set --json
```

## Project notes (`project.md`)

Prose that every stage reads on every review, so keep it short (about 80 lines). It adds to the skills' generic rules; it never replaces them. Every rule cites the file or doc it comes from.

| Section | Read by | Holds |
| --- | --- | --- |
| Where things live | every stage | Apps and packages, where routes and permissions are defined, the schema, first-party code imported like a library |
| Risk paths | `run start` (routing) | One backticked regex per bullet, such as `^src/outbound/`. A match selects Deep. Adds to the [built-in risk paths](how-it-works.md#review-depth-and-budget) |
| Shared paths | `run start` (routing) | Same format, such as `^src/platform/`. A match needs at least Standard when routing automatically |
| Not shared | `run start` (routing) | Same format. Removes the built-in directory match for those paths |
| Review rules | `run start`, which puts the rules that apply in `signals.md` | Project-wide review rules, by ID ([Review rules](#review-rules-and-organization-history)) |
| Rules by change type | `run start`, which puts the rules that apply in `signals.md` | Rules for when a matching path or signal changes ([Review rules](#review-rules-and-organization-history)) |
| Risk checklist | plan | Rows for the planner's table in this project's terms: "a query not scoped with `organizationId`" |
| Test levels | plan, audit | The project's kinds of test, and which ones CI runs |
| Claim checks | explain | Project-specific claims to verify |
| Blockers specific to the project | explain, audit, report | Defects that always warrant requesting changes here |
| Third-party code | plan, audit | Libraries whose own behaviour is never a test gap |
| Running the app | execute, hand-off | Starting the app on a throwaway database, signing in as each role, turning on a flag, where web routes are defined ([running-the-app.md](running-the-app.md)) |
| Open questions | the maintainer | What `reviewkit init` couldn't tell from the code |

Path sections start at a `#` or `##` heading with their exact name; fenced code is ignored. A regex that doesn't compile is skipped with a warning, and `reviewkit check config` reports it.

## Project config (`config.json`)

Every field is optional. Regexes are JSON strings, so a backslash is written twice (`"\\.gen\\.ts$"`); only `exclude` takes globs. The type is `ReviewConfig` in `scripts/review/config.ts`. A run saves the config it started with and uses it throughout.

| Field | What it does |
| --- | --- |
| `paths.units` | Regexes grouping paths into workspace units for routing. Overrides detected units; first match wins |
| `paths.test`, `paths.generated`, `paths.docs`, `paths.config` | Extra path regexes per kind, added to the built-in ones ([Path kinds](#path-kinds)) |
| `exclude` | Globs for changed files to leave out of the diffs ([Excluding files](#excluding-files)) |
| `signals` | Rules for `signals.md` ([Signal rules](#signal-rules)) |
| `neverTrivial` | Paths that make a PR ticked "trivial" not trivial |
| `trivialCheckbox` | Regex for the [PR template](pr-template.md)'s "trivial change" box. `""` turns the trivial fast path off |
| `mobileRoot` | The mobile app's folder (`"apps/mobile/"`). Turns on iOS/Android platform requirements |
| `revert.runners` | Test runner overrides for the revert check ([Revert check runners](#revert-check-runners)) |
| `mutation.runners` | Runner overrides for the mutation pass, same format |

### Revert check runners

A `revert.runners` entry overrides the runner the revert check detects ([revert-check.md](revert-check.md)) for files its `match` regex matches; the first match wins.

```json
{
  "revert": {
    "runners": [
      { "match": "^\\.github/scripts/", "runner": "vitest", "config": "vitest.scripts.config.ts" },
      { "match": "^tools/", "runner": "jest" },
      { "match": "^packages/api/", "command": "pnpm exec mocha {files} --reporter mocha-junit-reporter --reporter-options mochaFile={report}", "format": "junit" }
    ]
  }
}
```

| Field | What it does |
| --- | --- |
| `match` | Regex on the test file's repository-relative path |
| `runner` | `vitest`, `jest`, `node` (node:test), `mocha` or `bun` |
| `config` | With `vitest`, `jest` or `mocha`: the config file to use. The runner runs from its folder |
| `command` | Any runner that writes JUnit XML, run from the repository root through the shell. `{files}` becomes the absolute test paths, `{report}` the XML output path |
| `format` | `"junit"`, the only format. Optional |

### Path kinds

Routing finds workspace units from npm, Yarn or pnpm workspaces; `paths.units` overrides them. Every changed file is one of five kinds:

| Kind | The planner sees it | The revert check |
| --- | --- | --- |
| `test` | never (it's in `tests.diff`, for the auditor) | keeps it at the head |
| `generated` | never (left out of every diff) | keeps it at the head |
| `docs` | yes | keeps it at the head |
| `config` | yes | keeps it at the head |
| `source` | yes | reverts it to the base |

Built-in patterns are in `scripts/review/paths.ts`. Migrations count as **source**; if your CI generates them, add them to `paths.generated`.

### Excluding files

`exclude` leaves vendored code, fixtures or bulk renames out of the diffs to save tokens:

```json
{ "exclude": ["vendor/**", "tests/fixtures/", "**/*.min.js"] }
```

Globs are repository-relative: `*` stays within a folder, `**` crosses folders, a trailing `/` matches everything under it.

An excluded file stays listed in `files.md` and keeps its kind (the revert check still reverts excluded source). It doesn't count toward the review level. For files only a tool writes, use `paths.generated` instead.

To exclude paths for one run only, pass `--exclude` to `run start` (repeatable; quote each glob):

```bash
reviewkit run start 42 --exclude 'vendor/**' --exclude 'docs/generated/'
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

- **`files`** alone reports every changed file that matches.
- **`added`** reports matching added lines in those files instead, one line at a time.
- **`note`** is printed as a warning, unless `unlessFiles` matches a changed file or `unlessLines` a changed line: the "other half changed too" case.

Each rule becomes a section of `signals.md`, which the explainer checks the PR's claims against.

## `reviewkit init`

Run `reviewkit init` in a terminal, in the repository. It starts Claude Code or Codex with the review-init skill (or copies the prompt for you). The agent studies the repository and drafts `config.json`, `project.md` and, if missing, a [PR template](pr-template.md). It writes them only after your yes, and never commits.

`reviewkit init --update` proposes changes to existing files. `--host claude|codex` picks the agent without asking.

## `reviewkit check config`

```bash
reviewkit check config                       # the repository's .reviewkit/config.json
reviewkit check config --config draft.json   # a draft
reviewkit check config --json                # for agents
```

- **Errors** (exit 1): invalid JSON, unknown or mistyped fields, bad regexes or `exclude` globs, a broken review rule, or a bad `.reviewkit/org/non-findings.md` entry.
- **Classification:** how every tracked file is classified, with counts and samples per kind.
- **Warnings:** patterns that match nothing, likely tests classed as source, and files hidden as generated.

## Review rules and organization history

A review rule asks the agent to check a specific convention; a finding names the rule that triggered it. Organization files in `.reviewkit/org/` (`rules.md`, `misses.md`, `non-findings.md`; [format](review-spec.md#local-review-inputs)) can be written by hand or by a tool such as the Yardmaster CLI.

Rule layers, least to most specific; a rule replaces a lower layer's rule with the same ID:

1. Organization rules in `.reviewkit/org/rules.md`.
2. `## Review rules` in `.reviewkit/project.md`.
3. Matching rules under `## Rules by change type` in `.reviewkit/project.md`.

A change-type rule matches by path, by the exact title of a `config.json` signal with hits, or both. Incremental reviews match against the changes since the previous review.

```markdown
## Rules by change type

### rollback
Paths: `db/migrations/**`, `packages/db/schema.sql`
Signals: `Schema change`

Check that the deploy can roll back without losing data. See `docs/migrations.md`.
```

The planner and explainer also read `misses.md`, for examples of past review gaps.

`non-findings.md` lists what isn't a problem in this project, and why; a matching finding isn't raised again without new evidence. `reviewkit finding dismiss` and `reviewkit status --verbose` suggest entries for points dismissed on two or more PRs ([Suggested non-findings](finding-lifecycle.md#suggested-non-findings)).
