// Repository Registry (spec §16.2). Registering, discovering, reading, indexing and writing
// are distinct states and permissions: nothing here grants access.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  type Clock,
  digestOfValue,
  HdpError,
  type Id,
  type RepositoryLifecycle,
  type RepositoryProvider,
  type RepositoryRecord,
  type ResolvedWorkspace,
} from '../../core/contracts/index.ts';
import { type Database, type EventJournal, immediate } from '../../core/state/index.ts';
import { repositoryPath } from '../workspace/index.ts';

interface RepositoryRow {
  workspace_id: string;
  id: string;
  identity: string;
  source: string | null;
  path: string;
  revision: string;
  lifecycle: RepositoryLifecycle;
  packs_json: string;
}

export interface DiscoveredRepository {
  path: string;
  registeredAs?: Id;
}

export class RepositoryRegistry {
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

  /**
   * Mirrors the manifest into the state database. Unchanged manifests are a no-op, so having
   * many registered repositories costs nothing on later invocations.
   */
  async sync(workspace: ResolvedWorkspace, principalId: Id): Promise<{ changed: boolean }> {
    const manifestHash = digestOfValue({
      manifest: workspace.manifest,
      root: workspace.root,
      mode: workspace.mode,
    });
    const known = this.#db.prepare('SELECT manifest_hash FROM workspaces WHERE id = ?').get(workspace.id) as
      | { manifest_hash: string }
      | undefined;
    if (known?.manifest_hash === manifestHash) return { changed: false };

    const existing = new Map(this.list(workspace.id).map((repository) => [repository.id, repository]));
    // Identity needs Git, which is slow: resolve it outside the transaction and only for
    // repositories that are new or moved.
    const identities = new Map<Id, string>();
    for (const repository of workspace.manifest.repositories) {
      const previous = existing.get(repository.id);
      if (previous && previous.path === repository.path) continue;
      identities.set(repository.id, await this.#identityOf(workspace, repository));
    }

    const now = this.#clock.now().toISOString();
    immediate(this.#db, () => {
      this.#db
        .prepare(
          `INSERT INTO workspaces (id, mode, root, manifest_hash, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, root = excluded.root,
             manifest_hash = excluded.manifest_hash, updated_at = excluded.updated_at`,
        )
        .run(workspace.id, workspace.mode, workspace.root, manifestHash, now);

      for (const repository of workspace.manifest.repositories) {
        const previous = existing.get(repository.id);
        const identity =
          identities.get(repository.id) ?? previous?.identity ?? `unresolved:${repository.path}`;
        this.#db
          .prepare(
            `INSERT INTO repositories (workspace_id, id, identity, source, path, revision, lifecycle,
               packs_json, created_at) VALUES (?, ?, ?, ?, ?, ?, 'registered', ?, ?)
             ON CONFLICT(workspace_id, id) DO UPDATE SET identity = excluded.identity,
               source = excluded.source, path = excluded.path, revision = excluded.revision,
               packs_json = excluded.packs_json`,
          )
          .run(
            workspace.id,
            repository.id,
            identity,
            repository.source ?? null,
            repository.path,
            repository.revision,
            JSON.stringify(repository.packs),
            now,
          );
        if (!previous) {
          this.#journal.append({
            type: 'repository.registered',
            workspaceId: workspace.id,
            principalId,
            payload: { repositoryId: repository.id, identity },
          });
        }
      }

      // Catalog relations are replaced as a whole: the manifest is their source of truth.
      this.#db.prepare('DELETE FROM system_components WHERE workspace_id = ?').run(workspace.id);
      // Facts learned by indexing (the package a component publishes) survive a manifest edit.
      const packageNames = new Map(
        (
          this.#db
            .prepare('SELECT id, package_name FROM components WHERE workspace_id = ?')
            .all(workspace.id) as unknown as { id: string; package_name: string | null }[]
        ).map((row) => [row.id, row.package_name]),
      );
      this.#db.prepare('DELETE FROM components WHERE workspace_id = ?').run(workspace.id);
      this.#db.prepare('DELETE FROM systems WHERE workspace_id = ?').run(workspace.id);
      for (const component of workspace.manifest.components) {
        this.#db
          .prepare(
            'INSERT INTO components (workspace_id, id, repository_id, path, kind, package_name) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(
            workspace.id,
            component.id,
            component.repository,
            component.path ?? null,
            component.kind,
            packageNames.get(component.id) ?? null,
          );
      }
      for (const system of workspace.manifest.systems) {
        this.#db.prepare('INSERT INTO systems (workspace_id, id) VALUES (?, ?)').run(workspace.id, system.id);
        for (const componentId of system.components) {
          this.#db
            .prepare('INSERT INTO system_components (workspace_id, system_id, component_id) VALUES (?, ?, ?)')
            .run(workspace.id, system.id, componentId);
        }
      }
    });
    return { changed: true };
  }

  list(workspaceId: Id): RepositoryRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM repositories WHERE workspace_id = ? ORDER BY id')
      .all(workspaceId) as unknown as RepositoryRow[];
    return rows.map(toRecord);
  }

  get(workspaceId: Id, repositoryId: Id): RepositoryRecord {
    const row = this.#db
      .prepare('SELECT * FROM repositories WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, repositoryId) as RepositoryRow | undefined;
    if (!row)
      throw new HdpError('not-found', `repository "${repositoryId}" is not registered in this workspace`);
    return toRecord(row);
  }

  setLifecycle(workspaceId: Id, repositoryId: Id, lifecycle: RepositoryLifecycle): void {
    this.#db
      .prepare('UPDATE repositories SET lifecycle = ? WHERE workspace_id = ? AND id = ?')
      .run(lifecycle, workspaceId, repositoryId);
  }

  /** Systems a repository belongs to, through its components (many-to-many). */
  systemsOf(workspaceId: Id, repositoryId: Id): Id[] {
    const rows = this.#db
      .prepare(
        `SELECT DISTINCT sc.system_id AS id FROM components c
         JOIN system_components sc ON sc.workspace_id = c.workspace_id AND sc.component_id = c.id
         WHERE c.workspace_id = ? AND c.repository_id = ? ORDER BY sc.system_id`,
      )
      .all(workspaceId, repositoryId) as unknown as { id: string }[];
    return rows.map((row) => row.id);
  }

  listSystems(workspaceId: Id): Id[] {
    const rows = this.#db
      .prepare('SELECT id FROM systems WHERE workspace_id = ? ORDER BY id')
      .all(workspaceId) as unknown as {
      id: string;
    }[];
    return rows.map((row) => row.id);
  }

  /**
   * Finds Git repositories under a directory. Discovery only reports what exists: it does not
   * register anything and grants no access (spec §16.2).
   */
  discover(
    workspace: ResolvedWorkspace,
    directory: string,
    principalId: Id,
    maxDepth = 2,
  ): DiscoveredRepository[] {
    const registered = new Map(
      this.list(workspace.id).map((repository) => [repositoryPath(workspace, repository), repository.id]),
    );
    const found: DiscoveredRepository[] = [];
    const visit = (dir: string, depth: number) => {
      if (existsSync(join(dir, '.git'))) {
        const registeredAs = registered.get(dir);
        found.push(registeredAs ? { path: dir, registeredAs } : { path: dir });
        return;
      }
      if (depth >= maxDepth) return;
      for (const entry of readdirSync(dir)) {
        if (entry.startsWith('.') || entry === 'node_modules') continue;
        const child = join(dir, entry);
        if (statSync(child, { throwIfNoEntry: false })?.isDirectory()) visit(child, depth + 1);
      }
    };
    visit(resolve(directory), 0);
    this.#journal.append({
      type: 'repository.discovered',
      workspaceId: workspace.id,
      principalId,
      payload: {
        directory: relative(workspace.root, resolve(directory)) || '.',
        found: found.length,
        unregistered: found.filter((repository) => !repository.registeredAs).length,
      },
    });
    return found.sort((a, b) => a.path.localeCompare(b.path));
  }

  async #identityOf(
    workspace: ResolvedWorkspace,
    repository: { path: string; source?: string | undefined },
  ): Promise<string> {
    const path = repositoryPath(workspace, repository);
    if (existsSync(path) && (await this.#provider.findRoot(path))) return this.#provider.identity(path);
    return `unresolved:${repository.source ?? repository.path}`;
  }
}

function toRecord(row: RepositoryRow): RepositoryRecord {
  const record: RepositoryRecord = {
    id: row.id,
    workspaceId: row.workspace_id,
    identity: row.identity,
    path: row.path,
    revision: row.revision,
    lifecycle: row.lifecycle,
    packs: JSON.parse(row.packs_json) as string[],
  };
  if (row.source) record.source = row.source;
  return record;
}
