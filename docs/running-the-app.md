# Running the App, QA and PR Code

How a review runs the PR's app, what QA mode is, how you get the app running to test by hand, and what all of that trusts.

When checks need a person, every review writes `checklist.md` (starting state, actions, expected result, a broken-condition step), linked from Check manually and kept after finish. Starting the app is optional and needs the project's notes.

## The project's notes

Add this section to `.reviewkit/project.md`. Set-up (`i` in the terminal UI) drafts it when the repository shows every step, and lists gaps under Open questions otherwise.

```markdown
## Running the app (for execute and the hand-off)
- Start: <commands, from a fresh checkout; how to pick the port; the env it needs, with no live third-party keys>
- Database: <how to create and migrate a throwaway local database>
- Logins: <how to create a user with a given role; the roles>
- Feature flags: <how to turn one on for a single user or tenant>
- Web routes: `<where routes are defined>`
- Mobile: <how to point the app at a given API URL>
```

The agent follows it literally, so every step must work from a fresh checkout without anyone's `.env`. `reviewkit settings` says whether reviews here will run execute, and why not.

## Execute

At Standard (and in QA) a review **executes**: it probes untested high-risk cases against an isolated copy of the app, then stops it. Deep has none in v1. Nothing here is sandboxed.

1. After the audit, if it left an untested high-risk case (QA: always), ReviewKit makes a worktree at `<tmp>/reviewkit-app-<run>`, so your checkout is never touched, and installs the PR's dependencies in it **with install scripts on**. A failed install is recorded in `app-preparation.json` and the session follows your notes from there.
2. A session of its own follows the notes literally: starts the app and a throwaway database on free ports, signs in, and probes with `curl` on localhost. It has no command allowlist and no host sandbox. Its environment keeps its own login and proxy, but no other API key, GitHub token or secret-like variable, and no `DATABASE_URL`.
3. When it ends, ReviewKit stops its process group, then every process running in the app worktree. `app.pids` is never trusted. A database server or container the notes start elsewhere isn't found: have the notes stop it.
4. It is skipped, with the reason on the stage, in CI, in a repository nobody has allowed PR code in, at Deep, or if the worktree can't be made.

## QA mode

For testers: no code reading, no code review. QA plans cases from what the change says (without reading its own tests), probes the riskiest against the app, and leaves a checklist of what only a person can see. Pick **QA** in the New review popup (`n`, then `←`/`→`), or `reviewkit run start 42 --qa` then `reviewkit run drive <run>`. It works on a PR, commit, range or uncommitted work with `--intent`; it always tests the whole change at Standard. It needs the notes above; without them it stops before doing any work (set-up drafts them).

The QA report reads: an outcome line (`6 cases · 1 failed · 2 worked · 1 couldn't tell · 1 left for a person · 1 not tested`), then **Failed**, **Needs you** (open checks, riskiest first; steps are in `checklist.md`), **What was tried** (one line per probe), **Checked by hand**, **Not tested** (with the reason), **What it should do** and **Coverage**. "Couldn't tell" and "not tested" never mean it works, and a QA report never says "nothing blocks": it looked for no code problems. `reviewkit post <run>` posts it on your yes; `export --github-check` makes a neutral check named "ReviewKit QA" (SARIF and inline review are refused). Its `review.json` is version 0.9 ([review spec](review-spec.md#testing-reviews-v08-v09)).

## Prepare the app to test by hand (h)

After a review ReviewKit runs, the hand-off is recorded without an agent and the manual checks wait on the Test step. To get the app running for them, press `h` on the Test step of a delivered review (or `reviewkit run handoff <run>`). It works in the review's own worktree, never your dev setup, and follows the same rules as execute:

1. ReviewKit makes and installs the app worktree.
2. A session with no sandbox and no Bash guard follows your notes: starts the app detached on free ports with a throwaway database, creates a test login per role, seeds each check's starting state (`probes/handoff-<slug>.sh`, rerunnable) and checks each deep link. Mobile checks get a bundler command pointed at the app's LAN address.
3. It appends **Prepared environment** to `checklist.md`: directory, start command, ports, logins, and each check's deep link and seed script. It never puts a password or temporary URL in the report or `review.json`. Checks that need a real third-party call are listed as "check on staging after deploy".

Record results with `y`, `x` and `s` on the Test step or `reviewkit manual <run> <check> --result pass|fail|skip`. The app **stays up until you stop it**: press `h` to open the Hand-off panel and `h` there, or `reviewkit run handoff <run> --stop`, which ends every process of yours in the app worktree that started after the preparation began. `reviewkit cleanup` stops it too. Nothing stops it when you quit the TUI or finish the review.

## Safety

**The revert check, execute and the hand-off run the PR's code as you, with no sandbox.** That is the trust you already give a branch you check out and test, so use them on your own and your colleagues' PRs, not strangers'. They can read your home folder (SSH keys, gh's token on disk, agent logins), write your checkout, its git hooks and shell profiles, and use the network.

The first review in a repository asks once; the answer is kept in `pr-code.json` in your config folder, which the audit, explain and report sessions can't write. The execute session has a free shell, though, and a prompt-injected PR could steer it into editing that file, `settings.json` or the state database: another reason to run execute only on PRs you trust. Nothing runs in CI.

The app never gets the checkout's `.env` or live keys (if the notes don't say how to avoid them, the agent stops and asks), requests go only to the review's app and its throwaway database, and agents never drive a browser. A sandbox is parked until after v1 (`V1.md`); the threat list is in `spec/185-driven-pr-code.md`.
