# The PR template

ReviewKit's optional PR template asks the author for what the diff can't show. Without it, a review uses the PR title, description and linked issue. With it there are fewer false findings (written-down decisions stop "why not X?"), scope gaps show up (acceptance criteria), and each filled-in line becomes a claim to check against the diff ("Schema: none" when the schema changed is a finding).

| Section | What the review does with it |
| --- | --- |
| `Closes #` | Fetches the linked issue as part of the intent |
| **Trivial change** box | Allows the cheap trivial path, checked against the diff and the config's `neverTrivial` paths ([Configuration](configuration.md#project-config-configjson)) |
| **Intent**, **Acceptance criteria** | Compared with the explainer's own reading of the diff. Unmet criteria become findings |
| **Decisions & deviations** | Explains code that would otherwise look wrong |
| **Blast radius** | Each line is a claim, checked against callers, schema, env vars and outbound sends |
| **Uncertainty**, **Evidence** | Where the planner and auditor look hardest; what was actually run |

There's no "what changed" or test-plan section on purpose: the review derives both itself. HTML comments are stripped before the review reads the description. **Expected paths** is in the template, commented out ([Getting started](getting-started.md#review-a-pr)).

**Mobile.** For repositories with `mobileRoot` set, so the review can tell "not run on a device" from "unknown". Keep the `## Mobile` heading and the `**iOS**` / `**Android**` wording; the CLI matches them.

```markdown
## Mobile
<!-- Delete this section if the mobile app is untouched. Otherwise run it on a simulator or device. Unit tests alone don't count. -->
- [ ] **iOS**: <!-- simulator or device, iOS version -->
- [ ] **Android**: <!-- emulator or device, API level -->
- **Not run on / why:** 
```

**Rules.** Keep the trivial box's wording (`- [ ] **Trivial change**`), or set the config's `trivialCheckbox` (`""` turns the trivial path off). Delete what doesn't apply: a Blast radius line left in is a claim, and so is "None" under Uncertainty. The author owns it; an agent may fill it in.

Set-up (`i` in the terminal UI, or `reviewkit init`) offers to draft `.github/pull_request_template.md` from `templates/pull_request_template.md` with the sections that fit, and writes it only after your yes. ReviewKit's own copy is kept identical to the shipped one by a test.
