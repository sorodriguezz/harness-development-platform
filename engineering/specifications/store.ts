// Versioned, approved specifications. They live in the runtime state, outside any repository,
// so an agent that can write to a repository cannot rewrite the contract it is judged by.
import type { Digest, Id } from '../../core/contracts/index.ts';
import type { Database } from '../../core/state/index.ts';
import { type Oracle, specificationDigest, type TaskSpecification } from './specification.ts';

export interface ApprovedSpecification {
  taskId: Id;
  version: number;
  digest: Digest;
  specification: TaskSpecification;
  /** Protected oracle content per repository, as approved. */
  oracles: Record<Id, Oracle>;
  /** Commit each repository was at when this version was approved. */
  baselines: Record<Id, string>;
  approvedBy: Id;
  approvedAt: string;
}

interface Row {
  task_id: string;
  version: number;
  digest: string;
  body_json: string;
  oracles_json: string;
  baselines_json: string;
  approved_by: string;
  approved_at: string;
}

export class SpecificationStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  /** Records a new approved version. Any change, however small, is a new version. */
  approve(input: Omit<ApprovedSpecification, 'version' | 'digest'>): ApprovedSpecification {
    const version = (this.current(input.taskId)?.version ?? 0) + 1;
    const digest = specificationDigest(input.specification);
    this.#db
      .prepare(
        `INSERT INTO specifications (task_id, version, digest, body_json, oracles_json, baselines_json,
           approved_by, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        version,
        digest,
        JSON.stringify(input.specification),
        JSON.stringify(input.oracles),
        JSON.stringify(input.baselines),
        input.approvedBy,
        input.approvedAt,
      );
    return { ...input, version, digest };
  }

  current(taskId: Id): ApprovedSpecification | undefined {
    const row = this.#db
      .prepare('SELECT * FROM specifications WHERE task_id = ? ORDER BY version DESC LIMIT 1')
      .get(taskId) as Row | undefined;
    return row ? toApproved(row) : undefined;
  }

  history(taskId: Id): ApprovedSpecification[] {
    const rows = this.#db
      .prepare('SELECT * FROM specifications WHERE task_id = ? ORDER BY version')
      .all(taskId) as unknown as Row[];
    return rows.map(toApproved);
  }
}

function toApproved(row: Row): ApprovedSpecification {
  return {
    taskId: row.task_id,
    version: row.version,
    digest: row.digest,
    specification: JSON.parse(row.body_json) as TaskSpecification,
    oracles: JSON.parse(row.oracles_json) as Record<Id, Oracle>,
    baselines: JSON.parse(row.baselines_json) as Record<Id, string>,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
  };
}
