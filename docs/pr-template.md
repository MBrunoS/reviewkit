# The PR template

> **Audience:** anyone deciding whether their repository should use ReviewKit's PR template, or writing PRs in one that does. It covers what the template is, what each section gives the review, the optional sections, and how to add it to a repository.

## What it is

ReviewKit ships an optional **PR template**, `templates/pull_request_template.md`. It asks the author for what the review can't work out from the diff: what the change was for, why it was built this way, where the author was unsure, and what was actually run.

You don't need it. Without it, a review reads the PR title, the description and the linked issue, and works from the diff. The template makes the review sharper in three places:
- **Fewer false findings.** A reviewer, human or agent, flags "why not X?" when the author already rejected X, or calls an agreed deviation a bug. Decisions written down stop that.
- **Gaps in scope.** The diff shows what was built, not what was asked for. Acceptance criteria let the review notice what's missing.
- **Claims to check.** Each line the author fills in is a claim the review checks against the diff. "Schema: none" when the schema changed is a finding.

## The sections

| Section | What the review does with it |
| --- | --- |
| `Closes #` | Fetches the linked issue as part of the intent |
| `Written with` | For people, not the tooling: a reviewer can pick an agent from another model family than the one that wrote the PR |
| **Trivial change** box | Allows the cheaper trivial path. The CLI checks the claim against the diff and the config's `neverTrivial` paths ([Configuration](configuration.md#project-config-configjson)) |
| **Intent** and **Acceptance criteria** | The explainer compares its own description of the diff, written before it reads this, with what the author says the PR is for. Criteria the diff doesn't meet become findings |
| **Decisions & deviations** | Explains code that would otherwise look wrong or unexplained, so it isn't reported |
| **Blast radius** | Each line is a claim. The explainer checks it against the facts the CLI pulls from the diff: callers, schema, env vars, outbound sends (`scripts/review/signals.ts`) |
| **Uncertainty** | Tells the planner and auditor where to look hardest |
| **Evidence** | What was run, so the audit can tell tested behaviour from claimed behaviour |

There's no "what changed" section and no test plan on purpose. The review describes the change from the diff, and the planner writes its own test plan without reading the PR's tests ([How it works](how-it-works.md)).

HTML comments are stripped before the review reads the description, so the template's guidance never counts as the author's words.

## Optional sections

Add these to your repository's copy when they apply.

**Expected paths.** To have the review flag changes outside a PR's scope, the author lists the paths the PR may touch ([Expected paths](getting-started.md#declare-a-prs-expected-paths)). The template carries it as a commented-out example: an empty `## Expected paths` heading would count as a list that matches nothing.

**Mobile.** For a repository with a mobile app (`mobileRoot` in [Configuration](configuration.md#project-config-configjson)), add this section so the review can tell "not run on a device" from "unknown":

```markdown
## Mobile
<!-- Delete this section if the mobile app is untouched. Otherwise run it on a simulator or device. Unit tests alone don't count. -->
- [ ] **iOS**: <!-- simulator or device, iOS version -->
- [ ] **Android**: <!-- emulator or device, API level -->
- **Not run on / why:** 
```

The CLI reads the `## Mobile` heading and the `**iOS**` and `**Android**` boxes by their exact wording (`scripts/review/paths.ts`). Without the section, platform testing is reported as unknown and the auditor looks for device evidence elsewhere in the description.

## Rules

- **Keep the marker wording.** The trivial box must stay `- [ ] **Trivial change**`, or the config's `trivialCheckbox` must match your wording. `""` turns the trivial path off.
- **Delete what doesn't apply.** A Blast radius line left in is a claim. "None" under Uncertainty is a claim too.
- **The author owns it.** An agent may fill it in, but the author reads it before submitting.

## Add it to a repository

`reviewkit init` offers it: when the repository has no PR template, it drafts one from `templates/pull_request_template.md`, with the optional sections that fit the repository, and writes it to `.github/pull_request_template.md` only after your yes ([Configuration](configuration.md#reviewkit-init)). When the repository already has one, it suggests the sections it lacks instead.

To add it by hand, copy `templates/pull_request_template.md` to `.github/pull_request_template.md` in your repository and commit it.

ReviewKit's own `.github/pull_request_template.md` is a copy of the shipped template. A test keeps the two identical.
