# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

The web surface is a planned public landing page. The product itself is a terminal UI (Ink, `reviewkit`) plus a markdown report; the landing page explains and installs that product, it does not replace it.

## Users
Individual developers who review other people's pull requests on GitHub, in JavaScript and TypeScript repositories, and already use Claude Code or Codex. They are about to approve or request changes on a PR and want a second opinion that spends their own tokens and attention well: where to read closely, what is wrong or unproven, and what they still have to test by hand. They live in a terminal and an editor.

## Product Purpose
ReviewKit helps a person review a pull request. They start a review in its terminal UI; their own Claude Code or Codex studies the change and hands back a short report with a verdict line, a reading guide (Read closely / Skim / Safe to skip), findings ready to paste as PR comments, and a manual testing checklist. Success is a reviewer who catches what the PR's own tests miss, spends their attention where it matters, and decides faster with evidence.

The landing page's job: make a developer understand the idea in seconds and get to `install.sh` and `reviewkit`.

## Positioning
Chosen Dec 16 2026 (replacing the Dec 15 "spend your tokens where the risk is"): **Smart code review: scripts check, AI judges.** Subhead: "Your tokens and attention go where they matter." The idea is the split: plain code gathers the facts, picks the depth, runs the PR's tests and checks the agent's report against rules; the person's own Claude Code or Codex is kept for the questions that need judgment. That is the contrast with tools that run many agents and keep what several agree on. It is for the individual who pays for their own plan or API key.

Claims to keep true (checked against the code, Dec 2026):
- Not "one agent": Standard is a few agent sessions, Deep adds subagents, and a different model re-checks findings without proof. Say "no panel, no voting", never "one agent".
- Do not claim it is cheaper, or that spend follows risk. At Standard, cost follows diff size and stage count; risk only moves a change to Deep (by path names), caps the plan at 10 cases and triggers on-demand execute. The claim is "the mechanical work is code, and the estimate is shown first" (input tokens only, rough until there is history).
- Say "checks the evidence" only for what the code enforces (a Blocker needs proof, removed behaviour needs a finding, Safe to skip needs evidence); don't claim it finds more bugs.
- The revert check reruns only the PR's changed tests, at Standard and Deep, needs a JS/TS runner and per-repository consent, and runs PR code with no sandbox.

The method behind it: A PR's own tests were written by its author, so they test what the author thought of. ReviewKit splits the review in two:
1. **What should be tested?** A planner writes a test plan from the PR's intent and source diff **without reading the PR's tests**.
2. **Is it tested?** An auditor maps the PR's tests to that plan, and the **revert check** reruns them with the change taken away to prove they actually depend on it.

It runs on the reviewer's own agent and plan, and it is advisory: it never approves, merges, comments or files anything without the person's yes.

## Operating Context
- Started from the terminal UI (`reviewkit`, then `n`); followed, read and finished there (`f`).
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
- Landing headline: "Smart code review: scripts check, AI judges." Subhead: "Your tokens and attention go where they matter." The blind plan and the revert check are the proof of the method. Replaces "Spend your tokens where the risk is" (Dec 15 2026), "Know what to ask before you approve" and "A skeptical second read for the PRs you review". The word "smart" is the owner's choice; keep it.
- Proof on the page comes from real reports (ReviewKit's own PR #116 Blocker today). Don't promote the reading guide as triage until it sorts files in real reports.
- Name: ReviewKit.
- Voice: plain words, short sentences, no jargon or hype; say what it does and what it doesn't. The README and `docs/` are the reference.
- Keyboard-first and terminal-native: everything in the product is reachable by keys, works in plain terminals, and produces copy-pasteable output.
- Logo (Dec 17 2026): ASCII art, a small page of code with one line lit and the name beside it; in the README and the TUI inbox. Source: `scripts/tui/next/logo.tsx`. No other visual assets exist yet.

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
