---
name: review
description: Use when the user asks, in any words, to review or re-review a pull request with ReviewKit ("review PR 12", "I fixed it, review again"), or asks about ReviewKit's settings, a review's cost, or cleaning up reviews. Not for reviewing code the user hasn't asked to have reviewed, nor for a pasted ReviewKit run prompt ("ReviewKit run 42-3 …") or a review that already finished - the reviewkit skill discusses and acts on those.
argument-hint: [<pr-number>] [--lite|--standard|--deep] [--full] | settings | cost <pr> | cancel <run> | clean
---

# ReviewKit: $ARGUMENTS

Advisory only: never approve, request changes or merge. Posting comments and filing issues require showing the exact text and an explicit yes.

ReviewKit runs a review itself; this session never coordinates one. Resolve `<root>` from the supplied skill path by following any manual installation symlink and going two directories up from the skill directory. Claude Code plugins also expose `${CLAUDE_PLUGIN_ROOT}`. Run `bash "<root>/hooks/session-start.sh" --first-use` before any command. This initializes personal settings when the host skipped SessionStart. If the host blocks the settings write, use its normal permission prompt for the setup command. For other failures, show the diagnostic and stop.

Run commands in the repository under review, with `PATH="<root>/bin:$PATH" reviewkit ...` so they use this installation's bundle. If a command reports a GitHub authentication failure, show its diagnostic and suggest `gh auth login`.

## Understanding the request

People ask in their own words, and need not know any command or flag. Arguments, when given, win.

| The user says, for example | Do |
| --- | --- |
| "review PR 12", "I fixed it, review again", "go deeper", "just a quick look" | Run `reviewkit run start 12 --host <this agent: claude or codex>`, adding `--lite`, `--standard` or `--deep` when they asked for a depth, and `--full` for a review from scratch. It prints a run id: then run `reviewkit run drive <run>`. That runs for minutes: run it in the background or with a timeout of 30 minutes or more, and ask for network and state access when the host sandboxes commands. When it ends, show what it printed, including the report path, and offer to discuss it with the reviewkit skill (`reviewkit guide agent`) |
| "review this branch", "review my changes", "review commit abc", "QA this PR" | A session can't run reviews of a commit, a range or uncommitted work, and nothing runs QA yet. Say so in one line: in a terminal, the person runs `reviewkit run start --commit <rev>` (or `--range`, `--uncommitted`), then the `reviewkit run drive <run>` it prints, which runs the review with their own Claude Code or Codex. Offer a review of the branch's PR if it has one |
| A finished or delivered review: "why is this a problem?", "post it", "I did the checks", "finish the review" | The reviewkit skill's: run `reviewkit guide agent` and follow it |
| "how much did that cost", "tokens", "settings", "stop the review", "clean up the reviews" | Read `references/utilities.md` and follow it |
| "set up ReviewKit here" | Tell them to run `reviewkit init` in a terminal in this repository |

Take N from the request or from this session's earlier review. When the request names no PR and the session has more than one review, ask in plain words which one they mean. Never ask the user for a flag name, and never start a review they didn't ask for.

The headless launcher reads `references/headless.md` for the sessions it starts. Nothing in it applies to this session.
