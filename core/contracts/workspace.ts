// Workspace, repository and snapshot contracts (spec §4.2, §16.2, §16.3).
import { z } from 'zod';
import type { Digest, Id } from './task.ts';

const idSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'ids may contain letters, digits, dot, dash and underscore');

export const repositoryManifestSchema = z.object({
  id: idSchema,
  /** Remote URL or local location. A reference only: never a permission or a credential. */
  source: z.string().min(1).optional(),
  path: z.string().min(1),
  revision: z.string().min(1).default('HEAD'),
  packs: z.array(z.string()).default([]),
});

export const componentManifestSchema = z.object({
  id: idSchema,
  repository: idSchema,
  path: z.string().optional(),
});

export const systemManifestSchema = z.object({
  id: idSchema,
  components: z.array(idSchema).default([]),
});

export const workspaceManifestSchema = z
  .object({
    apiVersion: z.literal('hdp.io/v1'),
    kind: z.literal('EngineeringWorkspace'),
    metadata: z.object({ id: idSchema }),
    harness: z
      .object({ architectureVersion: z.string().optional(), profile: z.string().optional() })
      .optional(),
    repositories: z.array(repositoryManifestSchema).default([]),
    components: z.array(componentManifestSchema).default([]),
    systems: z.array(systemManifestSchema).default([]),
    knowledge: z.object({ sources: z.array(z.string()).default([]) }).optional(),
    execution: z.record(z.string(), z.unknown()).optional(),
    resources: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((manifest, ctx) => {
    const duplicate = (items: { id: string }[], what: string) => {
      const seen = new Set<string>();
      for (const item of items) {
        if (seen.has(item.id)) ctx.addIssue({ code: 'custom', message: `duplicate ${what} id "${item.id}"` });
        seen.add(item.id);
      }
    };
    duplicate(manifest.repositories, 'repository');
    duplicate(manifest.components, 'component');
    duplicate(manifest.systems, 'system');
    const repositoryIds = new Set(manifest.repositories.map((r) => r.id));
    const componentIds = new Set(manifest.components.map((c) => c.id));
    for (const component of manifest.components) {
      if (!repositoryIds.has(component.repository)) {
        ctx.addIssue({
          code: 'custom',
          message: `component "${component.id}" references unknown repository "${component.repository}"`,
        });
      }
    }
    for (const system of manifest.systems) {
      for (const componentId of system.components) {
        if (!componentIds.has(componentId)) {
          ctx.addIssue({
            code: 'custom',
            message: `system "${system.id}" references unknown component "${componentId}"`,
          });
        }
      }
    }
  });

export type WorkspaceManifest = z.infer<typeof workspaceManifestSchema>;
export type RepositoryManifest = z.infer<typeof repositoryManifestSchema>;

/** How the workspace was resolved. `empty` and `single` are the fast paths (K-13). */
export type WorkspaceMode = 'empty' | 'single' | 'manifest';

export interface ResolvedWorkspace {
  id: Id;
  mode: WorkspaceMode;
  /** Directory that anchors relative repository paths. */
  root: string;
  manifestPath?: string;
  manifest: WorkspaceManifest;
}

/** Lifecycle of repository content. Independent from authorization and from evidence. */
export type RepositoryLifecycle = 'discovered' | 'registered' | 'indexed' | 'materialized';

export interface RepositoryRecord {
  id: Id;
  workspaceId: Id;
  /** Stable identity, independent from path and branch. */
  identity: string;
  source?: string;
  path: string;
  revision: string;
  lifecycle: RepositoryLifecycle;
  packs: string[];
}

export interface SnapshotRepositoryEntry {
  /** Full Git object id. */
  commitOid: string;
  treeDigest?: Digest;
  /** Digest of uncommitted content (tracked diff plus relevant untracked files). */
  overlayDigest?: Digest;
  role: 'read-only' | 'writable';
}

export interface WorkspaceSnapshot {
  id: Id;
  workspaceId: Id;
  repositories: Record<Id, SnapshotRepositoryEntry>;
  contractDigests: Record<Id, Digest>;
  harnessLockHash: Digest;
  graphHash: Digest;
  environmentRefs: string[];
  snapshotHash: Digest;
  createdAt: string;
}
