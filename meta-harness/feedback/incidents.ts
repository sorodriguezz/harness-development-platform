// Production feedback (spec §18.4). An incident reaches HDP as a report a person or an
// authorized system wrote: what was observed, what is supposed, and optionally a check that
// shows the defect. HDP never reads production itself. What looks like a credential is
// removed on the way in, and what was seen is kept apart from what someone thinks caused it.
import { z } from 'zod';
import {
  type Clock,
  HdpError,
  type Id,
  type Incident,
  type IncidentStatus,
  redactSecrets,
} from '../../core/contracts/index.ts';
import { type Database, immediate, nextSequenceId } from '../../core/state/index.ts';

const text = z.string().min(1);

const reportSchema = z
  .object({
    apiVersion: z.literal('hdp.io/v1').optional(),
    kind: z.literal('IncidentReport'),
    /** Identifier in the system the incident comes from. */
    id: text,
    source: text.default('manual'),
    title: text,
    severity: z.enum(['low', 'medium', 'high', 'critical']).default('medium'),
    /** Component of workspace.yaml it happened in, or the repository directly. */
    component: text.optional(),
    repository: text.optional(),
    observed: z.array(text).min(1, 'an incident needs something that was observed'),
    hypotheses: z.array(text).default([]),
    /** A check that fails while the defect is there. Written by a person, run in a copy. */
    reproduction: z
      .object({
        /** Where the check goes in the repository. */
        path: z
          .string()
          .min(1)
          .refine(
            (path) => !path.startsWith('/') && !path.split('/').includes('..'),
            'a path inside the repository',
          ),
        /** Its content, or `file`: a file next to the report that holds it. */
        content: z.string().min(1).optional(),
        file: z.string().min(1).optional(),
        /** Command that runs it. It ends with a non-zero exit code while the defect is there. */
        command: text,
        /** Verification capability of the quality profile that will cover it once it is added. */
        provides: text.default('unit'),
      })
      .strict()
      .refine((reproduction) => (reproduction.content === undefined) !== (reproduction.file === undefined), {
        message: 'give either `content` or `file`',
      })
      .optional(),
  })
  .strict();

export type IncidentReport = z.infer<typeof reportSchema>;

export function parseIncidentReport(raw: unknown, source: string): IncidentReport {
  const result = reportSchema.safeParse(raw);
  if (!result.success)
    throw new HdpError('invalid-config', `${source} is not a valid incident report`, {
      issues: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    });
  return result.data;
}

/** The parts of a report that are kept, without anything that looks like a credential. */
export function redactReport(report: IncidentReport): {
  title: string;
  observed: string[];
  hypotheses: string[];
  redactions: number;
} {
  let redactions = 0;
  const clean = (value: string) => {
    const result = redactSecrets(value);
    redactions += result.found;
    return result.text;
  };
  return {
    title: clean(report.title),
    observed: report.observed.map(clean),
    hypotheses: report.hypotheses.map(clean),
    redactions,
  };
}

interface Row {
  state_json: string;
}

export class IncidentStore {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(deps: { db: Database; clock: Clock }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
  }

  /** Keeps an incident. The same external id is kept once: importing again returns it. */
  create(input: Omit<Incident, 'id' | 'status' | 'createdAt' | 'updatedAt'>): {
    incident: Incident;
    created: boolean;
  } {
    return immediate(this.#db, () => {
      const existing = this.findByExternalId(input.workspaceId, input.externalId);
      if (existing) return { incident: existing, created: false };
      const now = this.#clock.now().toISOString();
      const incident: Incident = {
        ...input,
        id: nextSequenceId(this.#db, 'incident', 'INC'),
        status: 'imported',
        createdAt: now,
        updatedAt: now,
      };
      this.#db
        .prepare(
          `INSERT INTO incidents (id, workspace_id, external_id, status, state_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          incident.id,
          incident.workspaceId,
          incident.externalId,
          incident.status,
          JSON.stringify(incident),
          now,
          now,
        );
      return { incident, created: true };
    });
  }

  get(workspaceId: Id, id: Id): Incident {
    const row = this.#db
      .prepare('SELECT state_json FROM incidents WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, id) as Row | undefined;
    if (!row) throw new HdpError('not-found', `incident ${id} does not exist`);
    return JSON.parse(row.state_json) as Incident;
  }

  findByExternalId(workspaceId: Id, externalId: string): Incident | undefined {
    const row = this.#db
      .prepare('SELECT state_json FROM incidents WHERE workspace_id = ? AND external_id = ?')
      .get(workspaceId, externalId) as Row | undefined;
    return row ? (JSON.parse(row.state_json) as Incident) : undefined;
  }

  list(workspaceId: Id): Incident[] {
    const rows = this.#db
      .prepare('SELECT state_json FROM incidents WHERE workspace_id = ? ORDER BY created_at, id')
      .all(workspaceId) as unknown as Row[];
    return rows.map((row) => JSON.parse(row.state_json) as Incident);
  }

  update(
    workspaceId: Id,
    id: Id,
    change: Partial<Pick<Incident, 'status' | 'statusReason' | 'reproduction' | 'fix' | 'taskId'>> & {
      status?: IncidentStatus;
    },
  ): Incident {
    const next = { ...this.get(workspaceId, id), ...change, updatedAt: this.#clock.now().toISOString() };
    if (!next.statusReason) delete next.statusReason;
    this.#db
      .prepare(
        'UPDATE incidents SET status = ?, state_json = ?, updated_at = ? WHERE workspace_id = ? AND id = ?',
      )
      .run(next.status, JSON.stringify(next), next.updatedAt, workspaceId, id);
    return next;
  }
}
