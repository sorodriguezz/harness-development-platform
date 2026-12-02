// Authority composition (spec §2.2, §17.9). Authority does not depend on prompt order:
// decisions are computed here, outside any model.
import {
  type Action,
  type AuthorizationDecision,
  type AuthorizationRequest,
  type CapabilityGrant,
  POLICY_LAYERS,
  type PolicyLayer,
  type PolicyRule,
  type Principal,
} from '../contracts/index.ts';

export function principalKind(principal: Principal): 'user' | 'agent' {
  return principal.agentId ? 'agent' : 'user';
}

export function principalId(principal: Principal): string {
  return principal.agentId ?? principal.userId ?? 'anonymous';
}

function matches(pattern: string, value: string): boolean {
  return pattern.endsWith('*') ? value.startsWith(pattern.slice(0, -1)) : pattern === value;
}

function ruleApplies(rule: PolicyRule, request: AuthorizationRequest): boolean {
  if (rule.principalKind && rule.principalKind !== principalKind(request.principal)) return false;
  return matches(rule.action, request.action) && matches(rule.resource, request.resource);
}

/** Actions an agent can never perform on its own task, regardless of grants (K-04, K-08). */
const AGENT_FORBIDDEN: Action[] = [
  'policy.modify',
  'grant.create',
  'budget.expand',
  'evidence.write',
  'approval.decide',
  'specification.approve',
  'quality.approve',
  'connection.approve',
  'snippet.approve',
  'integration.approve',
  'extension.manage',
  'dependency.except',
  'batch.manage',
  'learning.use',
  'skill.promote',
  'memory.promote',
  'meta.use',
  'harness.promote',
  'agent.integrate',
  'repository.merge',
  'repository.deploy',
];

/** Non-configurable kernel layer. Extensions, repositories and tasks cannot weaken it. */
export const KERNEL_LAYER: PolicyLayer = {
  name: 'kernel',
  version: '1',
  rules: AGENT_FORBIDDEN.map((action) => ({
    id: `kernel.agent-cannot.${action}`,
    effect: 'deny' as const,
    action,
    resource: '*',
    principalKind: 'agent' as const,
    reason: `agents cannot perform ${action} on their own authority`,
  })),
};

export interface AuthorizationInputs {
  layers: PolicyLayer[];
  grants: CapabilityGrant[];
}

/**
 * Effective permission must satisfy every applicable layer:
 *  1. A `deny` in any layer wins. Lower layers can only restrict, never relax.
 *  2. Otherwise an explicit grant, or an `allow` rule from the kernel or organization layer,
 *     is required.
 *  3. Otherwise the request is denied by default.
 * Allow rules in lower layers (system, repository, module, task) are ignored on purpose: a
 * repository must not be able to grant itself permissions through its own files.
 */
export function evaluateAuthorization(
  request: AuthorizationRequest,
  inputs: AuthorizationInputs,
): AuthorizationDecision {
  const ordered = [...inputs.layers].sort(
    (a, b) => POLICY_LAYERS.indexOf(a.name) - POLICY_LAYERS.indexOf(b.name),
  );

  for (const layer of ordered) {
    const denial = layer.rules.find((rule) => rule.effect === 'deny' && ruleApplies(rule, request));
    if (denial) return { allowed: false, decidedBy: `${layer.name}:${denial.id}`, reason: denial.reason };
  }

  const grant = inputs.grants.find((candidate) => grantApplies(candidate, request));
  if (grant)
    return { allowed: true, decidedBy: `grant:${grant.id}`, reason: `granted by ${grant.grantedBy}` };

  for (const layer of ordered) {
    if (layer.name !== 'kernel' && layer.name !== 'organization') continue;
    const allow = layer.rules.find((rule) => rule.effect === 'allow' && ruleApplies(rule, request));
    if (allow) return { allowed: true, decidedBy: `${layer.name}:${allow.id}`, reason: allow.reason };
  }

  return {
    allowed: false,
    decidedBy: 'default-deny',
    reason: `no grant authorizes ${request.action} on ${request.resource}`,
  };
}

function grantApplies(grant: CapabilityGrant, request: AuthorizationRequest): boolean {
  if (grant.revokedAt) return false;
  if (grant.workspaceId !== request.context.workspaceId) return false;
  if (grant.action !== request.action || !matches(grant.resource, request.resource)) return false;
  const { principal } = request;
  if (grant.principalKind === 'task') return principal.taskId === grant.principalId;
  if (grant.principalKind === 'agent') return principal.agentId === grant.principalId;
  // A grant to a user does not extend to an agent acting inside one of that user's tasks:
  // agents need a task- or agent-scoped grant.
  return !principal.agentId && principal.userId === grant.principalId;
}
