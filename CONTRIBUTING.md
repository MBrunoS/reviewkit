# Contributing to ReviewKit

Thanks for looking. Two things first.

**Scope is small on purpose.** ReviewKit is public from v0.3.0, but its scope stays frozen until v1, which ships once the checklist in [V1.md](V1.md) has been run on real pull requests. Until then the rule in V1.md applies: no new features, no new settings, and fixes only for what breaks on a real pull request. An idea is welcome as an issue, but it will most likely go on V1.md's parked list. A bug report with the PR or command that triggered it is the most useful thing you can send.

**ReviewKit runs a pull request's code.** The revert check installs the PR's dependencies and runs its changed tests, and Standard reviews start its app, as you and with no sandbox ([Running the app](docs/running-the-app.md#safety)). Only point it at pull requests you trust, and read this before you try a change that touches that part.

## Set up

You need git, Node 22.13 or newer, pnpm 10.29.2 (`corepack enable` picks it up), and the [`gh` CLI](https://cli.github.com/) logged in.

```bash
git clone https://github.com/MBrunoS/reviewkit.git
cd reviewkit
pnpm install
```

Run it from the clone with `bin/reviewkit` while you work.

## Before you open a pull request

```bash
pnpm typecheck
pnpm build        # writes dist/, which is committed
pnpm test         # about 4 minutes
```

- **`dist/` is committed.** CI runs `pnpm build` and fails if `dist/` differs from what you pushed, so commit the rebuilt bundle with your source change.
- **Build before you test.** The `tests/unit/review/cli-*.test.ts` files run against the built `dist/`.
- **While you fix a failure,** run only the test that failed (`pnpm exec vitest run <file> -t "<name>"`), then the whole suite once at the end.
- **Docs are tested.** `tests/unit/review/docs.test.ts` checks that every command, flag, module and database table appears in `docs/architecture.md`. If you add or rename one, update the doc in the same change.

## The pull request

Fill in the [pull request template](.github/pull_request_template.md). It asks for the intent, the decisions you made, the blast radius, your uncertainty and the evidence (commands and output, not "tests pass"). You own every word in it, even when an agent wrote it. A one-line description is fine for a trivial change, such as a typo or a docs edit.

Keep a pull request to one change. Say in the description what you ran and what you did not.

## Where things are

- `scripts/review/`: the command line and the review pipeline.
- `scripts/tui/`: the terminal UI (Ink).
- `skills/`: the prompts and rules each agent stage follows.
- `docs/`: [the documentation](docs/README.md); start with [How it works](docs/how-it-works.md) and [Architecture](docs/architecture.md).

## Releasing

A release is a tag, and the installer, `reviewkit doctor` and every saved report read the version from `package.json`. Cut one with `pnpm release 0.6.0` on a clean `main`: it bumps `package.json` and both plugin manifests, rebuilds `dist/`, then commits and tags. It pushes nothing; publish with `git push origin HEAD v0.6.0` (via a pull request if `main` is protected). Don't tag by hand: a tag whose `package.json` names an older version ships an installer that says so. `.github/workflows/release-check.yml` fails on such a tag.

## License

By contributing you agree that your contribution is licensed under the [Apache License 2.0](LICENSE).
