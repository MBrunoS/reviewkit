# Discussing a review in your agent

> **Audience:** anyone who wants to talk a finished review through with the agent they already use (Claude Code, Codex, a desktop app, a CLI or a web session): why a finding is a problem, how to word a comment, "post it".

ReviewKit owns the run; your agent owns the conversation about it (#158). A review runs in ReviewKit, and every run reaches an end. Afterwards you hand it to your agent with a short prompt, and the agent discusses it and, when you ask, acts on it through ReviewKit's own commands. It never runs the review itself.

## Handing a run over

`reviewkit guide run <run>` prints the prompt. In `reviewkit` (the terminal UI), `a` on a review copies the same prompt, and says "Copied. Paste it into Claude or Codex.". `A` opens `claude` or `codex` in the terminal with the prompt, and the review is back on screen when it exits ([tui.md](tui.md#handing-a-review-to-your-agent)). Closeout, `reviewkit run finish` and a headless review end with the command that prints it.

The prompt is a few lines about that run only:

```
ReviewKit run 42-3: PR #42 in github.com/acme/app, checked out at /home/me/app.
Report: /home/me/app/.review/pr-42/runs/3/report.md (.review/pr-42/runs/3/report.md)
Review data: /home/me/app/.review/pr-42/runs/3/review.json (.review/pr-42/runs/3/review.json)
Manual checklist: /home/me/app/.review/pr-42/runs/3/checklist.md (.review/pr-42/runs/3/checklist.md)
ReviewKit CLI: /home/me/reviewkit/bin/reviewkit
Use the ReviewKit skill. If you don't have it, run `reviewkit guide agent` first.
```

A file the workspace no longer has (after `reviewkit cleanup`) names the command that still prints it. The checklist line is there only when the run has manual checks. A finished run, or one whose report is delivered, can be handed over; a run without a report can't.

## The skill and the guide

`reviewkit guide agent` prints everything the agent needs, for the installed version: how to read a run, what it may do and with which commands, and what it must never do. It is the one source of those instructions. The reviewkit skill (`skills/reviewkit/`) only says to run it and follow it, and is for a run that was handed over or already finished; the review skill keeps starting, resuming and finishing reviews, and a run whose hand-off is still pending, so a skill installed earlier never drifts from the CLI it calls, and an agent without the skill gets the same from the prompt's last line.

The installer asks whether to install the skill, for Claude Code and Codex, and the plugins ship it. It's optional. `reviewkit doctor` says whether it's installed for each host and is this installation's: a link to it, a copy of it, or the plugin ReviewKit runs from. A different skill by that name (from another clone or version) is a warning: re-run `./install.sh`.

## What the agent may do

Only when you ask:

| You ask | The agent runs |
| --- | --- |
| Explain a finding, re-check it, draft or soften wording | Nothing that changes anything: it reads `reviewkit closeout <run>`, `reviewkit finding status <run>`, `reviewkit manual <run>`, `reviewkit issue <run>`, the report and `review.json`, and the code at the reviewed commit |
| Post the review, or some findings | `reviewkit post <run> [<finding-id>…]`, shows you the exact text, and after your yes the `--confirm <token>` command it printed |
| File an issue draft | `reviewkit issue <run> <draft>`, the same way |
| Record that you filed a finding elsewhere, dismiss one, undo that | `reviewkit finding file`, `reviewkit finding dismiss`, `reviewkit finding reopen` |
| Record a manual check's result | `reviewkit manual <run> <check-id> --result pass\|fail\|skip --note "<what you saw>"` |
| "I fixed it, check again" | A new review: `reviewkit review <N> --headless` for a PR, run in the background or with a long timeout, since a shell tool that gives up stops it (`--resume <run>` goes on), or it asks you to start one in `reviewkit` |

It never runs the review's lifecycle (starting, claiming, finishing or cancelling a run, stages, adding findings, budgets), never edits anything under `.review/`, and never posts or files any other way than `post` and `issue`.

## What a run still asks of you

A run doesn't wait for your later tasks: manual checks without a result, issue drafts, a post you asked for with `--post`. It finishes once its report is delivered (unless a hand-off is pending: then the prompt and the guide say its finish is the review skill's, `/reviewkit:review resume run <run>` or `$review resume run <run>`, and the agent tells you that rather than finishing it), and those stay tasks on the finished run (#158). `reviewkit closeout <run>` lists them on a `Waiting for you:` line with the commands that do them, and the TUI says them on the review and on Home. The guide tells the agent to offer each once and act only on your answer. To drop a draft or the post, `reviewkit issue <run> <draft> --decline` or `reviewkit post <run> --decline`: nothing is sent, and the task is gone. A recorded fail stays a result, not a finding: the report lists it under Failed manual checks, the verdict counts it (never "nothing blocks" over it), and the next incremental review carries it into its own checks. Only when finish runs in your agent (a pending hand-off) does the finish skill turn supplied fails, from the chat or recorded, into findings. If you want it tracked as well, the agent drafts an issue's text for you.

## Later: ReviewKit runs every review itself

The plugins still coordinate a review run from a session: ReviewKit can't yet run commits, ranges, uncommitted work, QA runs, execute or the hand-off on its own. Removing that lifecycle waits until it can (2026-11, #158; see [Delivered runs](architecture.md#delivered-runs-finish-wait-or-expire)).

## Never without your yes

For anything other people see, ReviewKit shows the exact text first. `reviewkit post 42-3 3f9a` prints the comment and a short token, and only `reviewkit post 42-3 3f9a --confirm <token>` posts it. A finding id is the `findingId` in review.json, which `reviewkit finding status <run>` lists with each finding's title; commands take its first four or more characters when no other finding of the run starts with them. The text is shown between `----- begin <token> -----` and `----- end <token> -----`: the token is a hash of the text, so a review can't put a fake end line in its own text to hide what follows. The token stops working when the text changes, and a token that posted once is refused, so a retry never posts twice ([Posting to the PR](finding-lifecycle.md#posting-to-the-pr)). The guide tells the agent to show you the text verbatim and to confirm only after your yes to that text. If you want other words, ReviewKit posts its own text, not the agent's: the agent says so instead of confirming.

The token proves the text, not that you read it: an agent that ignores the guide could preview and confirm on its own. Dismissing, reopening and recording a result can be undone, so they don't need a token.

Everything the agent records is kept with where it came from (the TUI, the CLI, or an agent's session and its host), and the TUI and `finding status` show it ([Who recorded it](finding-lifecycle.md#who-recorded-it)). The TUI's review reads the database again when anything changes it, so you see what the agent did without a key.

## A session without `reviewkit`

The agent runs `reviewkit` from its PATH, else by the prompt's `ReviewKit CLI:` path, else by the skill's own installation (`bin/reviewkit`, two folders above the skill's real folder), and always from the run's checkout: ReviewKit finds the run through the repository the command runs in. A cloud or web session may have neither: the guide tells the agent to say ReviewKit can't be reached from there, to discuss only what you pasted, and never to claim it posted or recorded anything. For that case, `reviewkit guide run <run> --with-report`, or "Copy the prompt with the report" in the TUI's command palette, adds the report itself to the prompt.
