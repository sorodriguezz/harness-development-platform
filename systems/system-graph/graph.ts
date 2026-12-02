// Software System Graph (spec §16.4). Components are the nodes; relationships are typed,
// carry the evidence they come from and a status. Discovery is deterministic and incremental:
// no model is involved, unchanged repositories are not scanned again, and only repositories
// authorized for indexing are read. What could not be read is reported as missing coverage,
// never treated as "no relationship".
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import {
  type Clock,
  type Digest,
  digestOfValue,
  type Id,
  type RelationshipEvidence,
  type RelationshipEvidenceKind,
  type RelationshipStatus,
  type RelationshipType,
  type RepositoryProvider,
  type ResolvedWorkspace,
  type SystemRelationship,
  type TechnologyProvider,
} from '../../core/contracts/index.ts';
import { type Database, immediate } from '../../core/state/index.ts';
import {
  type ContractRegistry,
  type ContractSource,
  readContractSource,
} from '../contract-registry/index.ts';
import { repositoryPath } from '../workspace/index.ts';

const SCANNED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.java',
  '.kt',
  '.py',
  '.go',
  '.cs',
  '.rb',
  '.php',
  '.swift',
  '.json',
  '.yaml',
  '.yml',
  '.vue',
  '.svelte',
  '.html',
]);
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES_PER_REPOSITORY = 20_000;

export interface ComponentRecord {
  id: Id;
  repositoryId: Id;
  path?: string;
  kind: string;
  packageName?: string;
  systems: Id[];
}

export interface Coverage {
  indexed: Id[];
  skipped: { repositoryId: Id; reason: string }[];
  /** `complete`: every repository of the workspace was indexed. It never covers consumers outside it. */
  level: 'complete' | 'partial';
}

export interface DiscoveryReport {
  reindexed: Id[];
  unchanged: Id[];
  coverage: Coverage;
  contractsChanged: { contractId: Id; previousHash?: Digest; contentHash: Digest }[];
  relationships: number;
}

interface EdgeKey {
  source: Id;
  target: Id;
  type: RelationshipType;
  contractId?: Id;
}

interface PlannedEvidence extends EdgeKey {
  kind: RelationshipEvidenceKind;
  sourceRef: string;
  repositoryId?: Id;
  commitOid?: string;
}

interface RepositoryState {
  repositoryId: Id;
  root: string;
  status: 'indexed' | 'skipped';
  reason?: string;
  revisionKey?: string;
  commitOid?: string;
}

interface EdgeRow {
  id: string;
  source_component: string;
  target_component: string;
  type: RelationshipType;
  contract_id: string;
}

interface EvidenceRow {
  edge_id: string;
  kind: RelationshipEvidenceKind;
  source_ref: string;
  repository_id: string | null;
  commit_oid: string | null;
  observed_at: string;
}

export class SystemGraph {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #provider: RepositoryProvider;
  readonly #contracts: ContractRegistry;
  readonly #technology: () => readonly TechnologyProvider[];
  readonly #sourceExtensions: () => ReadonlySet<string>;

  constructor(deps: {
    db: Database;
    clock: Clock;
    provider: RepositoryProvider;
    contracts: ContractRegistry;
    /** Readers of the ecosystems a component may publish itself in or depend on. */
    technology?: () => readonly TechnologyProvider[];
    /** Extensions of source files that languages in force add to the ones scanned. */
    sourceExtensions?: () => ReadonlySet<string>;
  }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#provider = deps.provider;
    this.#contracts = deps.contracts;
    this.#technology = deps.technology ?? (() => []);
    this.#sourceExtensions = deps.sourceExtensions ?? (() => new Set());
  }

  components(workspaceId: Id): ComponentRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT c.id, c.repository_id AS repositoryId, c.path, c.kind, c.package_name AS packageName,
                (SELECT group_concat(sc.system_id) FROM system_components sc
                  WHERE sc.workspace_id = c.workspace_id AND sc.component_id = c.id) AS systems
         FROM components c WHERE c.workspace_id = ? ORDER BY c.id`,
      )
      .all(workspaceId) as unknown as {
      id: string;
      repositoryId: string;
      path: string | null;
      kind: string;
      packageName: string | null;
      systems: string | null;
    }[];
    return rows.map((row) => ({
      id: row.id,
      repositoryId: row.repositoryId,
      kind: row.kind,
      systems: row.systems ? row.systems.split(',').sort() : [],
      ...(row.path ? { path: row.path } : {}),
      ...(row.packageName ? { packageName: row.packageName } : {}),
    }));
  }

  /**
   * Refreshes the graph from the manifest and from the repositories in `indexable`.
   * Repositories outside that set are not read at all (SYS-011).
   */
  async discover(workspace: ResolvedWorkspace, indexable: Set<Id>): Promise<DiscoveryReport> {
    const { manifest } = workspace;
    const states = await mapLimit(manifest.repositories, 16, async (repository): Promise<RepositoryState> => {
      const root = repositoryPath(workspace, repository);
      const base = { repositoryId: repository.id, root };
      if (!indexable.has(repository.id))
        return { ...base, status: 'skipped', reason: 'not authorized for indexing' };
      if (!existsSync(root) || !(await this.#provider.findRoot(root))) {
        return { ...base, status: 'skipped', reason: 'not materialized on disk' };
      }
      const head = await this.#provider.head(root);
      const overlay = head.dirty ? await this.#provider.overlayDigest(root) : '';
      return {
        ...base,
        status: 'indexed',
        revisionKey: `${head.commitOid ?? 'no-commit'}${overlay ? `+${overlay}` : ''}`,
        ...(head.commitOid ? { commitOid: head.commitOid } : {}),
      };
    });

    const previous = this.#indexState(workspace.id);
    const indexed = states.filter((state) => state.status === 'indexed');
    const changed = indexed.filter(
      (state) => previous.get(state.repositoryId)?.revisionKey !== state.revisionKey,
    );
    const changedIds = new Set(changed.map((state) => state.repositoryId));
    const stateOf = new Map(states.map((state) => [state.repositoryId, state]));

    const componentsOf = (repositoryId: Id) =>
      manifest.components.filter((c) => c.repository === repositoryId);

    // 1. Contracts provided by changed repositories, and package names of their components.
    const contractSources = new Map<Id, { source: ContractSource; commitOid?: string }>();
    const packageNames = new Map<Id, string>();
    const dependencies = new Map<Id, { names: string[]; manifestRef: string }>();
    for (const state of changed) {
      for (const contract of manifest.contracts) {
        const provider = manifest.components.find((component) => component.id === contract.provider);
        if (provider?.repository !== state.repositoryId) continue;
        const text = await readText(join(state.root, contract.source));
        if (text === undefined) continue;
        contractSources.set(contract.id, {
          source: readContractSource(contract.type, text, contract.version),
          ...(state.commitOid ? { commitOid: state.commitOid } : {}),
        });
      }
      for (const component of componentsOf(state.repositoryId)) {
        // What the component publishes itself as and what it depends on, in whatever
        // ecosystems are readable. A directory nobody can read yields no evidence.
        const inventories = this.#technology().flatMap((provider) => {
          const inventory = provider.read(join(state.root, component.path ?? ''));
          return inventory ? [inventory] : [];
        });
        const name = inventories.find((inventory) => inventory.name)?.name;
        if (name) packageNames.set(component.id, name);
        const first = inventories[0];
        if (first) {
          dependencies.set(component.id, {
            names: [
              ...new Set(inventories.flatMap((inventory) => inventory.declared.map((item) => item.name))),
            ],
            manifestRef: join(component.path ?? '', first.sources[0] ?? ''),
          });
        }
      }
    }

    const planned: PlannedEvidence[] = [];
    const contractsChanged: DiscoveryReport['contractsChanged'] = [];
    const observedAt = this.#clock.now().toISOString();

    const relationships = immediate(this.#db, () => {
      // Catalog facts learned from changed repositories.
      for (const state of changed) {
        for (const component of componentsOf(state.repositoryId)) {
          this.#db
            .prepare('UPDATE components SET package_name = ? WHERE workspace_id = ? AND id = ?')
            .run(packageNames.get(component.id) ?? null, workspace.id, component.id);
        }
      }
      const changedContracts = new Set<Id>();
      for (const contract of manifest.contracts) {
        const read = contractSources.get(contract.id);
        const provider = manifest.components.find((component) => component.id === contract.provider);
        if (!read || !provider) continue;
        const outcome = this.#contracts.record(
          workspace.id,
          contract,
          provider.repository,
          read.source,
          read.commitOid,
        );
        if (outcome.changed) {
          changedContracts.add(contract.id);
          contractsChanged.push({
            contractId: contract.id,
            contentHash: read.source.contentHash,
            ...(outcome.previousHash ? { previousHash: outcome.previousHash } : {}),
          });
        }
      }
      this.#contracts.prune(
        workspace.id,
        manifest.contracts.map((contract) => contract.id),
      );

      // Evidence that is about to be recomputed.
      for (const state of changed) {
        this.#db
          .prepare(
            `DELETE FROM edge_evidence WHERE repository_id = ? AND kind IN ('static', 'inferred')
               AND edge_id IN (SELECT id FROM system_edges WHERE workspace_id = ?)`,
          )
          .run(state.repositoryId, workspace.id);
      }
      for (const contractId of changedContracts) {
        this.#db
          .prepare(
            `DELETE FROM edge_evidence WHERE kind = 'inferred'
               AND edge_id IN (SELECT id FROM system_edges WHERE workspace_id = ? AND contract_id = ?)`,
          )
          .run(workspace.id, contractId);
      }
      this.#db
        .prepare(
          `DELETE FROM edge_evidence WHERE kind = 'declared'
             AND edge_id IN (SELECT id FROM system_edges WHERE workspace_id = ?)`,
        )
        .run(workspace.id);
      return changedContracts;
    });

    // 2. Static evidence: a component's package manifest names another component's package.
    const byPackage = new Map(
      this.components(workspace.id).flatMap((component) =>
        component.packageName ? [[component.packageName, component.id] as const] : [],
      ),
    );
    for (const [componentId, { names, manifestRef }] of dependencies) {
      const repositoryId = manifest.components.find((component) => component.id === componentId)?.repository;
      const state = repositoryId ? stateOf.get(repositoryId) : undefined;
      for (const name of names) {
        const target = byPackage.get(name);
        if (!target || target === componentId) continue;
        planned.push({
          source: componentId,
          target,
          type: 'imports',
          kind: 'static',
          sourceRef: `${manifestRef}#${name}`,
          ...(repositoryId ? { repositoryId } : {}),
          ...(state?.commitOid ? { commitOid: state.commitOid } : {}),
        });
      }
    }

    // 3. Inferred evidence: a repository mentions a path that a contract exposes. It is a
    // textual inference, kept apart from declared and static knowledge.
    const contracts = this.#contracts.list(workspace.id);
    for (const state of indexed) {
      const targets = contracts.filter(
        (contract) =>
          contract.surface.length > 0 &&
          contract.provider.repositoryId !== state.repositoryId &&
          (changedIds.has(state.repositoryId) || relationships.has(contract.id)),
      );
      if (targets.length === 0) continue;
      const patterns = targets.map((contract) => ({
        contract,
        pattern: new RegExp(`['"\`](?:${contract.surface.map(escapeRegExp).join('|')})(?=[/'"\`?$]|$)`, 'm'),
      }));
      const extra = this.#sourceExtensions();
      const files = (await this.#provider.listFiles(state.root))
        .filter((file) => SCANNED_EXTENSIONS.has(extname(file)) || extra.has(extname(file)))
        .slice(0, MAX_FILES_PER_REPOSITORY);
      for (const file of files) {
        const text = await readText(join(state.root, file));
        if (text === undefined) continue;
        for (const { contract, pattern } of patterns) {
          const match = pattern.exec(text);
          if (!match) continue;
          const line = text.slice(0, match.index).split('\n').length;
          for (const component of ownersOf(componentsOf(state.repositoryId), file)) {
            planned.push({
              source: component.id,
              target: contract.provider.componentId,
              type: 'consumes-api',
              contractId: contract.id,
              kind: 'inferred',
              sourceRef: `${file}:${line}`,
              repositoryId: state.repositoryId,
              ...(state.commitOid ? { commitOid: state.commitOid } : {}),
            });
          }
        }
      }
    }

    // 4. Declared knowledge from the manifest.
    for (const relationship of manifest.relationships) {
      planned.push({
        source: relationship.from,
        target: relationship.to,
        type: relationship.type,
        kind: 'declared',
        sourceRef: 'workspace.yaml#relationships',
        ...(relationship.contract ? { contractId: relationship.contract } : {}),
      });
    }
    for (const contract of manifest.contracts) {
      for (const consumer of contract.consumers) {
        planned.push({
          source: consumer,
          target: contract.provider,
          type: 'consumes-api',
          contractId: contract.id,
          kind: 'declared',
          sourceRef: `workspace.yaml#contracts.${contract.id}.consumers`,
        });
      }
    }

    const total = immediate(this.#db, () => {
      for (const evidence of planned) {
        const edgeId = this.#ensureEdge(workspace.id, evidence);
        this.#db
          .prepare(
            `INSERT OR REPLACE INTO edge_evidence (edge_id, kind, source_ref, repository_id, commit_oid, observed_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            edgeId,
            evidence.kind,
            evidence.sourceRef,
            evidence.repositoryId ?? null,
            evidence.commitOid ?? null,
            observedAt,
          );
      }
      this.#db
        .prepare(
          `DELETE FROM system_edges WHERE workspace_id = ?
             AND id NOT IN (SELECT DISTINCT edge_id FROM edge_evidence)`,
        )
        .run(workspace.id);
      for (const state of states) {
        this.#db
          .prepare(
            `INSERT INTO index_state (workspace_id, repository_id, status, reason, revision_key, commit_oid, indexed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(workspace_id, repository_id) DO UPDATE SET status = excluded.status,
               reason = excluded.reason,
               revision_key = COALESCE(excluded.revision_key, index_state.revision_key),
               commit_oid = COALESCE(excluded.commit_oid, index_state.commit_oid),
               indexed_at = excluded.indexed_at`,
          )
          .run(
            workspace.id,
            state.repositoryId,
            state.status,
            state.reason ?? null,
            state.revisionKey ?? null,
            state.commitOid ?? null,
            observedAt,
          );
      }
      return (
        this.#db
          .prepare('SELECT COUNT(*) AS n FROM system_edges WHERE workspace_id = ?')
          .get(workspace.id) as { n: number }
      ).n;
    });

    return {
      reindexed: changed.map((state) => state.repositoryId).sort(),
      unchanged: indexed
        .filter((state) => !changedIds.has(state.repositoryId))
        .map((state) => state.repositoryId)
        .sort(),
      coverage: this.coverage(workspace),
      contractsChanged,
      relationships: total,
    };
  }

  coverage(workspace: ResolvedWorkspace): Coverage {
    const state = this.#indexState(workspace.id);
    const indexed: Id[] = [];
    const skipped: Coverage['skipped'] = [];
    for (const repository of workspace.manifest.repositories) {
      const entry = state.get(repository.id);
      if (entry?.status === 'indexed') indexed.push(repository.id);
      else skipped.push({ repositoryId: repository.id, reason: entry?.reason ?? 'never indexed' });
    }
    return { indexed: indexed.sort(), skipped, level: skipped.length === 0 ? 'complete' : 'partial' };
  }

  relationships(workspaceId: Id): SystemRelationship[] {
    const edges = this.#db
      .prepare(
        'SELECT * FROM system_edges WHERE workspace_id = ? ORDER BY source_component, target_component, type, contract_id',
      )
      .all(workspaceId) as unknown as EdgeRow[];
    const evidence = this.#db
      .prepare(
        `SELECT e.* FROM edge_evidence e JOIN system_edges s ON s.id = e.edge_id
         WHERE s.workspace_id = ? ORDER BY e.kind, e.source_ref`,
      )
      .all(workspaceId) as unknown as EvidenceRow[];
    const state = this.#indexState(workspaceId);
    return edges.map((edge) => {
      const items = evidence.filter((row) => row.edge_id === edge.id);
      // Evidence read from a repository that can no longer be indexed describes the past.
      const live = items.filter(
        (row) => !row.repository_id || state.get(row.repository_id)?.status === 'indexed',
      );
      const status: RelationshipStatus =
        live.length === 0
          ? 'stale'
          : live.some((row) => row.kind === 'declared' || row.kind === 'static' || row.kind === 'runtime')
            ? 'verified'
            : 'inferred';
      return {
        id: edge.id,
        sourceComponent: edge.source_component,
        targetComponent: edge.target_component,
        type: edge.type,
        status,
        evidence: items.map(toEvidence),
        ...(edge.contract_id ? { contractId: edge.contract_id } : {}),
      };
    });
  }

  /** Components known to consume a contract. Known consumers are not all consumers. */
  consumersOf(workspaceId: Id, contractId: Id): SystemRelationship[] {
    return this.relationships(workspaceId).filter(
      (relationship) => relationship.type === 'consumes-api' && relationship.contractId === contractId,
    );
  }

  /** Digest of the graph content, recorded in snapshots so evidence knows which graph it saw. */
  hash(workspaceId: Id): Digest {
    return digestOfValue({
      nodes: this.components(workspaceId).map((component) => component.id),
      edges: this.relationships(workspaceId).map((r) => [
        r.sourceComponent,
        r.targetComponent,
        r.type,
        r.contractId ?? '',
        r.status,
      ]),
    });
  }

  #ensureEdge(workspaceId: Id, key: EdgeKey): string {
    const contractId = key.contractId ?? '';
    const existing = this.#db
      .prepare(
        `SELECT id FROM system_edges WHERE workspace_id = ? AND source_component = ? AND target_component = ?
           AND type = ? AND contract_id = ?`,
      )
      .get(workspaceId, key.source, key.target, key.type, contractId) as { id: string } | undefined;
    if (existing) return existing.id;
    const id = `E-${digestOfValue([workspaceId, key.source, key.target, key.type, contractId]).slice(7, 19)}`;
    this.#db
      .prepare(
        'INSERT INTO system_edges (id, workspace_id, source_component, target_component, type, contract_id) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(id, workspaceId, key.source, key.target, key.type, contractId);
    return id;
  }

  #indexState(workspaceId: Id): Map<Id, { status: string; reason?: string; revisionKey?: string }> {
    const rows = this.#db
      .prepare('SELECT repository_id, status, reason, revision_key FROM index_state WHERE workspace_id = ?')
      .all(workspaceId) as unknown as {
      repository_id: string;
      status: string;
      reason: string | null;
      revision_key: string | null;
    }[];
    return new Map(
      rows.map((row) => [
        row.repository_id,
        {
          status: row.status,
          ...(row.reason ? { reason: row.reason } : {}),
          // A skipped repository keeps no usable revision: it is indexed again when allowed.
          ...(row.status === 'indexed' && row.revision_key ? { revisionKey: row.revision_key } : {}),
        },
      ]),
    );
  }
}

/** Components a file belongs to: the deepest matching component path, or the whole repository. */
function ownersOf<T extends { id: Id; path?: string | undefined }>(components: T[], file: string): T[] {
  const scoped = components
    .filter(
      (component) =>
        component.path &&
        (file === component.path || file.startsWith(`${component.path.replace(/\/+$/, '')}/`)),
    )
    .sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0));
  if (scoped[0]) return [scoped[0]];
  return components.filter((component) => !component.path);
}

async function readText(path: string): Promise<string | undefined> {
  try {
    if ((await stat(path)).size > MAX_FILE_BYTES) return undefined;
    return await readFile(path, 'utf8');
  } catch {
    return undefined;
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toEvidence(row: EvidenceRow): RelationshipEvidence {
  return {
    kind: row.kind,
    sourceRef: row.source_ref,
    observedAt: row.observed_at,
    ...(row.repository_id ? { repositoryId: row.repository_id } : {}),
    ...(row.commit_oid ? { commitOid: row.commit_oid } : {}),
  };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += limit) {
    results.push(...(await Promise.all(items.slice(start, start + limit).map(fn))));
  }
  return results;
}
