# Direct stage calls

Resolve this skill's real path and take the plugin root two directories above its directory. Bind <cli> to <root>/bin/reviewkit and quote it. Use the installation's review entry as <entry>.
With a PR number, run `"<cli>" run start N`; with a run id, use its existing workspace from `"<cli>" status R --json`. Never join or replace another session's run without the reviewer's authorization.
For an active run, begin the requested stage before reading evidence and mark it done only after writing its output. A refusal stops work. Audit requires a completed plan and must never write the plan after seeing tests.
Read source at meta.json's pinned head/base, never a moving review ref. Without a project snapshot, use .reviewkit/project.md and skip its rule sections.
After a direct plan or explanation, show the output and use <entry> N to continue. After a standalone audit, make audit.md self-contained, run `"<cli>" cleanup --trim R --keep-audit`, report cleanup failures, and show the audit.
