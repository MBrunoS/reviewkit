# The evidence ledger

Stages record what they established, so a later stage can cite it instead of reading or running the same thing again. The CLI stores it per run and decides what each stage may see. Use the commands in the stage spec's `evidence` field.

## Before reading

Run `evidence.list`. Each item has a `status`:

| Status | Meaning | Use |
| --- | --- | --- |
| `valid` | The file is unchanged at that revision, or the execution ran in this run with the same inputs and the environment you confirmed | Cite it instead of reading or running it again |
| `unconfirmed` | An execution result from this run with unchanged inputs, but the environment is not confirmed | Treat it as a lead. Pass `--environment` with the current environment, or run it again before citing it as proof |
| `stale` | The file changed, the result came from another run, or the environment differs | Get fresh evidence |
| `open` | Work someone could not do | Do it if your stage can, or leave it for the report |

A matching head alone never makes an old execution result reproducible. Results are reused only within their own run.

Plan and explain work before anyone reads the PR's tests. The ledger withholds test files and execution results from them, and refuses to record them. They never look for that evidence elsewhere.

## Recording

Pipe one JSON object into `evidence.add`. `stage` is the stage you are running; only a running stage can record.

```json
{ "kind": "source", "stage": "explain", "path": "src/task.ts", "startLine": 12, "endLine": 14, "at": "head", "supports": "save now retries" }
```

`at` is `head` (default), `base` or `mergeBase`. The CLI reads the excerpt itself at the run's recorded revision; you don't send it. At most 80 lines per item: cite the relevant range.

```json
{ "kind": "command", "stage": "audit", "command": "pnpm vitest run tests/task.test.ts", "exitCode": 1, "output": "FAIL saves twice", "environment": "node 22.13, sqlite, no network", "inputs": ["src/task.ts", "tests/task.test.ts"], "supports": "retry case" }
```

`output` is a short excerpt (4000 characters at most). `inputs` lists the files the result depends on; if any changes, the item goes stale.

```json
{ "kind": "unchecked", "stage": "nearby", "what": "the second lead: stale cache on logout", "reason": "limit", "required": false }
```

`reason` is `limit`, `budget`, `blocked` or `headless`. Set `required` when the review cannot be called complete without it. The report lists every unchecked item under "Not checked", and a required one also marks the review incomplete.

## Rules

- Evidence supports your own reasoning. It never replaces checking a claim, and an independent verifier never receives it.
- Record what your conclusions rest on, not everything you read.
- Keep excerpts and output free of secrets.
