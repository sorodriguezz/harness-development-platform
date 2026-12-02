import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from './migrations.ts';

export type Database = DatabaseSync;

/** Opens the runtime state database and applies pending migrations. */
export function openDatabase(path: string): Database {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // Wait for a competing writer instead of failing: reservations from concurrent processes
  // must serialize, not error out.
  db.exec('PRAGMA busy_timeout = 10000');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}

function migrate(db: Database): void {
  immediate(db, () => {
    const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
    for (const migration of MIGRATIONS) {
      if (migration.version <= row.user_version) continue;
      db.exec(migration.sql);
      migration.apply?.(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
    }
  });
}

// Transaction depth per connection, so nested calls on one database join the outer transaction
// without affecting other open databases.
const depths = new WeakMap<Database, number>();

/**
 * Runs `fn` inside a write transaction acquired up front (`BEGIN IMMEDIATE`), so the
 * check-then-write sequences of the ledger cannot interleave with another process.
 * Nested calls join the outer transaction.
 */
export function immediate<T>(db: Database, fn: () => T): T {
  if ((depths.get(db) ?? 0) > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  depths.set(db, 1);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    depths.set(db, 0);
  }
}

/** Next value of a named sequence, formatted as a human-readable id such as `TASK-0001`. */
export function nextSequenceId(db: Database, name: string, prefix: string): string {
  return immediate(db, () => {
    db.prepare(
      'INSERT INTO sequences (name, value) VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET value = value + 1',
    ).run(name);
    const row = db.prepare('SELECT value FROM sequences WHERE name = ?').get(name) as { value: number };
    return `${prefix}-${String(row.value).padStart(4, '0')}`;
  });
}
