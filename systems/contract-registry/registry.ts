// Contract Registry (spec §16.5): contracts are entities of their own, independent from the
// code that implements them. Each has a provider, a content hash and a version history.
import { parse } from 'yaml';
import {
  type Clock,
  type ContractManifest,
  type ContractType,
  type Digest,
  digestOf,
  HdpError,
  type Id,
  type SystemContract,
} from '../../core/contracts/index.ts';
import type { Database } from '../../core/state/index.ts';

export interface ContractSource {
  version: string;
  contentHash: Digest;
  /** What the contract exposes: for OpenAPI, the static prefixes of its paths. */
  surface: string[];
}

interface ContractRow {
  id: string;
  type: ContractType;
  version: string;
  content_hash: string;
  provider_component: string;
  provider_repository: string;
  source_ref: string;
  compatibility_policy: SystemContract['compatibilityPolicy'];
  surface_json: string;
}

export interface RegisteredContract extends SystemContract {
  surface: string[];
}

/** Reads what can be known deterministically from a contract file. */
export function readContractSource(
  type: ContractType,
  text: string,
  declaredVersion?: string,
): ContractSource {
  const contentHash = digestOf(text);
  if (type !== 'openapi') return { version: declaredVersion ?? 'unversioned', contentHash, surface: [] };
  let document: { info?: { version?: unknown }; paths?: Record<string, unknown> };
  try {
    document = parse(text) ?? {};
  } catch (error) {
    throw new HdpError(
      'invalid-config',
      `OpenAPI document is not valid YAML or JSON: ${(error as Error).message}`,
    );
  }
  const prefixes = new Set<string>();
  for (const path of Object.keys(document.paths ?? {})) {
    const literal = path.split('{')[0]?.replace(/\/+$/, '') ?? '';
    if (literal.length > 1) prefixes.add(literal);
  }
  const version =
    declaredVersion ?? (document.info?.version === undefined ? 'unversioned' : String(document.info.version));
  return { version, contentHash, surface: [...prefixes].sort() };
}

export class ContractRegistry {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(db: Database, clock: Clock) {
    this.#db = db;
    this.#clock = clock;
  }

  /** Records the current content of a contract. Returns whether its content changed. */
  record(
    workspaceId: Id,
    manifest: ContractManifest,
    providerRepository: Id,
    source: ContractSource,
    commitOid?: string,
  ): { changed: boolean; previousHash?: Digest } {
    const previous = this.#row(workspaceId, manifest.id);
    const now = this.#clock.now().toISOString();
    this.#db
      .prepare(
        `INSERT INTO contracts (workspace_id, id, type, version, content_hash, provider_component,
           provider_repository, source_ref, compatibility_policy, surface_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, id) DO UPDATE SET type = excluded.type, version = excluded.version,
           content_hash = excluded.content_hash, provider_component = excluded.provider_component,
           provider_repository = excluded.provider_repository, source_ref = excluded.source_ref,
           compatibility_policy = excluded.compatibility_policy, surface_json = excluded.surface_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        workspaceId,
        manifest.id,
        manifest.type,
        source.version,
        source.contentHash,
        manifest.provider,
        providerRepository,
        manifest.source,
        manifest.compatibilityPolicy,
        JSON.stringify(source.surface),
        now,
      );
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO contract_versions (workspace_id, contract_id, content_hash, version,
           commit_oid, recorded_at) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(workspaceId, manifest.id, source.contentHash, source.version, commitOid ?? null, now);
    const changed = previous?.content_hash !== source.contentHash;
    return previous && changed ? { changed, previousHash: previous.content_hash } : { changed };
  }

  /** Forgets contracts that the manifest no longer declares. */
  prune(workspaceId: Id, declared: Id[]): void {
    for (const row of this.#rows(workspaceId)) {
      if (!declared.includes(row.id)) {
        this.#db.prepare('DELETE FROM contracts WHERE workspace_id = ? AND id = ?').run(workspaceId, row.id);
      }
    }
  }

  list(workspaceId: Id, consumersOf: (contractId: Id) => Id[] = () => []): RegisteredContract[] {
    return this.#rows(workspaceId).map((row) => toContract(row, consumersOf(row.id)));
  }

  get(workspaceId: Id, contractId: Id, consumers: Id[] = []): RegisteredContract {
    const row = this.#row(workspaceId, contractId);
    if (!row)
      throw new HdpError(
        'not-found',
        `contract "${contractId}" is not registered; run \`hdp system discover\``,
      );
    return toContract(row, consumers);
  }

  versions(
    workspaceId: Id,
    contractId: Id,
  ): { version: string; contentHash: Digest; commitOid: string | null; recordedAt: string }[] {
    return this.#db
      .prepare(
        `SELECT version, content_hash AS contentHash, commit_oid AS commitOid, recorded_at AS recordedAt
         FROM contract_versions WHERE workspace_id = ? AND contract_id = ? ORDER BY recorded_at, rowid`,
      )
      .all(workspaceId, contractId) as unknown as ReturnType<ContractRegistry['versions']>;
  }

  #rows(workspaceId: Id): ContractRow[] {
    return this.#db
      .prepare('SELECT * FROM contracts WHERE workspace_id = ? ORDER BY id')
      .all(workspaceId) as unknown as ContractRow[];
  }

  #row(workspaceId: Id, contractId: Id): ContractRow | undefined {
    return this.#db
      .prepare('SELECT * FROM contracts WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, contractId) as ContractRow | undefined;
  }
}

function toContract(row: ContractRow, consumers: Id[]): RegisteredContract {
  return {
    id: row.id,
    type: row.type,
    version: row.version,
    contentHash: row.content_hash,
    provider: { componentId: row.provider_component, repositoryId: row.provider_repository },
    consumers,
    sourceRef: row.source_ref,
    compatibilityPolicy: row.compatibility_policy,
    surface: JSON.parse(row.surface_json) as string[],
  };
}
