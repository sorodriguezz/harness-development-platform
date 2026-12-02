// Durable run state (spec §9.1, §9.2). Every change is a compare-and-set on the revision and
// leaves an event, so a run can be resumed by another process and two coordinators cannot
// both drive it.
import {
  type Clock,
  type EngineeringRun,
  HdpError,
  type Id,
  RUN_TRANSITIONS,
  type RunStatus,
} from '../../core/contracts/index.ts';
import { type Database, type EventJournal, immediate, nextSequenceId } from '../../core/state/index.ts';

const LEASE_MS = 15 * 60_000;

interface RunRow {
  state_json: string;
  lease_pid: number | null;
  lease_expires_at: string | null;
}

export class RunStore {
  readonly #db: Database;
  readonly #journal: EventJournal;
  readonly #clock: Clock;

  constructor(deps: { db: Database; journal: EventJournal; clock: Clock }) {
    this.#db = deps.db;
    this.#journal = deps.journal;
    this.#clock = deps.clock;
  }

  create(
    input: Omit<EngineeringRun, 'id' | 'revision' | 'createdAt' | 'updatedAt'>,
    principalId: Id,
  ): EngineeringRun {
    return immediate(this.#db, () => {
      const now = this.#clock.now().toISOString();
      const run: EngineeringRun = {
        ...input,
        id: nextSequenceId(this.#db, 'run', 'RUN'),
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      this.#db
        .prepare(
          `INSERT INTO runs (id, workspace_id, task_id, status, revision, state_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(run.id, run.workspaceId, run.taskId, run.status, run.revision, JSON.stringify(run), now, now);
      this.#journal.append({
        type: 'run.created',
        workspaceId: run.workspaceId,
        principalId,
        taskId: run.taskId,
        runId: run.id,
        payload: { provider: run.provider },
      });
      return run;
    });
  }

  get(runId: Id): EngineeringRun {
    const row = this.#db.prepare('SELECT state_json FROM runs WHERE id = ?').get(runId) as RunRow | undefined;
    if (!row) throw new HdpError('not-found', `run ${runId} not found`);
    return JSON.parse(row.state_json) as EngineeringRun;
  }

  list(workspaceId: Id): EngineeringRun[] {
    const rows = this.#db
      .prepare('SELECT state_json FROM runs WHERE workspace_id = ? ORDER BY rowid')
      .all(workspaceId) as unknown as RunRow[];
    return rows.map((row) => JSON.parse(row.state_json) as EngineeringRun);
  }

  /**
   * Persists a change to a run. `run` must carry the revision that was read: if another
   * writer got there first, the save is refused. A status change must be an allowed one.
   */
  save(run: EngineeringRun, principalId: Id, change: Partial<EngineeringRun> = {}): EngineeringRun {
    return immediate(this.#db, () => {
      const current = this.get(run.id);
      if (current.revision !== run.revision) {
        throw new HdpError(
          'conflict',
          `run ${run.id} was changed by another writer (revision ${current.revision}, expected ${run.revision})`,
        );
      }
      const next: EngineeringRun = {
        ...run,
        ...change,
        revision: run.revision + 1,
        updatedAt: this.#clock.now().toISOString(),
      };
      if (next.status !== current.status && !RUN_TRANSITIONS[current.status].includes(next.status)) {
        throw new HdpError(
          'internal',
          `run ${run.id}: transition ${current.status} → ${next.status} is not allowed`,
        );
      }
      this.#db
        .prepare('UPDATE runs SET status = ?, revision = ?, state_json = ?, updated_at = ? WHERE id = ?')
        .run(next.status, next.revision, JSON.stringify(next), next.updatedAt, next.id);
      if (next.status !== current.status) {
        this.#journal.append({
          type: 'run.transition',
          workspaceId: next.workspaceId,
          principalId,
          taskId: next.taskId,
          runId: next.id,
          payload: {
            from: current.status,
            to: next.status,
            attempt: next.attempt,
            ...(next.stopReason ? { stopReason: next.stopReason } : {}),
          },
        });
      }
      return next;
    });
  }

  /** Takes the right to drive a run. Fails while a live coordinator holds it. */
  acquireLease(runId: Id): void {
    immediate(this.#db, () => {
      const row = this.#db.prepare('SELECT lease_pid, lease_expires_at FROM runs WHERE id = ?').get(runId) as
        | RunRow
        | undefined;
      if (!row) throw new HdpError('not-found', `run ${runId} not found`);
      const now = this.#clock.now();
      const held =
        row.lease_pid !== null &&
        row.lease_pid !== process.pid &&
        (row.lease_expires_at ?? '') > now.toISOString() &&
        isProcessAlive(row.lease_pid);
      if (held) throw new HdpError('conflict', `run ${runId} is being driven by process ${row.lease_pid}`);
      this.#db
        .prepare('UPDATE runs SET lease_pid = ?, lease_expires_at = ? WHERE id = ?')
        .run(process.pid, new Date(now.getTime() + LEASE_MS).toISOString(), runId);
    });
  }

  releaseLease(runId: Id): void {
    this.#db
      .prepare('UPDATE runs SET lease_pid = NULL, lease_expires_at = NULL WHERE id = ? AND lease_pid = ?')
      .run(runId, process.pid);
  }

  /** Marks a run as cancelled from outside the process that drives it. */
  requestCancel(runId: Id, principalId: Id): EngineeringRun {
    const run = this.get(runId);
    if (!RUN_TRANSITIONS[run.status].includes('cancelled')) {
      throw new HdpError('conflict', `run ${runId} is ${run.status} and cannot be cancelled`);
    }
    return this.save(run, principalId, {
      status: 'cancelled' as RunStatus,
      stopReason: 'cancelled',
      nextAction: 'none: the run was cancelled',
    });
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
