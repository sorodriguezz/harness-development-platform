// Snippet Registry (spec §10.7): a program that proved useful is kept, versioned, and reused
// instead of being generated again. It is reused only while the tools it depends on still
// have the schema it was evaluated against, and only after a user approved it.
import {
  type Clock,
  type Digest,
  digestOf,
  HdpError,
  type Id,
  type SideEffects,
} from '../../core/contracts/index.ts';
import { type Database, immediate } from '../../core/state/index.ts';

export interface SnippetFixture {
  input: unknown;
  /** The value the program must return for this input. */
  expect: unknown;
}

export interface SnippetEvaluation {
  passed: boolean;
  at: string;
  results: { fixture: number; passed: boolean; detail?: string }[];
}

export interface Snippet {
  id: Id;
  version: number;
  status: 'candidate' | 'active' | 'invalidated';
  description: string;
  program: string;
  programDigest: Digest;
  /** Schema version of every tool the program uses, as it was when proposed. */
  tools: Record<string, Digest>;
  /** The strongest effect among its tools. */
  sideEffects: SideEffects;
  fixtures: SnippetFixture[];
  evaluation?: SnippetEvaluation;
  proposedBy: Id;
  approvedBy?: Id;
  invalidatedBecause?: string;
  updatedAt: string;
}

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk|pk|rk)-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/,
];

/** Why a program must not be stored, if it carries something that looks like a credential. */
export function secretIn(program: string): string | undefined {
  return SECRET_PATTERNS.some((pattern) => pattern.test(program))
    ? 'the program contains what looks like a credential'
    : undefined;
}

export class SnippetRegistry {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #workspaceId: Id;

  constructor(deps: { db: Database; clock: Clock; workspaceId: Id }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#workspaceId = deps.workspaceId;
  }

  propose(input: {
    id: Id;
    description: string;
    program: string;
    tools: Record<string, Digest>;
    sideEffects: SideEffects;
    fixtures: SnippetFixture[];
    proposedBy: Id;
  }): Snippet {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(input.id))
      throw new HdpError('usage', `"${input.id}" is not a valid snippet id`);
    const secret = secretIn(input.program);
    if (secret)
      throw new HdpError('usage', `${secret}; a snippet is stored and reused, so it must not carry one`);
    if (input.fixtures.length === 0)
      throw new HdpError(
        'usage',
        'a snippet needs at least one fixture (input and expected result) to be evaluated',
      );
    return immediate(this.#db, () => {
      const latest = this.find(input.id);
      const snippet: Snippet = {
        ...input,
        version: (latest?.version ?? 0) + 1,
        status: 'candidate',
        programDigest: digestOf(input.program),
        updatedAt: this.#clock.now().toISOString(),
      };
      this.#write(snippet);
      return snippet;
    });
  }

  recordEvaluation(id: Id, evaluation: SnippetEvaluation): Snippet {
    const snippet = this.get(id);
    return this.#write({ ...snippet, evaluation });
  }

  approve(id: Id, approvedBy: Id): Snippet {
    const snippet = this.get(id);
    if (snippet.status === 'invalidated')
      throw new HdpError(
        'conflict',
        `snippet ${id} was invalidated (${snippet.invalidatedBecause}); propose it again`,
      );
    if (!snippet.evaluation?.passed)
      throw new HdpError('conflict', `snippet ${id} has not passed its fixtures; evaluate it first`);
    return this.#write({ ...snippet, status: 'active', approvedBy });
  }

  /** Latest version of a snippet. */
  find(id: Id): Snippet | undefined {
    const row = this.#db
      .prepare(
        'SELECT state_json FROM snippets WHERE workspace_id = ? AND id = ? ORDER BY version DESC LIMIT 1',
      )
      .get(this.#workspaceId, id) as { state_json: string } | undefined;
    return row ? (JSON.parse(row.state_json) as Snippet) : undefined;
  }

  get(id: Id): Snippet {
    const snippet = this.find(id);
    if (!snippet) throw new HdpError('not-found', `no snippet "${id}"`);
    return snippet;
  }

  list(): Snippet[] {
    const rows = this.#db
      .prepare(
        `SELECT state_json FROM snippets s WHERE workspace_id = ?
           AND version = (SELECT MAX(version) FROM snippets WHERE workspace_id = s.workspace_id AND id = s.id) ORDER BY id`,
      )
      .all(this.#workspaceId) as { state_json: string }[];
    return rows.map((row) => JSON.parse(row.state_json) as Snippet);
  }

  /**
   * Invalidates every snippet that depends on a tool whose schema is no longer the one it
   * was evaluated against. `current` gives the schema version of a tool now, if it exists.
   */
  invalidateStale(current: (toolId: string) => Digest | undefined): Snippet[] {
    const invalidated: Snippet[] = [];
    for (const snippet of this.list()) {
      if (snippet.status === 'invalidated') continue;
      const stale = Object.entries(snippet.tools).find(([toolId, digest]) => current(toolId) !== digest);
      if (!stale) continue;
      const reason =
        current(stale[0]) === undefined
          ? `tool ${stale[0]} no longer exists`
          : `the schema of ${stale[0]} changed`;
      invalidated.push(this.#write({ ...snippet, status: 'invalidated', invalidatedBecause: reason }));
    }
    return invalidated;
  }

  #write(snippet: Snippet): Snippet {
    const saved = { ...snippet, updatedAt: this.#clock.now().toISOString() };
    this.#db
      .prepare(
        `INSERT INTO snippets (workspace_id, id, version, status, state_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, id, version) DO UPDATE SET status = excluded.status, state_json = excluded.state_json, updated_at = excluded.updated_at`,
      )
      .run(this.#workspaceId, saved.id, saved.version, saved.status, JSON.stringify(saved), saved.updatedAt);
    return saved;
  }
}
