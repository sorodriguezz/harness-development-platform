// Engineering Workspace resolution (spec §16.1, §16.2). One contract for three cases:
//   empty    — no repository at all (R0: conceptual analysis)
//   single   — a lone repository, inferred without any manifest (fast path, K-13)
//   manifest — N repositories declared in workspace.yaml
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parse, parseDocument, stringify } from 'yaml';
import {
  digestOf,
  HdpError,
  type RepositoryManifest,
  type RepositoryProvider,
  type ResolvedWorkspace,
  type WorkspaceManifest,
  workspaceManifestSchema,
} from '../../core/contracts/index.ts';

export const MANIFEST_FILE = 'workspace.yaml';

export function sanitizeId(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  return cleaned || 'workspace';
}

export function parseManifest(text: string, path: string): WorkspaceManifest {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw new HdpError('invalid-config', `cannot parse ${path}: ${(error as Error).message}`);
  }
  const result = workspaceManifestSchema.safeParse(raw);
  if (!result.success) {
    throw new HdpError('invalid-config', `invalid workspace manifest (${path})`, {
      issues: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    });
  }
  return result.data;
}

function findManifest(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    const candidate = join(dir, MANIFEST_FILE);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function emptyManifest(id: string, repositories: RepositoryManifest[] = []): WorkspaceManifest {
  return {
    apiVersion: 'hdp.io/v1',
    kind: 'EngineeringWorkspace',
    metadata: { id },
    repositories,
    components: [],
    systems: [],
    relationships: [],
    contracts: [],
  };
}

export async function resolveWorkspace(
  cwd: string,
  repositories: RepositoryProvider,
): Promise<ResolvedWorkspace> {
  const manifestPath = findManifest(cwd);
  if (manifestPath) {
    const manifest = parseManifest(readFileSync(manifestPath, 'utf8'), manifestPath);
    return {
      id: manifest.metadata.id,
      mode: 'manifest',
      root: dirname(manifestPath),
      manifestPath,
      manifest,
    };
  }

  const repositoryRoot = await repositories.findRoot(cwd);
  if (repositoryRoot) {
    const identity = await repositories.identity(repositoryRoot);
    const id = `ws-${digestOf(identity).slice('sha256:'.length, 'sha256:'.length + 12)}`;
    const repository: RepositoryManifest = {
      id: sanitizeId(basename(repositoryRoot)),
      path: '.',
      revision: 'HEAD',
      packs: [],
    };
    return { id, mode: 'single', root: repositoryRoot, manifest: emptyManifest(id, [repository]) };
  }

  const root = realpathSync(resolve(cwd));
  const id = `ws-${digestOf(`path:${root}`).slice('sha256:'.length, 'sha256:'.length + 12)}`;
  return { id, mode: 'empty', root, manifest: emptyManifest(id) };
}

/** Creates a workspace.yaml. Refuses to overwrite an existing one. */
export function initWorkspace(dir: string, id?: string): string {
  const path = join(resolve(dir), MANIFEST_FILE);
  if (existsSync(path)) throw new HdpError('conflict', `${path} already exists`);
  const manifest = {
    apiVersion: 'hdp.io/v1',
    kind: 'EngineeringWorkspace',
    metadata: { id: sanitizeId(id ?? basename(resolve(dir))) },
    repositories: [],
    components: [],
    systems: [],
  };
  writeFileSync(path, stringify(manifest));
  return path;
}

/** Appends a repository to the manifest, preserving the rest of the file as written. */
export function addRepositoryToManifest(manifestPath: string, repository: RepositoryManifest): void {
  const text = readFileSync(manifestPath, 'utf8');
  const current = parseManifest(text, manifestPath);
  if (current.repositories.some((existing) => existing.id === repository.id)) {
    throw new HdpError('conflict', `repository "${repository.id}" is already registered`);
  }
  const document = parseDocument(text);
  const entry: Record<string, unknown> = {
    id: repository.id,
    path: repository.path,
    revision: repository.revision,
  };
  if (repository.source) entry.source = repository.source;
  if (repository.packs.length) entry.packs = repository.packs;
  if (document.has('repositories') && document.get('repositories')) document.addIn(['repositories'], entry);
  else document.set('repositories', [entry]);
  const updated = document.toString();
  parseManifest(updated, manifestPath);
  writeFileSync(manifestPath, updated);
}

/**
 * Runtime state lives outside the workspace tree, out of reach of an agent whose write scope
 * is the repositories (spec §20.2). `HDP_STATE_DIR` overrides the location.
 */
export function stateDirFor(workspaceId: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = env.HDP_STATE_DIR ?? join(env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'hdp');
  return join(base, sanitizeId(workspaceId));
}

export function repositoryPath(workspace: ResolvedWorkspace, repository: { path: string }): string {
  return resolve(workspace.root, repository.path);
}
