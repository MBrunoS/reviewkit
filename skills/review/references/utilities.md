# Utility requests

The coordinator skill's setup still applies: run commands in the repository under review, with `PATH="<root>/bin:$PATH"`, and pass the absolute `<root>/bin/reviewkit` as `<cli>` to a skill.

- `init`: read and follow `<root>/skills/review-init/SKILL.md`, passing the resolved `<cli>` and `<root>` explicitly.
- `settings`: show `reviewkit settings` with minimal narration. For requested changes, pipe a JSON patch into `reviewkit settings set --json`, then show the result. Models live in settings, never in agent files.
- `cost <pr|run>`: run `reviewkit status <pr|run> --verbose` and show its output.
- `cancel <run>`: when the reviewer explicitly asks to cancel, run `reviewkit run cancel <run>` and show the result. Get the exact run id from status when needed.
- `clean`: run `reviewkit cleanup` with the requested PR numbers or `--all`/`--dry-run`. Use `reviewkit cleanup --purge` only when the user explicitly asks to purge; it keeps finished reviews as history. Add `--history` only when they ask to remove those too. With no target, show the CLI's usage.
