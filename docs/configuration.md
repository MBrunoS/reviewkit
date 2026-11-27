# Configuration

> **Audience:** anyone choosing which stages their reviews run, or fitting ReviewKit to a repository. There are two layers, and no setting lives in both: **your settings**, personal and kept in your config folder, and **a project's files**, shared and committed in the repository.

| Layer | File | Decides | Written by |
| --- | --- | --- | --- |
| Your settings | `~/.config/reviewkit/settings.json` | Optional stages, subagent use, models per host, review budgets, retention, and the Lite fast-approval verdict | Plugin setup or Manual installation creates it. You can edit it. |
| Project notes | `<repo>/.reviewkit/project.md` | What the agents should know about this project | `review init`, then whoever maintains it |
| Project config | `<repo>/.reviewkit/config.json` | What the scripts need: path kinds, diff signals, test-runner overrides | `review init`, then whoever maintains it |

All three are optional.

`run start` reads all three. It reads `project.md`, `config.json` and the organization files in `.reviewkit/org/` from the checkout it runs in, not from the PR's base or head, so a PR that edits `.reviewkit/config.json` is reviewed with your checkout's config. The run then saves what it read: from your settings, its stages, subagent use, models per host, budget and the Lite fast-approval choice; the project config; and copies of the project notes and organization files in its workspace. What a run settled at start doesn't change when you edit your settings or the checkout mid-review: its budget and limits, its project config, and whether its findings are verified and by which models. Runs started before a value was saved use the current settings or checkout instead. The model for a stage that runs as a subagent is read from your settings when its spec is written, so a model change takes effect on the next stage.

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
| `subagents` | Explain and nearby run in the main session at Deep and Ultra too (Standard always runs them there), with explain before plan. Independent finding verification is skipped |
| `stages.nearby` | No search for pre-existing bugs. The planner's and explainer's leads go to "Also noted", unproven |
| `stages.verifyFindings` | Skip the independent check of unproven findings before rendering |
| `stages.revertCheck` | No revert check. The audit maps tests to the plan, and no test counts as verified by revert |
| `stages.mutation` | Skip diff-scoped mutation on Ultra reviews (the default). Requires the revert check |
| `stages.secondExplain` | Skip the second Ultra explanation (the default). Requires subagents and distinct `explainDeep` and `explain` models for the selected host |
| `stages.higherLimits` | Keep the normal investigation limits at Ultra (the default). When enabled, the defaults rise to 10 additional files, 4 leads, and 12 probes. Explicit `budget.limits.ultra` overrides still take precedence |
| `stages.fullCallChains` | Use the normal explainer scope. When enabled, Ultra traces removed calls through repository-owned code and checks all identifiable non-test callers of changed signatures |
| `stages.mediumRiskVariants` | Apply broken-condition variants to high-risk cases only. When enabled, Ultra also plans and audits variants for medium-risk cases and considers safe local probes |
| `stages.strongVerifier` | Use the normal verifier scope and model selection. When enabled, Ultra sends every eligible code finding to `models.<host>.verifyUltra`, subject to model independence and worker availability |
| `stages.securityLens`, `stages.dataLens`, `stages.migrationsLens` | Skip the named focused pass at Ultra. Each lens is off by default |
| `stages.execute`, `stages.handoff` | Disable running-app probes or optional hand-off preparation. Execute requires Running the app notes; hand-off can prepare a worktree without them. The report still writes manual checks when hand-off is off |
| `liteFastApproval` | No quick-approval line on automatically routed Lite PR reviews (the default). When enabled, the report says **Looks ready for a quick approval** or **Needs a closer look** after the verdict ([Reading the report](the-report.md#the-header)) |

Plan, explain, audit and the report always run: the report needs the explanation, and the audit needs the plan.

- **Location:** `$REVIEWKIT_CONFIG_DIR`, else `$XDG_CONFIG_HOME/reviewkit`, else `~/.config/reviewkit`.
- **Review records are elsewhere:** runs, findings and usage live in a database in the data folder, `$REVIEWKIT_DATA_DIR`, else `$XDG_DATA_HOME/reviewkit`, else `~/.local/share/reviewkit`, so syncing your config folder doesn't carry them. See `architecture.md`, "The database".
- **Changing it:** use `review settings` conversationally, edit the file, or pipe a patch into `reviewkit settings set --json`. Unspecified values are preserved and malformed values are refused before writing. A manual installer re-run keeps your hand edits.
- **Models:** Each host has `explain`, `explainDeep`, `nearby`, `verify` and `verifyUltra` settings. Whether a run verifies its findings, and the models that may verify them, are settled when it starts. `inherit` uses the current session model for explain and nearby. Lite has no explanation stage and no verifier. Where each stage runs: [How it works](how-it-works.md#models-and-parallelism).

  | Setting | Used for | Claude | Codex |
  | --- | --- | --- | --- |
  | `explain` | Ultra's second explainer. Standard explains inline, before the plan, on your session's model | `sonnet` | `gpt-6-luna` |
  | `explainDeep` | The explainer at Deep and Ultra | `opus` | `gpt-6.1-sol` |
  | `nearby` | The nearby search | `haiku` | `gpt-6-luna` |
  | `verify` | The finding verifier | `haiku` | `gpt-6-luna` |
  | `verifyUltra` | Ultra's stronger verifier (`stages.strongVerifier`) | `sonnet` | `gpt-6.2-sol` |

For example:

```bash
printf '%s' '{"stages":{"verifyFindings":false}}' | reviewkit settings set --json
```

To compare explanations in Ultra, enable the stage before starting the review. The primary explainer uses `explainDeep` and the second uses `explain`. Headless Codex skips the stage because its coordinator cannot dispatch a worker with a separate model.

```bash
printf '%s' '{"stages":{"secondExplain":true}}' | reviewkit settings set --json
```

- **Rates:** `rates` is the absolute path of a rates file in the `compare --rates` format ([Compare review runs](review-comparison.md)). When it's set, `run start` adds a labelled API-equivalent amount to its estimate. Set it to `null` to remove it. A rates file that doesn't parse is reported and ignored; the review still starts.

```bash
printf '%s' '{"rates":"/home/me/reviewkit-rates.json"}' | reviewkit settings set --json
```

- **What's in force here:** `reviewkit settings` prints what a review in the current repository will run, each optional stage with a reason when it's off. The `review` entry point reads it first. In `reviewkit ui`, `s` shows the same and edits your settings, saving through `settings set --json`'s own code ([tui.md](tui.md#settings-and-doctor)).

### Review retention

Both settings are optional nonnegative integers. With both unset, ReviewKit keeps all finished reviews.

- `retention.perPr` keeps the newest N finished reviews per PR.
- `retention.days` expires finished reviews older than X days, based on their finish time.
- `retention.unfinishedDays` (7 when unset; at least 1) is how long an unfinished run may wait for you (its estimate's confirmation, or closeout after its report) or sit idle before a start or `reviewkit cleanup` settles it: a delivered review is finished with what it left undone, anything else is abandoned as stale. A run whose PR closed or moved to a new head is settled sooner, once the open PRs are listed ([architecture](architecture.md#delivered-runs-finish-wait-or-expire)).
- A review can expire under either limit. Retention protects the newest finished review of an open PR and the baseline of each active run. When starting an incremental review, it also protects the current PR's newest finished review, even if the PR is closed. Set a limit to `null` in a settings patch to clear it.

```bash
printf '%s' '{"retention":{"perPr":5,"days":90}}' | reviewkit settings set --json
reviewkit cleanup --retention --dry-run
```

Interactive and headless starts apply the limits. Run `reviewkit cleanup --retention` to apply them immediately to the current repository.

### Review budgets

`budget` bounds optional work. A review settles its budget when it starts, so changing settings mid-review doesn't change a running review. See [Budgets and evidence reuse](budgets.md) for how the checks work and what they can't promise.

```json
{ "budget": { "tokens": { "lite": 200000, "deep": 2000000 }, "limits": { "additionalFiles": 5, "leads": 2, "probes": 6, "checks": 8, "lite": { "additionalFiles": 2 }, "deep": { "leads": 4 } }, "headless": "skip-optional" } }
```

| Field | Default | Meaning |
| --- | --- | --- |
| `budget.tokens.lite` | 200000 | Soft input-token budget for a Lite review |
| `budget.tokens.standard`, `.deep`, `.ultra` | unset | Soft input-token budget for a review at that level. Unset: no token budget, and no usage is measured mid-review |
| `budget.limits.<level>` | `lite`: `{ "additionalFiles": 2 }`, `standard`: `{ "additionalFiles": 3, "leads": 1 }` | Overrides of the limits below for reviews at one level (`lite`, `standard`, `deep` or `ultra`). A level without overrides uses the shared limits. A shared limit you set replaces Standard's built-in default for it, so limits set before Standard had its own still apply there; Lite's default stays |
| `budget.limits.additionalFiles` | 5 | Non-test files plan and explain (at Standard also audit and report) may open beyond the diff and listed callers |
| `budget.limits.leads` | 2 | Nearby leads investigated at the merge base; at Standard, the follow-up leads plan, explain and audit trace, counting each search or listing after a stage's first two |
| `budget.limits.probes` | 6 | Cases execute probes on the local app |
| `budget.limits.checks` | 8 | Checks the hand-off prepares |
| `budget.limits.intentChars` | 12000 | Maximum characters of PR description and linked/referenced issue context; identity and run warnings are retained separately |
| `budget.limits.signalsChars` | 16000 | Maximum characters of generated signals |
| `budget.limits.callersChars` | 8000 | Maximum characters of caller entries; the fixed header and cut notices are retained separately |
| `budget.limits.callerCandidates` | 40 | Maximum symbol/caller pairs, ranked by changed caller first, then proximity to the defining file |
| `budget.limits.commentsChars` | 12000 | Maximum characters of a PR's review threads and comments in `comments.md`, open threads first. Whole entries are kept or left out; the header and cut notice are retained separately |
| `budget.headless` | `skip-optional` | What a headless review does once its token budget is spent: `skip-optional` skips nearby and execute, `continue` keeps going and records the overrun |

Limits can be `0`, which means no optional work or context payload of that kind. Character counts use JavaScript string length; truncation does not split a surrogate pair. Context cut notices are outside the payload allowance. Set a token budget, a level's overrides or one override to `null` in a settings patch to clear it. A cleared default, such as Lite's token budget, stays in your settings as `null`, so it stays cleared. Only Lite has a token budget by default: measure with `reviewkit compare` before picking one for another level. Settings files written before Lite still load: `budget.tokens.quick` and `budget.limits.quick` are read as Lite's, unless the file also sets `lite`.

```bash
printf '%s' '{"budget":{"tokens":{"standard":800000,"deep":2000000}}}' | reviewkit settings set --json
```

## Project notes (`project.md`)

Prose that every stage reads on every review, so it's kept short: about 80 lines. It adds to the generic rules in the skills; it never replaces them.

| Section | Read by | Holds |
| --- | --- | --- |
| Where things live | every stage | Apps and packages, where routes and permissions are defined, the schema, first-party code that's imported like a library |
| Risk paths | `run start` (routing) | One backticked regular expression per bullet, such as `^src/outbound/`. A matching changed path selects Deep. These add to the [built-in risk paths](how-it-works.md#review-depth-and-budget), which match database schemas but not every file named `schema`. A bullet that doesn't compile is skipped with a warning, and `reviewkit check config` reports it with its line. |
| Shared paths | `run start` (routing) | One backticked regular expression per bullet, such as `^src/platform/`. A matching changed path needs at least Standard when routing automatically. |
| Not shared | `run start` (routing) | The same format. Each pattern removes the built-in directory match for those paths. Packages with declared workspace dependents and explicit Shared paths still count. |
| Review rules | `run start`, which puts the rules that apply in `signals.md` | Project-wide review rules, by ID ([Review rules](#review-rules-and-organization-history)) |
| Rules by change type | `run start`, which puts the rules that apply in `signals.md` | Rules that apply when a matching path or signal changes ([Review rules](#review-rules-and-organization-history)) |
| Risk checklist | plan | Rows for the planner's table, in this project's terms, naming the helper or rule: "a query" becomes "a query not scoped with `organizationId`" |
| Test levels | plan, audit | The names the project uses for its kinds of test, and which ones CI runs |
| Claim checks | explain | Claims to verify that are specific to this project |
| Blockers specific to the project | explain, audit, report | Defects that always warrant requesting changes here |
| Third-party code | plan, audit | Libraries whose own behaviour is never a test gap |
| Running the app | execute, hand-off | How to start the app from a fresh checkout on a throwaway database, sign in as each role and turn on a flag; where web routes are defined (`running-the-app.md`) |
| Open questions | the maintainer | What `review init` couldn't tell from the code |

Every rule cites the file or doc it comes from.

`reviewkit check config` lists the detected shared workspace packages, their dependents, and a sample of shared files. It reports an invalid Shared paths or Not shared regex with the line where it appears. Reviews skip the invalid regex and warn.

How the path sections (Risk paths, Shared paths, Not shared) are read:

- A section starts at a line that begins `# ` or `## ` followed by its exact name, such as `## Risk paths`. Trailing spaces are fine. An indented heading, a tab after the `#`s, a second space before the name, or closing `#`s (`## Risk paths ##`) don't start it.
- It ends at the next line that begins `# ` or `## `, even a bare `## `. An indented `  ## note` or a `### ` subheading doesn't end it.
- Lines inside a code fence (`` ``` `` or `~~~`) are skipped, headings and bullets alike, so a fenced example of these sections neither starts nor ends one. A line like `` ```pnpm dev``` starts it `` is inline code, not a fence.
- If a fence never closes, the path sections ignore fences altogether, so a stray fence can't hide the rules after it. `check config` warns about the unclosed fence, and about any path-section heading or bullet that a fence hides.

## Project config (`config.json`)

A run saves the effective config when it starts. Its stage specs, evidence ledger, trace check, revert check and report's reading guide use that config even if the checkout changes. Older runs without a saved config and standalone revert checks use the current checkout's config.

Every field is optional, and regexes are JSON strings: a backslash is written twice (`"\\.gen\\.ts$"`). `exclude` alone takes globs, not regexes. The type is `ReviewConfig` in `scripts/review/config.ts`.

| Field | What it does |
| --- | --- |
| `paths.units` | Regexes for workspace units. Each regex groups matching paths into a unit for automatic depth routing. |
| `paths.test`, `paths.generated`, `paths.docs`, `paths.config` | Extra path regexes per kind, added to the built-in ones. See "Path kinds" |
| `exclude` | Path globs for changed files to leave out of `source.diff` and `tests.diff`, to save tokens. See "Excluding files" |
| `signals` | Rules for `signals.md`. See "Signal rules" |
| `neverTrivial` | Paths that make a PR ticked "trivial" not trivial, however small |
| `trivialCheckbox` | Regex for the [PR template](pr-template.md)'s "trivial change" box. `""` turns the trivial fast path off |
| `mobileRoot` | The mobile app's folder (`"apps/mobile/"`). Turns on device-platform requirements: which of iOS and Android a change must be run on |
| `revert.runners` | Which runner the revert check runs matching test files with, instead of detecting it. See "Revert check runners" |
| `mutation.runners` | Optional runner overrides for the mutation pass. Uses the same entry format as `revert.runners` |

### Revert check runners

The revert check picks each changed test file's runner itself (`revert-check.md`, "Which tests it runs"). A `revert.runners` entry overrides that for the files its `match` regex matches; the first match wins. An entry names either a built-in runner or a command:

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
| `config` | With `vitest`, `jest` or `mocha`: the config file to run with, instead of the nearest one. The runner runs from its folder |
| `command` | Any runner that writes JUnit XML. It runs from the repository root through the shell. `{files}` becomes the test files, as absolute paths; `{report}` the path the XML must be written to |
| `format` | `"junit"`, the only format a command can write. Optional |

`revert.vitestConfigs` was the vitest-only form. It is no longer read, and `check config` names it: write each entry as `{ "match", "runner": "vitest", "config" }`.

### Path kinds

Automatic routing finds workspace units from npm or Yarn workspaces in `package.json` and from `pnpm-workspace.yaml`. It assigns paths to the deepest matching unit root, or to the repository root if none match. Set `paths.units` in `.reviewkit/config.json` to override detected assignments or add units. The first matching regex takes precedence. Run `reviewkit check config` to inspect units and unmatched regexes.

Every changed file is one of five kinds. The kind decides who sees the file and what the revert check does with it:

| Kind | The planner sees it | The revert check |
| --- | --- | --- |
| `test` | never (it's in `tests.diff`, for the auditor) | keeps it at the head |
| `generated` | never (left out of every diff) | keeps it at the head |
| `docs` | yes | keeps it at the head |
| `config` | yes | keeps it at the head |
| `source` | yes | reverts it to the base |

The built-in patterns are in `scripts/review/paths.ts`. They cover common test layouts in JS/TS, Python, Go, Ruby and Java, lockfiles, snapshots and `*.gen.ts` files, and manifests and CI workflows.

Migrations are **source** by default: in most repositories they're written by hand and they're risky, so the planner must see them. A repository whose CI generates its migrations adds them to `paths.generated`.

### Excluding files

Large changes that don't need review, such as vendored code, fixtures or a bulk rename, cost tokens at every stage. `exclude` leaves them out of the diffs:

```json
{ "exclude": ["vendor/**", "tests/fixtures/", "**/*.min.js"] }
```

Each entry is a repository-relative glob, matched like a review rule's `Paths:`: `*` stays within a folder, `**` crosses folders, and an entry ending in `/` matches everything under that folder. A leading `/` or `!`, a backslash, and `.` or `..` segments are refused.

Exclusion is a flag on a file, not a path kind:

- **The diffs:** an excluded file is in neither `source.diff` nor `tests.diff`, so no stage reads its changes there.
- **`files.md`** still lists it, with its line counts, under "Excluded (not shown)", so an agent knows it changed and can read it at the PR head when a lead needs it. Excluded test files are counted there but not named, because the planner reads `files.md` and must not read tests.
- **The kind still applies.** The revert check reverts an excluded source file to the base like any other source file. `paths.generated` is different: a generated file stays at the head. Use `exclude` to save tokens, and `paths.generated` for files only a tool writes. A generated file is never in a diff, so it's never counted as excluded.
- **The review level and rules:** excluded files don't count toward choosing the level, or select a change-type review rule by path, the same as generated files. Scope checks still see them: an excluded file outside the expected paths is still reported.
- **Records:** the run records its patterns and the files they matched, in `meta.json` and with the run's settings in the state database. `run start` prints how many files it excluded, and the report says "N files excluded from the diffs".

To skip paths for one review only, pass `--exclude` to `run start`. It's repeatable, and adds to the config list for that run:

```bash
reviewkit run start 42 --exclude 'vendor/**' --exclude 'docs/generated/'
```

Quote each glob so the shell doesn't expand it. A later run, including an incremental one, doesn't reuse the flags: pass them again.

`reviewkit check config` refuses an entry that isn't a valid glob, and warns about one that matches no tracked file.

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
- **`added`** reports the matching added lines, in those files, instead. A rule sees one line at a time.
- **`note`** is printed under the hits as a warning, unless `unlessFiles` matches a changed file or `unlessLines` matches a changed line. Use these for the "and the other half changed too" case: the policy file, the gate.

Each rule becomes a section of `signals.md`, which the explainer checks the PR's claims against.

## `review init`

Drafts both project files for the repository it runs in:
1. Reads the agent and contributor guides, the layout, the test setup and CI, and how auth, data access, the schema and outbound sends are done, and how the app is started.
2. Drafts `config.json` and validates it with `reviewkit check config`.
3. Drafts `project.md`. Every rule cites a path; anything it couldn't tell goes under Open questions.
4. If the repository has no PR template, drafts `.github/pull_request_template.md` from `templates/pull_request_template.md`, with the optional sections that fit ([The PR template](pr-template.md)). If it has one, suggests the sections it lacks.
5. Shows you the drafts, and writes them only after your yes. It never commits.

Run it again with `--update` to revise existing files; it proposes changes as a diff.

From a terminal, run `reviewkit init`. The setup needs an agent, so it says why, then asks how to run it:
- **Start Claude Code or Codex here.** It offers each agent on your PATH, the ones with ReviewKit installed first, and starts an interactive session in the repository that opens with the in-session command below. For an agent without ReviewKit installed, the session is pointed at this skill's file instead.
- **Run it yourself.** It copies the in-session command (`/review init`, `/reviewkit:review init` or `$review init`, for how ReviewKit is installed) for you to run in your agent.

`--host claude|codex` skips the question and starts that agent. `--update` is passed on. It creates your personal settings first if they're missing. It needs a terminal; inside a session, use `review init`.

## `reviewkit check config`

```bash
reviewkit check config                       # the repository's .reviewkit/config.json
reviewkit check config --config draft.json   # a draft
reviewkit check config --json                # for agents
```

- **Errors** (exit 1): invalid JSON, an unknown field, a field of the wrong type, a regex that doesn't compile, an `exclude` entry that isn't a valid glob, a broken review rule, or a `.reviewkit/org/non-findings.md` entry with no reason under its heading or a heading used twice.
- **The classification:** how every tracked file is classified, with a count and samples per kind. With no config, this shows what the defaults make of the repository.
- **Warnings:**
  - patterns that match no file;
  - files that look like tests or test helpers but are classed as source;
  - files the config hides as generated.


## Review rules and organization history

Write a review rule when you want the agent to check a specific convention. The CLI selects the applicable rules before the review stages run. The agent checks the evidence and records the triggering rule ID if it finds a problem.

ReviewKit reads optional organization files from the local checkout. A tool such as the Yardmaster CLI can populate `.reviewkit/org/rules.md`, `.reviewkit/org/misses.md` and `.reviewkit/org/non-findings.md`. Their [Markdown format](review-spec.md#local-review-inputs) works with files maintained by hand as well. `reviewkit check config` validates the rules and the non-findings.

Rule IDs determine precedence, from least to most specific.

1. Organization rules in `.reviewkit/org/rules.md`.
2. Project-wide rules under `## Review rules` in `.reviewkit/project.md`.
3. Matching rules under `## Rules by change type` in `.reviewkit/project.md`.

An applicable rule replaces the lower layer's rule with the same ID. An unmatched change-type rule leaves the lower layer in effect. The CLI places the resulting rules in the run's `signals.md` and snapshots the other project notes separately. The planner and explainer also receive the optional organization miss history. They use it for examples of review gaps.

`.reviewkit/org/non-findings.md` lists what isn't a problem in this project, and why: a pattern reviews keep flagging that the project has decided is fine. Only the report and the verifier read it, never the planner, explainer or audit. A finding that matches an entry isn't raised again without new evidence; it's listed under **Also noted** with the entry's heading. If the report does raise it, with new evidence, the finding names the entry it overrides. A PR's existing review threads work the same way ([Already settled](finding-lifecycle.md#already-settled)). When the same point is dismissed as contradicted or decided on two or more PRs, `reviewkit finding dismiss` and `reviewkit status --verbose` suggest an entry to add; ReviewKit never edits the file itself ([Suggested non-findings](finding-lifecycle.md#suggested-non-findings)).

A change-type rule can match by path or by the exact title of a `config.json` signal that has hits in this review. Either selector can activate the rule. The CLI matches path selectors against changed, non-generated paths from Git. It computes signal hits using the configured regular expressions on file paths and, when specified, added lines. For incremental reviews the selectors use the changes since the previous review.

```markdown
## Rules by change type

### rollback
Paths: `db/migrations/**`, `packages/db/schema.sql`
Signals: `Schema change`

Check that the deploy can roll back without losing data. See `docs/migrations.md`.
```

This rule applies when a migration or schema file changes, or when the configured `Schema change` signal has a hit. Use the `Signals:` line when that signal is defined in your `config.json`. Run `reviewkit check config` to validate rule IDs and selectors.
