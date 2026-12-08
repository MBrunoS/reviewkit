# Discussing a review in your agent

ReviewKit owns the run; the agent you already use (Claude Code, Codex, desktop or web) owns the conversation about it. It discusses the review and, when you ask, acts through ReviewKit's commands. It never runs the review itself.

## Handing a run over

`reviewkit guide run <run>` prints a short prompt for that run. In the TUI, `a` copies it and `A` opens `claude` or `codex` with it ([tui.md](tui.md#handing-a-review-to-your-agent)). Closeout, `reviewkit run finish` and headless reviews end with the command that prints it.

```
ReviewKit run 42-3: PR #42 in github.com/acme/app, checked out at /home/me/app.
Report: /home/me/app/.review/pr-42/runs/3/report.md (.review/pr-42/runs/3/report.md)
Review data: /home/me/app/.review/pr-42/runs/3/review.json (.review/pr-42/runs/3/review.json)
Manual checklist: /home/me/app/.review/pr-42/runs/3/checklist.md (.review/pr-42/runs/3/checklist.md)
ReviewKit CLI: /home/me/reviewkit/bin/reviewkit
Use the ReviewKit skill. If you don't have it, run `reviewkit guide agent` first.
```

Only a run with a delivered report can be handed over. The checklist line appears only when the run has manual checks.

## The skill and the guide

`reviewkit guide agent` prints everything the agent needs for the installed version: how to read a run, what it may do, and what it must never do. The `reviewkit` skill (`skills/reviewkit/`) just says to run it, so the skill can't drift from the CLI.

The installer offers the skill for Claude Code and Codex, and the plugins ship it. `reviewkit doctor` says whether it's installed and belongs to this installation; if not, re-run `./install.sh`.

## What the agent may do

Only when you ask:

| You ask | The agent runs |
| --- | --- |
| Explain, re-check or reword a finding | Read-only: `reviewkit closeout <run>`, `reviewkit finding status <run>`, `reviewkit manual <run>`, `reviewkit issue <run>`, the report, `review.json` and the code |
| Post the review, or some findings | `reviewkit post <run> [<finding-id>…]`, shows you the text, then after your yes the `--confirm <token>` command it printed |
| File an issue draft | `reviewkit issue <run> <draft>`, the same way |
| Record a filing or dismissal, or undo one | `reviewkit finding file`, `reviewkit finding dismiss`, `reviewkit finding reopen` |
| Record a manual check | `reviewkit manual <run> <check-id> --result pass\|fail\|skip --note "<what you saw>"` |
| "I fixed it, check again" | A new review: `reviewkit run start <N>` then `reviewkit run drive <run>` in the background or with a long timeout (`run drive` again continues one), or it asks you to start one |

It never drives the review lifecycle (runs, stages, findings, budgets), never edits `.review/`, and never posts or files except through `post` and `issue`.

## What a run still asks of you

A run finishes once its report is delivered; manual checks, issue drafts and a requested post remain as tasks. `reviewkit closeout <run>` lists them under `Waiting for you:`, and the TUI shows them. The agent offers each once. To drop one: `reviewkit issue <run> <draft> --decline` or `reviewkit post <run> --decline`. A headless draft still needs you to finish it.

The plugins still coordinate commit, range, uncommitted and QA reviews from a session until ReviewKit can run them alone ([Delivered runs](architecture.md#delivered-runs-finish-wait-or-expire)).

## Never without your yes

Anything other people will see is shown first. `reviewkit post 42-3 3f9a` prints the comment between `----- begin <token> -----` and `----- end <token> -----`; only `reviewkit post 42-3 3f9a --confirm <token>` posts it. The token is a hash of the text: it stops working if the text changes, and can post only once ([Posting to the PR](finding-lifecycle.md#posting-to-the-pr)). ReviewKit posts its own text, never the agent's rewording.

Dismissing, reopening and recording results can be undone, so they need no token. Every action records where it came from ([Who recorded it](finding-lifecycle.md#who-recorded-it)).

## A session without `reviewkit`

The agent runs `reviewkit` from PATH, else the prompt's `ReviewKit CLI:` path, else the skill's installation, always from the run's checkout. A cloud or web session may have none of these: the agent then says so, discusses only what you pasted, and never claims it posted or recorded anything. For that case, `reviewkit guide run <run> --with-report` (or "Copy the prompt with the report" in the TUI palette) includes the report in the prompt.
