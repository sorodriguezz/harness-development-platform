// What a person decided about each plugin (spec §12.6). Finding a plugin on disk does not
// activate it: it runs only after someone enabled it, and only while its content is exactly
// what was enabled.
import type { Clock, Digest, Id } from '../../core/contracts/index.ts';
import type { Database } from '../../core/state/index.ts';

export interface PluginRecord {
  id: string;
  version: string;
  dir: string;
  integrity: Digest;
  /** `failed`: stopped after repeated failures; it stays off until enabled again. */
  state: 'enabled' | 'disabled' | 'failed';
  trusted: boolean;
  failures: number;
  lastError?: string;
  approvedBy: Id;
  approvedAt: string;
}

interface Row {
  id: string;
  version: string;
  dir: string;
  integrity: string;
  state: PluginRecord['state'];
  trusted: number;
  failures: number;
  last_error: string | null;
  approved_by: string;
  approved_at: string;
}

export class PluginStore {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #workspaceId: Id;

  constructor(db: Database, clock: Clock, workspaceId: Id) {
    this.#db = db;
    this.#clock = clock;
    this.#workspaceId = workspaceId;
  }

  get(id: string): PluginRecord | undefined {
    const row = this.#db
      .prepare('SELECT * FROM extensions WHERE workspace_id = ? AND id = ?')
      .get(this.#workspaceId, id) as unknown as Row | undefined;
    return row ? toRecord(row) : undefined;
  }

  list(): PluginRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM extensions WHERE workspace_id = ? ORDER BY id')
      .all(this.#workspaceId) as unknown as Row[];
    return rows.map(toRecord);
  }

  enable(input: {
    id: string;
    version: string;
    dir: string;
    integrity: Digest;
    trusted: boolean;
    by: Id;
  }): PluginRecord {
    const now = this.#clock.now().toISOString();
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO extensions
           (workspace_id, id, version, dir, integrity, state, trusted, failures, last_error, approved_by, approved_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'enabled', ?, 0, NULL, ?, ?, ?)`,
      )
      .run(
        this.#workspaceId,
        input.id,
        input.version,
        input.dir,
        input.integrity,
        input.trusted ? 1 : 0,
        input.by,
        now,
        now,
      );
    return this.get(input.id) as PluginRecord;
  }

  setState(id: string, state: PluginRecord['state']): void {
    this.#db
      .prepare('UPDATE extensions SET state = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(state, this.#clock.now().toISOString(), this.#workspaceId, id);
  }

  /** Records the outcome of a call. Returns the consecutive failures so far. */
  outcome(id: string, error?: string): number {
    this.#db
      .prepare(
        `UPDATE extensions SET failures = CASE WHEN ? IS NULL THEN 0 ELSE failures + 1 END,
           last_error = COALESCE(?, last_error), updated_at = ? WHERE workspace_id = ? AND id = ?`,
      )
      .run(error ?? null, error ?? null, this.#clock.now().toISOString(), this.#workspaceId, id);
    return this.get(id)?.failures ?? 0;
  }

  remove(id: string): void {
    this.#db.prepare('DELETE FROM extensions WHERE workspace_id = ? AND id = ?').run(this.#workspaceId, id);
  }
}

function toRecord(row: Row): PluginRecord {
  return {
    id: row.id,
    version: row.version,
    dir: row.dir,
    integrity: row.integrity,
    state: row.state,
    trusted: row.trusted === 1,
    failures: row.failures,
    ...(row.last_error ? { lastError: row.last_error } : {}),
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
  };
}
