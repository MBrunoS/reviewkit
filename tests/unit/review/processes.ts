import { processesIn } from '../../../scripts/review/app-sweep'

/**
 * What still runs in `dir` once whatever a sweep killed has had time to exit: polls `processesIn` until
 * it is empty or `ms` pass, and returns the last answer. SIGKILL is delivered asynchronously: `kill()`
 * returns before the target has exited, so its `/proc/<pid>/cwd` stays readable for a moment, longer on
 * a loaded CI runner. Reading it straight after `sweepApp` made the daemon tests flaky. This only
 * observes and never sweeps again, so a process the sweep missed (a `sleep 45` daemon) is still there
 * at the deadline and the test still fails. Synchronous, for the tests that are.
 */
export function processesLeftIn(dir: string, ms = 3_000): number[] {
  const deadline = Date.now() + ms
  const pause = new Int32Array(new SharedArrayBuffer(4))
  let found = processesIn(dir)
  while (found.length && Date.now() < deadline) {
    Atomics.wait(pause, 0, 0, 25)
    found = processesIn(dir)
  }
  return found
}
