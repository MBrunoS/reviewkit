# Browsing a review in the terminal

The terminal UI (TUI) starts, follows and reads reviews without composing `run start` flags, polling `reviewkit status` or scrolling `report.md`.

```sh
reviewkit ui          # Home
reviewkit ui 42       # PR 42's review: the stages of a run still going, else its findings
reviewkit ui 42-3     # PR 42's review with run 42-3 selected
```

Plain `reviewkit` in a terminal inside a repository opens it too. Without a terminal, outside a repository, with `TERM=dumb` or with `CI` set, plain `reviewkit` prints the help instead. Hooks and headless runs never see the TUI.

## Screens and keys

| Screen | What it is | Opens with |
|---|---|---|
| [Home](#home) | What you can do here, and the latest review | `reviewkit ui`, or Home in the sidebar |
| [History](#history) | Every review in this repository, one per target, those with a run still going first | `r` |
| [Usage](#usage) | Tokens, runs, findings and yield over every review here | `u` |
| [Start a review](#starting-a-review) | The start wizard | `ctrl-n` anywhere, `1` or `n` in Home, `n` in history |
| [Review](#a-review) | One target (a PR, commits, a commit, uncommitted work): its merged findings, newest report, runs and stages | `enter` on a review, or Review in the sidebar. With more than one review still going (`● 2`), Review again opens the next |
| [Settings and doctor](#settings-and-doctor) | Edit your settings, see what's in force, run the doctor | `s` |

Keys that work everywhere they apply:

| Key | Does |
|---|---|
| `↑`/`↓` or `j`/`k` | Move or scroll |
| `←`/`→`, `h`/`l`, `1`–`9`, `[`/`]` | Switch tabs |
| `enter` | Open or choose |
| `/` | Filter a list (`esc` clears it) |
| `tab` | Move between a list and the details pane under it |
| `esc` | Undo the nearest thing (filter, details pane, open row), then move to the sidebar |
| `c` / `C` | Copy the selected thing / the whole tab ([Copying](#copying)) |
| `ctrl-n` | Start a new review |
| `ctrl-p` or `:` | Command palette: every action on this screen, with the reason when one can't run now |
| `r`, `u`, `s` | History, Usage, Settings and doctor (in settings `u` undoes a change) |
| `?` | The keys that work on this screen now |
| `q` or Ctrl-C | Quit. A running review goes on |

While you type in a prompt or filter, every key is text.

Per-screen keys:

| Screen | Keys |
|---|---|
| Home | `1`–`5` pick an entry |
| History | `x`, `F` act on the selected review's run still going ([Run commands](#run-commands)) |
| Findings | `e` open `path:line` in `$VISUAL`/`$EDITOR`; `d` dismiss; `c` copy; `f` file its issue draft; `p` post the finding; `U` reopen; Mark as filed elsewhere in the palette (`ctrl-p`) ([Acting on findings](#acting-on-findings)) |
| Manual checks, Hand-off | `m` record a check's result |
| Any review tab | `P` post the whole review; `a`/`A` hand it to your agent; `x`, `F`, `R` run commands |
| Settings | `space`/`enter` change, `u` undo, `ctrl-s` or `w` save; `R` reruns the doctor |

## Home

Five numbered entries: **1** start a new review, **2** follow the running review (or finish/answer the one waiting for you), **3** open the latest report, **4** history, **5** settings. An entry with nothing behind it is greyed out with why.

When a newer ReviewKit release is out, a line under the entries says so and names `reviewkit update`. The check asks GitHub at most once a day and never holds Home up.

## History

One row per target: every run of a PR is one review. Rows are in two sections, **Still going** (a run going or interrupted) and **Finished**, latest first. Each row shows the target, run count, latest level and state, and its findings now (`3 open · 1 dismissed · 2 resolved`). A pane under the list has the selected review's runs. `enter` opens the review.

## Usage

Seven read-only tabs with the numbers `reviewkit status --verbose` prints and `status --json` exports ([stats-export.md](stats-export.md)):

| Tab | Shows |
|---|---|
| Tokens | Input tokens of finished runs, overall and per level, by stage |
| Runs | Every run by state, and per level |
| Findings | Each finding once per PR: filed, dismissed (by kind), resolved, open |
| Yield | Accepted findings per 1k input tokens by level and stage ([review-comparison.md](review-comparison.md#findings-per-token-by-stage)) |
| Rules | Outcomes and dismissal rate per rule and per source model |
| Stages | How often each stage ran, failed and was skipped, with reasons |
| Lite | Routed vs overridden levels, Lite reviews followed by deeper ones, and Lite misses ([review-comparison.md](review-comparison.md#lite-misses)) |

A measurement a run never recorded is left out and counted, never shown as zero. For per-run numbers and trends, use `reviewkit status --json` or `reviewkit status --csv runs`.

## Starting a review

The wizard asks the questions of [Choosing a review](choosing-a-review.md), one step each, and ends on the command that runs the review.

1. **What:** a pull request, commits, or uncommitted work. The one `run start` would pick by default is marked.
2. **Which:** an open PR (`gh pr list`; the last row takes any number), a commit or range (`space` marks one end of a range), or all/staged uncommitted work. Uncommitted work asks for a one-line intent; without one only Lite runs.
3. **Purpose:** code review or QA. QA runs at Standard when the project says how to run its app; Deep is not offered for it in v1.
4. **Level:** Automatic (with routing's pick and why), Lite, Standard or Deep, each with its token estimate.
5. **Confirm:** the estimate and the command. **Advanced** adds excludes, `--full`, and `--join` or `--replace` for a run already going on the same head.

`enter` chooses, `esc` goes back a step. `v` shows the command on any step once there is a target; `c` copies it.

The preview writes nothing: no refs, no database rows, no workspace. A PR isn't fetched, so its estimate is as of your last fetch; `run start` fetches first.

**Start the review** runs the shown `reviewkit run start …`, then `reviewkit run drive <run>` with your own Claude Code or Codex ([Who pays for a review](../README.md#who-pays-for-a-review)). `run drive` runs outside the TUI, so quitting doesn't stop it; its output is in `drive.log` and the agent's in `agent.log`, in the run's workspace. The review's Stages tab opens and follows it. On a plan, when ReviewKit already runs as many reviews on that host as `planReviews` allows (3 unless you change it), Start lists them and asks before setting another up, and `R`'s question says so too. Reviews in your own agent sessions don't count, and an API key has no limit.

## A review

A review is one target with every run of it ([One review per target](finding-lifecycle.md#one-review-per-target)). Its tabs:

- **Summary:** what the newest finished run says the change does (for a QA run, what it should do): **What this PR does**, each bullet shown whole and wrapped, then **How it's built**, each logical change. Selecting a change shows **Where** it is (`path:line`) and what explains it; `e` opens the first place in your editor. The tab is left out when the run has no summary (a trivial change). It is the first tab, so the review opens on it.
- **Findings:** every finding of its finished code reviews, merged across runs: Blockers, Should fix, Also noted, then **Resolved** (findings a newer run no longer raised). Details follow the selection in a pane, in reading order: **What** is wrong, **Why** it matters, **Where** (`path:line` or `path:start-end`), **Fix**, then **Evidence**, cut to one line when it doesn't fit (`c` copies it whole). A line whose field is empty is left out. When an earlier run raised a finding and a later one still has it, a muted line says so ("Found in run 2, still there in run 3").
- **Reading guide**, and **Hand-off** (QA) or **Manual checks**, from the newest finished run ([The report](the-report.md)).
- **Runs:** the timeline, newest first, with each run's activity after its report. `enter` opens a run's Stages.
- **Stages:** the selected run's stages, live.

A review with a run going opens on Stages; others on Summary (or on Findings, or Hand-off for QA, when the newest run has no summary). The header shows the newest verdict and risk. The screen updates when anything changes the database, including an agent or another terminal.

When a run you watched on Stages finishes, the review opens its report on the first tab (Summary, else Findings, or Hand-off for QA), unless you've moved to another tab or screen meanwhile. The terminal also rings its bell and shows a desktop notification, "ReviewKit: review of PR #12 finished", where it can: OSC 9 for iTerm2, Ghostty, WezTerm, kitty and others; OSC 777 for foot, and for GNOME Terminal or urxvt only where their VTE build or extension supports it. Inside tmux the notification needs `set -g allow-passthrough on` (tmux 3.3 and later); the bell works without it. The Linux console gets the bell alone. That happens even if you've moved away, once per run, and only while the TUI is open in a terminal. Opening a run that had already finished does neither. A delivered run is finished at once, so this is when its report is ready; one left waiting for you (its final report didn't render) isn't finished, and its Stages say why.

### Stages

Shows what `reviewkit status <run>` would, live:

- each stage's state (pending, running, done, skipped with reason, failed) and time. In a run ReviewKit runs, the launcher records the hand-off done, with no agent, at the moment the report ended: its manual checks wait on the report's Manual checks tab;
- where the run is, with setup and script time ([Where the time goes](review-comparison.md#where-the-time-goes));
- input tokens from the host logs against the run's soft budget ([Budgets](budgets.md));
- the [revert check](revert-check.md);
- a budget checkpoint when one is due. A run ReviewKit runs stops there and `R` answers it; any other shows the commands: `reviewkit budget <run> --continue <tokens>` or `--finish`. A headless run from an older ReviewKit follows its `budget.headless` setting instead.

Select a stage for its details: model, attempts, tokens, why it was skipped or failed. A run nothing is running says so; `R` runs it. If no stage has run for two hours, a line suggests `F` or `x`.

## Copying

`c` copies the selected thing, `C` the whole tab:

| Where | `c` | `C` |
|---|---|---|
| Findings | The finding as Markdown: its category and risk, its title, then What, Why, Where, Fix and Evidence, whole. Never which run raised it | Every finding, ready to paste into a PR comment or issue |
| Other review tabs, History, Usage | The selected row | The whole tab or list |
| Start a review | The review command | |
| Settings | The setting as `path = value` | Every setting on the tab |
| In force, Doctor | What `reviewkit settings` / `reviewkit doctor` prints | The same |

If no clipboard program is found, the text is also saved to a temporary file and the status bar says where.

## Acting on findings

These run the same code as the CLI, so the same rules apply ([Finding lifecycle](finding-lifecycle.md)):

- `d` dismisses it as contradicted, decided or not worth it, with the reason that kind needs; Mark as filed elsewhere, in the palette, records that you filed it yourself (optional link or note); `U` reopens it after asking. Each opens a dialog under the list: the choices, then the text, `enter` saves and `esc` cancels. Same as `reviewkit finding dismiss|file|reopen`.
- `m` on a manual check records pass, fail (needs a note) or skip, in the same dialog. Same as `reviewkit manual`.
- `f` files the finding's issue draft, `p` posts the finding on the PR, `P` the whole review. Each shows exactly what would be sent first; `y` sends it, `esc` doesn't. Same as `reviewkit post` / `reviewkit issue` ([Posting to the PR](finding-lifecycle.md#posting-to-the-pr)).

The TUI reads `review.json` as the state database keeps it, never `report.md`.

## Handing a review to your agent

`a` copies the prompt `reviewkit guide run <run>` prints, to paste into Claude or Codex. `A` opens `claude` or `codex` in this terminal with it, and returns when the agent exits. The palette's "Copy the prompt with the report" adds the report, for a session that can't run `reviewkit` ([Discussing a review in your agent](your-agent.md)).

## Run commands

On Runs these act on the selected run; elsewhere on the review's run still going. Each asks first; only `y` confirms.

| Key | Does | Same as |
|---|---|---|
| `x` | Cancel a run that is going, preparing or interrupted. Its work is kept | `reviewkit run cancel <run>` |
| `F` | Finish a delivered run or headless draft whose report is done. Open manual checks, issue drafts and a requested post stay as tasks | `reviewkit run finish <run>` |
| `R` | Run it with your own Claude Code or Codex: a run never started, an interrupted one, one awaiting estimate confirmation, or one stopped at its budget checkpoint, which `c` (raise the budget by another budget's worth) or `f` (stop optional work) answers. Not for headless drafts from an older ReviewKit (cancel those) or QA runs | `reviewkit budget <run> --continue <tokens>\|--finish`, then `reviewkit run drive <run> [--confirm]` |

| `H` | Prepare to test: get the app running with test data for a delivered review, and show how to reach each manual check on Hand-off (or Manual checks). Pressed again while the app is up, it stops it | `reviewkit run handoff <run> [--stop]` |

`R` and `H` run outside the TUI, like the wizard, so they go on if you quit. A refusal shows in the status bar. `H` asks once per repository before PR code runs here, like `R`; see [Prepare the app to test by hand](running-the-app.md#prepare-the-app-to-test-by-hand-h).

## Settings and doctor

`s` opens tabs:

- **Stages**, **Budget**, **Models**, **General:** each setting in words, with what it does. A token budget takes `200000`, `200k` or `1.5m`; empty means none. Changed rows are marked `•`. `ctrl-s` saves through the same code as `reviewkit settings set --json`; leaving with unsaved changes asks first.
- **In force:** what `reviewkit settings` prints: what a review here will run and why ([Configuration](configuration.md)).
- **Doctor:** `reviewkit doctor`'s checks, run when the tab opens and again on `R`. Writes nothing.

## Terminals

It uses the alternate screen, so your scrollback is untouched. With 24-bit colour it uses its own dark theme, else the terminal's 16 colours; `REVIEWKIT_TUI_COLOR=16` or `truecolor` forces one, and `NO_COLOR` turns colour off. It needs at least 40×10. Text from reviews, git and gh is stripped of escape sequences. The TUI is a separate bundle, `dist/reviewkit-tui.mjs`, loaded only by `reviewkit ui`, so other commands start fast.
