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

In your own agent session, the agent prepares a worktree with `reviewkit prepare <run> --install`; without `--install` it only creates the checkout and prints the plan. Install scripts and `.pnpmfile.cjs` are disabled, and a PR that makes Yarn run its own code is refused; other package-manager config is trusted, so prepare only PRs you'd install. It never starts the app. A review ReviewKit runs (the TUI, or `run drive`) prepares the worktree itself instead: see [Execute in a review ReviewKit runs](#execute-in-a-review-reviewkit-runs).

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
- **Tracked processes** in the run's `app.pids`, stopped by the end-of-review trim (a review you drive yourself), `reviewkit cleanup <N>` or `reviewkit cleanup --purge`.

## Execute in a review ReviewKit runs

Reviews started from the TUI (or `run start` then `run drive`) run execute at Standard, and QA at Standard; Deep has none in v1. Nothing here is sandboxed.

1. After the audit, if it left an untested high-risk case (QA: always), ReviewKit makes the worktree at `<tmp>/reviewkit-app-<run>` and installs the PR's dependencies in it **with install scripts on**, with the same environment limits as the revert check. A failed install is recorded in `app-preparation.json` and the session follows your notes from there.
2. A session of its own does the rest. It follows the Running the app notes literally: start the app and its throwaway database, sign in, and probe with `curl` on localhost. It has no command allowlist and no host sandbox, so it runs commands as you. Its environment keeps its own login and proxy, but no other API key, GitHub token or variable named like a secret, and no `DATABASE_URL`.
3. When the session ends, ReviewKit stops its process group, then every process running in the app worktree. `app.pids` is never trusted. A database server or container the notes start elsewhere is not found: have the notes stop it.
4. It is skipped, with the reason on the stage, in CI, in a repository nobody has allowed PR code in, at Deep, or if the worktree can't be made.

## The hand-off

A review ReviewKit runs gets no hand-off session on its own: after the report, ReviewKit records the hand-off as done, and manual checks wait on the report's Manual checks tab. Asking for the app is a separate step, [`H`](#prepare-the-app-to-test-by-hand-h). The text below is what a hand-off in your own agent session does.

After the draft report, the hand-off applies your preparation choice. For running checks it starts the app, creates a login per role, turns on the PR's feature flag for the review user only, seeds each check's data, and adds deep links and a **"break a condition"** step to `checklist.md`. Mobile checks get a bundler command pointed at the app's LAN address (stop it before finishing). Checks that need a real third-party call are listed as "check on staging after deploy".

Record results in `checklist.md` or with `reviewkit manual <run> <check> --result pass|fail|skip`; the run doesn't wait for them. The app stops when the review finishes, or sooner with `reviewkit cleanup <N>`.

## Prepare the app to test by hand (H)

Manual testing is what the hand-off is for, so a review ReviewKit runs can do it when you ask. In the TUI, `H` on a delivered review (or `reviewkit run handoff <run>`) does this, in the review's own worktree and never your dev setup:

1. ReviewKit makes and installs the app worktree, as before execute (`app-prepare.ts`). Same rules as execute: only where you allowed PR code, never in CI, install scripts on.
2. A session with no host sandbox and no Bash guard, as execute's, follows your Running the app notes: it starts the app on free ports with a throwaway database, creates a test login per role, seeds each check's starting state (`probes/handoff-<slug>.sh`, rerunnable) and checks each deep link. It starts each process detached so that it outlives the session.
3. It appends **Prepared environment** to `checklist.md`: the directory, start command, ports, logins, and for each prepared check its deep link and seed script. Hand-off (or Manual checks) shows it as its first row. It changes nothing else: the report and `review.json` stay as they were, and it never puts a password or temporary URL in them.

The app **stays up until you stop it**: press `H` again, or `reviewkit run handoff <run> --stop`. Stopping ends every process of yours running in the app worktree that started after the preparation began, and notes it under Prepared environment. A database server or container the notes start elsewhere is not found: the section says how to stop it. Removing the review (`reviewkit cleanup`) stops it too, and preparing again replaces the section. `--stop` refuses while it is still being prepared. Nothing stops it when you quit the TUI or finish the review. `app.pids` is never read for this: PR code can write it.

## Safety

**Execute and the revert check run the PR's code as you, with no sandbox.** That is the trust you already give a branch you check out and test, so use them on your own and your colleagues' PRs, not strangers'. What they can do: read your home folder (SSH keys, gh's token on disk, agent logins), write your checkout, its git hooks and shell profiles, and use the network. The first review in a repository asks once; the answer is kept in your config folder, which the audit, explain and report sessions can't write. The execute session has a free shell, though, and a prompt-injected PR could steer it into editing that file, `settings.json` or the state database: another reason to run execute only on PRs you trust.


- The app never gets the checkout's `.env` or live keys; if the notes don't say how to avoid them, the agent stops and asks.
- Requests go only to the review's app and its throwaway database, never your dev server, staging or `.env` database.
- Agents never drive a browser. For device checks the app listens on your LAN, with test data only.

## The pieces

| Path | What it is |
| --- | --- |
| `skills/review-execute/`, `skills/review-handoff/` | The two stages |
| `scripts/review/prepare.ts` | Pinned worktree and dependency install, in your own agent session |
| `scripts/review/app-prepare.ts`, `app-sweep.ts` | A review ReviewKit runs: the launcher's worktree and install, and stopping what execute leaves in it |
| `scripts/review/handoff-drive.ts`, `handoff-state.ts`, `handoff-prompt.ts` | `H`: `run handoff`, its record and stop, and the session's prompt |
| `scripts/review/manual-checklist.ts` | Checklist validation and rendering |
| `scripts/review/config.ts` | `projectRunsApp()`: gates execute on the Running the app notes |
| `scripts/review/cleanup.ts` | `stopApp()`: stops `app.pids` processes and removes the worktree |

## Not covered yet

- **Field validation** on real hosts is tracked in [this #79 comment](https://github.com/MBrunoS/reviewkit/issues/79#issuecomment-6981882094).
- **e2e suites** never run against the app.
