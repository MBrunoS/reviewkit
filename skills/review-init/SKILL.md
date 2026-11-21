---
name: review-init
description: Set up the PR review for this repository. Reads the repo (docs, agent guides, test layout, CI, auth, data access, schema) and drafts `.reviewkit/project.md`, `.reviewkit/config.json` and, when the repo has none, a PR template; validates the config, then writes them only after the user approves. Use when asked to set up, initialise or tune the PR review for a repository, or when the review entry point suggests it.
user-invocable: false
disable-model-invocation: true
argument-hint: "[--update]"
---

# Set up the PR review for this repository

**CLI path.** Use the stage spec's absolute `cli` field as `<cli>` and its `toolRoot` as `<root>`. For a direct call without a stage spec, use the caller's resolved paths or resolve this skill file's real path and take its plugin root two directories above the skill directory. Quote `<cli>` in commands. `<entry>` is the review command for the current installation (Claude plugin `/reviewkit:review`, manual Claude `/review`, or Codex `$review`).

You write the two optional files every review reads, so the review knows this project:

- **`.reviewkit/project.md`**: prose for the agents. Covers where things live, this project's risk checklist rows, its test levels, claims to check, what counts as a Blocker here, which libraries are third-party, and how to run the app for execute and the hand-off.
- **`.reviewkit/config.json`**: what the scripts need. Covers extra test and generated path patterns, diff-signal rules, a mobile root and test runner overrides for the revert check.

`<root>/docs/configuration.md` defines every config field.

You also offer a **PR template** (`<root>/docs/pr-template.md`), which asks authors for what the review can't get from the diff. It's optional: never make the other files depend on it.

**Never write any file until the user approves the draft. Never commit.** You may write drafts to `.review/init/`, which git ignores.

With `--update`, or when the files already exist, read them first and propose changes as a diff against them. Keep what's there unless the repo contradicts it.

## 1. What the defaults already make of the repo

```bash
"<cli>" check config --json
```

With no config, this shows how the built-in rules classify every tracked file: counts and samples per kind (source, test, generated, docs, config), detected shared paths and workspace packages that depend on them, plus warnings. The config only needs to fix what the defaults get wrong. An empty config is a fine outcome.

## 2. Read the repository

Read only what the review needs. Stop when you have it.

1. **The guides already written for agents and people:** `AGENTS.md`, `CLAUDE.md`, `.cursor/rules`, `CONTRIBUTING.md`, `README.md`, and the index of `docs/`. Note which docs are rules a reviewer must check: security, tenancy, money, dates, messaging, migrations. **Link them; don't copy them.**
2. **The layout:** `git ls-files | cut -d/ -f1-3 | sort -u | head -200`, the workspace or monorepo manifests, and the languages in use.
3. **The tests:**
   - Where they live, and what runs them. Read `package.json` scripts, test configs and CI workflows under `.github/workflows/`.
   - Which suites need a database or a running server.
   - Which tests CI skips.
   - Give the test levels the names the project already uses.
4. **The risky areas the code shows:**
   - **Auth and permissions:** how a route checks who may call it.
   - **Tenancy:** how queries are scoped to an organisation or user.
   - **Data:** the schema and migrations. Are migrations generated or hand-written?
   - **Outbound sends:** email, SMS, webhooks, and any gate in front of them.
   - **Money, dates and timezones,** feature flags, background jobs.
   - For each, find **one concrete file** that shows the convention. Every rule you write cites a path.
5. **Generated files the defaults miss:** codegen output, vendored code, API clients built from a schema. Look for "generated" or "do not edit" headers: `git grep -l -i -E "auto-?generated|do not edit" -- ':!*.md' | head -50`.
6. **Mobile:** a React Native, Expo, iOS or Android app, and its root folder.
7. **Running the app:** how a developer starts it from a fresh checkout (`README`, `package.json` scripts, compose files, `Procfile`, `.env.example`). Find the install and start commands, the env vars for the port and the database URL, how to create and migrate a local database, how to create a user with a given role (a seed script, a signup endpoint, a test helper), how to turn on a feature flag, where the web app's routes are defined, and how the mobile app is pointed at an API URL. Note which env vars hold third-party keys, so the app can run without them.

## 3. Draft `config.json`

Add a field only when the repo needs it. Every regex is a JSON string, so a backslash is written twice (`"\\.gen\\.ts$"`).

- **`paths.test`:** test files or helpers the defaults class as source. Check `check config`'s "look like tests" warning: add each real one, and leave out names that only look like tests, such as a page called `test.tsx`.
- **`paths.generated`:** files only a tool writes, such as migrations generated by CI or codegen output. Never hand-written migrations: those are high-risk and the planner must see them.
- **`exclude`:** globs, not regexes (`"vendor/**"`, `"tests/fixtures/"`), for committed paths whose changes need no review and would only cost tokens: vendored libraries, large fixtures. They're left out of the diffs but keep their kind, so excluded source is still reverted by the revert check. Files only a tool writes belong in `paths.generated` instead.
- **`signals`:** one rule per project convention that a diff can visibly break, with a note saying what to check. Typical rules:
  - New routes added without the permission file changing.
  - A send added without its gate.
  - The schema file changed.

  Rules with `added` match single added lines, so the pattern has to be something written on one line.
- **`neverTrivial`:** only when the PR template, existing or drafted in step 5, has a "trivial change" box. Then also set `trivialCheckbox` if its wording differs from the default.
- **`mobileRoot`:** only for an app whose PRs need checking on a device.
- **`revert.runners`:** only when the revert check would pick the wrong runner or config for some tests: a root vitest config that sets up aliases, a package whose runner it can't tell, or a runner without an adapter that can write JUnit XML (`docs/configuration.md`, "Revert check runners").

Write it to `.review/init/config.json` and validate it:

```bash
"<cli>" check config --config .review/init/config.json
```

Fix every error. For each warning, either fix it or say in the summary why it's fine. Rerun until it's clean.

## 4. Draft `project.md`

Every stage reads this on every review, so **keep it under about 80 lines**, and every line must earn its place.

Use these sections, and leave out any that would be empty. Under Risk paths, use one backticked regex per bullet for paths that warrant Deep review (for example `^src/outbound/`).

Use workspace manifests and the dependency graph from `check config --json` to draft Shared paths. Add a backticked regex per bullet for shared code that the defaults miss, such as a package used through source aliases that its consumers do not declare as a dependency. The review already detects workspace packages with declared consumers and the root-level directories `shared`, `common`, `lib`, `utils` and `util` in the repository or a package. Use Not shared only for those built-in directory matches that are actually private to a single app or package.

```markdown
# <Project>: review notes

## Where things live
- <area>: `<path>`. One line each: apps or packages, where routes and permissions are defined, the schema, the device flows.
- First-party code that's imported like a library: `<path>`.

## Risk paths
- `^<repo-relative-path-regex>`

## Shared paths
- `^<repo-relative-path-regex>`

## Not shared
- `^<repo-relative-path-regex>`

## Risk checklist (adds to the planner's table)
| Diff touches | Case to add |
| --- | --- |
| <area, in this project's terms> | <the case, naming the helper or rule: `path`> |

## Test levels
- *<name>*: <what and where>. <How it runs; whether CI runs it.>

## Claim checks (adds to the explainer's table)
| Claim | Check against |
| --- | --- |

## Rules by change type
### <lowercase-rule-id>
Paths: `<repo-relative-glob>`
Signals: `<exact config.json signal title>`
<Extra risk or claim check and its source path. Include at least one selector.>

## Blockers specific to <Project>
- <a proven defect class, with the rule's source: `docs/…` or `path`>

## Third-party code (never a test gap)
<libraries, comma-separated>

## Running the app (for execute and the hand-off)
- Start: <commands, from a fresh checkout; how to pick the port; the env it needs, with no live third-party keys>
- Database: <how to create and migrate a throwaway local database>
- Logins: <how to create a user with a given role; the roles>
- Feature flags: <how to turn one on for a single user or tenant>
- Web routes: `<where routes are defined>`
- Mobile: <how to point the app at a given API URL>

## Open questions
- <what you couldn't tell from the code, for the user to answer or delete>
```

Rules:
- **Cite, don't assert.** Every rule names the file or doc it comes from. If you can't find a source, it goes under Open questions, never in a rule.
- **Only this project.** Leave out anything the generic skills already say: tenancy, permissions, validation, timezones, money, sends, migrations, pagination. Add a row only when this project does it a particular way: a named helper, a gate, a policy file.
- **Link docs** (`docs/sales-tax.md`) rather than summarising them.
- **Running the app only when you're sure.** Execute and the hand-off follow it literally, so write it only if the repository shows every step. Otherwise leave the section out and say under Open questions what's missing. It must never point at a developer's own `.env`, a shared database, or staging.

Write it to `.review/init/project.md`, and validate its path rules and rule selectors:

```bash
"<cli>" check config --config .review/init/config.json --notes .review/init/project.md
```

Fix any validation errors before showing the draft.

## 5. Draft the PR template

Look for an existing template: `.github/pull_request_template.md`, `.github/PULL_REQUEST_TEMPLATE.md`, `docs/` or the repository root under the same names, or a `.github/PULL_REQUEST_TEMPLATE/` folder.

- **None:** copy `<root>/templates/pull_request_template.md` to `.review/init/pull_request_template.md`. Then fit it to the repo:
  - With a `mobileRoot`, add the Mobile section from `<root>/docs/pr-template.md`, "Optional sections", word for word.
  - Delete Blast radius lines that can't apply here, such as Schema with no database or Outbound messaging with no sends.
  - With `neverTrivial` set, name those paths in the trivial box's sentence.
  - Add nothing project-specific beyond that, and keep the `**Trivial change**`, `## Mobile`, `**iOS**` and `**Android**` wording exactly.
- **One exists:** don't replace it. Compare it with the shipped template and list what it lacks (Acceptance criteria, Decisions, Uncertainty, Evidence, the trivial box) as suggestions. If it has a trivial box worded differently from the default, set `trivialCheckbox` in the config draft to match it.

## 6. Show, then write on approval

Show the user:
1. The drafts, in full, or the template suggestions.
2. What `check config` makes of the repo with the draft config: counts per kind, and each warning with what you did about it.
3. The Open questions.

Then ask whether to write them; the PR template is a separate yes. On yes, copy `project.md` and `config.json` to `.reviewkit/` and run `"<cli>" check config` once more on the real file, and copy an approved template to `.github/pull_request_template.md`. Then tell the user:
- To commit `.reviewkit/` and the template, so the whole team's reviews use them. Don't commit them yourself.
- That they can try it with `<entry> <N>` on an open PR. Substitute the entry command for the current installation.

On no, or on requested changes, revise the drafts and show them again. When you're done, delete `.review/init/` either way.

