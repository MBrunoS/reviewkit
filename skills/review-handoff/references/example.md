```markdown
# Hand-off: PR #N, <title>
Web: <web URL> · Mobile: `<the bundler command>` (only if there are device checks)
Logins (password `<password>`): <role> <email> · <role> <email>
The app runs until the review finishes. Anyone on this network may reach it while it's up: test data only, no live keys.
If you started the bundler for the device checks, stop it (Ctrl-C) before finishing.

For each check, set **Result:** to pass, fail or skip, and write what you saw under Notes. You can also just tell the agent.

## 1. [H] Web: <what to verify, in words>
Open: <deep link> as **<role>**
Steps:
1. <exact click or input>
2. …
Expect: <what should be on screen, specifically>
Then break a condition: <one step that takes away what this behaviour depends on: the screen closed when the event arrives, a second session or tab acting, the network offline then back, a lesser role>
Expect: <what should still be true>
Why: <the risk, in one line: what goes wrong if this is broken>
Result:
Notes:

## 2. [H] Device (android): <what to verify>
…

## Staging only
- **[M] <what to verify>:** needs <payments/email/…>. After deploy to staging: <steps>.
```
