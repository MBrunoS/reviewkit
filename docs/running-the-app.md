# Running the App (execute and hand-off)

> **Audience:** reviewers preparing manual tests, with or without project startup notes.

Manual testing has its own deliverable. Whenever checks need a person, the report writes `checklist.md` with each check's starting state, exact actions, expected result and a broken-condition check. It is linked from Check manually, works against your own dev setup without notes, and survives finish's trim. Lite writes it too; disabling optional hand-off preparation does not disable the checklist.

Preparation is optional and selected by the reviewer:

| Level | What you receive | What it needs |
| --- | --- | --- |
| Checklist only | Complete manual/device/staging instructions for your own setup | Review evidence; no app notes |
| Worktree | Detached pinned checkout, dependencies installed and an exact startup command when the root package provides dev/start | package.json and the package manager; no project notes |
| Seeded | Worktree plus rerunnable scripts for each check's starting data | Verified schema, throwaway database and test roles |
| Running | Selected app processes, test logins/flags, seeded data and verified deep links | Verified startup and isolation instructions |

Worktree preparation is `reviewkit prepare <run> --install`, which the agent runs for you (it's listed by `reviewkit help agent`). Without `--install` it creates the checkout and prints the install/start plan. It reports the actual installation result and limitations, including missing commands or workspace selection in a monorepo. Dependency lifecycle scripts are disabled, and so is a pnpm `.pnpmfile.cjs`; installation is refused when the pull request makes Yarn run its own code (`yarnPath` or `plugins` in `.yarnrc.yml`, `yarn-path` in `.yarnrc`). Installation still trusts the repository's other package-manager configuration, such as registries, so prepare only pull requests you are willing to install. Native builds/code generation may need another verified step. It never starts the app. Headless Phase A refuses preparation.

The agent can start this command in the background during analysis after you select preparation. Hand-off joins it and prepares the selected checks. Every shortfall says what couldn't be prepared and why; it never removes the checklist. If setup is discovered and actually verified during a running hand-off, the agent shows a secret-free proposed Running the app section and offers to save it. Your acceptance is required before it edits the project notes.

**Execute** remains a separate optional stage: it probes untested high-risk cases against an isolated running app, then stops its app. Execute still requires Running the app notes.

[QA mode](testing-a-change.md) (`--qa`) runs only the plan, execute and the hand-off, for people who test rather than review code. It requires these notes and refuses without them.

## The project's notes

Add this section to `.reviewkit/project.md`. `reviewkit init` drafts it when the repository shows every step, and lists what's missing under Open questions otherwise.

```markdown
## Running the app (for execute and the hand-off)
- Start: <commands, from a fresh checkout; how to pick the port; the env it needs, with no live third-party keys>
- Database: <how to create and migrate a throwaway local database>
- Logins: <how to create a user with a given role; the roles>
- Feature flags: <how to turn one on for a single user or tenant>
- Web routes: `<where routes are defined>`
- Mobile: <how to point the app at a given API URL>
```

The agent follows it literally, so every step must work from a fresh checkout without anyone's `.env`. `reviewkit settings` says whether a review in the current repository will run execute and the hand-off, and why not.

## How the app runs

- **Its own worktree.** The PR head is checked out to `<tmp>/reviewkit-app-<run>` for selected preparation (older execute worktrees use `<tmp>/reviewkit-app-<N>`), so your checkout is never touched. Each prepared run owns its checkout; the hand-off verifies its pinned head before reuse.
- **Free ports and a throwaway database,** created the way the notes say.
- **Tracked processes.** Each process is started as a background job and its PID is recorded in the run's `app.pids`, in `.review/pr-<N>/runs/<seq>/`. The trim at the end of the review, `reviewkit cleanup <N>` and `reviewkit cleanup --purge` stop them and remove the worktree.

## The hand-off

> **Not runnable for now (#158).** The hand-off ran in the plugins' review session, which no longer coordinates a review. Headless reviews skip it, so this section describes what returns once ReviewKit runs the hand-off itself from the TUI ([#161](https://github.com/MBrunoS/reviewkit/issues/161)).

After the draft report, the review shows the checklist and honors your earlier preparation choice or offers checklist only, worktree, seeded or running, with web/device selection. For running checks it:

- starts the app, with the web client only if you picked web;
- creates logins for every role the checks need;
- turns on the PR's feature flag for the review user or tenant only;
- seeds the data each check starts from, through the API;
- adds preparation details to `checklist.md`. Each check has a deep link, the login to use, exact steps and the expected result, plus a **"break a condition"** step: a second session, the network offline, a lesser role.

You record each result as pass, fail or skip, in `checklist.md` or with `reviewkit manual <run> <check> --result pass|fail|skip`. The run doesn't wait for them: a pass goes under "Checked by hand", and a fail is listed under Failed manual checks.

**Mobile.** The checklist gives a command that starts the mobile bundler from the app's worktree, on its own port, pointed at the app's LAN address. Open your installed dev client on a phone or simulator on the same network. The bundler is your process: stop it before finishing.

**Staging only.** Checks that need a real third-party call (payments, email or SMS delivery, maps) can't run locally, where the app has no live keys. They're listed as "check on staging after deploy".

The app stops when the review finishes. To stop it sooner: `reviewkit cleanup <N>`, which also removes the workspace.

## Safety

- **No live keys.** The app is started with the environment the notes describe, never from the checkout's `.env`. If the notes don't say how to avoid live keys, the agent stops and asks.
- **No dev server.** Requests go only to the app the review started, never to your dev server or staging.
- **A throwaway database.** Never the one in `.env`, which may be a copy of real data.
- **No browser driving.** The agents never drive a browser; UI checks are for a person.
- **LAN exposure.** For device checks the app listens on your network while it runs. It holds test data only.

## The pieces

| Path | What it is |
| --- | --- |
| `skills/review-execute/`, `skills/review-handoff/` | The two stages |
| `scripts/review/prepare.ts` | Pinned worktree and dependency-install plan/outcome, independent of app notes |
| `scripts/review/manual-checklist.ts` | Structured checklist validation and rendering |
| `scripts/review/config.ts` | `projectRunsApp()`: gates execute on the project’s Running the app notes |
| `scripts/review/cleanup.ts` | `stopApp()`: stops the processes in `app.pids` and removes the app's worktree |

## Not covered yet

- **Field validation.** Automated worktree/checklist tests are documented in `spec/114-reviewer-focus.md`. Deferred measurements and real-host checks have one tracker: [the #79 comment](https://github.com/MBrunoS/reviewkit/issues/79#issuecomment-6981882094).
- **e2e suites** never run against the app.

