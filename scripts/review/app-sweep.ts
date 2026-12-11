/**
 * Stop what an execute session left running in the app worktree (#185). The
 * launcher signals the session's process group when it ends, but a host may
 * start each command in a group of its own, and a daemon can start a session
 * of its own, so neither is reliably in it. What they have in common is the
 * directory they run in: the app and its workers start in the app worktree.
 * So the launcher also stops every process of the user's whose working
 * directory is in it. A process started elsewhere (a database server, a
 * container) is not found; the project's notes say how to stop those, and
 * `app.pids` is never read for this, since PR code can write it.
 */
import { readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { sep } from 'node:path'
import { ancestorsOf, processGroupOf } from './process-group'

/** Process ids whose working directory is `dir` or inside it: from /proc on Linux, else from lsof. */
export function processesIn(dir: string): number[] {
  let root: string
  try { root = realpathSync(dir) } catch { return [] }
  const inside = (cwd: string) => cwd === root || cwd.startsWith(root + sep)
  try {
    return readdirSync('/proc').filter((name) => /^\d+$/.test(name)).flatMap((name) => {
      try { return inside(readlinkSync(`/proc/${name}/cwd`)) ? [Number(name)] : [] } catch { return [] }
    })
  } catch {
    // No /proc (macOS): ask lsof for every process's working directory.
    const lsof = spawnSync('lsof', ['-a', '-d', 'cwd', '-Fpn'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 })
    if (lsof.status !== 0 && !lsof.stdout) return []
    const found: number[] = []
    let pid: number | undefined
    for (const line of lsof.stdout.split('\n')) {
      if (line.startsWith('p')) pid = Number(line.slice(1))
      else if (line.startsWith('n') && pid !== undefined && inside(line.slice(1))) found.push(pid)
    }
    return found
  }
}

/**
 * SIGKILL every process running in `dir` (see `processesIn`), except ReviewKit
 * itself and what started it. Returns the pids it signalled.
 */
export function sweepApp(dir: string): number[] {
  const spared = new Set([process.pid, processGroupOf(process.pid), ...ancestorsOf(process.pid)])
  const stopped: number[] = []
  for (const pid of processesIn(dir)) {
    if (pid <= 1 || spared.has(pid)) continue
    try {
      process.kill(pid, 'SIGKILL')
      stopped.push(pid)
    } catch { /* Already gone, or not the user's. */ }
  }
  return stopped
}
