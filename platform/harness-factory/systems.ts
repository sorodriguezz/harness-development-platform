// System use cases (MVP 3): graph discovery, contracts, impact analysis, workspace lock,
// on-demand materialization and snapshot restore.
import { existsSync } from 'node:fs';
import { type Digest, HdpError, type Id, type Principal } from '../../core/contracts/index.ts';
import { analyzeImpact, type ImpactReport } from '../../systems/impact-analysis/index.ts';
import type { DiscoveryReport } from '../../systems/system-graph/index.ts';
import {
  buildLock,
  type LockEntry,
  lockDrift,
  readLock,
  repositoryPath,
  writeLock,
} from '../../systems/workspace/index.ts';
import type { HarnessParts } from './harness.ts';

export class SystemsUseCases {
  readonly #parts: HarnessParts;
  readonly #principal: () => Principal;
  readonly #harnessLockHash: () => Digest;

  constructor(parts: HarnessParts, principal: () => Principal, harnessLockHash: () => Digest) {
    this.#parts = parts;
    this.#principal = principal;
    this.#harnessLockHash = harnessLockHash;
  }

  /**
   * Refreshes the system graph. Only repositories the user may index are read; the rest are
   * reported as missing coverage and each denial is audited.
   */
  async discover(): Promise<DiscoveryReport> {
    const { workspace, kernel, graph, journal, user } = this.#parts;
    const indexable = new Set<Id>();
    for (const repository of workspace.manifest.repositories) {
      const decision = kernel.authorize(
        {
          principal: this.#principal(),
          action: 'repository.index',
          resource: `repository:${repository.id}`,
          context: { workspaceId: workspace.id },
        },
        { recordAllowed: false },
      );
      if (decision.allowed) indexable.add(repository.id);
    }
    const report = await graph.discover(workspace, indexable);
    for (const change of report.contractsChanged) {
      journal.append({
        type: 'contract.changed',
        workspaceId: workspace.id,
        principalId: user,
        payload: change,
      });
    }
    if (report.reindexed.length > 0 || report.contractsChanged.length > 0) {
      journal.append({
        type: 'system.discovered',
        workspaceId: workspace.id,
        principalId: user,
        payload: {
          reindexed: report.reindexed,
          skipped: report.coverage.skipped,
          relationships: report.relationships,
        },
      });
    }
    return report;
  }

  graph() {
    const { workspace, graph } = this.#parts;
    return {
      components: graph.components(workspace.id),
      relationships: graph.relationships(workspace.id),
      coverage: graph.coverage(workspace),
      hash: graph.hash(workspace.id),
    };
  }

  contracts() {
    const { workspace, graph, contracts } = this.#parts;
    return contracts.list(workspace.id, (contractId) =>
      graph.consumersOf(workspace.id, contractId).map((relationship) => relationship.sourceComponent),
    );
  }

  /** Known consumers of a contract, how each is known, and what the graph cannot cover. */
  consumers(contractId: Id) {
    const { workspace, graph, contracts } = this.#parts;
    const relationships = graph.consumersOf(workspace.id, contractId);
    const components = new Map(graph.components(workspace.id).map((component) => [component.id, component]));
    return {
      contract: contracts.get(
        workspace.id,
        contractId,
        relationships.map((relationship) => relationship.sourceComponent),
      ),
      consumers: relationships.map((relationship) => ({
        componentId: relationship.sourceComponent,
        repositoryId: components.get(relationship.sourceComponent)?.repositoryId ?? null,
        status: relationship.status,
        evidence: relationship.evidence.map((item) => ({ kind: item.kind, sourceRef: item.sourceRef })),
      })),
      coverage: graph.coverage(workspace),
      // The graph only sees this workspace. It can never show that nobody else consumes it.
      externalConsumers: 'unknown' as const,
      versions: contracts.versions(workspace.id, contractId),
    };
  }

  /** Impact of what a task has changed so far, against its declared scope. */
  async impact(taskId: Id): Promise<ImpactReport & { taskId: Id }> {
    const { workspace, tasks, specifications, registry, repositoryProvider, graph } = this.#parts;
    const task = tasks.get(taskId);
    await this.discover();
    const baselines = specifications.current(taskId)?.baselines ?? {};
    const { scope } = task.contract;
    const changes: Record<Id, string[]> = {};
    for (const repositoryId of new Set([...scope.read, ...scope.write, ...scope.verify])) {
      const root = repositoryPath(workspace, registry.get(workspace.id, repositoryId));
      const baseline = baselines[repositoryId];
      if (!baseline || !(await repositoryProvider.findRoot(root))) continue;
      changes[repositoryId] = await repositoryProvider.changedFiles(root, baseline);
    }
    return {
      taskId,
      ...analyzeImpact({
        changes,
        components: graph.components(workspace.id),
        contracts: this.contracts(),
        relationships: graph.relationships(workspace.id),
        coverage: graph.coverage(workspace),
        scope,
      }),
    };
  }

  // ---- Workspace lock -------------------------------------------------------------------

  async #currentLock() {
    const { workspace, registry, repositoryProvider } = this.#parts;
    const entries: LockEntry[] = [];
    for (const repository of registry.list(workspace.id)) {
      const root = repositoryPath(workspace, repository);
      const available = existsSync(root) && (await repositoryProvider.findRoot(root));
      entries.push({
        repositoryId: repository.id,
        identity: repository.identity,
        revision: repository.revision,
        commitOid: available ? ((await repositoryProvider.head(root)).commitOid ?? null) : null,
      });
    }
    return buildLock(workspace, entries, this.#harnessLockHash());
  }

  /** Writes workspace.lock: the commits every moving reference resolves to right now. */
  async lock() {
    const { workspace, journal, user } = this.#parts;
    if (workspace.mode !== 'manifest') {
      throw new HdpError('usage', 'a lock belongs to a workspace with a workspace.yaml');
    }
    const lock = await this.#currentLock();
    const path = writeLock(workspace, lock);
    journal.append({
      type: 'workspace.locked',
      workspaceId: workspace.id,
      principalId: user,
      payload: { repositories: Object.keys(lock.repositories).length, manifestDigest: lock.manifestDigest },
    });
    return { path, lock };
  }

  async lockStatus() {
    const lock = readLock(this.#parts.workspace);
    if (!lock) return { locked: false, drift: [] as string[] };
    return { locked: true, drift: lockDrift(lock, await this.#currentLock()) };
  }

  // ---- Materialization and restore ------------------------------------------------------

  /**
   * Obtains the content of a registered repository on demand. It needs its own permission:
   * knowing a repository exists, or being allowed to read it, does not authorize fetching it.
   */
  async materialize(repositoryId: Id, options: { paths?: string[] } = {}) {
    const { workspace, registry, kernel, repositoryProvider, journal, user } = this.#parts;
    const repository = registry.get(workspace.id, repositoryId);
    kernel.require({
      principal: this.#principal(),
      action: 'repository.materialize',
      resource: `repository:${repositoryId}`,
      context: { workspaceId: workspace.id },
    });
    const destination = repositoryPath(workspace, repository);
    if (existsSync(destination)) throw new HdpError('conflict', `${destination} already exists`);
    if (!repository.source)
      throw new HdpError('usage', `repository ${repositoryId} declares no source to obtain it from`);
    await repositoryProvider.clone(repository.source, destination, {
      revision: repository.revision,
      ...(options.paths?.length ? { sparsePaths: options.paths } : {}),
    });
    registry.setLifecycle(workspace.id, repositoryId, 'materialized');
    const head = await repositoryProvider.head(destination);
    journal.append({
      type: 'repository.materialized',
      workspaceId: workspace.id,
      principalId: user,
      payload: { repositoryId, commitOid: head.commitOid ?? null, sparsePaths: options.paths ?? [] },
    });
    return {
      repositoryId,
      path: destination,
      commitOid: head.commitOid ?? null,
      sparsePaths: options.paths ?? [],
    };
  }

  /** Reproduces the exact composition of a snapshot in a directory outside the workspace. */
  async restoreSnapshot(snapshotId: Id, destination: string) {
    const { workspace, registry, snapshots, kernel, user } = this.#parts;
    const snapshot = snapshots.get(snapshotId);
    for (const repositoryId of Object.keys(snapshot.repositories)) {
      kernel.require({
        principal: this.#principal(),
        action: 'repository.read',
        resource: `repository:${repositoryId}`,
        context: { workspaceId: workspace.id, destination },
      });
    }
    if (existsSync(destination)) throw new HdpError('conflict', `${destination} already exists`);
    return snapshots.restore(snapshotId, workspace, registry.list(workspace.id), destination, user);
  }
}
