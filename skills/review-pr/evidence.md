# The evidence ledger

Stages record what they established, so a later stage can cite it instead of reading or running the same thing again. The CLI stores it per run and decides what each stage may see. Use the commands in the stage spec's `evidence` field.

## Before reading

Run `evidence.list`. Each item has a `status`:

| Status | Meaning | Use |
| --- | --- | --- |
| `valid` | The file is unchanged at that revision, or the execution ran in this run on input files that are unchanged (in the directory it ran in, or for a revert-check pass at the revisions it pinned), and you confirmed the environment | Cite it instead of reading or running it again |
| `unconfirmed` | An execution result whose inputs can't be checked (no directory was recorded, or it is gone), or whose environment you haven't confirmed | Treat it as a lead. Pass `--environment` with the current environment, or run it again before citing it as proof |
| `stale` | The file changed, the result came from another run, or the environment differs | Get fresh evidence |
| `open` | Work someone could not do | Do it if your stage can, then resolve it (below), or leave it for the report |
| `resolved` | Unchecked work a later attempt did | Nothing: the report no longer lists it |

A matching head alone never makes an old execution result reproducible. Results are reused only within their own run.

Plan and explain work before anyone reads the PR's tests. The ledger withholds test files and execution results from them, and refuses to record them. They never look for that evidence elsewhere.

## Recording

Record all of a stage's items in one call: pipe a JSON array of objects into `evidence.add`, as `printf '%s' '[{…},{…}]' | <evidence.add>`. Inside the single-quoted printf, write ’ instead of a straight apostrophe in text, or write the apostrophe as `'\''` (close the shell quote, add one, reopen). `stage` is the stage you are running; only a running stage can record. A refused item rejects the whole batch, and the message names its position: fix it and send the batch again. The reply lists the recorded items in order. One object instead of an array records one item. Each example below is one array element.

```json
{ "kind": "source", "stage": "explain", "path": "src/task.ts", "startLine": 12, "endLine": 14, "at": "head", "supports": "save now retries" }
```

`at` is `head` (default), `base` or `mergeBase`. The CLI reads the excerpt itself at the run's recorded revision; you don't send it. At most 80 lines per item: cite the relevant range.

```json
{ "kind": "command", "stage": "audit", "command": "pnpm vitest run tests/task.test.ts", "exitCode": 1, "output": "FAIL saves twice", "environment": "node 22.13, sqlite, no network", "cwd": "/tmp/reviewkit-app-42", "inputs": ["src/task.ts", "tests/task.test.ts"], "supports": "retry case" }
```

`output` is a short excerpt (4000 characters at most). `cwd` is the absolute directory the command ran in: the app worktree or the repository. `inputs` lists the files, relative to `cwd`, the result depends on. The CLI hashes them there, not at the PR head, because those directories can differ from it. If any file changes, the item goes stale. Without `cwd`, or once that directory is gone, the result stays `unconfirmed`.

A revert-check pass is recorded from the check's own report, not by hand. Its worktree is gone by the time you read the results, so don't give a `cwd`:

```json
{ "kind": "revert-check", "stage": "audit", "pass": "reverted", "environment": "node 22.13, sqlite, no network", "supports": "the retry test detects the change" }
```

`pass` is `head` or `reverted`. The CLI takes the command, exit code, output and input hashes from `revert-check.json`. The revert check captured each pass's inputs before running it, and the item stays valid while they match what the pass pinned: reverted source at the base, everything else at the head. A pass is as new as its execution: recording the same report again, even after a gap, is not a rerun and can't close it. To close a gap with a revert check, run it again and record the new pass.

```json
{ "kind": "unchecked", "stage": "nearby", "what": "the second lead: stale cache on logout", "reason": "limit", "required": false }
```

`reason` is `limit`, `budget`, `blocked` or `headless`. Use `headless` for work only the running app, a device or a person can settle: the report shows it as needing them. Set `required` when the review cannot be called complete without it. Never for `headless`: that work is left to the reviewer after the draft, so `evidence add` refuses it. The report lists every open unchecked item under "Not checked", copying `what` as written, and a required one also marks the review incomplete. So describe the work itself: `evidence add` refuses a `what` with a plan case ID (`P3`) or a workspace file name (`plan.md`), which mean nothing once the trim runs. The CLI records the stages a spent budget skips the same way.

When a retry or a later stage does the work, record the evidence it produced, then close the item:

```bash
"<cli>" evidence resolve R E4 --stage audit --by E7 --environment "node 22.13, sqlite, no network"
```

The resolving stage must be running, the evidence must be newer than the item, so an earlier excerpt can't close a later gap, and it must be `valid`: a stale or unconfirmed result never closes a gap, so pass `--environment` for an execution result. Recording what you already recorded returns the same item, unless unchecked work was recorded since: a retry that gets the same result after the gap gets a new item, which can close it. Plan and explain can't resolve with test or execution evidence.

## Rules

- Evidence supports your own reasoning. It never replaces checking a claim, and an independent verifier never receives it.
- Record what your conclusions rest on, not everything you read.
- Keep excerpts and output free of secrets.
