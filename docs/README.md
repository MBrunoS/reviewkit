# Documentation

New to ReviewKit? Read these in order. (`tests/unit/review/docs.test.ts` checks that every doc is linked here once.)

## Using ReviewKit

- [Getting started](getting-started.md): install, first review, headless and CI, setting up a repository
- [Choosing a review](choosing-a-review.md): target, level, and code review or QA
- [How it works](how-it-works.md): the idea, the stages, and the rules behind the findings
- [Reading the report](the-report.md): the verdict, finding categories and sections
- [The TUI](tui.md): `reviewkit ui`, to start, follow and browse reviews
- [Discussing a review in your agent](your-agent.md): hand a finished review to Claude or Codex
- [Finding lifecycle](finding-lifecycle.md): what happens to a finding across runs
- [The revert check](revert-check.md): how tests are proven to depend on the change
- [QA mode](testing-a-change.md): testing a change without a code review
- [Running the app](running-the-app.md): manual checklists and optional app preparation
- [The PR template](pr-template.md): the optional template and what it gives the review
- [Configuration](configuration.md): your settings and a repository's `.reviewkit/` files

## Cost and data

- [Budgets and evidence reuse](budgets.md): investigation limits and the token budget
- [Compare review runs](review-comparison.md): usage, timing and cost estimates
- [Exports](stats-export.md): `review.json`, adapters, and the stats JSON and CSV
- [The review contract](review-spec.md): the versioned `review.json` format

## Working on ReviewKit

- [Architecture](architecture.md): the pieces, the review workspace, isolation and cleanup
- [Development](development.md): tests, changing a skill, and house style
