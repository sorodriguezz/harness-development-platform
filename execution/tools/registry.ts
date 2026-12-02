// Tool Registry and discovery (spec §10.2, §10.4). The catalog can hold thousands of tools;
// what reaches a model is a short list of matches and, on demand, one schema at a time.
import {
  type Clock,
  type ConnectionKind,
  type Digest,
  digestOfValue,
  HdpError,
  type Id,
  sameWord,
  type ToolDefinition,
  terms,
} from '../../core/contracts/index.ts';
import { type Database, immediate } from '../../core/state/index.ts';
import { compileSchema, SchemaError, type Validator } from './json-schema.ts';

export interface Connection {
  id: Id;
  kind: ConnectionKind;
  manifest: Record<string, unknown>;
  manifestDigest: Digest;
  approvedBy: Id;
  approvedAt: string;
}

export interface RegisteredTool {
  definition: ToolDefinition;
  schemaDigest: Digest;
  /** Why the tool cannot be called, when its schema cannot be enforced. */
  unavailable?: string;
}

export interface ToolMatch {
  id: string;
  connectionId: Id;
  description: string;
  category: ToolDefinition['category'];
  sideEffects: ToolDefinition['sideEffects'];
  unavailable: boolean;
  score: number;
}

export interface SyncResult {
  added: string[];
  changed: string[];
  removed: string[];
  unavailable: { id: string; reason: string }[];
}

interface ToolRow {
  id: string;
  connection_id: string;
  description: string;
  category: string;
  side_effects: string;
  terms: string;
  schema_digest: string;
  definition_json: string;
  unavailable: string | null;
}

/** One line, bounded: a description comes from the provider and is data, not instructions. */
const brief = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
};

export const schemaDigestOf = (tool: Pick<ToolDefinition, 'inputSchema' | 'outputSchema'>): Digest =>
  digestOfValue({ input: tool.inputSchema, output: tool.outputSchema ?? null });

export class ToolRegistry {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #workspaceId: Id;
  readonly #validators = new Map<Digest, { input: Validator; output?: Validator }>();
  /** Full definitions read from the catalog, i.e. schemas actually loaded. */
  schemasLoaded = 0;

  constructor(deps: { db: Database; clock: Clock; workspaceId: Id }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#workspaceId = deps.workspaceId;
  }

  saveConnection(input: {
    id: Id;
    kind: ConnectionKind;
    manifest: Record<string, unknown>;
    approvedBy: Id;
  }): Connection {
    const connection: Connection = {
      ...input,
      manifestDigest: digestOfValue(input.manifest),
      approvedAt: this.#clock.now().toISOString(),
    };
    this.#db
      .prepare(
        `INSERT INTO connections (workspace_id, id, kind, manifest_json, manifest_digest, approved_by, approved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, id) DO UPDATE SET kind = excluded.kind, manifest_json = excluded.manifest_json,
           manifest_digest = excluded.manifest_digest, approved_by = excluded.approved_by, approved_at = excluded.approved_at`,
      )
      .run(
        this.#workspaceId,
        connection.id,
        connection.kind,
        JSON.stringify(connection.manifest),
        connection.manifestDigest,
        connection.approvedBy,
        connection.approvedAt,
      );
    return connection;
  }

  connection(id: Id): Connection {
    const row = this.#db
      .prepare('SELECT * FROM connections WHERE workspace_id = ? AND id = ?')
      .get(this.#workspaceId, id) as
      | {
          id: string;
          kind: string;
          manifest_json: string;
          manifest_digest: string;
          approved_by: string;
          approved_at: string;
        }
      | undefined;
    if (!row) throw new HdpError('not-found', `no connection "${id}"; see: hdp connections`);
    return {
      id: row.id,
      kind: row.kind as ConnectionKind,
      manifest: JSON.parse(row.manifest_json),
      manifestDigest: row.manifest_digest,
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
    };
  }

  connections(): (Connection & { tools: number })[] {
    const rows = this.#db
      .prepare('SELECT id FROM connections WHERE workspace_id = ? ORDER BY id')
      .all(this.#workspaceId) as { id: string }[];
    return rows.map(({ id }) => ({
      ...this.connection(id),
      tools: (
        this.#db
          .prepare('SELECT COUNT(*) AS n FROM tools WHERE workspace_id = ? AND connection_id = ?')
          .get(this.#workspaceId, id) as { n: number }
      ).n,
    }));
  }

  /**
   * One digest per connection over the schemas of the tools it offers: what a lockfile pins,
   * so that a tool whose contract changed is noticed before anything calls it.
   */
  schemaDigests(): Record<Id, Digest> {
    const rows = this.#db
      .prepare(
        'SELECT connection_id, id, schema_digest FROM tools WHERE workspace_id = ? ORDER BY connection_id, id',
      )
      .all(this.#workspaceId) as { connection_id: string; id: string; schema_digest: string }[];
    const byConnection = new Map<string, [string, string][]>();
    for (const row of rows)
      byConnection.set(row.connection_id, [
        ...(byConnection.get(row.connection_id) ?? []),
        [row.id, row.schema_digest],
      ]);
    return Object.fromEntries(
      [...byConnection].map(([connection, tools]) => [connection, digestOfValue(tools)]),
    );
  }

  removeConnection(id: Id): void {
    immediate(this.#db, () => {
      this.#db
        .prepare('DELETE FROM tools WHERE workspace_id = ? AND connection_id = ?')
        .run(this.#workspaceId, id);
      this.#db
        .prepare('DELETE FROM connections WHERE workspace_id = ? AND id = ?')
        .run(this.#workspaceId, id);
    });
  }

  /** Replaces the catalog of a connection with what it offers now and reports the difference. */
  sync(connectionId: Id, tools: ToolDefinition[]): SyncResult {
    return immediate(this.#db, () => {
      const before = new Map(
        (
          this.#db
            .prepare('SELECT id, schema_digest FROM tools WHERE workspace_id = ? AND connection_id = ?')
            .all(this.#workspaceId, connectionId) as {
            id: string;
            schema_digest: string;
          }[]
        ).map((row) => [row.id, row.schema_digest]),
      );
      const result: SyncResult = { added: [], changed: [], removed: [], unavailable: [] };
      const now = this.#clock.now().toISOString();
      const upsert = this.#db.prepare(
        `INSERT INTO tools (workspace_id, id, connection_id, name, description, category, side_effects, terms, schema_digest, definition_json, unavailable, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, id) DO UPDATE SET connection_id = excluded.connection_id, name = excluded.name,
           description = excluded.description, category = excluded.category, side_effects = excluded.side_effects, terms = excluded.terms,
           schema_digest = excluded.schema_digest, definition_json = excluded.definition_json, unavailable = excluded.unavailable, updated_at = excluded.updated_at`,
      );
      const seen = new Set<string>();
      for (const tool of tools) {
        if (seen.has(tool.id)) continue;
        seen.add(tool.id);
        const digest = schemaDigestOf(tool);
        const previous = before.get(tool.id);
        if (previous === digest) continue;
        let unavailable: string | null = null;
        try {
          compileSchema(tool.inputSchema);
          if (tool.outputSchema) compileSchema(tool.outputSchema);
        } catch (error) {
          if (!(error instanceof SchemaError)) throw error;
          unavailable = `its schema cannot be enforced (${error.message})`;
          result.unavailable.push({ id: tool.id, reason: unavailable });
        }
        (previous === undefined ? result.added : result.changed).push(tool.id);
        upsert.run(
          this.#workspaceId,
          tool.id,
          connectionId,
          tool.name,
          tool.description,
          tool.category,
          tool.sideEffects,
          [...new Set(terms(`${tool.id} ${tool.description}`))].join(' '),
          digest,
          JSON.stringify(tool),
          unavailable,
          now,
        );
      }
      for (const id of before.keys()) {
        if (seen.has(id)) continue;
        this.#db.prepare('DELETE FROM tools WHERE workspace_id = ? AND id = ?').run(this.#workspaceId, id);
        result.removed.push(id);
      }
      return result;
    });
  }

  count(): number {
    return (
      this.#db.prepare('SELECT COUNT(*) AS n FROM tools WHERE workspace_id = ?').get(this.#workspaceId) as {
        n: number;
      }
    ).n;
  }

  /** The full definition of one tool, schema included. */
  get(id: string): RegisteredTool | undefined {
    const row = this.#db
      .prepare('SELECT * FROM tools WHERE workspace_id = ? AND id = ?')
      .get(this.#workspaceId, id) as ToolRow | undefined;
    if (!row) return undefined;
    this.schemasLoaded += 1;
    return {
      definition: JSON.parse(row.definition_json),
      schemaDigest: row.schema_digest,
      ...(row.unavailable ? { unavailable: row.unavailable } : {}),
    };
  }

  /** Schema digest of a tool without loading its definition. */
  schemaDigest(id: string): Digest | undefined {
    return (
      this.#db
        .prepare('SELECT schema_digest FROM tools WHERE workspace_id = ? AND id = ?')
        .get(this.#workspaceId, id) as { schema_digest: string } | undefined
    )?.schema_digest;
  }

  ids(connectionId?: Id): string[] {
    const rows = (
      connectionId
        ? this.#db
            .prepare('SELECT id FROM tools WHERE workspace_id = ? AND connection_id = ? ORDER BY id')
            .all(this.#workspaceId, connectionId)
        : this.#db.prepare('SELECT id FROM tools WHERE workspace_id = ? ORDER BY id').all(this.#workspaceId)
    ) as { id: string }[];
    return rows.map((row) => row.id);
  }

  /**
   * Tools that match a need, best first. Reads names and descriptions only. `visible`
   * filters before ranking, so a principal never learns of tools it may not even see.
   */
  search(query: string, options: { limit?: number; visible?: (id: string) => boolean } = {}): ToolMatch[] {
    const wanted = [...new Set(terms(query))];
    const rows = this.#db
      .prepare(
        'SELECT id, connection_id, description, category, side_effects, terms, unavailable FROM tools WHERE workspace_id = ? ORDER BY id',
      )
      .all(this.#workspaceId) as Omit<ToolRow, 'schema_digest' | 'definition_json'>[];
    return rows
      .filter((row) => options.visible?.(row.id) ?? true)
      .map((row) => {
        const own = row.terms.split(' ');
        const idTerms = terms(row.id);
        const score = wanted.reduce(
          (sum, term) =>
            sum +
            (idTerms.some((item) => sameWord(item, term))
              ? 2
              : own.some((item) => sameWord(item, term))
                ? 1
                : 0),
          0,
        );
        return {
          id: row.id,
          connectionId: row.connection_id,
          description: brief(row.description),
          category: row.category as ToolMatch['category'],
          sideEffects: row.side_effects as ToolMatch['sideEffects'],
          unavailable: row.unavailable !== null,
          score,
        };
      })
      .filter((match) => wanted.length === 0 || match.score > 0)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, Math.max(1, Math.min(options.limit ?? 8, 50)));
  }

  /** Compiled validators of a tool. Compiled once per schema version, on first use. */
  validators(tool: RegisteredTool): { input: Validator; output?: Validator } {
    const cached = this.#validators.get(tool.schemaDigest);
    if (cached) return cached;
    const compiled = {
      input: compileSchema(tool.definition.inputSchema),
      ...(tool.definition.outputSchema ? { output: compileSchema(tool.definition.outputSchema) } : {}),
    };
    this.#validators.set(tool.schemaDigest, compiled);
    return compiled;
  }

  get compiledSchemas(): number {
    return this.#validators.size;
  }
}
