/**
 * stdio for a child process that reads no input: stdin from /dev/null,
 * stdout piped back, stderr as asked (by default the parent's).
 *
 * With stdin `'pipe'`, Node's default, Node gives the child's stdin a Unix
 * socketpair, and with no input to write it calls shutdown(2) on its end.
 * Codex's `workspace-write` sandbox with network access off denies shutdown
 * (and setsockopt) on sockets with EPERM, and Node fails the whole spawn
 * with it. So in headless Codex every `reviewkit` command died with
 * "spawnSync git EPERM" in `repoRoot`, while the agent's own `git` worked:
 * no Node parent, no socketpair (#91). An ignored stdin makes no such call.
 */
export const noInput = <E extends 'pipe' | 'inherit' | 'ignore' = 'inherit'>(stderr: E = 'inherit' as E): ['ignore', 'pipe', E] => ['ignore', 'pipe', stderr]
