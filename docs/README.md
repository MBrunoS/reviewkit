# Documentation Index

Every `.md` under `docs/` (other than this index) is linked here exactly once (`tests/unit/review/docs.test.ts` checks it). New to ReviewKit? Read them in the order below.

## Using ReviewKit
- [Getting started](getting-started.md) — Prerequisites, installing, your first review, tailoring a repository, updating and uninstalling
- [Choosing a review](choosing-a-review.md) — Which target, which level (and what routing picks on its own), and when to use QA instead of a code review
- [How it works](how-it-works.md) — The idea behind the review, the two phases, what each stage does, and the rules that shape the findings
- [Reading the report](the-report.md) — How to read `report.md`: the verdict line, the four finding categories, and every section
- [Browsing a review in the terminal](tui.md) — `reviewkit ui`: a home screen to pick what to do; a start wizard with the route and the estimate per level; a run's stages, tokens and revert check while it runs; then one review per PR or target, its runs merged: the verdict, the findings of all its runs with the ones a newer run resolved, the reading guide and QA hand-off, and its runs as a timeline, full screen, with keys to file or dismiss a finding, to copy (`c`, `C`) what a screen shows, and to cancel, finish or hand back a run; the repository's review history, your settings to edit, and `doctor`; a command palette on every screen
- [Discussing a review in your agent](your-agent.md) — Hand a finished review to Claude or Codex with a short prompt (`reviewkit guide run`, `a` in the TUI); the reviewkit skill and `reviewkit guide agent`; what the agent may do, and why posting needs your yes to the exact text
- [Compare review runs](review-comparison.md) — Usage, timing, finding differences and cost estimates
- [Export review stats](stats-export.md) — `reviewkit status --verbose`: the summary, and the versioned JSON and CSV export contract
- [The review as a web page](the-report.md#the-review-as-a-web-page) — `reviewkit report <run|pr> --open`: one review as a self-contained HTML page
- [The analytics page](analytics-page.md) — `reviewkit status --open`: one self-contained HTML page of trends across reviews, and what each view counts
- [Finding lifecycle](finding-lifecycle.md) — What happened to each finding across runs, and filed, dismissed (by kind) and resolved counts per rule and model
- [Budgets and evidence reuse](budgets.md) — Investigation limits, the soft token budget, and how stages reuse evidence without unblinding the planner
- [The revert check](revert-check.md) — How the revert check proves a PR's tests depend on its change, its verdicts, and which test runners it supports
- [The PR template](pr-template.md) — The optional template ReviewKit ships, what each section gives the review, and how to add it to a repository
- [Configuration](configuration.md) — Your settings (which stages run), a project's `.reviewkit/` files, `reviewkit init` and `reviewkit check config`
- [QA mode](testing-a-change.md) — Testing a change without a code review: the plan, probes on the running app and a checklist, for people who don't read code
- [Running the app](running-the-app.md) — Manual checklists without app notes; optional worktree, seeded and running preparation; execute and verified startup instructions
- [The review contract](review-spec.md) — The versioned `review.json` contract for review consumers: rendering, closeout and export without the database

## Working on ReviewKit
- [Architecture](architecture.md) — The pieces (skills, agents, scripts, installer), the review workspace, isolation and cleanup
- [Development](development.md) — Tests, changing a skill, reporting a miss, house style for these docs, and what isn't covered yet

