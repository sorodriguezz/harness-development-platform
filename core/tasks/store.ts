import { type EngineeringTaskAssessment, HdpError, type Id, type TaskContract } from '../contracts/index.ts';
import type { Database } from '../state/index.ts';

export type TaskStatus = 'created' | 'cancelled';

export interface TaskRecord {
  id: Id;
  workspaceId: Id;
  status: TaskStatus;
  contract: TaskContract;
  assessment: EngineeringTaskAssessment;
  budgetId: Id;
  createdBy: Id;
  createdAt: string;
  updatedAt: string;
}

interface TaskRow {
  id: string;
  workspace_id: string;
  status: TaskStatus;
  contract_json: string;
  assessment_json: string;
  budget_id: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export class TaskStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  insert(record: TaskRecord): void {
    this.#db
      .prepare(
        `INSERT INTO tasks (id, workspace_id, status, contract_json, assessment_json, budget_id, created_by,
           created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.workspaceId,
        record.status,
        JSON.stringify(record.contract),
        JSON.stringify(record.assessment),
        record.budgetId,
        record.createdBy,
        record.createdAt,
        record.updatedAt,
      );
  }

  get(taskId: Id): TaskRecord {
    const row = this.#db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as TaskRow | undefined;
    if (!row) throw new HdpError('not-found', `task ${taskId} not found`);
    return toRecord(row);
  }

  list(workspaceId: Id): TaskRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM tasks WHERE workspace_id = ? ORDER BY created_at, id')
      .all(workspaceId) as unknown as TaskRow[];
    return rows.map(toRecord);
  }

  updateAssessment(
    taskId: Id,
    contract: TaskContract,
    assessment: EngineeringTaskAssessment,
    now: string,
  ): void {
    this.#db
      .prepare('UPDATE tasks SET contract_json = ?, assessment_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(contract), JSON.stringify(assessment), now, taskId);
  }

  setStatus(taskId: Id, status: TaskStatus, now: string): void {
    this.#db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(status, now, taskId);
  }
}

function toRecord(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    status: row.status,
    contract: JSON.parse(row.contract_json) as TaskContract,
    assessment: JSON.parse(row.assessment_json) as EngineeringTaskAssessment,
    budgetId: row.budget_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
