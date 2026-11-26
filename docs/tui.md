# Browsing a review in the terminal

> **Audience:** anyone reading a finished review in a terminal, instead of scrolling `report.md`. It covers how to open the browser, what each tab shows, the keys, and what it changes.

`reviewkit ui` opens a finished review full screen. Plain `reviewkit`, typed in a terminal inside a repository, opens it too. Anywhere else plain `reviewkit` prints the help as before: without a terminal, outside a repository, with `TERM=dumb`, or with `CI` set (some agents' shell tools run in a terminal, and the browser would wait for keys). Hooks and headless runs never see the browser.

```sh
reviewkit ui          # the newest finished review in this repository
reviewkit ui 42       # the newest finished review of PR 42
reviewkit ui 42-3     # that run
```

`r` lists the other finished reviews of the repository, newest first: the runs `reviewkit status` lists. A run that is still going isn't opened; `reviewkit status <run>` says where it is.

## What it shows

The verdict comes first: request changes, ask before approving, or nothing blocks, with the counts and the risk. A QA run shows its outcome line instead, and says it is not a code review. Below it are tabs (`tab`, `h`/`l` or the number keys):

- **Findings**: Blockers, Should fix, then Also noted (test improvements and follow-ups). `enter` expands a finding to its `path:line` and quote, its evidence, what to check, why, the fix, any verification, and your decision if you made one. `e` opens `path:line` in `$VISUAL` or `$EDITOR` (vi without either), and the browser comes back when the editor exits. The path is opened in this checkout, and only inside the repository: a path that leads out of it (`../`, absolute, or through a symlink) isn't opened.
- **Reading guide**: Read closely, Skim and Safe to skip, each file with its changed lines and the evidence for its group ([How attention is assigned](the-report.md#how-attention-is-assigned)).
- **Hand-off** (QA runs): each case, riskiest first, with what probing it showed, then the checks left for a person: steps, expected result, how to try to break it, and the result once recorded. A code review with manual checks has them in a **Manual checks** tab.

`/` filters the rows of the tab as you type; `enter` keeps the filter and `esc` clears it. `?` lists every key; `q` or Ctrl-C quits, and the terminal is left as it was.

## Filing and dismissing

On the Findings tab, `f` records that you filed the selected finding, with an optional link or note. `d` dismisses it: choose contradicted, decided or not worth it, then give the reason the kind needs (a `path:line` for contradicted, where it was decided for decided). These are `reviewkit finding file` and `reviewkit finding dismiss`, run through the same code, so the same rules refuse the same things and `reviewkit finding status` shows the result ([Finding lifecycle](finding-lifecycle.md)). Nothing else changes: the browser reads `review.json`, as the state database keeps it, and never `report.md`.

## Terminals

It draws on the terminal's alternate screen, so your scrollback is untouched, in the terminal's own 16 colours, so a light or dark theme applies its palette. With `NO_COLOR` set it draws no colour, and `›` marks the selected row. Below 40×10 it says the terminal is too small; long lines are cut to the width. Text from a review is drawn as text only: escape sequences, control characters and invisible format characters in it (colours, links, clears, clipboard writes, bidi overrides) are removed before they reach the terminal.

The browser is the first screen of [#124](https://github.com/MBrunoS/reviewkit/issues/124). Run progress, the start wizard, and history and settings come later.
