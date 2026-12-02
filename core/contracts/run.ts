// Adaptive runtime contracts (spec §4.2, §8, §9.1). A run is the durable execution of a task:
// it can stop, be resumed, and its terminal state is decided from evidence, not from what an
// agent says.
import type { Digest, Id, RepositoryScope } from './task.ts';

export type RunStatus =
  | 'pending'
  | 'initializing'
  | 'ready'
  | 'implementing'
  | 'verifying'
  | 'repairing'
  | 'awaiting_approval'
  | 'completed'
  | 'blocked'
  | 'failed'
  | 'cancelled';

export const TERMINAL_STATUSES: RunStatus[] = ['completed', 'failed', 'cancelled'];

/** Allowed transitions. Anything else is a programming error, not a state. */
export const RUN_TRANSITIONS: Record<RunStatus, RunStatus[]> = {
  pending: ['initializing', 'cancelled'],
  initializing: ['ready', 'blocked', 'cancelled'],
  ready: ['implementing', 'verifying', 'blocked', 'cancelled'],
  implementing: ['verifying', 'blocked', 'cancelled'],
  verifying: ['repairing', 'awaiting_approval', 'completed', 'blocked', 'cancelled'],
  repairing: ['implementing', 'blocked', 'cancelled'],
  awaiting_approval: ['completed', 'blocked', 'cancelled'],
  // A blocked run continues only after its cause is resolved or newly authorized.
  blocked: ['ready', 'verifying', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
};

export type StrategyMode = 'deterministic' | 'direct' | 'planned';

export interface ExecutionStrategy {
  mode: StrategyMode;
  /** Repairs allowed after the first attempt. */
  maxRepairs: number;
  approval: 'none' | 'final';
  /** Why this strategy, in terms a person can check. */
  reason: string;
  /** One attempt: no plan for a single repository, no repairs, no escalation to a larger model. */
  economical?: boolean;
}

export interface PlanStep {
  id: string;
  objective: string;
  dependencies: string[];
  repositoryScope: Pick<RepositoryScope, 'write'>;
  acceptanceIds: string[];
  status: 'pending' | 'done';
}

export interface ExecutionPlan {
  taskId: Id;
  revision: number;
  assumptions: string[];
  steps: PlanStep[];
}

/** A change proposed by an agent. The runtime decides whether it is applied. */
export interface AgentEdit {
  repositoryId: Id;
  path: string;
  /** New full content of the file; `null` deletes it. */
  content: string | null;
}

export type StopReason =
  | 'verified'
  | 'repeated-failure'
  | 'oscillation'
  | 'no-progress'
  | 'repair-limit'
  | 'budget-exhausted'
  | 'verification-unavailable'
  | 'provider-error'
  | 'invalid-plan'
  | 'preflight'
  | 'cancelled';

export interface AttemptRecord {
  attempt: number;
  model?: string;
  /** Digest of the candidate content per repository after the attempt. */
  candidates: Record<Id, Digest>;
  /** Digest of the set of blocking findings: equal digests mean the same failure. */
  findingsFingerprint: Digest;
  blockingFindings: number;
  verificationId?: Id;
  verificationStatus?: 'passed' | 'failed' | 'error';
  appliedEdits: number;
  rejectedEdits: { repositoryId: Id; path: string; reason: string }[];
}

export interface EngineeringRun {
  id: Id;
  taskId: Id;
  workspaceId: Id;
  status: RunStatus;
  /** Incremented on every persisted change. Writers must present the revision they read. */
  revision: number;
  attempt: number;
  strategy: ExecutionStrategy;
  provider: string;
  plan?: ExecutionPlan;
  attempts: AttemptRecord[];
  /** Model the run escalated to, once, after repeated failure. */
  escalatedTo?: string;
  stopReason?: StopReason;
  stopDetail?: string;
  /** Next concrete action for whoever continues the run. */
  nextAction?: string;
  /** Files the agent has changed so far, per repository. */
  editedFiles: Record<Id, string[]>;
  /** Isolated copy of each repository where the candidate is built. */
  workspaces: Record<Id, string>;
  baselines: Record<Id, string>;
  patchRefs: Record<Id, Digest>;
  approval?: { decidedBy: Id; decidedAt: string; candidates: Record<Id, Digest> };
  createdAt: string;
  updatedAt: string;
}
