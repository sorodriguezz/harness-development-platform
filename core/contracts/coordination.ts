// Cross-repository coordination contracts (spec §17). Git offers no transaction across
// repositories, so nothing here pretends to be one: a change set is a set of independent
// operations, each with its own recorded state, that can end partially applied.
import type { Digest, Id } from './task.ts';

// ---- Dependency DAG (§17.2) -----------------------------------------------------------

export type DagNodeKind = 'contract' | 'implementation' | 'group' | 'integration';

export interface DagNode {
  id: string;
  kind: DagNodeKind;
  objective: string;
  dependencies: string[];
  /** Repositories the node may write. Empty for a node that only verifies. */
  repositories: Id[];
  contractId?: Id;
  /** Why the node exists or has this shape, in terms a person can check. */
  reason: string;
}

export interface DependencyDag {
  nodes: DagNode[];
  /** Repository-level dependencies used to order the nodes: `from` needs `to` first. */
  edges: { from: Id; to: Id; because: string }[];
  /** What the graph could not tell. Never read as "no dependency". */
  unknowns: string[];
}

// ---- Blackboard (§17.3) ---------------------------------------------------------------

export type BlackboardOwner = 'coordinator' | 'user' | 'agent';

export interface BlackboardEntry {
  scope: Id;
  key: string;
  value: unknown;
  /** Incremented on every write. A writer presents the version it read. */
  version: number;
  owner: BlackboardOwner;
  writtenBy: Id;
  updatedAt: string;
}

// ---- Contract compatibility (§17.4) ---------------------------------------------------

export type ChangeClass = 'breaking' | 'non-breaking' | 'unknown';

export interface ContractChange {
  class: ChangeClass;
  /** Stable rule identifier, e.g. `operation-removed`. */
  rule: string;
  /** Where in the contract, e.g. `GET /reservations/{id}`. */
  location: string;
  message: string;
}

export type CompatibilityStatus = 'passed' | 'incompatible' | 'unknown';

/** One consumer against one version of a contract. `unknown` is never `passed`. */
export interface CompatibilityCell {
  contractId: Id;
  consumer: Id;
  consumerRepositoryId: Id;
  /** Exact content the consumer was evaluated at. */
  consumerRef: string;
  contractVersion: string;
  contractDigest: Digest;
  status: CompatibilityStatus;
  reasons: string[];
}

// ---- System verification (§17.7) ------------------------------------------------------

export type SystemCheckStatus = 'passed' | 'failed' | 'error' | 'blocked' | 'not-run';

export interface SystemCheckResult {
  id: string;
  level: 'repository' | 'contract' | 'integration';
  status: SystemCheckStatus;
  repositories: Id[];
  detail: string;
  evidenceRefs: Digest[];
  durationMs: number;
}

/** What one repository contributes to the composition that was evaluated. */
export interface CompositionEntry {
  role: 'candidate' | 'baseline';
  /** Full Git object id. For a candidate, the commit HDP made in its own isolated copy. */
  commitOid: string;
  /** Digest of exactly the content that was evaluated. Not a Git object id. */
  treeDigest: Digest;
  /** Branch the change targets, and where that branch was when the composition was taken. */
  targetBranch: string;
  targetHeadOid: string;
}

export interface SystemEvidencePackage {
  id: Id;
  changeSetId: Id;
  taskId: Id;
  workspaceId: Id;
  status: 'passed' | 'failed' | 'error';
  composition: Record<Id, CompositionEntry>;
  /** Digest of the composition: the identity of what the evidence is about. */
  compositionDigest: Digest;
  workspaceSnapshotId?: Id;
  contracts: { id: Id; baselineDigest: Digest; candidateDigest: Digest; changes: ContractChange[] }[];
  matrix: CompatibilityCell[];
  checks: SystemCheckResult[];
  /** Verification report of the task, per repository checks included. */
  verificationId?: Id;
  integrationProfileDigest?: Digest;
  graphCoverage: { indexed: Id[]; notIndexed: Id[] };
  /** What was simulated or could not be established. */
  uncertainties: string[];
  ledger: { consumedTokens: number; uncertainTokens: number; limitTokens: number };
  createdAt: string;
}

// ---- System Change Set (§17.5) --------------------------------------------------------

export type ChangeSetStatus =
  | 'prepared'
  | 'verified'
  | 'awaiting_approval'
  | 'publishing'
  | 'partially_applied'
  | 'reconciling'
  | 'completed'
  | 'blocked'
  | 'failed';

export const CHANGE_SET_TRANSITIONS: Record<ChangeSetStatus, ChangeSetStatus[]> = {
  prepared: ['verified', 'awaiting_approval', 'blocked', 'failed'],
  awaiting_approval: ['verified', 'blocked', 'failed'],
  verified: ['publishing', 'blocked', 'awaiting_approval', 'failed'],
  publishing: ['completed', 'partially_applied', 'blocked'],
  partially_applied: ['reconciling'],
  reconciling: ['publishing', 'partially_applied', 'completed', 'failed'],
  // A blocked change set continues only after it is verified again. `failed` is where an
  // abandoned change set ends, after what it had published was withdrawn.
  blocked: ['verified', 'awaiting_approval', 'failed'],
  completed: [],
  failed: [],
};

export type OperationState =
  | 'pending'
  | 'executing'
  | 'succeeded'
  | 'failed'
  | 'uncertain'
  | 'compensating'
  | 'compensated';

export type ChangeOperationKind = 'branch.push' | 'change.create';

/** One external effect of a change set, recorded before it is attempted. */
export interface ChangeOperation {
  id: string;
  kind: ChangeOperationKind;
  repositoryId: Id;
  idempotencyKey: string;
  /** Where the target branch must be for the operation to be valid. */
  expectedBase: string;
  /** Commit the operation publishes. */
  expectedHead: string;
  status: OperationState;
  attempts: number;
  externalRef?: string;
  error?: string;
  updatedAt: string;
}

export interface RepositoryChange {
  repositoryId: Id;
  /** Branch the change is published on. */
  branch: string;
  targetBranch: string;
  baseCommitOid: string;
  commitOid: string;
  treeDigest: Digest;
  /** Repositories whose change must be published first. */
  dependsOn: Id[];
  files: string[];
  changeRef?: string;
}

export interface SystemChangeSet {
  id: Id;
  taskId: Id;
  runId: Id;
  workspaceId: Id;
  status: ChangeSetStatus;
  /** Incremented on every persisted change. Writers must present the revision they read. */
  revision: number;
  title: string;
  changes: RepositoryChange[];
  /** Repositories evaluated together with the changes, unmodified, at their baseline. */
  baselines: Record<Id, CompositionEntry>;
  delivery: { strategy: DeliveryStrategy; phase?: DeliveryPhase; automaticMerge: false };
  operations: ChangeOperation[];
  evidenceId?: Id;
  /** Composition the latest evidence is about. */
  verifiedCompositionDigest?: Digest;
  approval?: {
    decidedBy: Id;
    decidedAt: string;
    compositionDigest: Digest;
    evidenceId: Id;
    /** The approver accepted that consumers outside the workspace cannot be known. */
    acknowledgedUnknownConsumers?: boolean;
  };
  blockedReason?: string;
  /** Next concrete action for whoever continues. */
  nextAction?: string;
  createdAt: string;
  updatedAt: string;
}

export type DeliveryStrategy = 'coordinated-change' | 'expand-migrate-contract';
/** Phase of a parallel change (§17.6): add compatibly, move consumers, then remove. */
export type DeliveryPhase = 'expand' | 'migrate' | 'contract';

// ---- Change host port -----------------------------------------------------------------

export interface ChangeRequestInput {
  idempotencyKey: string;
  repositoryId: Id;
  /** Location of the repository as the host knows it. */
  repository: string;
  sourceBranch: string;
  targetBranch: string;
  headOid: string;
  baseOid: string;
  title: string;
  body: string;
}

export interface ChangeRequestRecord {
  ref: string;
  idempotencyKey: string;
  repositoryId: Id;
  sourceBranch: string;
  targetBranch: string;
  headOid: string;
  state: 'open' | 'closed';
  url?: string;
}

/**
 * Where review requests (pull requests) live. Creating one is a publication, never an
 * approval, a merge or a deployment. `find` lets an operation whose answer was lost be
 * reconciled instead of repeated.
 */
export interface ChangeHost {
  readonly id: string;
  /** What kind of place this is, so a report never presents a local record as a remote one. */
  readonly kind: 'local' | 'remote';
  create(input: ChangeRequestInput, signal?: AbortSignal): Promise<ChangeRequestRecord>;
  find(idempotencyKey: string): Promise<ChangeRequestRecord | undefined>;
  close(ref: string, reason: string): Promise<void>;
  list(): Promise<ChangeRequestRecord[]>;
}

/**
 * Failure of a change host. `rejected` means the host refused and nothing was created, so
 * retrying is safe. Any other error leaves the outcome unknown and must be reconciled.
 */
export class ChangeHostError extends Error {
  readonly outcome: 'rejected' | 'unknown';

  constructor(outcome: 'rejected' | 'unknown', message: string) {
    super(message);
    this.name = 'ChangeHostError';
    this.outcome = outcome;
  }
}
