# The PR template

ReviewKit's optional PR template, what each section gives the review, and how to add it.

## What it is

`templates/pull_request_template.md` asks the author for what the diff can't show: what the change is for, why it was built this way, where they're unsure, and what they actually ran. Without it, a review uses the PR title, description and linked issue. With it:

- **Fewer false findings**: written-down decisions stop "why not X?" when X was already rejected.
- **Scope gaps**: acceptance criteria let the review notice what's missing.
- **Claims to check**: each filled-in line is checked against the diff. "Schema: none" when the schema changed is a finding.

## The sections

| Section | What the review does with it |
| --- | --- |
| `Closes #` | Fetches the linked issue as part of the intent |
| `Written with` | For people: pick a reviewer from another model family |
| **Trivial change** box | Allows the cheap trivial path, checked against the diff and the config's `neverTrivial` paths ([Configuration](configuration.md#project-config-configjson)) |
| **Intent** and **Acceptance criteria** | Compared with the explainer's own reading of the diff. Unmet criteria become findings |
| **Decisions & deviations** | Explains code that would otherwise look wrong |
| **Blast radius** | Each line is a claim, checked against callers, schema, env vars and outbound sends found in the diff |
| **Uncertainty** | Where the planner and auditor look hardest |
| **Evidence** | What was run, so the audit can tell tested from claimed |

There's no "what changed" or test-plan section on purpose: the review derives both itself ([How it works](how-it-works.md)). HTML comments are stripped before the review reads the description.

## Optional sections

**Expected paths.** Lists the paths a PR may touch, so changes outside them are flagged ([Expected paths](getting-started.md#declare-a-prs-expected-paths)). The template has it commented out, since an empty `## Expected paths` would match nothing.

**Mobile.** For repositories with `mobileRoot` set ([Configuration](configuration.md#project-config-configjson)), so the review can tell "not run on a device" from "unknown":

```markdown
## Mobile
<!-- Delete this section if the mobile app is untouched. Otherwise run it on a simulator or device. Unit tests alone don't count. -->
- [ ] **iOS**: <!-- simulator or device, iOS version -->
- [ ] **Android**: <!-- emulator or device, API level -->
- **Not run on / why:** 
```

Keep the `## Mobile` heading and the `**iOS**` / `**Android**` wording exactly; the CLI matches them.

## Rules

- **Keep the marker wording.** The trivial box must stay `- [ ] **Trivial change**`, or set the config's `trivialCheckbox` to your wording (`""` turns the trivial path off).
- **Delete what doesn't apply.** A Blast radius line left in is a claim; so is "None" under Uncertainty.
- **The author owns it.** An agent may fill it in; the author reads it before submitting.

## Add it to a repository

`reviewkit init` offers to draft `.github/pull_request_template.md` from the shipped template, with the optional sections that fit, and writes it only after your yes ([Configuration](configuration.md#reviewkit-init)). If you already have a template, it suggests the missing sections. Or copy the file by hand.

ReviewKit's own `.github/pull_request_template.md` is kept identical to the shipped template by a test.
