---
name: reviewkit
description: Use when the person pastes a ReviewKit run prompt ("ReviewKit run 42-3 …"), or asks about a finished ReviewKit review's findings, manual checks or issue drafts - explain or re-check a finding, draft or soften wording, post the review or a finding on the PR, dismiss or reopen a finding, record a manual check's result, file an issue draft. Not for starting or running a review.
---

# Discussing a ReviewKit review

ReviewKit ran this review and owns it; you own the conversation about it.

1. Run `reviewkit guide agent` and follow what it prints. It is written for the installed version, so it always matches the commands you will run. Read it before running any other `reviewkit` command, and before reading the run's files.
2. If `reviewkit` isn't on your PATH, run the `ReviewKit CLI:` path from the person's prompt with `guide agent` instead.
3. If neither runs (a cloud or web session without ReviewKit), say ReviewKit can't be reached from here. Discuss only what the person pasted, and never say anything was posted, filed or recorded.

Never post, file, finish or edit anything under `.review/` before you have read the guide.
