# Driven runs run PR code (#185)

Status: done (v1). The design was reviewed before the code; this keeps what was decided and why, and what it does not protect against. The full design text is in git history.

## What shipped

Before #173 the person's own agent session ran the revert check, execute and the hand-off, approving each command. Reviews started from the TUI skipped all three (`DRIVEN_NO_PR_CODE`), which was a safety rule for the old unattended mode applied to a mode it was never meant for.

| Step | What | PR |
| --- | --- | --- |
| 1 | The launcher runs the revert check itself, with no agent, behind a one-time yes per repository | #187 |
| 2 | The launcher records the hand-off done after the report | #188 |
| 3 | Spike: Bubblewrap sandbox for PR code (below) | no code |
| 4 | Execute at Standard: the launcher installs the app worktree, an agent session starts and probes the app | #190 |
| 5 | QA from the TUI and `R`, at Standard | #190, #193, #194 |
| 6 | Docs, and V1.md's blocker ticked | this change |
| extra | `H`: prepare the app to test by hand | #195 |

## Decisions

- **Consent: once per repository** (option B). The first driven review asks; only a yes is stored, in `pr-code.json` in the config folder, keyed by the repository's `origin`, where the audit, explain and report sessions can't write. Without it, the revert check and execute are skipped with `PR_CODE_NOT_ACKNOWLEDGED`, and nothing is asked with no terminal. PR code never runs in CI (`PR_CODE_NOT_IN_CI`). The switches `stages.revertCheck` and `stages.execute` still apply.
- **Revert check:** run by the launcher in its own process group, with a 15-minute ceiling (then unavailable evidence, not a failure). At Standard it runs beside the explain and plan session and the audit waits for it; at Deep it runs before the single session. Its environment drops API keys, the GitHub token and variables named like secrets.
- **No sandbox in v1.** Consent is the protection. Bubblewrap is parked.
- **Execute at Standard only.** The launcher installs the PR's dependencies with install scripts on, in `<tmp>/reviewkit-app-<run>`. The execute session has no Bash guard and no host sandbox, follows the project's notes to start the app, and probes it with `curl` on localhost. When it ends, the launcher signals its process group, then kills every process whose working directory is the app worktree (`app-sweep.ts`). `app.pids` is never trusted. Deep skips execute (`EXECUTE_NOT_AT_DEEP`).
- **Hand-off:** no agent. The report already writes the manual checks and the TUI records results. `H` starts the app for them when asked.
- **QA** at Standard runs execute always and has no audit.
- **Skip reasons:** `DRIVEN_NO_PR_CODE` is never recorded again, but is kept so old runs read as before.

## What v1 does not protect against

- **The revert check is not sandboxed.** The PR's install scripts and tests run as you: they can write your checkout, its `.git/hooks`, your shell profiles and the state database; read your home folder (`~/.ssh`, gh's token, `~/.claude/.credentials.json`, `~/.codex/auth.json`); and use the network. Dropping `GH_TOKEN` from the environment doesn't remove gh's token on disk.
- **At Standard the revert check runs beside the explain and plan session.** Its install scripts could rewrite `plan.md` or the inputs while the agent reads them.
- **The app's install runs install scripts** even when no revert check ran (QA, uncommitted work, `revertCheck` off).
- **The app in execute** can read the same files, and use the network.
- **The state database folder is writable by execute**, because the agent records stages there. PR code can rewrite every repository's rows.
- **The acknowledgement is only as safe as the config folder.** A review session can't write it, but the execute session has a free shell, and PR code you allowed runs as you: a yes in one repository could be forged for every other, as `settings.json` or your shell profile could already be edited.
- **A `run drive` killed outright** (SIGKILL, OOM) can't stop its sessions or its check. The next `run drive` waits for a check left running up to the ceiling from its start, then kills it.
- **Daemons that call `setsid`** escape the process-group cleanup; a database or container the notes start elsewhere isn't found.
- **A Claude execute session keeps the agent's API key** in its environment, so the app it starts inherits it.
- **Prompt injection** through the app's responses can steer the execute agent.

Acceptable for your own and your colleagues' PRs: it is the trust you already give a branch you check out and test. Not for strangers' PRs. The README and [Running the app](../docs/running-the-app.md#safety) say so.

## Spike results (step 3)

Run on Ubuntu 24.04, as an unprivileged user, with Bubblewrap 0.9.0, Anthropic's `sandbox-runtime` 0.0.83 (the library Claude Code's sandbox is built on) and Codex CLI 0.176.0's `codex sandbox -P :workspace`. No agent could log in, so nothing was tested through a live Claude Code or Codex session. The scripts and findings are in the project files, `spike-185/`.

**What Bubblewrap does well.** With a fresh pid namespace and `--die-with-parent`, killing the outer process kills everything, including `setsid` daemons. ReviewKit's whole test suite passes inside it with no network (1816 of 1817), and a malicious `postinstall` could not read `~/.ssh`, gh's token or the agent logins, nor write the checkout's hooks or shell profiles.

**What it does not.** macOS has no Bubblewrap or pid namespaces. Ubuntu 24.04 needs an AppArmor profile or a sysctl for it to start. The network is all or nothing (installs need it). No memory, disk or process limits. A worktree's `.git` pointer file can be rewritten by PR code so a later host-side git call runs its config's programs (fixed: the revert check names the git directory it read before PR code ran).

**Why the agent starts the app.** Both hosts' sandboxes give every command a fresh pid namespace, and Claude's a fresh network namespace too: a background app doesn't survive to the next command, so an agent can't start the app in one command and probe it in the next while a host sandbox is on. Codex's `:workspace` also fails loopback sockets with the network restricted. So execute's session runs with no host sandbox.

## Parked

- A sandbox for PR code (Bubblewrap on Linux; macOS has none), and limits on memory, disk, processes and the network.
- Execute at Deep (its single session would have to split into plan, explain and audit).
- Refusing PR code from forks (`run start` doesn't fetch `isCrossRepository` today).
