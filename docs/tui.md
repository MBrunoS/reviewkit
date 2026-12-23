# The Terminal UI

The TUI starts, follows and reads reviews without composing `run start` flags, polling `reviewkit status` or scrolling `report.md`. It is a walkthrough: an inbox of reviews, and for each review five steps you can go to in any order, none required.

```sh
reviewkit ui       # the inbox (plain `reviewkit` in a terminal opens it too)
reviewkit ui 42    # PR 42's review
reviewkit ui 42-3  # the review that run 42-3 belongs to
```

Without a terminal, outside a repository, with `TERM=dumb` or with `CI` set, plain `reviewkit` prints the help instead.

## The inbox

One card per review: the verdict, what is left of it, and one button, the next step (**Decide 5 findings →**, **Record 2 checks →**, **Watch →** for a run going). Reviews that need you come first, then those running; finished ones are a line each. `n` starts a review. `s` opens Settings. `/` (or the card's second button) browses its findings without starting the path. `a` copies the prompt that hands the selected review to your agent. `d` (or Delete) deletes the selected review for good, after you answer `y`: its runs, findings, reports and decisions go, as `reviewkit cleanup <pr> --history` removes them. A review with a run still going can't be deleted: stop it first. A line under the cards says when a newer release is out.

While `.reviewkit/` has neither `config.json` nor `project.md`, a blue block at the top of the inbox offers to set the repository up. `i` opens a screen that says what will happen (an agent drafts the files, you approve each one, nothing is committed) and lets you start Claude Code or Codex here, or copy the prompt; it is `reviewkit init` without leaving the TUI. `x` hides the block for this repository (remembered in your config folder, `init-offer.json`). The **⚙** menu keeps **Set up this repository**, which reads **Update the setup** (`reviewkit init --update`) once the files exist.

## Settings and doctor

The **⚙** at the right end of the header (or `,` from anywhere you are not typing) opens a small menu: Settings, Usage, Doctor and Keys. `s` in the inbox goes straight to Settings; `?` (or the **?** button) lists the keys of the screen you are on. Tabs for **Stages**, **Budget**, **Models** and **General** edit your settings in place (`space` or `enter` changes the selected one, `u` undoes it, changed rows are marked); `ctrl-s` (or `w`) saves them through the code `reviewkit settings set --json` uses, so it refuses what the CLI refuses. **In force** shows what a review here runs with them, each optional stage with why it is off. **Doctor** runs `reviewkit doctor` the first time its tab opens (`r` again); `c` copies the selected setting, or what `settings` and `doctor` print. `1`–`6`, `tab` and `←`/`→` change tab. `esc` goes back and `q` quits; with changes unsaved each warns once first.

## Usage

`u` in the inbox (or **Usage** in the ⚙ menu) shows what your reviews spent: tabs for the overview and the analytics views (`←`/`→`, `[`/`]` or `1`–`7`), `j`/`k` to move, `c` copies the selected row and `t` the whole tab. `esc` goes back.

## A review

A stepper at the top: **Understand · Read · Findings · Test · Send**. Test appears when there is something to test. `tab`, `shift-tab` or `1`–`5` (the steps that are there) go to a step; `w` goes to Send from anywhere on a step; `/` finds a finding from anywhere on a step (type to filter, `enter` opens it); `esc` returns to the inbox.

| Step | What it shows | Keys |
|---|---|---|
| Understand | The verdict, **where to spend your attention** (the top three open findings), and what the change does | `enter` continues |
| Read | The reading guide, one file at a time: how much changed, why, evidence | `←`/`→`, `space` marks it read, `e` opens it in `$EDITOR` |
| Findings | One finding in full (What, Why, Where, Fix, Evidence), walked Blockers first, then Should fix, then Also noted ([The report](the-report.md#finding-categories)) | `←`/`→`, `d` dismiss (with the reason its kind needs), `u` undo, `f` queue its issue, `p` queue a PR comment, `c` copy, `e` editor, `b` keep the list open beside the card (wide terminals) |
| Test | Manual checks one at a time (start, steps, expected, how to break it) | `y` pass, `x` fail, `s` skip, each asks for a note (required for fail); `h` gets the app running with test data |
| Send | The findings still open, ticked when they are in your comment; the verdict; the text; what else you queued (issues, the whole review) | `space` puts a finding in or out of the comment, `e` edits its text in your editor, `v` picks Comment, Approve or Request changes, `r` posts the whole review instead, `x` removes an item, `d` finishes the review without posting; `enter` shows each exact text; `y` sends it, `n` skips it, `e` edits it again, `esc` stops |

`o` lists the review's runs, newest first (level, when, findings, what was done after its report); `/` filters them, `enter` opens a run's stages (the running screen) and `esc` goes back. A **Runs N** button in the header says when there is more than one. `a`, on a card or inside its review, copies the prompt that hands it to your agent (Claude Code or Codex); `A` opens Claude Code or Codex right there with the same prompt (it asks which when both are installed), in the run's own checkout, and brings you back when it exits. See [Getting started](getting-started.md#talk-it-through-with-your-agent). `?` lists the keys of the screen you are on. `q` or Ctrl-C quits; a running review goes on.

**Your comment is one text.** The findings you pick (`p` on a finding, or `space` on Send) become a single PR comment, made the way `c` copies them. `e` opens that text in `$VISUAL` or `$EDITOR`: cut what you don't want, reword, write an opening line. What you save is what is previewed and sent. Pick other findings afterwards and the edit goes (the toast says so), because it was written for the old picks. With nothing picked, `e` starts a blank page. **Verdict**: Comment is a plain PR comment; Approve and Request changes submit a GitHub review with that text (Approve may have none; the other two need some). GitHub refuses to approve your own PR, and ReviewKit shows its answer. Findings that come from an older run than the newest one are sent as their own comments, without the verdict. A finding counts as filed only if its title is still in your text.

**Finish without posting.** `d` on Send, then `y`, moves the review to Done with its findings still open and nothing sent; `d` again reopens it, and so does a newer run. It is kept in `tui-queue.json`, not in the review, so `reviewkit status` doesn't know it.

**Nothing is posted or filed before you say so.** `p` and `f` only queue; the queue is kept in ReviewKit's config folder (`tui-queue.json`) and survives quitting. At Send, every item is checked against the review as it is now (one a newer run resolved, you dismissed, or someone filed is listed with why and not sent), its exact text is shown, and only `y` on that text sends it. Dismissing is recorded at once, as `reviewkit finding dismiss` does.

## Starting a review

`n` opens a popup. Type a PR number, a range (`a..b`) or a commit, or choose from what `run start` would pick, the open PRs, the stacks of PRs among them (one review each, from the default branch to the top PR), the whole branch, uncommitted or staged work. Uncommitted or staged work asks what it is for first, one line (empty means no intent: Lite only, no QA). Then **Kind** (code review or QA, `←`/`→`) and **Depth** (`l`: Automatic with routing's pick and why, or Lite, Standard, Deep, each with its token estimate); with both Claude Code and Codex installed `h` picks the agent, and a line says who pays. `enter` starts. The preview writes nothing. A PR already reviewed gets only its new commits; a **Scope** line says so, and `f` asks for all of it again (`--full`). `--join`, `--replace` and excluded paths are `reviewkit run start` flags.

It runs `reviewkit run start`, then `reviewkit run drive <run>` outside the TUI, so quitting doesn't stop it. On a plan, when ReviewKit already runs as many reviews on that host as `planReviews` allows (3 by default), it lists them and asks first. The first review in a repository asks once before PR code runs ([Safety](running-the-app.md#safety)).

## A run going

A running card (or one waiting for you, or interrupted) opens the running screen, and so does `reviewkit ui 42` while 42 has a run going: where the run is, tokens, the [revert check](revert-check.md), a budget checkpoint when one is due, and the stages. When a run you watched finishes, its review opens, the terminal rings its bell, and it sends a desktop notification where it can (OSC 9 for iTerm2, Ghostty, WezTerm, kitty; OSC 777 for foot; inside tmux, `set -g allow-passthrough on`). `enter` or `o` opens the report.

Each command asks first; only `y` confirms.

| Key | Does | Same as |
|---|---|---|
| `x` | Cancel a run that is going or interrupted. Its work is kept | `reviewkit run cancel <run>` |
| `f` | Finish a delivered run that needs nothing more from you | `reviewkit run finish <run>` |
| `r` | Run it with your own Claude Code or Codex: a run never started, an interrupted one, or one stopped at its budget checkpoint, which `c` (raise the budget by another budget's worth) or `f` (stop optional work) answers | `reviewkit run drive <run>` |
| `h` | Prepare to test: get the app running with test data. Also on the Test step | `reviewkit run handoff <run> [--stop]` |

`r` and `h` run outside the TUI, so they go on if you quit. `h` is explained in [Running the app](running-the-app.md#prepare-the-app-to-test-by-hand-h). A panel takes the screen while the app is prepared, then shows how to reach it (URLs, test logins, each check), or why it failed; in it `h` stops the app (asks first) or tries again, `c` copies, `↑/↓` scroll and `esc` closes it. Closing the panel leaves the preparation running.

## The mouse

Click a button, a step, a hint at the bottom, a card or a list row: it does what its key does (mostly by writing the key into the TUI's input, so every question and guard is the same). The wheel scrolls and moves. While a note is typed or a question is open, a click does nothing but `⏎` and `esc`.

With the mouse on, the terminal hands clicks to ReviewKit, so select text with Shift held (Option in some terminals). `REVIEWKIT_MOUSE=0` leaves the mouse to the terminal; inside tmux the clicks arrive only with `set -g mouse on`.

## What the CLI covers

The TUI shows a review's findings that are still open and its latest run's report; older runs open as stages (`o`). The run keys (`x`, `r`, `f`, `h`) act on the run you are watching or the review's latest, not on any run in the list. There is no copy-everything key: `c` copies one thing. The rest is on the command line: `reviewkit status` (every run), `reviewkit finding status` (resolved findings, decisions), `reviewkit finding file|dismiss|reopen` (including marking a finding as filed elsewhere), `reviewkit settings` and `reviewkit doctor`.

## Terminals

The TUI uses the alternate screen and its own dark purple theme with 24-bit colour, else the terminal's 16 colours (`REVIEWKIT_TUI_COLOR=16|truecolor`, `NO_COLOR`). It needs at least 40×10. Text from reviews, git and gh is stripped of escape sequences.
