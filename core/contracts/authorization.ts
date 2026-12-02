// Authorization contracts (spec §2.2, §9.3, §17.9).
import type { Id, Risk } from './task.ts';

export const ACTIONS = [
  'repository.discover',
  'repository.read',
  'repository.index',
  'repository.materialize',
  'repository.write',
  'repository.branch.create',
  'repository.pr.create',
  'repository.merge',
  'repository.deploy',
  'knowledge.export',
  'learning.use',
  'inference.invoke',
  'task.create',
  'snapshot.create',
  'budget.expand',
  'policy.modify',
  'grant.create',
  'evidence.write',
  'approval.decide',
  'specification.approve',
  'quality.approve',
  'verification.run',
  'dependency.admit',
  'technology.query',
  'artifact.read',
  'tool.call',
  'connection.approve',
  'snippet.approve',
  'knowledge.read',
  'blackboard.write',
  'integration.approve',
  'changeset.manage',
  'extension.manage',
  'dependency.except',
  'batch.manage',
  'skill.promote',
  'memory.promote',
  'meta.use',
  'harness.promote',
  'agent.integrate',
] as const;
export type Action = (typeof ACTIONS)[number];

export interface Principal {
  userId?: Id;
  agentId?: Id;
  taskId?: Id;
}

export interface AuthorizationRequest {
  principal: Principal;
  action: Action;
  /** Resource identifier, e.g. `repository:core`, `provider:claude-code`, `budget:BUD-0001`. */
  resource: string;
  context: {
    workspaceId: Id;
    risk?: Risk;
    environment?: string;
    sourceClassification?: string;
    destination?: string;
    approvalId?: string;
  };
}

export interface AuthorizationDecision {
  allowed: boolean;
  /** Layer that produced the decision: a policy layer name, `grant` or `default-deny`. */
  decidedBy: string;
  reason: string;
}

/** Ordered from highest to lowest authority (spec §2.2). */
export const POLICY_LAYERS = ['kernel', 'organization', 'system', 'repository', 'module', 'task'] as const;
export type PolicyLayerName = (typeof POLICY_LAYERS)[number];

export interface PolicyRule {
  id: string;
  effect: 'deny' | 'allow';
  /** Exact action or prefix pattern ending in `*`, e.g. `repository.*`. */
  action: string;
  /** Exact resource or prefix pattern ending in `*`. */
  resource: string;
  /** Restricts the rule to a kind of principal. */
  principalKind?: 'user' | 'agent';
  reason: string;
}

export interface PolicyLayer {
  name: PolicyLayerName;
  version: string;
  rules: PolicyRule[];
}

export interface CapabilityGrant {
  id: Id;
  workspaceId: Id;
  principalKind: 'user' | 'agent' | 'task';
  principalId: Id;
  action: Action;
  resource: string;
  grantedBy: Id;
  createdAt: string;
  revokedAt?: string;
}
