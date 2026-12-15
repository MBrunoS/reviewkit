# Running the App (execute and the hand-off)

How a review runs the PR's app to probe it, and how you get it running to test by hand.

When checks need a person, every review writes `checklist.md` (starting state, actions, expected result, a broken-condition step), linked from Check manually and kept after finish. Starting the app is optional, and needs the project's notes.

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

## Execute in a review

Reviews started from the TUI (or `run start` then `run drive`) run **execute** at Standard, and QA at Standard; Deep has none in v1. It probes untested high-risk cases against an isolated running copy of the app, then stops it. Nothing here is sandboxed.

1. After the audit, if it left an untested high-risk case (QA: always), ReviewKit makes the worktree at `<tmp>/reviewkit-app-<run>`, so your checkout is never touched, and installs the PR's dependencies in it **with install scripts on**, with the same environment limits as the revert check. A failed install is recorded in `app-preparation.json` and the session follows your notes from there.
2. A session of its own does the rest. It follows the notes literally: start the app and its throwaway database on free ports, sign in, and probe with `curl` on localhost. It has no command allowlist and no host sandbox, so it runs commands as you. Its environment keeps its own login and proxy, but no other API key, GitHub token or variable named like a secret, and no `DATABASE_URL`.
3. When the session ends, ReviewKit stops its process group, then every process running in the app worktree. `app.pids` is never trusted. A database server or container the notes start elsewhere is not found: have the notes stop it.
4. It is skipped, with the reason on the stage, in CI, in a repository nobody has allowed PR code in, at Deep, or if the worktree can't be made.

## Prepare the app to test by hand (H)

Manual testing is what the hand-off is for. After a review ReviewKit runs, the hand-off is recorded without an agent and the manual checks wait on the report's Manual checks tab. To get the app running for them, press `H` on a delivered review in the TUI (or run `reviewkit run handoff <run>`). It works in the review's own worktree and never your dev setup:

1. ReviewKit makes and installs the app worktree, as for execute. Same rules: only where you allowed PR code, never in CI, install scripts on.
2. A session with no host sandbox and no Bash guard follows your notes: it starts the app on free ports with a throwaway database, creates a test login per role, seeds each check's starting state (`probes/handoff-<slug>.sh`, rerunnable) and checks each deep link. It starts each process detached so that it outlives the session. Mobile checks get a bundler command pointed at the app's LAN address.
3. It appends **Prepared environment** to `checklist.md`: the directory, start command, ports, logins, and for each prepared check its deep link and seed script. Hand-off (or Manual checks) shows it as its first row. It changes nothing else, and never puts a password or temporary URL in the report or `review.json`. Checks that need a real third-party call are listed as "check on staging after deploy".

Record results in the TUI with `m`, in `checklist.md`, or with `reviewkit manual <run> <check> --result pass|fail|skip`.

The app **stays up until you stop it**: press `H` again, or run `reviewkit run handoff <run> --stop`. Stopping ends every process of yours running in the app worktree that started after the preparation began, and notes it under Prepared environment. A database server or container the notes start elsewhere is not found: the section says how to stop it. `reviewkit cleanup` stops it too, and preparing again replaces the section. `--stop` refuses while it is still being prepared. Nothing stops it when you quit the TUI or finish the review.

## Safety

**Execute, the hand-off and the revert check run the PR's code as you, with no sandbox.** That is the trust you already give a branch you check out and test, so use them on your own and your colleagues' PRs, not strangers'. What they can do: read your home folder (SSH keys, gh's token on disk, agent logins), write your checkout, its git hooks and shell profiles, and use the network.

The first review in a repository asks once; the answer is kept in your config folder (`pr-code.json`), which the audit, explain and report sessions can't write. The execute session has a free shell, though, and a prompt-injected PR could steer it into editing that file, `settings.json` or the state database: another reason to run execute only on PRs you trust.

- The app never gets the checkout's `.env` or live keys; if the notes don't say how to avoid them, the agent stops and asks.
- Requests go only to the review's app and its throwaway database, never your dev server, staging or `.env` database.
- Agents never drive a browser. For device checks the app listens on your LAN, with test data only.

## Not covered yet

- **Field validation** on real hosts is tracked in [this #79 comment](https://github.com/MBrunoS/reviewkit/issues/79#issuecomment-6981882094).
- **e2e suites** never run against the app.
- **A sandbox** for the PR's code is parked until after v1 (`V1.md`).
