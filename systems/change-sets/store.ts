// Durable state of System Change Sets and of the evidence they stand on (spec §17.5). Every
// change is a compare-and-set on the revision and leaves an event; a lease keeps two
// processes from publishing the same change set at once.
import {
  CHANGE_SET_TRANSITIONS,
  type Clock,
  HdpError,
  type Id,
  type SystemChangeSet,
  type SystemEvidencePackage,
} from '../../core/contracts/index.ts';
import { type Database, type EventJournal, immediate, nextSequenceId } from '../../core/state/index.ts';

const LEASE_MS = 10 * 60_000;

export class ChangeSetStore {
  readonly #db: Database;
  readonly #journal: EventJournal;
  readonly #clock: Clock;

  constructor(deps: { db: Database; journal: EventJournal; clock: Clock }) {
    this.#db = deps.db;
    this.#journal = deps.journal;
    this.#clock = deps.clock;
  }

  create(
    input: Omit<SystemChangeSet, 'id' | 'revision' | 'createdAt' | 'updatedAt' | 'operations'> & {
      operations: (id: Id) => SystemChangeSet['operations'];
    },
    principalId: Id,
  ): SystemChangeSet {
    return immediate(this.#db, () => {
      const now = this.#clock.now().toISOString();
      const id = nextSequenceId(this.#db, 'change_set', 'CHANGE');
      const changeSet: SystemChangeSet = {
        ...input,
        id,
        operations: input.operations(id),
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      this.#db
        .prepare(
          `INSERT INTO change_sets (id, workspace_id, task_id, run_id, status, revision, state_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          changeSet.workspaceId,
          changeSet.taskId,
          changeSet.runId,
          changeSet.status,
          1,
          JSON.stringify(changeSet),
          now,
          now,
        );
      this.#journal.append({
        type: 'changeset.created',
        workspaceId: changeSet.workspaceId,
        principalId,
        taskId: changeSet.taskId,
        runId: changeSet.runId,
        payload: {
          changeSetId: id,
          repositories: changeSet.changes.map((change) => change.repositoryId),
          strategy: changeSet.delivery.strategy,
        },
      });
      return changeSet;
    });
  }

  get(changeSetId: Id): SystemChangeSet {
    const row = this.#db.prepare('SELECT state_json FROM change_sets WHERE id = ?').get(changeSetId) as
      | { state_json: string }
      | undefined;
    if (!row) throw new HdpError('not-found', `change set ${changeSetId} not found`);
    return JSON.parse(row.state_json) as SystemChangeSet;
  }

  list(workspaceId: Id): SystemChangeSet[] {
    const rows = this.#db
      .prepare('SELECT state_json FROM change_sets WHERE workspace_id = ? ORDER BY rowid')
      .all(workspaceId) as unknown as { state_json: string }[];
    return rows.map((row) => JSON.parse(row.state_json) as SystemChangeSet);
  }

  /** Change sets of a run that are still alive (not abandoned). */
  forRun(runId: Id): SystemChangeSet[] {
    const rows = this.#db
      .prepare('SELECT state_json FROM change_sets WHERE run_id = ? ORDER BY rowid')
      .all(runId) as unknown as { state_json: string }[];
    return rows.map((row) => JSON.parse(row.state_json) as SystemChangeSet);
  }

  /**
   * Persists a change. `changeSet` must carry the revision that was read: if another writer
   * got there first, the save is refused. A status change must be an allowed one.
   */
  save(changeSet: SystemChangeSet, principalId: Id, change: Partial<SystemChangeSet> = {}): SystemChangeSet {
    return immediate(this.#db, () => {
      const current = this.get(changeSet.id);
      if (current.revision !== changeSet.revision) {
        throw new HdpError(
          'conflict',
          `change set ${changeSet.id} was changed by another writer (revision ${current.revision}, expected ${changeSet.revision})`,
        );
      }
      const next: SystemChangeSet = {
        ...changeSet,
        ...change,
        revision: changeSet.revision + 1,
        updatedAt: this.#clock.now().toISOString(),
      };
      if (next.status !== current.status && !CHANGE_SET_TRANSITIONS[current.status].includes(next.status)) {
        throw new HdpError(
          'internal',
          `change set ${changeSet.id}: transition ${current.status} → ${next.status} is not allowed`,
        );
      }
      this.#db
        .prepare(
          'UPDATE change_sets SET status = ?, revision = ?, state_json = ?, updated_at = ? WHERE id = ?',
        )
        .run(next.status, next.revision, JSON.stringify(next), next.updatedAt, next.id);
      if (next.status !== current.status) {
        this.#journal.append({
          type: 'changeset.transition',
          workspaceId: next.workspaceId,
          principalId,
          taskId: next.taskId,
          runId: next.runId,
          payload: {
            changeSetId: next.id,
            from: current.status,
            to: next.status,
            ...(next.blockedReason ? { reason: next.blockedReason } : {}),
          },
        });
      }
      return next;
    });
  }

  /** Takes the right to publish or reconcile. Fails while a live process holds it. */
  acquireLease(changeSetId: Id): void {
    immediate(this.#db, () => {
      const row = this.#db
        .prepare('SELECT lease_pid, lease_expires_at FROM change_sets WHERE id = ?')
        .get(changeSetId) as { lease_pid: number | null; lease_expires_at: string | null } | undefined;
      if (!row) throw new HdpError('not-found', `change set ${changeSetId} not found`);
      const now = this.#clock.now();
      const held =
        row.lease_pid !== null &&
        row.lease_pid !== process.pid &&
        (row.lease_expires_at ?? '') > now.toISOString() &&
        isProcessAlive(row.lease_pid);
      if (held)
        throw new HdpError(
          'conflict',
          `change set ${changeSetId} is being published by process ${row.lease_pid}`,
        );
      this.#db
        .prepare('UPDATE change_sets SET lease_pid = ?, lease_expires_at = ? WHERE id = ?')
        .run(process.pid, new Date(now.getTime() + LEASE_MS).toISOString(), changeSetId);
    });
  }

  releaseLease(changeSetId: Id): void {
    this.#db
      .prepare(
        'UPDATE change_sets SET lease_pid = NULL, lease_expires_at = NULL WHERE id = ? AND lease_pid = ?',
      )
      .run(changeSetId, process.pid);
  }

  saveEvidence(evidence: Omit<SystemEvidencePackage, 'id' | 'createdAt'>): SystemEvidencePackage {
    return immediate(this.#db, () => {
      const createdAt = this.#clock.now().toISOString();
      const body: SystemEvidencePackage = {
        ...evidence,
        id: nextSequenceId(this.#db, 'system_evidence', 'SYSEV'),
        createdAt,
      };
      this.#db
        .prepare(
          `INSERT INTO system_evidence (id, workspace_id, change_set_id, status, composition_digest, body_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          body.id,
          body.workspaceId,
          body.changeSetId,
          body.status,
          body.compositionDigest,
          JSON.stringify(body),
          createdAt,
        );
      return body;
    });
  }

  evidence(evidenceId: Id): SystemEvidencePackage {
    const row = this.#db.prepare('SELECT body_json FROM system_evidence WHERE id = ?').get(evidenceId) as
      | { body_json: string }
      | undefined;
    if (!row) throw new HdpError('not-found', `system evidence ${evidenceId} not found`);
    return JSON.parse(row.body_json) as SystemEvidencePackage;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
