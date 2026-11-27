# The analytics page

> **Audience:** anyone who wants to see trends across many reviews: what reviews cost against the size of the diff, which stages and models use the tokens, which rules fire and get dismissed, which stages fail or are skipped, and what each stage finds per token. It covers `reviewkit status --html` and what each view counts.

```sh
reviewkit status --open                    # write the page for this repository and open it
reviewkit status --html                    # write it, print the path
reviewkit status --html --out review.html  # write it somewhere else
reviewkit status --open --all-repos        # every repository in the per-user database
reviewkit status --open --since 2026-11-01 --pr 42
```

The page is one HTML file, like `playwright show-report`. There's no server, and nothing loads from the network: no CDN, fonts or images. The data is embedded as JSON and drawn by inline JavaScript and SVG. A `Content-Security-Policy` in the page also blocks every request. You can archive the file or attach it to an issue.

## The command

The page is part of `reviewkit status`, beside its `--verbose` summary and its JSON and CSV export:
- `--html`, `--open` or `--out` selects the page. `--open` and `--out` imply `--html`. `--all-repos`, `--since` and `--pr` filter it as they filter the summary.
- The page can't be combined with `--json` or `--csv`: that's a usage error.
- The page takes no run or PR number as an argument; use `--pr` to narrow it.

| Flag | Does |
| --- | --- |
| `--html` | Writes the page and prints its path |
| `--open` | Also opens it with the platform opener: `open` on macOS, `start` on Windows, `xdg-open` elsewhere. On a machine without a display (`DISPLAY` and `WAYLAND_DISPLAY` unset), or when the opener is missing or fails, it prints the path to open yourself. Either way the command succeeds |
| `--out <file>` | Writes there instead of the default |
| `--all-repos` | Every repository in the database, not only the current one. Works outside a checkout |
| `--since <date>`, `--pr <N>` | Narrow the runs, as for `reviewkit status --verbose` ([stats-export.md](stats-export.md)) |

**Where the file goes.** By default, the per-user data folder: `<data folder>/reports/analytics-<repository>.html`, or `analytics-all-repos.html`. The data folder is `$REVIEWKIT_DATA_DIR`, else `$XDG_DATA_HOME/reviewkit`, else `~/.local/share/reviewkit`. A new page replaces the last one for the same scope.

**Never in the reviewed repository's tree.** The page holds finding quotes and decision reasons. If the target lies inside the current checkout and git doesn't ignore it, the command refuses and writes nothing. A path git ignores is allowed.

`REVIEWKIT_OPENER` replaces the platform opener with another program, which gets the file path as its argument. Set it empty for no opener. Tests use it.

## Where the data comes from

The page embeds the versioned document that `reviewkit status --json` prints ([stats-export.md](stats-export.md)), with the same filters. It reads only what is stored, and it doesn't read host logs. Run `reviewkit status <run> --verbose --record` while the logs exist to save a run's usage.

**A missing measurement is never drawn as zero.** A run without a usage record gets a "no usage record" label where its bar would be. A run that predates stored settings has an unknown diff size. A rule with only unknown findings has no dismissal rate, not 0%. Each view lists what's missing under **Missing measurements**.

## The views

Each view says what it counts. Each chart has a title and a description for screen readers, and a table with the same numbers.

| View | Shows | Missing when |
| --- | --- | --- |
| **Tokens by category against diff size, per level** | Each review's uncached input, cache writes, cache reads and output, grouped by level and sorted by diff size. The table adds tokens per KB of diff and the input estimated at run start | The run has no usage record, or no settings (diff size unknown). Usage with collection gaps is listed with the gap |
| **Stage and model breakdown over time** | Tokens per review in finish order, by stage and by host and model. `setup` is work before the first stage; `other` is calls not attached to a stage. Past eight series, the smallest add up under "all others" | The run has no usage record |
| **Findings timeline per PR** | One row per finding and one column per review of the PR: new, still there or resolved, and filed or dismissed with the kind and reason. A finding keeps its row across reviews through its lifecycle track ([finding-lifecycle.md](finding-lifecycle.md)) | The run predates statuses (unknown, and each finding gets its own row), or it was kept only as Markdown (not recorded) |
| **Rule hit and dismissal rates** | Per rule, how many reviews raised it, and each PR finding once by its latest decision. The dismissal rate is dismissed findings over tracked findings, and dismissals are split by kind (contradicted, decided, not-worth-it, untyped). Per source model too | Findings of runs before statuses count as unknown and stay out of the rate |
| **Stage failures and skips** | Each stage's final state across reviews, the stages left failed with their reasons, and skips grouped by reason | A failure or skip without a recorded reason says so |
| **Accepted findings per 1k input tokens, by level and stage** | One table per level: each stage's input tokens, its time over every attempt, as the tokens are counted, and the script work recorded under it (#152), the findings it raised, how many were accepted (filed or resolved), dismissed or still open, the verifier's outcomes, and accepted findings per 1k input tokens ([review-comparison.md](review-comparison.md#findings-per-token-by-stage)) | The run has no usage record or predates finding statuses (left out and counted). Findings whose review recorded no source stage count under "unattributed", which has no tokens. Time a review didn't record reads "not recorded", never zero |
| **Lite: routed share and misses** | Reviews by level, routed and overridden apart, with each level's share; Lite reviews whose report suggested a deeper level; how many a deeper review followed; and per escalation, the deeper review's findings on lines Lite covered, with the Blockers and Should fixes as misses ([review-comparison.md](review-comparison.md#lite-misses)) | The run started before routing was recorded (left out and counted) |

The counts are inputs for judging a rule or a stage, not a quality score.

## Review pages

A run whose review page exists at its default path (`reviewkit report <run> --html`, [the-report.md](the-report.md#the-review-as-a-web-page)) gets a link on its column in the findings timeline. The page is checked when the analytics page is written, so write the review pages first. A page written elsewhere with `--out` isn't found.

## Colours

The page follows the system's light or dark setting. Series colours are set for each mode separately, and the views never rely on colour alone: every bar has a label and a tooltip, every chart a legend and a table, and timeline cells spell out their status.
