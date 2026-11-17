```markdown
# PR #N: executed locally
App: <head sha, 10 chars> · <n> cases: n confirmed · n defect · n inconclusive

## Defects
1. **Blocker [H]: <behavior, in words>**
   **What happens:** <the request, as one line of method + path + the relevant body fields, and the response it got>
   **Evidence:** <status, a ≤5-line excerpt of the body or rows, the server log line for a 500; "reproduced twice">
   **Why this is a blocker:** <the consequence for a real user>
   **Fix:** <where the code goes wrong, as a GitHub source link, and the expected result>

## Confirmed
- **[H] <case in words>:** `POST /api/…` as <role> → 403, no row written.

## Inconclusive
- **[M] <case>:** <what blocked it>. Still needs: <the manual step>.

## Nearby leads (omit if none)
- `path:line`: <the older failure the probe ran into>
```
