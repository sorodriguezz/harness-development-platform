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
  | 'evaluation.recorded';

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
