// Workspace Snapshot (spec §4.2, §16.3): the exact composition a run works on or verifies.
// It records source state only and never modifies a repository or the user's working tree.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  type Clock,
  type Digest,
  digestOfValue,
  HdpError,
  type Id,
  type RepositoryProvider,
  type RepositoryRecord,
  type ResolvedWorkspace,
  type SnapshotRepositoryEntry,
  type WorkspaceSnapshot,
} from '../../core/contracts/index.ts';
import { type Database, type EventJournal, immediate, nextSequenceId } from '../../core/state/index.ts';
import { repositoryPath } from '../workspace/index.ts';

export interface SnapshotRequest {
  workspace: ResolvedWorkspace;
  /** Repositories to freeze: only the relevant, authorized scope, never everything by default. */
  repositories: RepositoryRecord[];
  writable: Id[];
  harnessLockHash: Digest;
  /** Digest of the system graph the snapshot was taken under. */
  graphHash: Digest;
  /** Content digests of the contracts relevant to the frozen repositories. */
  contractDigests?: Record<Id, Digest>;
  principalId: Id;
  kind?: WorkspaceSnapshot['kind'];
  taskId?: Id;
}

export interface SnapshotResult {
  snapshot: WorkspaceSnapshot;
  /** Repositories requested but not frozen, with the reason. Coverage is always reported. */
  skipped: { repositoryId: Id; reason: string }[];
}

export interface RestoreResult {
  snapshotId: Id;
  destination: string;
  restored: { repositoryId: Id; path: string; commitOid: string; treeDigest?: Digest }[];
  /** Repositories whose exact content could not be reproduced, with the reason. */
  notRestored: { repositoryId: Id; reason: string }[];
}

export class SnapshotManager {
  readonly #db: Database;
  readonly #journal: EventJournal;
  readonly #clock: Clock;
  readonly #provider: RepositoryProvider;

  constructor(deps: { db: Database; journal: EventJournal; clock: Clock; provider: RepositoryProvider }) {
    this.#db = deps.db;
    this.#journal = deps.journal;
    this.#clock = deps.clock;
    this.#provider = deps.provider;
  }

  async create(request: SnapshotRequest): Promise<SnapshotResult> {
    const repositories: Record<Id, SnapshotRepositoryEntry> = {};
    const skipped: SnapshotResult['skipped'] = [];

    for (const repository of request.repositories) {
      const path = repositoryPath(request.workspace, repository);
      if (!existsSync(path) || !(await this.#provider.findRoot(path))) {
        skipped.push({ repositoryId: repository.id, reason: 'not materialized on disk' });
        continue;
      }
      const head = await this.#provider.head(path);
      if (!head.commitOid) {
        skipped.push({ repositoryId: repository.id, reason: 'repository has no commits' });
        continue;
      }
      const entry: SnapshotRepositoryEntry = {
        commitOid: head.commitOid,
        treeDigest: await this.#provider.treeDigest(path),
        role: request.writable.includes(repository.id) ? 'writable' : 'read-only',
      };
      if (head.dirty) entry.overlayDigest = await this.#provider.overlayDigest(path);
      repositories[repository.id] = entry;
    }

    const content = {
      workspaceId: request.workspace.id,
      kind: request.kind ?? ('baseline' as const),
      ...(request.taskId ? { taskId: request.taskId } : {}),
      repositories,
      contractDigests: request.contractDigests ?? {},
      harnessLockHash: request.harnessLockHash,
      graphHash: request.graphHash,
      environmentRefs: [] as string[],
    };
    // Kind and task are labels: two snapshots of the same content hash equally.
    const { kind: _kind, taskId: _taskId, ...hashed } = content;
    const snapshotHash = digestOfValue(hashed);
    const createdAt = this.#clock.now().toISOString();

    const snapshot = immediate(this.#db, () => {
      const id = nextSequenceId(this.#db, 'snapshot', 'SNAP');
      const body: WorkspaceSnapshot = { id, ...content, snapshotHash, createdAt };
      this.#db
        .prepare(
          'INSERT INTO snapshots (id, workspace_id, snapshot_hash, body_json, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(id, request.workspace.id, snapshotHash, JSON.stringify(body), createdAt);
      this.#journal.append({
        type: 'snapshot.created',
        workspaceId: request.workspace.id,
        principalId: request.principalId,
        snapshotId: id,
        ...(request.taskId ? { taskId: request.taskId } : {}),
        payload: {
          kind: content.kind,
          snapshotHash,
          repositories: Object.keys(repositories),
          dirty: Object.entries(repositories)
            .filter(([, entry]) => entry.overlayDigest)
            .map(([repositoryId]) => repositoryId),
          skipped,
        },
      });
      return body;
    });
    return { snapshot, skipped };
  }

  get(snapshotId: Id): WorkspaceSnapshot {
    const row = this.#db.prepare('SELECT body_json FROM snapshots WHERE id = ?').get(snapshotId) as
      | { body_json: string }
      | undefined;
    if (!row) throw new HdpError('not-found', `snapshot ${snapshotId} not found`);
    return JSON.parse(row.body_json) as WorkspaceSnapshot;
  }

  /**
   * Reproduces the exact composition of a snapshot in a directory. A repository frozen with
   * uncommitted content cannot be reproduced from its commit alone, and is reported as such
   * instead of being restored approximately.
   */
  async restore(
    snapshotId: Id,
    workspace: ResolvedWorkspace,
    repositories: RepositoryRecord[],
    destination: string,
    principalId: Id,
  ): Promise<RestoreResult> {
    const snapshot = this.get(snapshotId);
    const byId = new Map(repositories.map((repository) => [repository.id, repository]));
    const result: RestoreResult = { snapshotId, destination, restored: [], notRestored: [] };

    for (const [repositoryId, entry] of Object.entries(snapshot.repositories)) {
      const repository = byId.get(repositoryId);
      const root = repository ? repositoryPath(workspace, repository) : undefined;
      if (!root || !(await this.#provider.findRoot(root))) {
        result.notRestored.push({ repositoryId, reason: 'the repository is not available on disk' });
        continue;
      }
      if (entry.overlayDigest) {
        result.notRestored.push({
          repositoryId,
          reason: 'it was frozen with uncommitted content, which a commit cannot reproduce',
        });
        continue;
      }
      const path = join(destination, repositoryId);
      await this.#provider.exportCommit(root, entry.commitOid, path);
      result.restored.push({
        repositoryId,
        path,
        commitOid: entry.commitOid,
        ...(entry.treeDigest ? { treeDigest: entry.treeDigest } : {}),
      });
    }
    this.#journal.append({
      type: 'snapshot.restored',
      workspaceId: workspace.id,
      principalId,
      snapshotId,
      payload: {
        restored: result.restored.map((item) => item.repositoryId),
        notRestored: result.notRestored,
      },
    });
    return result;
  }
}
