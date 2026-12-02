// Experiments and their results, as they were registered and measured. A result is never
// rewritten: measuring again adds another one.
import {
  type Clock,
  type ExperimentRecord,
  type ExperimentResult,
  HdpError,
  type Id,
} from '../../core/contracts/index.ts';
import { type Database, immediate, nextSequenceId } from '../../core/state/index.ts';

interface Row {
  state_json: string;
}

export class ExperimentStore {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(deps: { db: Database; clock: Clock }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
  }

  create(input: Omit<ExperimentRecord, 'id' | 'status' | 'createdAt' | 'updatedAt'>): ExperimentRecord {
    return immediate(this.#db, () => {
      const now = this.#clock.now().toISOString();
      const record: ExperimentRecord = {
        ...input,
        id: nextSequenceId(this.#db, 'experiment', 'EXP'),
        status: 'registered',
        createdAt: now,
        updatedAt: now,
      };
      this.#db
        .prepare(
          'INSERT INTO experiments (id, workspace_id, status, state_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(record.id, record.workspaceId, record.status, JSON.stringify(record), now, now);
      return record;
    });
  }

  get(workspaceId: Id, id: Id): ExperimentRecord {
    const row = this.#db
      .prepare('SELECT state_json FROM experiments WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, id) as Row | undefined;
    if (!row) throw new HdpError('not-found', `experiment ${id} does not exist`);
    return JSON.parse(row.state_json) as ExperimentRecord;
  }

  list(workspaceId: Id): ExperimentRecord[] {
    const rows = this.#db
      .prepare('SELECT state_json FROM experiments WHERE workspace_id = ? ORDER BY created_at, id')
      .all(workspaceId) as unknown as Row[];
    return rows.map((row) => JSON.parse(row.state_json) as ExperimentRecord);
  }

  update(
    workspaceId: Id,
    id: Id,
    change: Partial<Pick<ExperimentRecord, 'status' | 'resultId'>>,
  ): ExperimentRecord {
    const next = { ...this.get(workspaceId, id), ...change, updatedAt: this.#clock.now().toISOString() };
    this.#db
      .prepare(
        'UPDATE experiments SET status = ?, state_json = ?, updated_at = ? WHERE workspace_id = ? AND id = ?',
      )
      .run(next.status, JSON.stringify(next), next.updatedAt, workspaceId, id);
    return next;
  }

  /** Keeps a result. The id is assigned here. */
  saveResult(workspaceId: Id, input: Omit<ExperimentResult, 'id' | 'createdAt'>): ExperimentResult {
    return immediate(this.#db, () => {
      const result: ExperimentResult = {
        ...input,
        id: nextSequenceId(this.#db, 'experiment_result', 'EXR'),
        createdAt: this.#clock.now().toISOString(),
      };
      this.#db
        .prepare(
          `INSERT INTO experiment_results (id, workspace_id, experiment_id, decision, state_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          result.id,
          workspaceId,
          result.experimentId,
          result.decision,
          JSON.stringify(result),
          result.createdAt,
        );
      return result;
    });
  }

  result(workspaceId: Id, id: Id): ExperimentResult {
    const row = this.#db
      .prepare('SELECT state_json FROM experiment_results WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, id) as Row | undefined;
    if (!row) throw new HdpError('not-found', `experiment result ${id} does not exist`);
    return JSON.parse(row.state_json) as ExperimentResult;
  }

  /** Results in the order they were measured, of one experiment or of all. */
  results(workspaceId: Id, experimentId?: Id): ExperimentResult[] {
    const rows = this.#db
      .prepare('SELECT state_json FROM experiment_results WHERE workspace_id = ? ORDER BY created_at, id')
      .all(workspaceId) as unknown as Row[];
    return rows
      .map((row) => JSON.parse(row.state_json) as ExperimentResult)
      .filter((result) => !experimentId || result.experimentId === experimentId);
  }
}
