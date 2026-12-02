// System Memory (spec §11.4). A record has a category, a namespace, where it comes from and
// a status; memory is not authority, and a record is not shared outside its namespace by
// being similar to something elsewhere. Promotion to a broader scope is a decision of a
// person about a verified record whose classification allows it.
import {
  type ArtifactStore,
  type Clock,
  HdpError,
  type Id,
  MEMORY_SCOPES,
  type MemoryCategory,
  type MemoryRecord,
  type MemoryScope,
  type MemoryStatus,
  type Namespace,
  sameWord,
  terms,
} from '../../core/contracts/index.ts';
import { type Database, immediate, nextSequenceId } from '../../core/state/index.ts';
import { redactSecrets } from '../experience/index.ts';

export const namespaceKey = (namespace: Namespace) => `${namespace.scope}:${namespace.id}`;

export function parseNamespace(text: string): Namespace {
  const [scope, ...rest] = text.split(':');
  const id = rest.join(':');
  if (!MEMORY_SCOPES.includes(scope as MemoryScope) || !id)
    throw new HdpError('usage', `"${text}" is not a namespace (scope:id, e.g. repository:orders)`);
  return { scope: scope as MemoryScope, id };
}

export const GLOBAL_NAMESPACE: Namespace = { scope: 'global', id: 'global' };

/**
 * Namespaces a task may read memory from: its own, those of its repositories and systems,
 * the user's, and what is kept for everyone. Whether each may be read is the caller's to ask.
 */
export function taskNamespaces(task: {
  taskId: Id;
  repositories: Id[];
  systemIds: Id[];
  userId: Id;
}): Namespace[] {
  return [
    { scope: 'task', id: task.taskId },
    ...[...new Set(task.repositories)].sort().map((id): Namespace => ({ scope: 'repository', id })),
    ...task.systemIds.map((id): Namespace => ({ scope: 'system', id })),
    { scope: 'user', id: task.userId },
    GLOBAL_NAMESPACE,
  ];
}

/** How far a scope reaches. A record only moves to a scope that reaches further. */
const BREADTH: Record<MemoryScope, number> = {
  task: 0,
  module: 1,
  repository: 2,
  user: 2,
  system: 3,
  organization: 4,
  framework: 5,
  language: 5,
  global: 6,
};
export const CLASSIFICATIONS = ['public', 'internal', 'confidential', 'restricted'] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];
const sensitivity = (classification: string) => CLASSIFICATIONS.indexOf(classification as Classification);
/** The most sensitive classification a scope may hold. */
const CEILING: Record<MemoryScope, Classification> = {
  task: 'restricted',
  module: 'restricted',
  repository: 'restricted',
  user: 'restricted',
  system: 'confidential',
  organization: 'confidential',
  framework: 'public',
  language: 'public',
  global: 'public',
};

export interface RecordInput {
  workspaceId: Id;
  category: MemoryCategory;
  namespace: Namespace;
  summary: string;
  content: string;
  sourceRefs?: string[];
  classification?: string;
  learningAllowed?: boolean;
  confidence?: number;
  expiresAt?: string;
  supersedes?: Id;
  dependsOn?: string[];
  createdBy: Id;
  /** Identifies what the record describes, so that the same thing is recorded once. */
  sourceKey?: string;
}

interface Row {
  state_json: string;
}

export class MemoryStore {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #artifacts: ArtifactStore;

  constructor(deps: { db: Database; clock: Clock; artifacts: ArtifactStore }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#artifacts = deps.artifacts;
  }

  /**
   * Keeps a record as a candidate. What looks like a credential is removed from it and the
   * record is quarantined: it is never listed for a task nor used to learn from.
   */
  record(input: RecordInput): MemoryRecord {
    const classification = input.classification ?? 'internal';
    if (sensitivity(classification) < 0)
      throw new HdpError('usage', `unknown classification "${classification}"`, {
        issues: [`one of: ${CLASSIFICATIONS.join(', ')}`],
      });
    if (sensitivity(classification) > sensitivity(CEILING[input.namespace.scope]))
      throw new HdpError(
        'governance-rejected',
        `a ${classification} record cannot be kept in the ${input.namespace.scope} scope`,
      );
    if (!input.summary.trim()) throw new HdpError('usage', 'a memory record needs a summary');
    if (input.expiresAt && Number.isNaN(Date.parse(input.expiresAt)))
      throw new HdpError('usage', `"${input.expiresAt}" is not a date`);
    const content = redactSecrets(input.content);
    const summary = redactSecrets(input.summary.trim());
    const secrets = content.found + summary.found;
    const now = this.#clock.now().toISOString();
    return immediate(this.#db, () => {
      if (input.sourceKey) {
        const existing = this.bySourceKey(input.workspaceId, input.sourceKey);
        if (existing) return existing;
      }
      if (input.supersedes) this.get(input.workspaceId, input.supersedes);
      const record: MemoryRecord = {
        id: nextSequenceId(this.#db, 'memory', 'MEM'),
        workspaceId: input.workspaceId,
        category: input.category,
        scope: input.namespace.scope,
        namespaceId: input.namespace.id,
        sourceRefs: [...new Set(input.sourceRefs ?? [])],
        contentRef: this.#artifacts.put(content.text, 'text/plain'),
        summary: summary.text,
        ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
        status: secrets > 0 ? 'quarantined' : 'candidate',
        ...(secrets > 0
          ? { statusReason: `it carried ${secrets} value(s) that look like credentials; they were removed` }
          : {}),
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
        ...(input.expiresAt ? { expiresAt: new Date(input.expiresAt).toISOString() } : {}),
        ...(input.supersedes ? { supersedes: input.supersedes } : {}),
        classification,
        // What was quarantined is never learned from, whatever was asked.
        learningAllowed: secrets === 0 && (input.learningAllowed ?? false),
        dependsOn: [...new Set(input.dependsOn ?? [])],
      };
      this.#db
        .prepare(
          `INSERT INTO memory_records (id, workspace_id, category, scope, namespace_id, status, state_json,
             source_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.workspaceId,
          record.category,
          record.scope,
          record.namespaceId,
          record.status,
          JSON.stringify(record),
          input.sourceKey ?? null,
          now,
          now,
        );
      // The record it replaces stays, marked: history is kept.
      if (input.supersedes)
        this.#save({
          ...this.get(input.workspaceId, input.supersedes),
          status: 'deprecated',
          statusReason: `superseded by ${record.id}`,
        });
      return record;
    });
  }

  get(workspaceId: Id, id: Id): MemoryRecord {
    const row = this.#db
      .prepare('SELECT state_json FROM memory_records WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, id) as Row | undefined;
    if (!row) throw new HdpError('not-found', `memory record ${id} does not exist`);
    return JSON.parse(row.state_json) as MemoryRecord;
  }

  bySourceKey(workspaceId: Id, sourceKey: string): MemoryRecord | undefined {
    const row = this.#db
      .prepare('SELECT state_json FROM memory_records WHERE workspace_id = ? AND source_key = ?')
      .get(workspaceId, sourceKey) as Row | undefined;
    return row ? (JSON.parse(row.state_json) as MemoryRecord) : undefined;
  }

  content(record: MemoryRecord): string {
    const content = this.#artifacts.get(record.contentRef);
    if (!content) throw new HdpError('internal', `the content of ${record.id} is missing`);
    return Buffer.from(content).toString('utf8');
  }

  /** Every record of the workspace that matches. For a person who administers memory. */
  list(
    workspaceId: Id,
    filter: { namespace?: Namespace; category?: MemoryCategory; status?: MemoryStatus } = {},
  ): MemoryRecord[] {
    const rows = this.#db
      .prepare('SELECT state_json FROM memory_records WHERE workspace_id = ? ORDER BY created_at, id')
      .all(workspaceId) as unknown as Row[];
    return rows
      .map((row) => JSON.parse(row.state_json) as MemoryRecord)
      .filter(
        (record) =>
          (!filter.namespace ||
            (record.scope === filter.namespace.scope && record.namespaceId === filter.namespace.id)) &&
          (!filter.category || record.category === filter.category) &&
          (!filter.status || record.status === filter.status),
      );
  }

  expired(record: MemoryRecord): boolean {
    return record.expiresAt !== undefined && record.expiresAt <= this.#clock.now().toISOString();
  }

  /**
   * What may be used from the given namespaces: verified, not expired, and of those
   * namespaces only. A record of another namespace is not returned however relevant.
   */
  visible(
    workspaceId: Id,
    namespaces: Namespace[],
    filter: { category?: MemoryCategory; includeCandidates?: boolean } = {},
  ): MemoryRecord[] {
    const allowed = new Set(namespaces.map(namespaceKey));
    return this.list(workspaceId, filter.category ? { category: filter.category } : {}).filter(
      (record) =>
        allowed.has(`${record.scope}:${record.namespaceId}`) &&
        !this.expired(record) &&
        (record.status === 'verified' ||
          (filter.includeCandidates === true && record.status === 'candidate')),
    );
  }

  /**
   * Verified records of the namespaces that mention the terms of the query, best first, with
   * how many of the terms each one mentions.
   */
  rank(
    workspaceId: Id,
    namespaces: Namespace[],
    query: string,
    options: { limit?: number; categories?: readonly MemoryCategory[] } = {},
  ): { record: MemoryRecord; hits: number; of: number }[] {
    const wanted = terms(query);
    if (wanted.length === 0) return [];
    return this.visible(workspaceId, namespaces)
      .filter((record) => !options.categories || options.categories.includes(record.category))
      .map((record) => {
        const have = terms(`${record.summary}\n${this.content(record)}`);
        const hits = wanted.filter((term) => have.some((candidate) => sameWord(candidate, term))).length;
        return { record, hits, of: wanted.length };
      })
      .filter((entry) => entry.hits > 0)
      .sort((a, b) => b.hits - a.hits || a.record.id.localeCompare(b.record.id))
      .slice(0, options.limit ?? 5);
  }

  search(workspaceId: Id, namespaces: Namespace[], query: string, limit = 5): MemoryRecord[] {
    return this.rank(workspaceId, namespaces, query, { limit }).map((entry) => entry.record);
  }

  /** Whether a record is no more sensitive than the classification given. */
  static within(record: MemoryRecord, ceiling: Classification): boolean {
    const level = sensitivity(record.classification);
    return level >= 0 && level <= sensitivity(ceiling);
  }

  /** A candidate becomes verified when something outside it supports it. */
  verify(workspaceId: Id, id: Id, evidenceRefs: string[]): MemoryRecord {
    const record = this.get(workspaceId, id);
    if (record.status !== 'candidate')
      throw new HdpError('conflict', `${id} is ${record.status}; only a candidate is verified`);
    const sourceRefs = [...new Set([...record.sourceRefs, ...evidenceRefs])];
    if (sourceRefs.length === 0)
      throw new HdpError('governance-rejected', `${id} has no source: a record is not verified by itself`);
    if (record.category === 'hypothesis' && evidenceRefs.length === 0)
      throw new HdpError('governance-rejected', `${id} is a hypothesis: verifying it needs new evidence`);
    return this.#save({ ...record, sourceRefs, status: 'verified' });
  }

  setStatus(
    workspaceId: Id,
    id: Id,
    status: Extract<MemoryStatus, 'deprecated' | 'invalidated' | 'quarantined'>,
    reason: string,
  ): MemoryRecord {
    const record = this.get(workspaceId, id);
    return this.#save({ ...record, status, statusReason: reason });
  }

  /**
   * Copies a verified record to a scope that reaches further. The original stays where it
   * was; the copy says where it came from. Authorization is the caller's to ask for.
   */
  promote(workspaceId: Id, id: Id, target: Namespace, promotedBy: Id): MemoryRecord {
    const record = this.get(workspaceId, id);
    if (record.status !== 'verified' || this.expired(record))
      throw new HdpError(
        'governance-rejected',
        `${id} is ${this.expired(record) ? 'expired' : record.status}; only verified memory is promoted`,
      );
    if (BREADTH[target.scope] <= BREADTH[record.scope])
      throw new HdpError(
        'usage',
        `${target.scope} does not reach further than ${record.scope}; that is not a promotion`,
      );
    if (sensitivity(record.classification) > sensitivity(CEILING[target.scope]))
      throw new HdpError(
        'governance-rejected',
        `${id} is ${record.classification}: the ${target.scope} scope holds at most ${CEILING[target.scope]} records`,
      );
    const copy = this.record({
      workspaceId,
      category: record.category,
      namespace: target,
      summary: record.summary,
      content: this.content(record),
      sourceRefs: [...record.sourceRefs, `memory:${record.id}`],
      classification: record.classification,
      learningAllowed: record.learningAllowed,
      ...(record.confidence !== undefined ? { confidence: record.confidence } : {}),
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
      dependsOn: record.dependsOn,
      createdBy: promotedBy,
    });
    return copy.status === 'candidate' ? this.#save({ ...copy, status: 'verified' }) : copy;
  }

  #save(record: MemoryRecord): MemoryRecord {
    const next = { ...record, updatedAt: this.#clock.now().toISOString() };
    if (!next.statusReason) delete next.statusReason;
    this.#db
      .prepare(
        'UPDATE memory_records SET status = ?, state_json = ?, updated_at = ? WHERE workspace_id = ? AND id = ?',
      )
      .run(next.status, JSON.stringify(next), next.updatedAt, next.workspaceId, next.id);
    return next;
  }
}
