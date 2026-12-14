# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

The web surface is a planned public landing page. The product itself is a terminal UI (Ink, `reviewkit`) plus a markdown report; the landing page explains and installs that product, it does not replace it.

## Users
Individual developers who review other people's pull requests on GitHub, in JavaScript and TypeScript repositories, and already use Claude Code or Codex. They are about to approve or request changes on a PR and want a skeptical second opinion: where to read closely, what is wrong or unproven, and what they still have to test by hand. They live in a terminal and an editor.

## Product Purpose
ReviewKit helps a person review a pull request. They start a review in its terminal UI; their own Claude Code or Codex studies the change and hands back a short report with a verdict line, a reading guide (Read closely / Skim / Safe to skip), findings ready to paste as PR comments, and a manual testing checklist. Success is a reviewer who catches what the PR's own tests miss, spends their attention where it matters, and decides faster with evidence.

The landing page's job: make a developer understand the idea in seconds and get to `install.sh` and `reviewkit`.

## Positioning
A PR's own tests were written by its author, so they test what the author thought of. ReviewKit splits the review in two:
1. **What should be tested?** A planner writes a test plan from the PR's intent and source diff **without reading the PR's tests**.
2. **Is it tested?** An auditor maps the PR's tests to that plan, and the **revert check** reruns them with the change taken away to prove they actually depend on it.

It runs on the reviewer's own agent and plan, and it is advisory: it never approves, merges, comments or files anything without the person's yes.

## Operating Context
- Started from the terminal UI (`reviewkit`, then `n`); followed, read and finished there (`F`).
- Discussed afterwards in Claude Code or Codex through the `reviewkit` skill (`a` in the TUI hands the review over).
- Lives alongside `git`, the `gh` CLI, GitHub PRs, and the repository's test runner.
- Review depth is picked from size and risk: Lite, Standard, Deep.

## Capabilities and Constraints
- Supports JS/TS repositories on GitHub. The revert check needs a JS/TS test runner (vitest, jest, node:test, mocha, bun test, or JUnit XML); other languages still get planning, explanation and audit.
- Requires git, Node 22.13+, `gh` logged in, and Claude Code or Codex.
- Reviews bill the person's own `claude`/`codex` plan or API key.
- Finding categories: Blocker, Should fix, Test improvement, Follow-up.
- Scope is frozen until v1 (see `V1.md`); v1 ends with publishing the repository publicly (#51). The install line (`curl … install.sh | bash`) points at the repository and only works once it is public; updates are the same line, run again, moving to the newest release tag.
- Terminology to keep: review, run, level (Lite/Standard/Deep), report, reading guide, finding, manual check, hand-off, revert check, finish.
- Open: landing page hosting, domain and stack are not decided.

## Brand Commitments
- Tagline: "A skeptical second read for the PRs you review." Landing headline: "Know what to ask before you approve." The job is "tell me what to ask before I approve"; the blind plan and the revert check are proof of the method, not the headline (positioning chosen Dec 2026).
- Proof on the page comes from real reports (ReviewKit's own PR #116 Blocker today). Don't promote the reading guide as triage until it sorts files in real reports.
- Name: ReviewKit.
- Voice: plain words, short sentences, no jargon or hype; say what it does and what it doesn't. The README and `docs/` are the reference.
- Keyboard-first and terminal-native: everything in the product is reachable by keys, works in plain terminals, and produces copy-pasteable output.
- No logo or visual assets exist yet.

## Evidence on Hand
- Product copy: `README.md`, `docs/` (start with `docs/how-it-works.md`, `docs/the-report.md`, `docs/tui.md`).
- Internal measurement notes in `research_notes/` (`issue79-measurements.md`, `pr88-measurements.md`): internal, not for public claims unless confirmed.
- No testimonials, users, benchmarks, screenshots or recordings yet. Do not invent any; a real TUI capture or a real report excerpt is the honest demo.

## Product Principles
1. **The reviewer decides.** ReviewKit advises with evidence and never acts on its own.
2. **Prove, don't assert.** A test counts when the revert check shows it depends on the change; an unproven claim is labelled unproven.
3. **Independence from the author's view.** Plan what should be tested before looking at what was tested.
4. **Spend the reviewer's attention well.** Short report, clear verdict, a reading guide that says what to skip.
5. **Your tools, your terminal.** It runs on the person's own agent, plan and keyboard.

## Accessibility & Inclusion
Keyboard-first throughout; the landing page should be fully usable by keyboard and readable in plain text (code blocks copyable). No further requirement established.
