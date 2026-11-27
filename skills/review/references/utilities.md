# Utility requests

The coordinator skill's setup still applies: run commands in the repository under review, with `PATH="<root>/bin:$PATH"`, and pass the absolute `<root>/bin/reviewkit` as `<cli>` to a skill.

- `init`: read and follow `<root>/skills/review-init/SKILL.md`, passing the resolved `<cli>` and `<root>` explicitly.
- `settings`: show `reviewkit settings` with minimal narration. For requested changes, pipe a JSON patch into `reviewkit settings set --json`, then show the result. Models live in settings, never in agent files.
- `cost <pr|run>`: run `reviewkit status <pr|run> --verbose` and show its output.
- `cancel <run>`: when the reviewer explicitly asks to cancel, run `reviewkit run cancel <run>` and show the result. Get the exact run id from status when needed.
- `clean`: run `reviewkit cleanup` with the requested PR numbers or `--all`/`--dry-run`. A plain `reviewkit cleanup` first settles runs left unfinished (a delivered review that needs nobody is finished, one that does is marked waiting, one left a week or whose PR closed is finished with what it left undone or abandoned as stale): relay those lines as printed. "Clean up the reviews" with no PR named means exactly this plain `reviewkit cleanup`; offer `--dry-run` first when they ask what it would do. Use `reviewkit cleanup --purge` only when the user explicitly asks to purge; it keeps finished reviews as history. Add `--history` only when they ask to remove those too; it needs PR numbers or target keys, so without them show the CLI's usage.
