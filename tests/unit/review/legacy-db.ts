import { renameSync, rmSync } from 'node:fs'
import { openDb } from '../../../scripts/review/state'

/**
 * Rewrite the current database at `path` as an older ReviewKit would have
 * left it: the schema at `version`, every row it can hold, runs named by id.
 */
export function downgrade(path: string, version: number): void {
  const current = openDb(path)
  const target = `${path}.old`
  rmSync(target, { force: true })
  const old = openDb(target, undefined, version)
  try {
    const tables = (old.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name)
    for (const table of tables) {
      const columns = (old.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)
      const select = table === 'runs' ? `SELECT ${columns.join(', ')} FROM runs ORDER BY key`
        : columns.includes('run') ? `SELECT ${columns.map((c) => (c === 'run' ? 'r.id AS run' : `x.${c}`)).join(', ')} FROM ${table} x JOIN runs r ON r.key = x.run ORDER BY x.rowid`
          : `SELECT ${columns.join(', ')} FROM ${table}`
      const insert = old.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
      for (const row of current.prepare(select).all() as Record<string, string | number | null>[]) insert.run(...columns.map((c) => row[c]))
    }
  } finally {
    old.close()
    current.close()
  }
  for (const suffix of ['-wal', '-shm']) rmSync(path + suffix, { force: true })
  renameSync(target, path)
}
