# Running the App (execute and hand-off)

> **Audience:** reviewers whose project says how to run its app, and anyone writing that down for a project. Two optional stages run the PR head locally. They need a `## Running the app` section in the project's `.reviewkit/project.md`; without one, they're skipped and the report lists the manual checks instead.

Two stages run the PR head as a real app:
- **Execute** (`review-execute`) probes the high-risk cases no test proves, with real API requests. It probes at most 6 cases and stops the app when done.
- **Hand-off** (`review-handoff`) leaves the app running with the web client, logins, feature flags and seeded data, and writes `checklist.md`, so a person can check what only a person can.

ReviewKit ships no code that knows how to start your app. The agent follows your project's notes.

## The project's notes

Add this section to `.reviewkit/project.md`. `review init` drafts it when the repository shows every step, and lists what's missing under Open questions otherwise.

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

- **Its own worktree.** The PR head is checked out to `<tmp>/reviewkit-app-<N>`, so your checkout is never touched. Execute and the hand-off share it.
- **Free ports and a throwaway database,** created the way the notes say.
- **Tracked processes.** Each process is started as a background job and its PID is recorded in the run's `app.pids`, in `.review/pr-<N>/runs/<seq>/`. The trim at the end of the review, `reviewkit cleanup <N>` and `reviewkit cleanup --purge` stop them and remove the worktree.

## The hand-off

After the draft report, `/review-pr` lists the checks only a person can do, and asks what to prepare: web, device, both or none. For what you pick, the agent:

- starts the app, with the web client only if you picked web;
- creates logins for every role the checks need;
- turns on the PR's feature flag for the review user or tenant only;
- seeds the data each check starts from, through the API;
- writes `checklist.md`. Each check has a deep link, the login to use, exact steps and the expected result, plus a **"break a condition"** step: a second session, the network offline, a lesser role.

You record each result as pass, fail or skip, in `checklist.md` or in chat; chat wins where they disagree. Then say "done", or run `/review-pr <N> --finish` later. A pass goes under "Checked by hand"; a fail becomes a finding.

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
| `scripts/review/config.ts` | `projectRunsApp()`: does `project.md` have a "Running the app" section? |
| `scripts/review/cleanup.ts` | `stopApp()`: stops the processes in `app.pids` and removes the app's worktree |

## Not covered yet

- **End to end.** Both stages follow the project's notes; they haven't been run end to end in this form yet.
- **e2e suites** never run against the app.
- **Codex** hasn't run the app yet. It needs long-running processes, which Codex's sandbox may require approval for.

