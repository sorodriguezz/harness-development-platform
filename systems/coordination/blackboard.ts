// Blackboard (spec §17.3): the structured state several steps and people coordinate
// through. It is not a conversation: every key has a schema, an owner, a version and a size
// limit, and a write is a compare-and-set. Larger content is referenced as an artifact.
import { z } from 'zod';
import {
  type BlackboardEntry,
  type BlackboardOwner,
  type Clock,
  HdpError,
  type Id,
} from '../../core/contracts/index.ts';
import { type Database, immediate } from '../../core/state/index.ts';

const MAX_VALUE_BYTES = 8 * 1024;
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const status = z.enum(['passed', 'failed', 'error', 'blocked', 'not-run']);

interface KeyRule {
  /** Exact key, or a prefix when it ends in `/`. */
  key: string;
  owner: BlackboardOwner;
  schema: z.ZodType;
  description: string;
}

/** The keys that exist. A key that matches no rule cannot be written. */
export const BLACKBOARD_KEYS: KeyRule[] = [
  {
    key: 'plan',
    owner: 'coordinator',
    description: 'nodes of the dependency DAG and their state',
    schema: z.strictObject({
      nodes: z
        .array(
          z.strictObject({
            id: z.string(),
            kind: z.string(),
            dependencies: z.array(z.string()),
            repositories: z.array(z.string()),
          }),
        )
        .max(64),
      unknowns: z.array(z.string()).max(64),
    }),
  },
  {
    key: 'contract/',
    owner: 'coordinator',
    description: 'version, digest and compatibility of a contract',
    schema: z.strictObject({
      baselineDigest: digest,
      candidateDigest: digest,
      breaking: z.number().int().min(0),
      unknown: z.number().int().min(0),
      status,
    }),
  },
  {
    key: 'verification/',
    owner: 'coordinator',
    description: 'result of verifying one repository at an exact content',
    schema: z.strictObject({ status, treeDigest: digest, verificationId: z.string().optional() }),
  },
  {
    key: 'integration/',
    owner: 'coordinator',
    description: 'result of one integration check',
    schema: z.strictObject({ status, evidenceRefs: z.array(digest).max(20) }),
  },
  {
    key: 'evidence',
    owner: 'coordinator',
    description: 'system evidence the change set currently stands on',
    schema: z.strictObject({
      evidenceId: z.string(),
      status: z.enum(['passed', 'failed', 'error']),
      compositionDigest: digest,
    }),
  },
  {
    key: 'approval',
    owner: 'user',
    description: 'decision of a person, bound to the composition it was taken on',
    schema: z.strictObject({ decidedBy: z.string(), evidenceId: z.string(), compositionDigest: digest }),
  },
  {
    key: 'publication/',
    owner: 'coordinator',
    description: 'state of the publication of one repository',
    schema: z.strictObject({
      branch: z.string(),
      headOid: z.string(),
      push: z.string(),
      change: z.string(),
      changeRef: z.string().optional(),
    }),
  },
  {
    key: 'notes/',
    owner: 'agent',
    description: 'short note of a step for the steps that follow, with artifact references',
    schema: z.strictObject({ text: z.string().max(2000), artifactRefs: z.array(digest).max(20).default([]) }),
  },
];

export function ruleFor(key: string): KeyRule | undefined {
  return BLACKBOARD_KEYS.find((rule) =>
    rule.key.endsWith('/') ? key.startsWith(rule.key) && key.length > rule.key.length : key === rule.key,
  );
}

interface Row {
  scope: string;
  key: string;
  value_json: string;
  version: number;
  owner: BlackboardOwner;
  written_by: string;
  updated_at: string;
}

export interface BlackboardWrite {
  workspaceId: Id;
  scope: Id;
  key: string;
  value: unknown;
  /** Version the writer read. 0 means the key must not exist yet. */
  expectedVersion: number;
  /** Role the writer acts in. Only the owner of a key may write it. */
  as: BlackboardOwner;
  writtenBy: Id;
}

export class Blackboard {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(db: Database, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  put(write: BlackboardWrite): BlackboardEntry {
    const rule = ruleFor(write.key);
    if (!rule) throw new HdpError('usage', `"${write.key}" is not a key of the blackboard`);
    if (rule.owner !== write.as) {
      throw new HdpError(
        'authorization-denied',
        `"${write.key}" is owned by the ${rule.owner}; a writer acting as ${write.as} cannot change it`,
      );
    }
    const parsed = rule.schema.safeParse(write.value);
    if (!parsed.success) {
      throw new HdpError(
        'usage',
        `invalid value for "${write.key}": ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
      );
    }
    const json = JSON.stringify(parsed.data);
    if (Buffer.byteLength(json) > MAX_VALUE_BYTES) {
      throw new HdpError(
        'usage',
        `the value of "${write.key}" is larger than ${MAX_VALUE_BYTES} bytes; store it as an artifact and reference it`,
      );
    }
    return immediate(this.#db, () => {
      const current = this.#row(write.workspaceId, write.scope, write.key);
      const version = current?.version ?? 0;
      if (version !== write.expectedVersion) {
        throw new HdpError(
          'conflict',
          `"${write.key}" is at version ${version}, not ${write.expectedVersion}: read it again before writing`,
        );
      }
      const now = this.#clock.now().toISOString();
      this.#db
        .prepare(
          `INSERT INTO blackboard (workspace_id, scope, key, value_json, version, owner, written_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(workspace_id, scope, key) DO UPDATE SET value_json = excluded.value_json,
             version = excluded.version, written_by = excluded.written_by, updated_at = excluded.updated_at`,
        )
        .run(write.workspaceId, write.scope, write.key, json, version + 1, rule.owner, write.writtenBy, now);
      return {
        scope: write.scope,
        key: write.key,
        value: parsed.data,
        version: version + 1,
        owner: rule.owner,
        writtenBy: write.writtenBy,
        updatedAt: now,
      };
    });
  }

  get(workspaceId: Id, scope: Id, key: string): BlackboardEntry | undefined {
    const row = this.#row(workspaceId, scope, key);
    return row ? toEntry(row) : undefined;
  }

  list(workspaceId: Id, scope: Id, prefix = ''): BlackboardEntry[] {
    const rows = this.#db
      .prepare('SELECT * FROM blackboard WHERE workspace_id = ? AND scope = ? ORDER BY key')
      .all(workspaceId, scope) as unknown as Row[];
    return rows.filter((row) => row.key.startsWith(prefix)).map(toEntry);
  }

  #row(workspaceId: Id, scope: Id, key: string): Row | undefined {
    return this.#db
      .prepare('SELECT * FROM blackboard WHERE workspace_id = ? AND scope = ? AND key = ?')
      .get(workspaceId, scope, key) as Row | undefined;
  }
}

function toEntry(row: Row): BlackboardEntry {
  return {
    scope: row.scope,
    key: row.key,
    value: JSON.parse(row.value_json),
    version: row.version,
    owner: row.owner,
    writtenBy: row.written_by,
    updatedAt: row.updated_at,
  };
}
