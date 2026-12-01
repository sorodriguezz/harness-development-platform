import { randomUUID } from 'node:crypto';
import {
  type Clock,
  EVENT_SCHEMA_VERSION,
  type EventEnvelope,
  type EventInput,
  type EventType,
} from '../contracts/index.ts';
import type { Database } from './database.ts';

interface EventRow {
  sequence: number;
  event_id: string;
  schema_version: number;
  occurred_at: string;
  type: string;
  workspace_id: string;
  principal_id: string;
  task_id: string | null;
  run_id: string | null;
  snapshot_id: string | null;
  correlation_id: string | null;
  causation_id: string | null;
  payload_json: string;
}

export interface EventQuery {
  taskId?: string;
  types?: EventType[];
  afterSequence?: number;
  limit?: number;
}

/**
 * Durable, append-only journal of domain events. `append` is a single INSERT, so it joins
 * whatever transaction the caller holds: a state change and its event commit together.
 */
export class EventJournal {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(db: Database, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  append(input: EventInput): EventEnvelope {
    const eventId = randomUUID();
    const occurredAt = this.#clock.now().toISOString();
    const result = this.#db
      .prepare(
        `INSERT INTO events (event_id, schema_version, occurred_at, type, workspace_id, principal_id,
           task_id, run_id, snapshot_id, correlation_id, causation_id, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        EVENT_SCHEMA_VERSION,
        occurredAt,
        input.type,
        input.workspaceId,
        input.principalId,
        input.taskId ?? null,
        input.runId ?? null,
        input.snapshotId ?? null,
        input.correlationId ?? null,
        input.causationId ?? null,
        JSON.stringify(input.payload),
      );
    return {
      ...input,
      eventId,
      schemaVersion: EVENT_SCHEMA_VERSION,
      occurredAt,
      sequence: Number(result.lastInsertRowid),
    };
  }

  query(query: EventQuery = {}): EventEnvelope[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (query.taskId) {
      where.push('task_id = ?');
      params.push(query.taskId);
    }
    if (query.types?.length) {
      where.push(`type IN (${query.types.map(() => '?').join(', ')})`);
      params.push(...query.types);
    }
    if (query.afterSequence !== undefined) {
      where.push('sequence > ?');
      params.push(query.afterSequence);
    }
    const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY sequence ASC LIMIT ?`;
    params.push(query.limit ?? 1000);
    const rows = this.#db.prepare(sql).all(...params) as unknown as EventRow[];
    return rows.map(toEnvelope);
  }
}

function toEnvelope(row: EventRow): EventEnvelope {
  const envelope: EventEnvelope = {
    eventId: row.event_id,
    schemaVersion: row.schema_version,
    occurredAt: row.occurred_at,
    sequence: row.sequence,
    type: row.type as EventType,
    workspaceId: row.workspace_id,
    principalId: row.principal_id,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
  };
  if (row.task_id) envelope.taskId = row.task_id;
  if (row.run_id) envelope.runId = row.run_id;
  if (row.snapshot_id) envelope.snapshotId = row.snapshot_id;
  if (row.correlation_id) envelope.correlationId = row.correlation_id;
  if (row.causation_id) envelope.causationId = row.causation_id;
  return envelope;
}
