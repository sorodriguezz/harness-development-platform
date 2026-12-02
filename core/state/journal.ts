import { randomUUID } from 'node:crypto';
import {
  type Clock,
  EVENT_SCHEMA_VERSION,
  type EventEnvelope,
  type EventInput,
  type EventType,
} from '../contracts/index.ts';
import { type Database, immediate } from './database.ts';
import { type ChainedEventRow, eventHash, GENESIS_HASH } from './migrations.ts';

interface EventRow extends ChainedEventRow {
  sequence: number;
  prev_hash: string | null;
  hash: string | null;
}

/** A point of the journal: what an event was, and with it everything before it. */
export interface JournalAnchor {
  sequence: number;
  hash: string;
}

export interface JournalChainStatus {
  events: number;
  /** Every event carries the hash of the one before it and its own, and both are right. */
  intact: boolean;
  /** The first event where the chain does not hold. */
  brokenAt?: number;
  reason?: string;
  /** The last event: keeping it somewhere else is what makes a rewrite of the whole journal visible. */
  head?: JournalAnchor;
}

/** Reads `sequence:sha256:…`, the form in which an anchor is printed and kept. */
export function parseAnchor(text: string): JournalAnchor | undefined {
  const match = /^(\d+):(sha256:[0-9a-f]{64})$/.exec(text.trim());
  return match ? { sequence: Number(match[1]), hash: match[2] as string } : undefined;
}

/**
 * Walks a journal from its first event recomputing every hash. Works on any database that
 * has the table, so a copy of the state can be checked without opening it as a harness.
 */
export function verifyJournalChain(db: Database): JournalChainStatus {
  let previous = GENESIS_HASH;
  let events = 0;
  let last: EventRow | undefined;
  const rows = db.prepare('SELECT * FROM events ORDER BY sequence ASC').iterate() as Iterable<unknown>;
  for (const item of rows) {
    const row = item as EventRow;
    events += 1;
    const broken = (reason: string): JournalChainStatus => ({
      events,
      intact: false,
      brokenAt: row.sequence,
      reason,
    });
    if (last && row.sequence !== last.sequence + 1)
      return broken(`${row.sequence - last.sequence - 1} event(s) missing before it`);
    if (!row.hash || !row.prev_hash) return broken('it was not written by the journal: it is not chained');
    if (row.prev_hash !== previous) return broken('it does not follow the event before it');
    if (row.hash !== eventHash(previous, row)) return broken('its content is not what was recorded');
    previous = row.hash;
    last = row;
  }
  return {
    events,
    intact: true,
    ...(last?.hash ? { head: { sequence: last.sequence, hash: last.hash } } : {}),
  };
}

export interface EventQuery {
  taskId?: string;
  types?: EventType[];
  afterSequence?: number;
  limit?: number;
}

/**
 * Durable, append-only journal of domain events, chained by hash. `append` joins whatever
 * transaction the caller holds: a state change and its event commit together. Reading the
 * last hash and writing the next one happen under the write lock, so two processes cannot
 * chain to the same event.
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
    const row: ChainedEventRow = {
      event_id: eventId,
      schema_version: EVENT_SCHEMA_VERSION,
      occurred_at: occurredAt,
      type: input.type,
      workspace_id: input.workspaceId,
      principal_id: input.principalId,
      task_id: input.taskId ?? null,
      run_id: input.runId ?? null,
      snapshot_id: input.snapshotId ?? null,
      correlation_id: input.correlationId ?? null,
      causation_id: input.causationId ?? null,
      payload_json: JSON.stringify(input.payload),
    };
    const sequence = immediate(this.#db, () => {
      const previous = this.head()?.hash ?? GENESIS_HASH;
      const result = this.#db
        .prepare(
          `INSERT INTO events (event_id, schema_version, occurred_at, type, workspace_id, principal_id,
             task_id, run_id, snapshot_id, correlation_id, causation_id, payload_json, prev_hash, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.event_id,
          row.schema_version,
          row.occurred_at,
          row.type,
          row.workspace_id,
          row.principal_id,
          row.task_id,
          row.run_id,
          row.snapshot_id,
          row.correlation_id,
          row.causation_id,
          row.payload_json,
          previous,
          eventHash(previous, row),
        );
      return Number(result.lastInsertRowid);
    });
    return { ...input, eventId, schemaVersion: EVENT_SCHEMA_VERSION, occurredAt, sequence };
  }

  /** The last event of the journal, as an anchor. */
  head(): JournalAnchor | undefined {
    const row = this.#db.prepare('SELECT sequence, hash FROM events ORDER BY sequence DESC LIMIT 1').get() as
      | { sequence: number; hash: string | null }
      | undefined;
    return row?.hash ? { sequence: row.sequence, hash: row.hash } : undefined;
  }

  /** The hash recorded for an event, if the journal has it. */
  hashAt(sequence: number): string | undefined {
    const row = this.#db.prepare('SELECT hash FROM events WHERE sequence = ?').get(sequence) as
      | { hash: string | null }
      | undefined;
    return row?.hash ?? undefined;
  }

  /** Recomputes the chain from the first event. */
  verify(): JournalChainStatus {
    return verifyJournalChain(this.#db);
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
