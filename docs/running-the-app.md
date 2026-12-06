# Running the App (execute and hand-off)

How a review prepares manual tests and, when the project says how, runs the app.

When checks need a person, every level writes `checklist.md` (starting state, actions, expected result, a broken-condition step), linked from Check manually and kept after finish.

Preparation on top of the checklist is optional:

| Level | What you get | What it needs |
| --- | --- | --- |
| Checklist only | Instructions for your own setup | Nothing extra |
| Worktree | A pinned checkout with dependencies installed and a start command when the root package has dev/start | `package.json` and a package manager |
| Seeded | Worktree plus rerunnable scripts for each check's starting data | Verified schema, throwaway database, test roles |
| Running | App processes, test logins and flags, seeded data, verified deep links | Verified startup and isolation notes |

The agent prepares a worktree with `reviewkit prepare <run> --install`; without `--install` it only creates the checkout and prints the plan. Install scripts and `.pnpmfile.cjs` are disabled, and a PR that makes Yarn run its own code is refused; other package-manager config is trusted, so prepare only PRs you'd install. It never starts the app, and headless Phase A refuses it.

**Execute** is a separate optional stage: it probes untested high-risk cases against an isolated running app, then stops it. It requires Running the app notes, as does [QA mode](testing-a-change.md) (`--qa`).

## The project's notes

Add this section to `.reviewkit/project.md`. `reviewkit init` drafts it when the repository shows every step, and lists gaps under Open questions otherwise.

```markdown
## Running the app (for execute and the hand-off)
- Start: <commands, from a fresh checkout; how to pick the port; the env it needs, with no live third-party keys>
- Database: <how to create and migrate a throwaway local database>
- Logins: <how to create a user with a given role; the roles>
- Feature flags: <how to turn one on for a single user or tenant>
- Web routes: `<where routes are defined>`
- Mobile: <how to point the app at a given API URL>
```

The agent follows it literally, so every step must work from a fresh checkout without anyone's `.env`. `reviewkit settings` says whether reviews here will run execute and the hand-off, and why not.

## How the app runs

- **Its own worktree** at `<tmp>/reviewkit-app-<run>`, so your checkout is never touched. The hand-off checks the pinned head before reusing it.
- **Free ports and a throwaway database,** created as the notes say.
- **Tracked processes** in the run's `app.pids`, stopped by the end-of-review trim, `reviewkit cleanup <N>` or `reviewkit cleanup --purge`.

## The hand-off

> **Not runnable for now:** headless reviews skip it. It returns once ReviewKit runs it from the TUI ([#161](https://github.com/MBrunoS/reviewkit/issues/161)).

After the draft report, the hand-off applies your preparation choice. For running checks it starts the app, creates a login per role, turns on the PR's feature flag for the review user only, seeds each check's data, and adds deep links and a **"break a condition"** step to `checklist.md`. Mobile checks get a bundler command pointed at the app's LAN address (stop it before finishing). Checks that need a real third-party call are listed as "check on staging after deploy".

Record results in `checklist.md` or with `reviewkit manual <run> <check> --result pass|fail|skip`; the run doesn't wait for them. The app stops when the review finishes, or sooner with `reviewkit cleanup <N>`.

## Safety

- The app never gets the checkout's `.env` or live keys; if the notes don't say how to avoid them, the agent stops and asks.
- Requests go only to the review's app and its throwaway database, never your dev server, staging or `.env` database.
- Agents never drive a browser. For device checks the app listens on your LAN, with test data only.

## The pieces

| Path | What it is |
| --- | --- |
| `skills/review-execute/`, `skills/review-handoff/` | The two stages |
| `scripts/review/prepare.ts` | Pinned worktree and dependency install |
| `scripts/review/manual-checklist.ts` | Checklist validation and rendering |
| `scripts/review/config.ts` | `projectRunsApp()`: gates execute on the Running the app notes |
| `scripts/review/cleanup.ts` | `stopApp()`: stops `app.pids` processes and removes the worktree |

## Not covered yet

- **Field validation** on real hosts is tracked in [this #79 comment](https://github.com/MBrunoS/reviewkit/issues/79#issuecomment-6981882094).
- **e2e suites** never run against the app.
