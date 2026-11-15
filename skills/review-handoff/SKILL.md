---
name: review-handoff
description: Reviewer-side hand-off for a PR. Leaves the PR head running locally, the way the project's notes say, seeds the data each remaining manual check needs, and writes a checklist the reviewer clicks through (web, device, and what only staging can show). Requires the plan, audit and a draft report; normally run by review-pr.
user-invocable: false
disable-model-invocation: true
argument-hint: <run-id | pr-number>
---

> **Projects that say how to run their app.** This stage needs a `## Running the app` section in the run’s `project.md`: how to start the app from a fresh checkout, how to get a throwaway database, how to sign in as each role, and where the web app's routes are defined. Without it, stop and say so: the checks stay in the report's "Check manually" / "On device". Use `<ws>/project.md`. For an older run without a snapshot, use the repository’s `.reviewkit/project.md` and skip its rule sections.

# Review: hand-off for PR $ARGUMENTS

**CLI path.** Use the stage spec's absolute `cli` field as `<cli>` and its `toolRoot` as `<root>`. For a direct call without a stage spec, use the caller's resolved paths or resolve this skill file's real path and take its plugin root two directories above the skill directory. Quote `<cli>` in commands. `<entry>` is the review command for the current installation (Claude plugin `/reviewkit:review`, manual Claude `/review`, or Codex `$review`).

Everything an agent could prove has been proved. What's left needs a person: how a screen looks and behaves, a flow across pages, a device. Your job is to make those checks take minutes. You prepare a running app with the data already in place, plus a checklist that says exactly where to click and what to expect. Then you hand over.

## 0. Preconditions

- **The run.** In a coordinated review, or as a background agent, `$ARGUMENTS` is a run id such as `42-3`: PR 42, its third run. It's **`<run>`** below, and **`<ws>`** is the run's own folder, `.review/pr-42/runs/3/`. Every file named below is in `<ws>`, and **`<N>`** is the PR number. Run on its own with a PR number, find the run with `"<cli>" status <N>`: use the newest `active` run, its id and its `workspace`. If the PR has no active run, stop and say which stage to run first.
- In a coordinated review the coordinator has already run `"<cli>" stage begin <run> handoff`. Run on its own, run it yourself before step 1; it refuses until the report is done.
- `<ws>/plan.md` and `audit.md` must exist. `report.md` should exist as a draft; in a coordinated review it always does.
- Read `report.md` (draft), `audit.md` and `execute.md` if present, and the `> **Mobile:**` line of `intent.md`.
- **Ask what to prepare.** After collecting the checks in step 1, show the whole draft report and the checks grouped by web, device and staging, with counts. Offer only applicable choices: web, device, both or nothing. Say that a device needs a bundler and simulator/emulator. Never start or seed before the reviewer chooses. Prepare only the chosen kinds. With no checks or on "nothing", return without a hand-off. Staging-only checks remain for after deploy.
- After writing the checklist, show the whole draft report followed by the checklist, URL, logins and mobile command. Recommend recording results in checklist.md and resuming with `<entry> N --finish`. Return **pause for reviewer** to the coordinator: it marks this stage done, then stops without trimming or running finish. Resume only when the reviewer supplies results or asks to finish.

## 1. Collect the checks (at most `budget.limits.checks`)

Use the stage spec's limit (eight without a spec). Checks beyond it stay in the report's "Check manually" and "On device" lists, marked not prepared.

Take, H risk first:
- the draft report's "Check manually" and "On device" items;
- execute's **inconclusive** cases that a screen can show;
- explain's uncertainty items that need eyes on the UI.

Never include something already proved by a test, the revert check or a probe. If nothing is left, write no checklist, tell the coordinator there's nothing to hand off, and stop.

Sort each check into one of three kinds:
- **Web:** done in the browser against the local app.
- **Device:** a mobile behaviour, with its platform (`ios`, `android`, `either`, `both`) from the plan.
- **Staging only:** needs a real third-party call (payments, email or SMS delivery, maps). The local app has no live keys. Say what to check on staging after deploy, and don't seed anything for it.

## 2. Hard rules

- **Never drive a browser** (in-app browser, Claude in Chrome, Playwright), not even to check that a link works. Verify data through the API instead. The person opens the links.
- **Only the app you start, its throwaway database, and no live keys**, as in `review-execute`. Never the reviewer's dev server, staging or `.env`.
- **Never change the code under review.**

## 3. Start the app

Reuse the worktree `review-execute` left, or create it, at the run's recorded head (`<head>` is `head` in `<ws>/meta.json`; `refs/review/pr-<N>` can move to a newer push mid-run):

```bash
app="${TMPDIR:-/tmp}/reviewkit-app-<N>"
[ -d "$app" ] || git worktree add --detach "$app" "<head>"
git -C "$app" checkout --detach "<head>"
```

Follow the project's "Running the app" section from `$app`, as `review-execute` does: the throwaway database, then the server and worker on free ports, and the web app too if web was picked. Start each process in the background and append its PID to `<ws>/app.pids`. Note the web URL. For device checks, work out from the notes how to point the mobile app at this server (an env var for the API URL, set on the command that starts the bundler), using this machine's LAN address so a phone can reach it.

## 4. Logins, flags and data

- **Logins:** create the users each check needs, the way the notes say, with a password you print in the checklist. One tenant for the whole checklist unless a check is about tenancy.
- **Feature flags:** if the diff gates the change behind a flag, turn it on for the review user or tenant only, the way the notes say. Never globally.
- **Data:** create what each check needs through the API, the way `review-execute` does. Seed the state the check starts from (an overdue invoice, a list with three items, a skipped step), not just an empty record. Keep each seeding script in `<ws>/probes/handoff-<slug>.sh` so a failure can be rerun.
- **Links:** for each check, find the page's route where the notes say routes are defined, and build a deep link on the web URL with the seeded ids. Confirm every id with a GET on the API that the page loads its data from: 200 and the expected fields. A link to data you didn't confirm is worse than no link.

## 5. Device checks

- Name the platform for each check. Remember who can run what: only a Mac runs the iOS simulator; the Android emulator runs anywhere.
- Shared JS: give the reviewer the command that starts the bundler from `$app`, on its own port, pointed at this server's LAN address. It must never read the reviewer's own mobile `.env`. The bundler is the reviewer's process: the checklist tells them to stop it (Ctrl-C) when they're done, because ending the review deletes the worktree it runs from.
- Native changes (native modules, app config, new native dependencies) need a development build made from `$app` first: say so, with the command from the notes.
- The phone must be on the same network as this machine, and the server must listen on an address it can reach. Say so in the checklist.
- Seed device checks with the same logins and data.

## 6. Write `<ws>/checklist.md`

```markdown
# Hand-off: PR #N, <title>
Web: <web URL> · Mobile: `<the bundler command>` (only if there are device checks)
Logins (password `<password>`): <role> <email> · <role> <email>
The app runs until the review finishes. Anyone on this network may reach it while it's up: test data only, no live keys.
If you started the bundler for the device checks, stop it (Ctrl-C) before finishing.

For each check, set **Result:** to pass, fail or skip, and write what you saw under Notes. You can also just tell the agent.

## 1. [H] Web: <what to verify, in words>
Open: <deep link> as **<role>**
Steps:
1. <exact click or input>
2. …
Expect: <what should be on screen, specifically>
Then break a condition: <one step that takes away what this behaviour depends on: the screen closed when the event arrives, a second session or tab acting, the network offline then back, a lesser role>
Expect: <what should still be true>
Why: <the risk, in one line: what goes wrong if this is broken>
Result:
Notes:

## 2. [H] Device (android): <what to verify>
…

## Staging only
- **[M] <what to verify>:** needs <payments/email/…>. After deploy to staging: <steps>.
```

Steps are exact: which button, which field, which value. "Check that it works" is not a step.

**Every check gets a "break a condition" step.** A check done only under ideal conditions (one tab, connection up, the screen open the whole time) proves the happy path, and that is usually the part the tests already cover. Take the condition from the plan's `condition` cases, or ask what the behaviour silently depends on. For a second session, create another login in the same tenant and say to use a private window. For the network, say: DevTools → Network → Offline, act, then back online. Leave the step out only when nothing about the behaviour depends on anything beyond the click itself.

## 7. Mark the draft report and hand over

Append this line to the `header` string of `report-prose.json`:

```markdown
**Hand-off:** pending, <n> checks for the reviewer
```

Then run `"<cli>" report <run>`, `"<cli>" check-review <run>`, and `"<cli>" stage done <run> handoff`.

Your message to the reviewer is the whole checklist, followed by:
- how to record results: in the file, or by telling you in this session;
- how to finish: say "done" here, or run `<entry> <N> --finish` later, from any session, where `<N>` is the PR number. The workspace keeps everything until then;
- that the app stops when the review finishes, and that `"<cli>" cleanup <N>` stops it sooner (it also removes the PR's workspaces).

Then stop and wait. Do not trim the workspace and do not stop the app.

