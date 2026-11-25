# QA mode: testing a change without a code review

> **Audience:** people who test changes rather than review code, such as QA. You don't need to read code to use it.

A normal ReviewKit review reads the code and reports problems in it. QA mode doesn't. It answers a tester's questions about a change:

1. **What should be tested?** ReviewKit plans test cases from what the change says it does (the pull request description and linked issues, or the commit messages) and from what it changes. The planner never reads the change's own tests, so it isn't steered by what the author already thought of.
2. **Does it work?** It starts a private copy of the app and tries the riskiest cases itself, by sending real requests and checking the results.
3. **What is left for you?** It writes a checklist of what only a person can see: screens, devices, wording, staging. Each item has a starting state, exact steps, the expected result, and a way to break it.

You get a **QA report** in place of a code review.

## Ask for it

In your agent, ask in your own words: "QA PR 42", "what should I test in PR 42?" or "test this change without a code review". The agent runs:

```sh
reviewkit run start 42 --qa
```

QA mode works with a pull request, a commit (`--commit <rev>`), a range of commits (`--range <base>..<head>`), and uncommitted work when you say what it is for (`--uncommitted --intent "<one line>"`). It always tests the whole change. It runs at Standard depth, or Deep with `--deep`.

## What it needs

The project must say how to start the app. That is a `## Running the app` section in `.reviewkit/project.md`, described in [Running the app](running-the-app.md). Without it, QA mode stops before doing any work and says so:

```
reviewkit run start: --qa needs a "## Running the app" section in .reviewkit/project.md: …
```

Ask a developer to add the section, or ask the agent to "set up ReviewKit here" (`review init`). It drafts the section when the repository shows every step.

QA mode runs only in an interactive session. Headless reviews, `watch` and the GitHub Action never start the app.

## What runs

| Step | What it does |
| --- | --- |
| Plan | Lists the cases the change needs, highest risk first, from its stated intent and changes |
| Execute | Starts an isolated copy of the app with a throwaway database and probes the high-risk cases a request can settle. It never touches your setup, staging or production |
| Report | Writes the QA report and the checklist |
| Hand-off | Offers to prepare the checks for you (a checkout, test data, or a running app), then waits for your results |
| Finish | Records your pass, fail or skip for each check, and writes the final QA report |

The code-review stages don't run: no explanation of the code, no audit of its tests, no search for older bugs, and no code findings.

## Reading the QA report

```
# QA: PR #42, Archive old projects
**6 cases · 1 failed · 2 worked · 1 couldn't tell · 1 left for a person · 1 not tested**

Manual checks: 2 (0 failed, 0 passed, 2 pending or skipped)

Not a code review: the code and its tests were not reviewed, and no code findings were looked for.
```

- **Failed** lists each case that didn't do what it should: the scenario, and what actually happened.
- **What it should do** says, in plain words, what the change is meant to do.
- **Cases** is every planned case, with how it was checked (a probe on the app, by hand, or not at all) and the result.
- **Check by hand** links the checklist (`checklist.md`). Record pass, fail or skip and notes there, or tell the agent.
- **Coverage** says what wasn't checked and why, such as a limit on how many cases execute may probe.

"Couldn't tell" means the probe couldn't reach the behavior, for example because the app couldn't create a second account. "Not tested" means nothing tried that case. Neither of them means the case works.

A QA report never says "nothing blocks". It looked for no code problems, so it can't say there are none. Get a code review for that.

## Sharing the result

After you say yes, the agent can post the QA report as a pull request comment. `reviewkit closeout <run>` prints the outcome line, each failed or uncertain case, each failed or pending high-risk check, and where the full report is. `reviewkit export <run> --github-check` produces a neutral GitHub check named "ReviewKit QA", kept separate from the code review's check. SARIF and inline review comments carry code findings, so ReviewKit refuses them for a QA review.

In `review.json`, a QA review is version 0.8 with `purpose: "testing"`. See the [review spec](review-spec.md#testing-reviews-v08).
