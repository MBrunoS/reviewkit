# Browsing a review in the terminal

> **Audience:** anyone starting, following or reading a review in a terminal, instead of composing `run start` flags, polling `reviewkit status` or scrolling `report.md`. It covers how to open the TUI, the start wizard, what run progress and each tab of the report show, the keys, and what it changes.

`reviewkit ui` opens a finished review full screen, or the progress of a run still going. In a repository with no review yet, it opens the start wizard. Plain `reviewkit`, typed in a terminal inside a repository, opens it too. Anywhere else plain `reviewkit` prints the help as before: without a terminal, outside a repository, with `TERM=dumb`, or with `CI` set (some agents' shell tools run in a terminal, and the browser would wait for keys). Hooks and headless runs never see the browser.

```sh
reviewkit ui          # the newest finished review in this repository
reviewkit ui 42       # the newest run of PR 42: its progress while it runs, else its review
reviewkit ui 42-3     # that run: its progress, or its review once finished
```

`r` lists the runs still going, then the finished reviews `reviewkit status` lists, newest first. A run still going opens in run progress, a finished one in the report. `n` in that list starts a new review.

## Starting a review

The start wizard asks the three questions of [Choosing a review](choosing-a-review.md), one step each, and ends on the exact `reviewkit run start …` command it runs. That command is always at the bottom of the screen, so what you pick is also how you would type it.

1. **Target.** It first finds what `run start` with no target would review: the branch's open PR, else uncommitted work, else the branch's commits since the default branch, with what `run start` says about its pick. Or pick a PR, one commit, a range, uncommitted work or only what is staged. Uncommitted work asks for its one-line intent; leave it empty and only Lite runs.
2. **Purpose.** Code review or QA. QA is unavailable, with the reason, when `.reviewkit/project.md` has no `## Running the app` section, or for uncommitted work without an intent.
3. **Level.** Automatic, with the level routing picks and why, then Lite, Standard, Deep and Ultra, each with its estimate: the input tokens, how many past reviews in this repository it rests on (or "a rough guess" with none), the amount when you set rates, and "asks first" when `run start` would ask you to confirm it. A level the target or purpose rules out says why.
4. **Confirm.** The level's estimate and the command. **Advanced** unfolds the rest: files to exclude (one glob at a time, added to the project's own `exclude`), a full review of a PR already reviewed (`--full`), and what to do when a run is already going for the same head: stop and say so (the default), join it (`--join`) or replace it (`--replace`, once you know its agent has stopped).

`enter` chooses, `esc` goes back a step (from the first step, to the list of runs), `q` or Ctrl-C quits.

The command under the steps is the exact one that runs, cut at the terminal's width with every character kept (no spaces collapsed, nothing added). When it is longer than the rows under the steps, the last of them says how many more rows there are, and `c` shows the whole command in their place, `j`/`k` to scroll.

**What the preview reads and writes.** Routing and the estimates come from `run start`'s own code (target, diff, routing and estimate), run in a separate process so the keys keep answering while git and gh work. It writes nothing: no ref, no state database row, no workspace, no new object in your repository's object store, not even an index refresh. (Git may update the modification time of an object it already has, as it does whenever it would write that object again.) Uncommitted work is snapshotted the way `run start` does it, so it is the same snapshot, but into a temporary object directory that is removed afterwards. A PR isn't fetched: the preview uses the PR's head and `origin/<base>` as this clone has them, so it is as of your last fetch, and says so; when the head isn't here yet it says that and shows no estimate. `run start` fetches both first, so its diff and estimates can differ from a stale clone's. Each new combination of target, purpose, `--full` and excludes is previewed once.

**Typed values.** A PR is a number; a commit or range is a revision such as `abc1234`, `HEAD~1` or `origin/main..HEAD`; an exclude is a glob. None of them may start with `-`, hold a space (the intent aside), or hold control or invisible characters. The wizard runs `reviewkit run start` with the arguments as a list, so no shell ever reads them, and the command it shows is quoted so a shell would read it back the same (`~`, `^` and a leading `=` are quoted too, for zsh). It runs it without `REVIEWKIT_SESSION` or a headless launcher's variables from your shell, so the run belongs to no session and your agent can take it over.

**After `run start`.** `run start` only sets the run up: its target, diff, level and workspace. An agent reviews it, stage by stage, and asks you along the way (an estimate to confirm, the budget, the hand-off). So once the run exists the wizard says how to hand it over: in the repository, ask your agent to resume it, `/reviewkit:review resume run <run>` in Claude Code (`/review` with a manual install) or `$review resume run <run>` in Codex. The review skill takes over a run no session owns ([resume](../skills/review/references/resume.md)). `enter` then follows the run in run progress. When `run start` makes no run (a PR with no commits since its last review, a run already going), the wizard shows what it said; `esc` goes back to the options. A headless review (`reviewkit review <N> --headless`) starts its own run, so the wizard doesn't offer it for the run it just made.

## Run progress

While a review runs in a Claude Code or Codex session, or headless, run progress follows it. It reads the state database once a second, so it shows what `reviewkit status <run>` would, without polling by hand:

- **The stages** of the run, in order: pending (with the stages it waits for, or "ready to begin"), running, done, skipped with the reason the run recorded, and failed with what failed. Each shows how long it took, or has taken so far. What the run's level and purpose decide comes from its profile: a Lite run's single pass, a Standard review's execute that runs only for an untested high-risk case, a QA run's skipped code review stages.
- **Where the run is** and how long it has run: the stages running now, the next ones, waiting for you, or how it stopped (cancelled, replaced, interrupted).
- **Tokens:** the input tokens measured from the host logs, as `reviewkit status <run> --verbose --json` counts them, against the run's soft budget ([Budgets](budgets.md)). The logs are read by that command in a separate process, so the screen and its keys never wait for it: every 15 seconds, or every minute once a read takes longer than 0.3 seconds (large logs). The line says how long ago. As `reviewkit budget` checks it, only a fresh read of the live logs can make the budget spent: while the run goes on, a usage record saved earlier counts as not measured, and the count the run recorded at its last check is shown as "last recorded", never as measured.
- **Revert check:** off and why, waiting to start before the audit, running, or its result ([Revert check](revert-check.md)).
- **A budget checkpoint**, when a fresh measurement shows the budget spent with optional work left in an interactive run. The agent checks the budget each time it runs `reviewkit next` or `work`, which can be while a stage runs (a running stage can overshoot it), and asks you then. Run progress shows the checkpoint as soon as it is due, but you answer it in the agent session that asks you, which records it with `reviewkit budget <run> --continue <tokens>` or `--finish`. Those are commands the review session runs (`reviewkit help agent`), refused from a session that doesn't own the run, so run progress offers no key for them.

Run progress changes nothing. When the run finishes, `enter` opens its report. `j`/`k` scroll the stages on a short terminal, `r` picks another run, and `q` or Ctrl-C quits; the review goes on without it. Redrawing rewrites only the lines that changed (the clock, a stage), so the screen doesn't flicker.

## What it shows

The verdict comes first: request changes, ask before approving, or nothing blocks, with the counts and the risk. A QA run shows its outcome line instead, and says it is not a code review. Below it are tabs (`tab`, `h`/`l` or the number keys):

- **Findings**: Blockers, Should fix, then Also noted (test improvements and follow-ups). `enter` expands a finding to its `path:line` and quote, its evidence, what to check, why, the fix, any verification, and your decision if you made one. `e` opens `path:line` in `$VISUAL` or `$EDITOR` (vi without either), and the browser comes back when the editor exits. The path is opened in this checkout, and only inside the repository: a path that leads out of it (`../`, absolute, or through a symlink) isn't opened.
- **Reading guide**: Read closely, Skim and Safe to skip, each file with its changed lines and the evidence for its group ([How attention is assigned](the-report.md#how-attention-is-assigned)).
- **Hand-off** (QA runs): each case, riskiest first, with what probing it showed, then the checks left for a person: steps, expected result, how to try to break it, and the result once recorded. A code review with manual checks has them in a **Manual checks** tab.

`/` filters the rows of the tab as you type; `enter` keeps the filter and `esc` clears it. `?` lists every key; `q` or Ctrl-C quits, and the terminal is left as it was.

## Filing and dismissing

On the Findings tab, `f` records that you filed the selected finding, with an optional link or note. `d` dismisses it: choose contradicted, decided or not worth it, then give the reason the kind needs (a `path:line` for contradicted, where it was decided for decided). These are `reviewkit finding file` and `reviewkit finding dismiss`, run through the same code, so the same rules refuse the same things and `reviewkit finding status` shows the result ([Finding lifecycle](finding-lifecycle.md)). Nothing else changes: the browser reads `review.json`, as the state database keeps it, and never `report.md`.

## Terminals

It draws on the terminal's alternate screen, so your scrollback is untouched, in the terminal's own 16 colours, so a light or dark theme applies its palette. With `NO_COLOR` set it draws no colour, and `›` marks the selected row. Below 40×10 it says the terminal is too small; long lines are cut to the width. Text from a review, and what git, gh and `run start` print, is drawn as text only: escape sequences, control characters and invisible format characters in it (colours, links, clears, clipboard writes, bidi overrides) are removed before they reach the terminal.

The report browser, run progress and the start wizard are the first screens of [#124](https://github.com/MBrunoS/reviewkit/issues/124). History and settings come later.
