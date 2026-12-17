# The Terminal UI

The TUI starts, follows and reads reviews without composing `run start` flags, polling `reviewkit status` or scrolling `report.md`.

```sh
reviewkit ui       # Home (plain `reviewkit` in a terminal opens it too)
reviewkit ui 42    # PR 42's review: the stages of a run still going, else its findings
reviewkit ui 42-3  # with run 42-3 selected
```

Without a terminal, outside a repository, with `TERM=dumb` or with `CI` set, plain `reviewkit` prints the help instead.

## Screens and keys

| Screen | What it is | Opens with |
|---|---|---|
| Home | Five entries: start a review, follow the running one, open the latest report, history, settings. Says when a newer release is out | `reviewkit ui` |
| History | One row per target (all runs of a PR are one review), those still going first, with its findings now (`3 open · 1 dismissed · 2 resolved`) | `r` |
| Usage | Read-only tabs of the numbers `reviewkit status --verbose` prints: tokens, runs, findings, yield, rules, stages, Lite ([Measuring](measuring.md)) | `u` |
| Start a review | The start wizard | `ctrl-n`, or `n` in Home and History |
| Review | One target: its tabs (below) | `enter` on a review |
| Settings and doctor | Edit settings (`ctrl-s` saves, `u` undoes), see what's in force, run the doctor | `s` |

| Key | Does |
|---|---|
| `↑`/`↓`, `j`/`k` | Move or scroll |
| `←`/`→`, `h`/`l`, `1`–`9`, `[`/`]` | Switch tabs |
| `enter`, `esc`, `tab` | Open or choose; undo the nearest thing; move between a list and its details |
| `/` | Filter a list |
| `c` / `C` | Copy the selected thing / the whole tab (saved to a temp file if there's no clipboard program) |
| `ctrl-p` or `:` | Command palette: every action here, with the reason when one can't run |
| `?` | The keys that work on this screen |
| `q` or Ctrl-C | Quit. A running review goes on |

## Starting a review

The wizard asks the questions of [Getting started](getting-started.md#review-a-pr), one step each: what (PR, commits, uncommitted work), which one, purpose (code review or QA; QA only at Standard), level (Automatic with routing's pick and why, or Lite, Standard, Deep, each with its token estimate), and a confirm step with the command (**Advanced** adds excludes, `--full`, `--join` or `--replace`). `enter` chooses, `esc` goes back, `v` shows the command, `c` copies it. The preview writes nothing.

**Start the review** runs `reviewkit run start`, then `reviewkit run drive <run>` outside the TUI, so quitting doesn't stop it (logs: `drive.log` and `agent.log` in the run's workspace). On a plan, when ReviewKit already runs as many reviews on that host as `planReviews` allows (3 by default), Start lists them and asks first. The first review in a repository asks once before PR code runs ([Safety](running-the-app.md#safety)).

## A review

The tabs:

- **Summary:** what the change does and how it's built, with **Where** for the selected change (`e` opens it in `$EDITOR`). The first tab.
- **Findings:** every finding of its finished code reviews, merged across runs: Blockers, Should fix, Also noted, then **Resolved**. The pane shows What, Why, Where, Fix, then Evidence ([The report](the-report.md#finding-categories)).
- **Reading guide**, and **Hand-off** (QA) or **Manual checks** (`m` records a check's result).
- **Runs:** the timeline, newest first. **Stages:** the selected run's stages, live: state and time, the [revert check](revert-check.md), tokens against the budget, and a budget checkpoint when one is due.

A review with a run going opens on Stages. When a run you watched finishes, the review opens its report, the terminal rings its bell, and it sends a desktop notification where it can (OSC 9 for iTerm2, Ghostty, WezTerm, kitty; OSC 777 for foot; inside tmux, `set -g allow-passthrough on`).

**Acting on findings** (the same code as the CLI): `d` dismisses (with the reason its kind needs), `f` files the issue draft, `p` posts the finding, `P` the whole review, `U` reopens; "Mark as filed elsewhere" is in the palette. Posting and filing show exactly what would be sent first, and only `y` sends it. `a` copies the prompt that hands the review to your agent; `A` opens `claude` or `codex` with it.

## Run commands

On Runs these act on the selected run; elsewhere on the review's run still going. Each asks first; only `y` confirms.

| Key | Does | Same as |
|---|---|---|
| `x` | Cancel a run that is going or interrupted. Its work is kept | `reviewkit run cancel <run>` |
| `F` | Finish a delivered run. Open manual checks, issue drafts and a requested post stay as tasks | `reviewkit run finish <run>` |
| `R` | Run it with your own Claude Code or Codex: a run never started, an interrupted one, or one stopped at its budget checkpoint, which `c` (raise the budget by another budget's worth) or `f` (stop optional work) answers | `reviewkit run drive <run>` |
| `H` | Prepare to test: get the app running with test data for a delivered review. The Hand-off panel follows it, and `H` there stops it | `reviewkit run handoff <run> [--stop]` |

`R` and `H` run outside the TUI, so they go on if you quit. `H` is explained in [Running the app](running-the-app.md#prepare-the-app-to-test-by-hand-h).

**The Hand-off panel.** Once you confirm `H`, a panel takes the screen's body and reads the preparation again each second. While the app is being prepared, it shows the time so far and the last lines of `handoff.log` and `agent.log`. When the app is ready, it shows the Prepared environment: URLs, test logins, and how to reach each check. If the preparation failed, it shows why and the last output. `H` on a run whose app is being prepared, up, or failed opens the panel again. In the panel, `H` stops the app (asks first) or tries again, `c` copies what it shows, `↑/↓` scroll, and `esc` closes it. Closing the panel leaves the preparation running.

## Settings and terminals

`s` has tabs for **Stages**, **Budget**, **Models** and **General**, **In force** (what `reviewkit settings` prints: what a review here will run, and why not) and **Doctor** ([Configuration](configuration.md)). The TUI uses the alternate screen and its own dark theme with 24-bit colour, else the terminal's 16 colours (`REVIEWKIT_TUI_COLOR=16|truecolor`, `NO_COLOR`). It needs at least 40×10. Text from reviews, git and gh is stripped of escape sequences.
