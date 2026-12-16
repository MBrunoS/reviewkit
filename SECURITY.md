# Security

## Reporting a vulnerability

Please report a vulnerability privately, through GitHub's **Report a vulnerability** button on this repository's **Security** tab. Don't open a public issue or pull request for it.

Include what you found, how to reproduce it, and which version (the release tag or the commit). ReviewKit is maintained by one person, so replies and fixes take as long as they take, but a report won't be ignored.

## What is by design

ReviewKit **runs a pull request's code**: the revert check installs the PR's dependencies and runs its changed tests, and Standard and QA reviews start its app. It does this as you, with no sandbox, only after you allow it for a repository, and never in CI. Run it on pull requests you trust. A malicious PR running code when you allow that is how the tool works, so it isn't a vulnerability by itself. These are worth reporting:

- code from a PR running when you have **not** allowed it for that repository, or in CI;
- the revert check or an agent session writing outside the review's own folders, or reading your credentials into a review's output;
- ReviewKit posting, commenting or filing something on GitHub without your confirmation;
- the installer or `reviewkit update` fetching or running anything other than the tagged release;
- a flaw in how a review stores or shares your data (`.review/`, the state database, settings).

Details of what a review runs and what it keeps from your environment: [Running the app, Safety](docs/running-the-app.md#safety).

## Supported versions

Only the newest release gets fixes.
