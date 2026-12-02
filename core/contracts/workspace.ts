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
  /** Directory of the component inside its repository. Several components may share one. */
  path: z.string().optional(),
  kind: z.enum(['service', 'application', 'library', 'infrastructure', 'tests', 'other']).default('other'),
});

export const RELATIONSHIP_TYPES = [
  'imports',
  'calls',
  'provides-api',
  'consumes-api',
  'publishes-event',
  'consumes-event',
  'reads-database',
  'owns-schema',
  'generates-client',
  'deploys',
  'tested-by',
  'owned-by',
  'belongs-to',
  'depends-on',
] as const;
export type RelationshipType = (typeof RELATIONSHIP_TYPES)[number];

/** A relationship the user declares because it cannot be detected, or to confirm it. */
export const relationshipManifestSchema = z.object({
  from: idSchema,
  to: idSchema,
  type: z.enum(RELATIONSHIP_TYPES),
  contract: idSchema.optional(),
});

export const CONTRACT_TYPES = [
  'openapi',
  'graphql',
  'protobuf',
  'event',
  'database',
  'package',
  'configuration',
  'infrastructure',
  'behavior',
] as const;
export type ContractType = (typeof CONTRACT_TYPES)[number];

export const contractManifestSchema = z.object({
  id: idSchema,
  type: z.enum(CONTRACT_TYPES),
  /** Component that provides the contract. */
  provider: idSchema,
  /** File of the contract, relative to the provider's repository. */
  source: z.string().min(1),
  version: z.string().optional(),
  /** Components known to consume it. Known consumers are never assumed to be all consumers. */
  consumers: z.array(idSchema).default([]),
  compatibilityPolicy: z.enum(['backward', 'forward', 'full', 'explicit-migration']).default('backward'),
});

/**
 * A check that runs several repositories together, in an ephemeral directory that holds the
 * exact content of each (spec §17.7). Its command is run only after a person approved it.
 */
export const integrationCheckSchema = z.object({
  id: idSchema,
  /** Shell command line. It runs in a directory with one sub-directory per repository. */
  command: z.string().min(1),
  /** Repositories the check needs. It applies to a change that touches any of them. */
  repositories: z.array(idSchema).min(1),
  provides: z.array(z.string()).default([]),
  timeoutSeconds: z.number().int().positive().max(3600).default(120),
});
export type IntegrationCheck = z.infer<typeof integrationCheckSchema>;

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
    relationships: z.array(relationshipManifestSchema).default([]),
    contracts: z.array(contractManifestSchema).default([]),
    knowledge: z.object({ sources: z.array(z.string()).default([]) }).optional(),
    integration: z.object({ checks: z.array(integrationCheckSchema).default([]) }).optional(),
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
    duplicate(manifest.contracts, 'contract');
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
    const requireComponent = (componentId: string, where: string) => {
      if (!componentIds.has(componentId)) {
        ctx.addIssue({ code: 'custom', message: `${where} references unknown component "${componentId}"` });
      }
    };
    const contractIds = new Set(manifest.contracts.map((contract) => contract.id));
    for (const relationship of manifest.relationships) {
      requireComponent(relationship.from, 'relationship');
      requireComponent(relationship.to, 'relationship');
      if (relationship.contract && !contractIds.has(relationship.contract)) {
        ctx.addIssue({
          code: 'custom',
          message: `relationship references unknown contract "${relationship.contract}"`,
        });
      }
    }
    for (const contract of manifest.contracts) {
      requireComponent(contract.provider, `contract "${contract.id}"`);
      for (const consumer of contract.consumers) requireComponent(consumer, `contract "${contract.id}"`);
    }
    duplicate(manifest.integration?.checks ?? [], 'integration check');
    for (const check of manifest.integration?.checks ?? []) {
      for (const repositoryId of check.repositories) {
        if (!repositoryIds.has(repositoryId)) {
          ctx.addIssue({
            code: 'custom',
            message: `integration check "${check.id}" references unknown repository "${repositoryId}"`,
          });
        }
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
export type ComponentManifest = z.infer<typeof componentManifestSchema>;
export type ContractManifest = z.infer<typeof contractManifestSchema>;

export type RelationshipEvidenceKind = 'declared' | 'static' | 'runtime' | 'inferred';
export type RelationshipStatus = 'verified' | 'inferred' | 'stale' | 'conflicting';

export interface RelationshipEvidence {
  kind: RelationshipEvidenceKind;
  sourceRef: string;
  repositoryId?: Id;
  commitOid?: string;
  observedAt: string;
}

/** A typed relationship between components, with where the knowledge comes from. */
export interface SystemRelationship {
  id: Id;
  sourceComponent: Id;
  targetComponent: Id;
  type: RelationshipType;
  contractId?: Id;
  evidence: RelationshipEvidence[];
  status: RelationshipStatus;
}

export interface SystemContract {
  id: Id;
  type: ContractType;
  version: string;
  contentHash: Digest;
  provider: { componentId: Id; repositoryId: Id };
  consumers: Id[];
  sourceRef: string;
  compatibilityPolicy: 'backward' | 'forward' | 'full' | 'explicit-migration';
}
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
  /** Digest of the exact file content of the repository when it was frozen. */
  treeDigest?: Digest;
  /** Digest of uncommitted content (tracked diff plus relevant untracked files). */
  overlayDigest?: Digest;
  role: 'read-only' | 'writable';
}

export interface WorkspaceSnapshot {
  id: Id;
  workspaceId: Id;
  /** `baseline`: the state a task starts from. `candidate`: the result verified together. */
  kind: 'baseline' | 'candidate';
  taskId?: Id;
  repositories: Record<Id, SnapshotRepositoryEntry>;
  contractDigests: Record<Id, Digest>;
  harnessLockHash: Digest;
  graphHash: Digest;
  environmentRefs: string[];
  snapshotHash: Digest;
  createdAt: string;
}
