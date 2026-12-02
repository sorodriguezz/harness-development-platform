// Domain event envelope (spec §4.3). Events record observable actions, decisions, usage and
// evidence. They never carry secrets or hidden model reasoning.
import type { Id } from './task.ts';

export const EVENT_SCHEMA_VERSION = 1;

export type EventType =
  | 'workspace.resolved'
  | 'repository.registered'
  | 'repository.discovered'
  | 'grant.created'
  | 'authorization.allowed'
  | 'authorization.denied'
  | 'task.created'
  | 'task.classified'
  | 'task.cancelled'
  | 'scope.approved'
  | 'snapshot.created'
  | 'budget.allocated'
  | 'budget.resized'
  | 'budget.expanded'
  | 'budget.blocked'
  | 'budget.reserved'
  | 'budget.denied'
  | 'budget.settled'
  | 'budget.released'
  | 'budget.uncertain'
  | 'budget.overrun'
  | 'inference.rejected'
  | 'inference.started'
  | 'inference.completed'
  | 'inference.failed'
  | 'evaluation.recorded'
  | 'specification.approved'
  | 'quality.approved'
  | 'verification.started'
  | 'verification.passed'
  | 'verification.failed'
  | 'verification.error'
  | 'repository.materialized'
  | 'system.discovered'
  | 'contract.changed'
  | 'workspace.locked'
  | 'snapshot.restored'
  | 'dependency.admitted'
  | 'dependency.rejected'
  | 'dependency.blocked'
  | 'technology.scanned'
  | 'technology.impact-assessed'
  | 'sbom.generated'
  | 'dependency.exception-approved'
  | 'dependency.exception-revoked'
  | 'batch.planned'
  | 'batch.cohort-applied'
  | 'batch.blocked'
  | 'batch.completed'
  | 'batch.delivered'
  | 'context.assembled'
  | 'context.compacted'
  | 'artifact.read'
  | 'run.created'
  | 'run.transition'
  | 'strategy.selected'
  | 'plan.created'
  | 'plan.rejected'
  | 'agent.edits'
  | 'strategy.escalated'
  | 'checkpoint.created'
  | 'approval.decided'
  | 'delivery.applied'
  | 'connection.approved'
  | 'connection.changed'
  | 'tool.called'
  | 'tool.rejected'
  | 'code.executed'
  | 'operation.reconciled'
  | 'snippet.proposed'
  | 'snippet.approved'
  | 'snippet.invalidated'
  | 'knowledge.indexed'
  | 'dag.derived'
  | 'blackboard.written'
  | 'integration.approved'
  | 'system.verified'
  | 'changeset.created'
  | 'changeset.transition'
  | 'changeset.operation'
  | 'changeset.approved'
  | 'extension.enabled'
  | 'extension.disabled'
  | 'extension.failed'
  | 'pack.installed'
  | 'pack.removed'
  | 'policy.added'
  | 'skill.added'
  | 'harness.locked'
  | 'harness.exported'
  | 'harness.imported'
  | 'learning.permission-changed'
  | 'learning.experience-collected'
  | 'learning.dataset-built'
  | 'skill.candidate-created'
  | 'skill.candidate-rejected'
  | 'skill.evaluated'
  | 'skill.promoted'
  | 'skill.rolled-back'
  | 'skill.status-changed'
  | 'memory.recorded'
  | 'memory.status-changed'
  | 'memory.promoted'
  | 'knowledge.refreshed'
  | 'experiment.registered'
  | 'experiment.evaluated'
  | 'harness.promoted'
  | 'harness.rolled-back'
  | 'incident.imported'
  | 'incident.status-changed'
  | 'maintenance.cleaned'
  | 'state.backed-up'
  | 'audit.completed';

export interface EventInput {
  type: EventType;
  workspaceId: Id;
  principalId: Id;
  taskId?: Id;
  runId?: Id;
  snapshotId?: Id;
  correlationId?: Id;
  causationId?: Id;
  payload: Record<string, unknown>;
}

export interface EventEnvelope extends EventInput {
  eventId: Id;
  schemaVersion: number;
  occurredAt: string;
  sequence: number;
}
