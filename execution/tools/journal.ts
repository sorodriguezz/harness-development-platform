// Execution Journal (spec §10.2, §10.5, TOOL-008). An operation with an effect outside HDP
// is written down before it is attempted. If the process dies or the answer is lost, the
// record says the effect may have happened, and nothing repeats it blindly.
import {
  type Clock,
  type Digest,
  HdpError,
  type Id,
  type OperationStatus,
  type ToolOperation,
} from '../../core/contracts/index.ts';
import { type Database, immediate, nextSequenceId } from '../../core/state/index.ts';

interface OperationRow {
  id: string;
  workspace_id: string;
  task_id: string | null;
  tool_id: string;
  idempotency_key: string;
  input_digest: string;
  status: string;
  attempts: number;
  external_ref: string | null;
  result_ref: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

const toOperation = (row: OperationRow): ToolOperation => ({
  id: row.id,
  workspaceId: row.workspace_id,
  ...(row.task_id ? { taskId: row.task_id } : {}),
  toolId: row.tool_id,
  idempotencyKey: row.idempotency_key,
  inputDigest: row.input_digest,
  status: row.status as OperationStatus,
  attempts: row.attempts,
  ...(row.external_ref ? { externalRef: row.external_ref } : {}),
  ...(row.result_ref ? { resultRef: row.result_ref } : {}),
  ...(row.error ? { error: row.error } : {}),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/**
 * - `new`: first time; the intention was recorded.
 * - `done`: it already succeeded; use the recorded result.
 * - `in-doubt`: an earlier attempt may have had its effect; reconcile before anything else.
 * - `retry`: an earlier attempt is known to have had no effect.
 */
export type BeginState = 'new' | 'done' | 'in-doubt' | 'retry';

export class ExecutionJournal {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #workspaceId: Id;

  constructor(deps: { db: Database; clock: Clock; workspaceId: Id }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#workspaceId = deps.workspaceId;
  }

  begin(input: { taskId?: Id; toolId: string; idempotencyKey: string; inputDigest: Digest }): {
    operation: ToolOperation;
    state: BeginState;
  } {
    return immediate(this.#db, () => {
      const existing = this.#db
        .prepare('SELECT * FROM tool_operations WHERE workspace_id = ? AND idempotency_key = ?')
        .get(this.#workspaceId, input.idempotencyKey) as OperationRow | undefined;
      const now = this.#clock.now().toISOString();
      if (!existing) {
        const id = nextSequenceId(this.#db, 'operation', 'OP');
        this.#db
          .prepare(
            `INSERT INTO tool_operations (id, workspace_id, task_id, tool_id, idempotency_key, input_digest, status, attempts, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'intended', 1, ?, ?)`,
          )
          .run(
            id,
            this.#workspaceId,
            input.taskId ?? null,
            input.toolId,
            input.idempotencyKey,
            input.inputDigest,
            now,
            now,
          );
        return { operation: this.get(id), state: 'new' as const };
      }
      const operation = toOperation(existing);
      if (operation.status === 'succeeded') return { operation, state: 'done' as const };
      if (operation.status === 'failed')
        return { operation: this.attempt(operation.id), state: 'retry' as const };
      return { operation, state: 'in-doubt' as const };
    });
  }

  /** A new attempt of an operation whose earlier attempt is known to have had no effect. */
  attempt(id: Id): ToolOperation {
    this.#db
      .prepare(
        "UPDATE tool_operations SET status = 'intended', attempts = attempts + 1, error = NULL, updated_at = ? WHERE id = ?",
      )
      .run(this.#clock.now().toISOString(), id);
    return this.get(id);
  }

  succeed(id: Id, result: { externalRef?: string; resultRef?: Digest } = {}): ToolOperation {
    return this.#finish(id, 'succeeded', { ...result, error: null });
  }

  /** The operation is known not to have had its effect. */
  fail(id: Id, error: string): ToolOperation {
    return this.#finish(id, 'failed', { error });
  }

  /** The request went out and its result is unknown. */
  uncertain(id: Id, error: string): ToolOperation {
    return this.#finish(id, 'uncertain', { error });
  }

  #finish(
    id: Id,
    status: OperationStatus,
    fields: { externalRef?: string; resultRef?: Digest; error: string | null },
  ): ToolOperation {
    this.#db
      .prepare(
        'UPDATE tool_operations SET status = ?, external_ref = COALESCE(?, external_ref), result_ref = COALESCE(?, result_ref), error = ?, updated_at = ? WHERE id = ?',
      )
      .run(
        status,
        fields.externalRef ?? null,
        fields.resultRef ?? null,
        fields.error,
        this.#clock.now().toISOString(),
        id,
      );
    return this.get(id);
  }

  get(id: Id): ToolOperation {
    const row = this.#db
      .prepare('SELECT * FROM tool_operations WHERE id = ? AND workspace_id = ?')
      .get(id, this.#workspaceId) as OperationRow | undefined;
    if (!row) throw new HdpError('not-found', `no operation ${id}`);
    return toOperation(row);
  }

  list(filter: { taskId?: Id; status?: OperationStatus } = {}): ToolOperation[] {
    const rows = this.#db
      .prepare('SELECT * FROM tool_operations WHERE workspace_id = ? ORDER BY created_at, id')
      .all(this.#workspaceId) as unknown as OperationRow[];
    return rows
      .map(toOperation)
      .filter(
        (operation) =>
          (!filter.taskId || operation.taskId === filter.taskId) &&
          (!filter.status || operation.status === filter.status),
      );
  }

  /** Remembers which tool a stored result came from, so reading it back needs the same permission. */
  recordArtifact(digest: Digest, toolIds: string[]): void {
    for (const toolId of toolIds) {
      this.#db
        .prepare('INSERT OR IGNORE INTO tool_artifacts (digest, workspace_id, tool_id) VALUES (?, ?, ?)')
        .run(digest, this.#workspaceId, toolId);
    }
  }

  artifactTools(digest: Digest): string[] {
    return (
      this.#db
        .prepare('SELECT tool_id FROM tool_artifacts WHERE digest = ? AND workspace_id = ? ORDER BY tool_id')
        .all(digest, this.#workspaceId) as { tool_id: string }[]
    ).map((row) => row.tool_id);
  }

  /** Counts one more call of a task and returns the new total. */
  countCall(taskId: Id): number {
    return immediate(this.#db, () => {
      this.#db
        .prepare(
          'INSERT INTO tool_calls (workspace_id, task_id, calls) VALUES (?, ?, 1) ON CONFLICT (workspace_id, task_id) DO UPDATE SET calls = calls + 1',
        )
        .run(this.#workspaceId, taskId);
      return (
        this.#db
          .prepare('SELECT calls FROM tool_calls WHERE workspace_id = ? AND task_id = ?')
          .get(this.#workspaceId, taskId) as { calls: number }
      ).calls;
    });
  }

  calls(taskId: Id): number {
    return (
      (
        this.#db
          .prepare('SELECT calls FROM tool_calls WHERE workspace_id = ? AND task_id = ?')
          .get(this.#workspaceId, taskId) as { calls: number } | undefined
      )?.calls ?? 0
    );
  }
}
