// Durable state of batch changes. Every update is a compare-and-set on the revision, so two
// processes cannot both advance the same batch.
import { type BatchChange, type Clock, HdpError, type Id } from '../../core/contracts/index.ts';
import { type Database, immediate, nextSequenceId } from '../../core/state/index.ts';
import { statusOf } from './rules.ts';

export class BatchStore {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(deps: { db: Database; clock: Clock }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
  }

  create(input: Omit<BatchChange, 'id' | 'revision' | 'createdAt' | 'updatedAt' | 'status'>): BatchChange {
    return immediate(this.#db, () => {
      const now = this.#clock.now().toISOString();
      const id = nextSequenceId(this.#db, 'batch_change', 'BATCH');
      const batch: BatchChange = {
        ...input,
        id,
        status: 'planned',
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      this.#db
        .prepare(
          `INSERT INTO batch_changes (id, workspace_id, status, revision, state_json, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, batch.workspaceId, batch.status, 1, JSON.stringify(batch), batch.createdBy, now, now);
      return batch;
    });
  }

  get(workspaceId: Id, id: Id): BatchChange {
    const row = this.#db
      .prepare('SELECT state_json FROM batch_changes WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, id) as { state_json: string } | undefined;
    if (!row) throw new HdpError('not-found', `batch ${id} does not exist`);
    return JSON.parse(row.state_json) as BatchChange;
  }

  list(workspaceId: Id): BatchChange[] {
    const rows = this.#db
      .prepare('SELECT state_json FROM batch_changes WHERE workspace_id = ? ORDER BY created_at, id')
      .all(workspaceId) as unknown as { state_json: string }[];
    return rows.map((row) => JSON.parse(row.state_json) as BatchChange);
  }

  /**
   * Applies a change to the batch as it is now. The status is always derived from the items
   * (unless the change abandons the batch). Fails if someone else changed it meanwhile.
   */
  update(
    workspaceId: Id,
    id: Id,
    expectedRevision: number,
    change: (batch: BatchChange) => void,
  ): BatchChange {
    return immediate(this.#db, () => {
      const batch = this.get(workspaceId, id);
      if (batch.revision !== expectedRevision)
        throw new HdpError(
          'conflict',
          `batch ${id} changed meanwhile (revision ${batch.revision}, expected ${expectedRevision})`,
        );
      change(batch);
      const derived = statusOf(batch);
      batch.status = derived.status;
      if (derived.blockedReason) batch.blockedReason = derived.blockedReason;
      else delete batch.blockedReason;
      batch.revision += 1;
      batch.updatedAt = this.#clock.now().toISOString();
      const result = this.#db
        .prepare(
          `UPDATE batch_changes SET status = ?, revision = ?, state_json = ?, updated_at = ?
           WHERE workspace_id = ? AND id = ? AND revision = ?`,
        )
        .run(
          batch.status,
          batch.revision,
          JSON.stringify(batch),
          batch.updatedAt,
          workspaceId,
          id,
          expectedRevision,
        );
      if (result.changes !== 1) throw new HdpError('conflict', `batch ${id} changed meanwhile`);
      return batch;
    });
  }
}
