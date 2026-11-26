# Browsing a review in the terminal

> **Audience:** anyone starting, following or reading a review in a terminal, instead of composing `run start` flags, polling `reviewkit status` or scrolling `report.md`. It covers how to open the TUI, its screens (Home, history, the start wizard, run progress, the report, settings and doctor), the keys, the command palette, copying findings, and what it changes.

`reviewkit ui` opens on Home, full screen: what you can do in this repository, with a summary of its latest review beside it. Name a run or a PR and it opens that run instead: its progress while it runs, else its review. Plain `reviewkit`, typed in a terminal inside a repository, opens it too. Anywhere else plain `reviewkit` prints the help as before: without a terminal, outside a repository, with `TERM=dumb`, or with `CI` set (some agents' shell tools run in a terminal, and the browser would wait for keys). Hooks and headless runs never see the browser.

```sh
reviewkit ui          # Home: start a review, follow the one running, open the latest report, history, settings
reviewkit ui 42       # the newest run of PR 42: its progress while it runs, else its review
reviewkit ui 42-3     # that run: its progress, or its review once finished
```

## Screens and keys

| Screen | What it is | Opens with |
|---|---|---|
| [Home](#home) | What you can do here, and the latest review | `reviewkit ui`, or `esc` back down from any screen |
| [History](#history) | Every run in this repository, the ones still going first | `r` from any screen but the start wizard |
| [Start a review](#starting-a-review) | The start wizard: target, purpose, level, then `run start` | `n` in Home or history |
| [Run progress](#run-progress) | A run still going, live | `enter` on a running run in Home or history |
| [Report](#what-it-shows) | A finished review: findings, reading guide, hand-off | `enter` on a finished run in Home or history |
| [Settings and doctor](#settings-and-doctor) | `reviewkit settings` and `reviewkit doctor`, read-only | `s` from Home, history, the report or run progress |

Every screen has the same frame: a header with where you are (the repository and branch, then the screen) and, on the report, the verdict and risk; a sidebar with the screens, and the open screen's own entries under them (the report's tabs, settings' two); the screen's panes, each with a rounded border and its title in the top edge; and a status bar with a chip for the mode (BROWSE, FILTER, LIVE, …) and the keys. The sidebar has labels from 120 columns, folds to one icon per screen from 80, and is gone below that, where the header still says where you are. A screen that can't open now (no run going, no review yet) is dimmed in the sidebar, and the palette says why.

The keys are the same everywhere they apply: `j`/`k` (or the arrows) move or scroll, `enter` opens or chooses, `/` filters a list, `tab` moves between the panes and then to the sidebar (`enter` there opens a screen, `tab` or `esc` goes back to the screen), `?` lists the keys of the screen you are on, only those that work there now, and `q` or Ctrl-C quits. `esc` goes back down the screens you opened, to Home: each kind of screen is open once, so reopening one brings it back to the top, and settings, a look aside, closes when you leave it for another screen. In the report `esc` first clears a filter, then leaves the details pane, then folds a row. `?` opens over the screen and `esc` or `?` closes it, so nothing on the screen is lost. On a narrow terminal the status bar keeps `? help` and `q quit` and drops the least used keys first. In the start wizard `r` and `s` aren't keys, and while you type in a prompt every key is text.

**The command palette.** `ctrl-p` or `:` on any screen opens a list of what you can do from there: the screen's own actions (copy, file, dismiss, filter, open in the editor, run the doctor again, …), its tabs, and the other screens. Type to filter (every word you type, in any order), `↑`/`↓` to pick, `enter` to run it, `esc` to close. A command that can't run now is listed with the reason. The palette runs the same code the keys do, so it can do nothing the keys can't.

## Home

Home lists, each on a card with a number key: start a review (when one can start here), follow the run still going (when there is one), open the latest report (with its verdict), history, and settings and doctor; then the five latest runs, which `enter` opens like history does. Beside them, from 76 columns of body, a summary of this repository: the latest verdict and subject, its blockers, should fix and also noted, its risk, when it finished, and how many runs are going. It selects the run still going when there is one, starting a review when there is no review yet, and the latest report otherwise. `1`–`5` open the cards, `n` starts a review, `r` opens history and `s` settings and doctor.

## History

`r` lists the runs of this repository: the runs still going first, then the finished reviews `reviewkit status` lists, newest first. Each row has what `status` shows: the run, its target, its head commit (from 90 columns of table), its level with what the run's profile adds (`standard QA` for a QA run), when it finished, and its findings; a run still going shows how long it has been going instead. The top right says what `enter` does with the selected run: a run still going opens in run progress, a finished one in its report. `/` filters by run, target, head, level or state. `n` starts a new review in the start wizard, `s` opens settings and doctor, and `esc` goes back to the screen you came from.

## Starting a review

The start wizard asks the three questions of [Choosing a review](choosing-a-review.md), one step each, and ends on the exact `reviewkit run start …` command it runs. A line over the options shows the steps done and the one you are on. The command is always in its own pane at the bottom, so what you pick is also how you would type it.

1. **Target.** It first finds what `run start` with no target would review: the branch's open PR, else uncommitted work, else the branch's commits since the default branch, with what `run start` says about its pick. Or pick a PR, one commit, a range, uncommitted work or only what is staged. Uncommitted work asks for its one-line intent; leave it empty and only Lite runs.
2. **Purpose.** Code review or QA. QA is unavailable, with the reason, when `.reviewkit/project.md` has no `## Running the app` section, or for uncommitted work without an intent.
3. **Level.** Automatic, with the level routing picks and why, then Lite, Standard, Deep and Ultra, each with its estimate: the input tokens, how many past reviews in this repository it rests on (or "a rough guess" with none), the amount when you set rates, and "asks first" when `run start` would ask you to confirm it. A level the target or purpose rules out says why.
4. **Confirm.** The level's estimate and the command. **Advanced** unfolds the rest: files to exclude (one glob at a time, added to the project's own `exclude`), a full review of a PR already reviewed (`--full`), and what to do when a run is already going for the same head: stop and say so (the default), join it (`--join`) or replace it (`--replace`, once you know its agent has stopped).

`enter` chooses, `esc` goes back a step (from the first step, to the screen you opened it from), `q` or Ctrl-C quits.

The command under the steps is the exact one that runs, cut at its pane's width with every character kept (no spaces collapsed, nothing added). When it is longer than the rows under the steps, the last of them says how many more rows there are, and `c` shows the whole command in their place, `j`/`k` to scroll.

**What the preview reads and writes.** Routing and the estimates come from `run start`'s own plan (target, diff, routing and estimate: the same function `run start` calls before it writes anything), run in a separate process so the keys keep answering while git and gh work. Leaving the wizard stops that process and any git or gh it is waiting on. It writes nothing: no ref, no state database row, no workspace, no new object in your repository's object store, not even an index refresh. (Git may update the modification time of an object it already has, as it does whenever it would write that object again.) Uncommitted work is snapshotted the way `run start` does it, so it is the same snapshot, but into a temporary object directory that is removed afterwards. A PR isn't fetched: the preview uses the PR's head and `origin/<base>` as this clone has them, so it is as of your last fetch, and says so; when the head isn't here yet it says that and shows no estimate. `run start` fetches both first, so its diff and estimates can differ from a stale clone's. Each new combination of target, purpose, `--full` and excludes is previewed once.

**Typed values.** A PR is a number; a commit or range is a revision such as `abc1234`, `HEAD~1` or `origin/main..HEAD`; an exclude is a glob. None of them may start with `-`, hold a space (the intent aside), or hold control or invisible characters. The wizard runs `reviewkit run start` with the arguments as a list, so no shell ever reads them, and the command it shows is quoted so a shell would read it back the same (`~`, `^` and a leading `=` are quoted too, for zsh). It runs it without `REVIEWKIT_SESSION` or a headless launcher's variables from your shell, so the run belongs to no session and your agent can take it over.

**After `run start`.** `run start` only sets the run up: its target, diff, level and workspace. An agent reviews it, stage by stage, and asks you along the way (an estimate to confirm, the budget, the hand-off). So once the run exists the wizard says how to hand it over: in the repository, ask your agent to resume it, `/reviewkit:review resume run <run>` in Claude Code (`/review` with a manual install) or `$review resume run <run>` in Codex. The review skill takes over a run no session owns ([resume](../skills/review/references/resume.md)). `enter` then follows the run in run progress. When `run start` makes no run (a PR with no commits since its last review, a run already going), the wizard shows what it said; `esc` goes back to the options. A headless review (`reviewkit review <N> --headless`) starts its own run, so the wizard doesn't offer it for the run it just made.

## Run progress

While a review runs in a Claude Code or Codex session, or headless, run progress follows it. It reads the state database once a second, so it shows what `reviewkit status <run>` would, without polling by hand:

- **The stages** of the run, in order: pending (with the stages it waits for, or "ready to begin"), running, done, skipped with the reason the run recorded, and failed with what failed. Each shows how long it took, or has taken so far. What the run's level and purpose decide comes from its profile: a Lite run's single pass, a Standard review's execute that runs only for an untested high-risk case, a QA run's skipped code review stages.
- **Where the run is** and how long it has run: the stages running now, the next ones, waiting for you, or how it stopped (cancelled, replaced, interrupted).
- **Tokens:** the input tokens measured from the host logs, as `reviewkit status <run> --verbose --json` counts them, against the run's soft budget ([Budgets](budgets.md)). The logs are read by that command in a separate process, so the screen and its keys never wait for it: every 15 seconds, or every minute once a read takes longer than 0.3 seconds (large logs). The line says how long ago. As `reviewkit budget` checks it, only a fresh read of the live logs can make the budget spent: while the run goes on, a usage record saved earlier counts as not measured, and the count the run recorded at its last check is shown as "last recorded", never as measured.
- **Revert check:** off and why, waiting to start before the audit, running, or its result ([Revert check](revert-check.md)).
- **A budget checkpoint**, when a fresh measurement shows the budget spent with optional work left in an interactive run. The agent checks the budget each time it runs `reviewkit next` or `work`, which can be while a stage runs (a running stage can overshoot it), and asks you then. Run progress shows the checkpoint as soon as it is due, but you answer it in the agent session that asks you, which records it with `reviewkit budget <run> --continue <tokens>` or `--finish`. Those are commands the review session runs (`reviewkit help agent`), refused from a session that doesn't own the run, so run progress offers no key for them.

The stages are drawn as a stepper, joined by a line when they all fit. The tokens and revert lines each keep two rows, so a new measurement never moves the stages. From 140 columns of body the tokens (with a bar against the budget), the revert check and a checkpoint move to a pane of their own beside the stages.

Run progress changes nothing. When the run finishes, `enter` opens its report. `j`/`k` scroll the stages on a short terminal, `r` goes to history, `esc` back to the screen you came from, `s` to settings and doctor, and `q` or Ctrl-C quits; the review goes on without it. Redrawing rewrites only the lines that changed (the clock, a stage), so the screen doesn't flicker.

## What it shows

The verdict comes first, in the header and as the first line of the list: request changes, ask before approving, or nothing blocks, with the counts and the risk. A QA run shows its outcome line instead, and says it is not a code review. The tabs are in the sidebar (and `1`–`3`, `[`/`]`; `h`/`l` too when the terminal is narrow):

- **Findings**: Blockers, Should fix, then Also noted (test improvements and follow-ups), each with its risk. A finding's details are its `path:line` and quote, its evidence, what to check, why, the fix, any verification, and your decision if you made one. From 100 columns of body they are in a pane beside the list and follow the selection (`enter`, `tab` or `l` moves into it to scroll, `h` or `esc` back); narrower, `enter` expands the finding in place. `e` opens `path:line` in `$VISUAL` or `$EDITOR` (vi without either), and the browser comes back when the editor exits. The path is opened in this checkout, and only inside the repository: a path that leads out of it (`../`, absolute, or through a symlink) isn't opened.
- **Reading guide**: Read closely, Skim and Safe to skip, each file with its changed lines and the evidence for its group ([How attention is assigned](the-report.md#how-attention-is-assigned)).
- **Hand-off** (QA runs): each case, riskiest first, with what probing it showed, then the checks left for a person: steps, expected result, how to try to break it, and the result once recorded. A code review with manual checks has them in a **Manual checks** tab.

`/` filters the rows of the tab as you type; `enter` keeps the filter and `esc` clears it. `esc` with no filter leaves the details pane or folds the open row, and then goes back to the screen you came from. `r` opens history and `s` settings and doctor. `?` lists every key; `q` or Ctrl-C quits, and the terminal is left as it was.

## Copying findings

`y` copies the selected finding as Markdown: its title, category and risk, `path:line`, then its evidence, what to check, why, the fix and your decision. `Y` copies every finding: the subject and verdict, then Blockers, Should fix and Also noted, ready to paste into a PR comment, an issue or a chat. Both are in the palette too.

The text goes to the clipboard through the terminal (the OSC 52 sequence, which works over SSH and in tmux with `set-clipboard on`), and to the first clipboard program found: `wl-copy`, `xclip`, `xsel`, `pbcopy` or `clip.exe`. A terminal never says whether it took OSC 52, so when no program did, the text is also saved to a file in the temporary directory, readable by you only, and the status bar says where. Copying changes nothing in the review.

## Filing and dismissing

On the Findings tab, `f` records that you filed the selected finding, with an optional link or note. `d` dismisses it: choose contradicted, decided or not worth it, then give the reason the kind needs (a `path:line` for contradicted, where it was decided for decided). These are `reviewkit finding file` and `reviewkit finding dismiss`, run through the same code, so the same rules refuse the same things and `reviewkit finding status` shows the result ([Finding lifecycle](finding-lifecycle.md)). Nothing else changes: the browser reads `review.json`, as the state database keeps it, and never `report.md`.

## Settings and doctor

`s` opens what `reviewkit settings` and `reviewkit doctor` print, read-only, in two tabs (in the sidebar, `h`/`l` and `1`/`2`):

- **Settings**: your settings file, then what a review in this repository runs: each optional stage, and why it doesn't run when it doesn't (off in your settings, or the project can't run its app), subagent use, the models per host, the token budgets, what a headless review does once its budget is spent, the limits for every level and each level's own, retention and rates. It is the same object `reviewkit settings` prints, read the same way, from the same code. To change a setting, use `reviewkit settings set --json`, the review skill's settings, or edit the file ([Configuration](configuration.md)); the screen offers no key that writes.
- **Doctor**: whether this machine and repository are ready for a review: Node, git and the repository, the GitHub origin, gh and its login, an agent CLI for headless reviews, your settings, this repository's `.reviewkit/` files and a test runner for the revert check. Each problem says what to do, and the last line is the one `reviewkit doctor` ends on. The doctor runs the first time you open its tab, and again on `c`. It runs `reviewkit doctor --json` in a separate process, because `gh auth status` asks GitHub and can take a few seconds: the keys keep answering. Leaving the screen stops it and every program it started (gh, git, an agent CLI), and so does a 2-minute limit, longer than doctor's own worst case of seven checks at 15 seconds each. It writes nothing.

`j`/`k`, `g`/`G` and PgUp/PgDn scroll. `esc` goes back to the screen you opened it from, `r` to history.

## Terminals

It draws on the terminal's alternate screen, so your scrollback is untouched. Where the terminal says it has 24-bit colour (`COLORTERM=truecolor` or `24bit`) it uses its own palette of mid-tones, which don't depend on whether the terminal is light or dark; elsewhere it uses the terminal's own 16 colours, so a light or dark theme applies its palette. `REVIEWKIT_TUI_COLOR=16` or `truecolor` picks one. Text stays on the terminal's own background: only the selected row, badges and the status bar's chip are filled, and each fill brings its own text colour (white on blue for the selected row). With `NO_COLOR` set it draws no colour, `›` marks the selected row, and badges and chips are drawn in brackets. Below 40×10 it says the terminal is too small; long lines are cut to the width. Text from a review, and what git, gh and `run start` print, is drawn as text only: escape sequences, control characters and invisible format characters in it (colours, links, clears, clipboard writes, bidi overrides) are removed before they reach the terminal.

Plain commands don't load the TUI: it is a separate file, `dist/reviewkit-tui.mjs`, that `reviewkit ui` imports only when it opens, so `reviewkit status` or `reviewkit --help` start as fast as before ([#124](https://github.com/MBrunoS/reviewkit/issues/124)).
