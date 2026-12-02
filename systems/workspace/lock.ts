// workspace.lock (spec §16.2): the commits a workspace's moving references resolved to, and
// the digests of its configuration. A run never verifies a moving reference such as `main`.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import {
  type Digest,
  digestOfValue,
  HdpError,
  type Id,
  type ResolvedWorkspace,
} from '../../core/contracts/index.ts';

export const LOCK_FILE = 'workspace.lock';

const lockSchema = z.object({
  lockVersion: z.literal(1),
  workspaceId: z.string(),
  manifestDigest: z.string(),
  harnessLockHash: z.string(),
  repositories: z.record(
    z.string(),
    z.object({ identity: z.string(), revision: z.string(), commitOid: z.string().nullable() }),
  ),
});

export type WorkspaceLock = z.infer<typeof lockSchema>;

export interface LockEntry {
  repositoryId: Id;
  identity: string;
  revision: string;
  /** Commit the repository is at, or null when it is not materialized. */
  commitOid: string | null;
}

export function manifestDigest(workspace: ResolvedWorkspace): Digest {
  return digestOfValue(workspace.manifest);
}

export function buildLock(
  workspace: ResolvedWorkspace,
  entries: LockEntry[],
  harnessLockHash: Digest,
): WorkspaceLock {
  return {
    lockVersion: 1,
    workspaceId: workspace.id,
    manifestDigest: manifestDigest(workspace),
    harnessLockHash,
    repositories: Object.fromEntries(
      [...entries]
        .sort((a, b) => a.repositoryId.localeCompare(b.repositoryId))
        .map((entry) => [
          entry.repositoryId,
          { identity: entry.identity, revision: entry.revision, commitOid: entry.commitOid },
        ]),
    ),
  };
}

export function writeLock(workspace: ResolvedWorkspace, lock: WorkspaceLock): string {
  const path = join(workspace.root, LOCK_FILE);
  writeFileSync(path, stringify(lock));
  return path;
}

export function readLock(workspace: ResolvedWorkspace): WorkspaceLock | undefined {
  const path = join(workspace.root, LOCK_FILE);
  if (!existsSync(path)) return undefined;
  const result = lockSchema.safeParse(parse(readFileSync(path, 'utf8')));
  if (!result.success) throw new HdpError('invalid-config', `${path} is not a valid workspace lock`);
  return result.data;
}

/** What differs between a lock and the present state. An empty list means "in sync". */
export function lockDrift(lock: WorkspaceLock, current: WorkspaceLock): string[] {
  const drift: string[] = [];
  if (lock.manifestDigest !== current.manifestDigest)
    drift.push('workspace.yaml changed since the lock was written');
  if (lock.harnessLockHash !== current.harnessLockHash)
    drift.push('the harness configuration changed since the lock was written');
  for (const [repositoryId, entry] of Object.entries(current.repositories)) {
    const locked = lock.repositories[repositoryId];
    if (!locked) drift.push(`${repositoryId}: not in the lock`);
    else if (locked.commitOid !== entry.commitOid) {
      drift.push(`${repositoryId}: locked at ${short(locked.commitOid)}, now at ${short(entry.commitOid)}`);
    }
  }
  for (const repositoryId of Object.keys(lock.repositories)) {
    if (!current.repositories[repositoryId])
      drift.push(`${repositoryId}: in the lock but no longer in the workspace`);
  }
  return drift;
}

const short = (commitOid: string | null) => (commitOid ? commitOid.slice(0, 12) : 'not materialized');
