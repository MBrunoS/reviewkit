# Report a testing run

A testing run (`purpose: "testing"`) tested the change and reviewed no code. Explain, audit and nearby did not run. Its report says what the change should do, what probing the plan's cases on the running app showed, and what a person still has to check. It records no findings: never run `finding add`. A defect found by a probe is a case result, not a finding.

Read `"<cli>" status R --json`, then plan.md, execute.md (when execute ran) and intent.md. Write `<ws>/report-prose.json` with these fields and no others:

- `summary` (required): one to five `- ` bullets saying what the change should do, from the intent, in plain words a tester can check. No headings and no code locations.
- `cases` (required): one object for each plan case, highest risk first: `{"id":"C1","title":"Two timeouts report failure","risk":"H","scenario":"Given a save that times out twice, when the user saves, then an error is shown and nothing is stored.","probe":"defect","evidence":"POST /tasks returned 201 after two timeouts and two rows exist; expected 504 and no row."}`.
  - `id`: C1, C2, … in your order. Don't reuse the plan's IDs.
  - `title` and `scenario`: one line each. The scenario is Given/When/Then, in words.
  - `probe`: `confirmed`, `defect` or `inconclusive`, as execute.md judged the case; `notProbed` when execute didn't probe it.
  - `evidence`: required unless `notProbed`. Say what the probe showed: request, status and the relevant result. For `inconclusive`, say what stopped it. A `notProbed` case needs a `manualCheck`, or evidence saying why nobody tested it (for example that it needs the worker, which the run had no way to start).
  - `manualCheck`: the M-number of the check that covers a case a person has to try.
- `manualChecks` (required whenever a person still needs to check something): the same objects the code-review report writes, with starting state, steps, expected result and broken condition. Write one for each case a probe couldn't settle that a person can: UI, device, staging, or an inconclusive probe. No accepted hand-off is needed: describe the tester's own setup. Leave out `result`: it is for a check a person has already run, and a check without it is pending.
- `header`, `notes` (optional): extra lines, or Markdown sections such as `## Verified`. No verdict, no "nothing blocks", and none of the generated headings (Failed, Needs you, What was tried, Checked by hand, Not tested, What it should do, Coverage).

The report must stand alone after trim: no stage file names, plan IDs, probe paths, temporary URLs or passwords. Describe cases in words.

Then run the claim's `submit` command for report. It renders report.md, review.json and checklist.md and checks them. The renderer writes the heading, the outcome line, and the line saying this is not a code review. If it refuses, fix the fields it names and submit again.
