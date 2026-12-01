// Workspace Snapshot (spec §4.2, §16.3): the exact composition a run works on. MVP 1 records
// source state only; it never modifies a repository or the user's working tree.
import { existsSync } from 'node:fs';
import {
  type Clock,
  type Digest,
  digestOfValue,
  EMPTY_GRAPH_HASH,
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
  principalId: Id;
  taskId?: Id;
}

export interface SnapshotResult {
  snapshot: WorkspaceSnapshot;
  /** Repositories requested but not frozen, with the reason. Coverage is always reported. */
  skipped: { repositoryId: Id; reason: string }[];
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
        role: request.writable.includes(repository.id) ? 'writable' : 'read-only',
      };
      if (head.dirty) entry.overlayDigest = await this.#provider.overlayDigest(path);
      repositories[repository.id] = entry;
    }

    const content = {
      workspaceId: request.workspace.id,
      repositories,
      contractDigests: {} as Record<Id, Digest>,
      harnessLockHash: request.harnessLockHash,
      graphHash: EMPTY_GRAPH_HASH,
      environmentRefs: [] as string[],
    };
    const snapshotHash = digestOfValue(content);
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
          snapshotHash,
          repositories: Object.keys(repositories),
          dirty: Object.entries(repositories)
            .filter(([, entry]) => entry.overlayDigest)
            .map(([id]) => id),
          skipped,
        },
      });
      return body;
    });
    return { snapshot, skipped };
  }

  get(snapshotId: Id): WorkspaceSnapshot | undefined {
    const row = this.#db.prepare('SELECT body_json FROM snapshots WHERE id = ?').get(snapshotId) as
      | { body_json: string }
      | undefined;
    return row ? (JSON.parse(row.body_json) as WorkspaceSnapshot) : undefined;
  }
}
