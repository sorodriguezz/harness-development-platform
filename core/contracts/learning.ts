// Learning contracts (spec §11): versions of a skill and their lifecycle, memory with
// namespaces and provenance, experiences collected from runs, the optimizer port and the
// evaluation a candidate must pass before a person may promote it.
import type { Digest, Id, Risk, TaskCategory } from './task.ts';

export type SkillVersionStatus =
  | 'candidate'
  | 'validated'
  | 'active'
  | 'stale'
  | 'quarantined'
  | 'deprecated'
  | 'archived';

/** One version of a skill, with its exact content kept apart from the working files. */
export interface SkillVersionRecord {
  id: Id;
  workspaceId: Id;
  skillId: string;
  version: string;
  status: SkillVersionStatus;
  statusReason?: string;
  /** Digest of SKILL.md and manifest.yaml, as the registry computes it. */
  digest: Digest;
  /** Artifact with both files. */
  contentRef: Digest;
  /** Version this one was derived from. */
  parentId?: Id;
  origin: 'installed' | 'optimizer';
  optimizer?: string;
  /** Namespaces whose experiences the content was learned from. */
  learnedFrom: string[];
  evaluationId?: Id;
  /**
   * For a candidate: the scenarios it was written from and the ones kept apart to judge it.
   * It is fixed when the candidate is created, so that later experiences cannot move a
   * training scenario into the evaluation.
   */
  dataset?: DatasetSplit;
  createdBy: Id;
  createdAt: string;
  updatedAt: string;
}

/** Scenario keys of each split. */
export interface DatasetSplit {
  digest: Digest;
  train: string[];
  validation: string[];
  holdout: string[];
}

export type MemoryCategory = 'fact' | 'decision' | 'experience' | 'procedure' | 'hypothesis';
export const MEMORY_SCOPES = [
  'task',
  'module',
  'repository',
  'system',
  'user',
  'organization',
  'framework',
  'language',
  'global',
] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];
export type MemoryStatus = 'candidate' | 'verified' | 'deprecated' | 'invalidated' | 'quarantined';

/** `scope:id`, e.g. `repository:orders`. Records never cross namespaces on their own. */
export interface Namespace {
  scope: MemoryScope;
  id: string;
}

export interface MemoryRecord {
  id: Id;
  workspaceId: Id;
  category: MemoryCategory;
  scope: MemoryScope;
  namespaceId: string;
  /** Where it comes from: runs, verification reports, documents, a person. */
  sourceRefs: string[];
  contentRef: Digest;
  /** One line that says what the record is about, safe to list. */
  summary: string;
  confidence?: number;
  status: MemoryStatus;
  statusReason?: string;
  createdBy: Id;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  supersedes?: Id;
  /** `internal`, `confidential`, `restricted`… A record never moves to a scope that allows less. */
  classification: string;
  learningAllowed: boolean;
  /** Knowledge facts the record stands on. When one changes, the record is invalidated. */
  dependsOn: string[];
}

export type FailureCause =
  | 'none'
  | 'skill'
  | 'context'
  | 'specification'
  | 'tool'
  | 'environment'
  | 'model'
  | 'strategy'
  | 'verifier'
  | 'unknown';

/** What happened in one run, kept to learn from. Stored redacted. */
export interface Experience {
  runId: Id;
  taskId: Id;
  repositories: Id[];
  /** Exact commit each repository was at. A replay starts from these. */
  baselines: Record<Id, string>;
  objective: string;
  category: TaskCategory;
  tier: number;
  risk: Risk;
  /** Identifies the scenario: the same specification on the same repositories. */
  specificationDigest: Digest;
  skills: { id: string; version: string; digest: Digest }[];
  provider: string;
  model?: string;
  outcome: 'verified' | 'failed' | 'blocked';
  stopReason?: string;
  attempts: number;
  /** Mandatory policies that did not pass in the last verification. */
  failedPolicies: string[];
  findings: string[];
  tokens: number;
  modelCalls: number;
  diagnosis: { cause: FailureCause; basis: string };
}

export interface ExperienceRef {
  memoryId: Id;
  namespace: string;
  experience: Experience;
}

export interface SkillText {
  id: string;
  version: string;
  description: string;
  body: string;
  activationMaxTokens: number;
}

export interface OptimizerInput {
  skill: SkillText;
  /** Training split only. Validation and holdout never reach an optimizer. */
  train: Experience[];
  objectives: Record<string, 'maximize' | 'minimize'>;
}

export interface OptimizerProposal {
  /** New body of the skill. Nothing else of a skill can be proposed. */
  body: string;
  rationale: string;
}

/** Proposes a new text for a skill from experiences. It changes no file and no policy. */
export interface SkillOptimizer {
  readonly id: string;
  propose(input: OptimizerInput, signal?: AbortSignal): Promise<OptimizerProposal>;
}

export interface ReplayOutcome {
  scenario: string;
  taskId?: Id;
  runId?: Id;
  /** `error`: the replay itself could not be done; it says nothing about the skill. */
  status: 'verified' | 'failed' | 'error';
  detail?: string;
  /** Mandatory policies that did not pass. */
  failedPolicies: string[];
  tokens: number;
  modelCalls: number;
  attempts: number;
}

export interface VariantSummary {
  /** Distinct scenarios. */
  scenarios: number;
  /** Times a scenario was replayed: scenarios × repetitions. */
  replays: number;
  /** Replays that ended verified. */
  verified: number;
  errors: number;
  successRate: number;
  /**
   * 95% Wilson interval over scenarios, one counting as solved only when every repetition
   * of it was verified: with few scenarios it is wide, and says so.
   */
  successInterval: [number, number];
  tokens: number;
  modelCalls: number;
  /** Tokens spent per verified scenario, failures included in the cost. */
  tokensPerSuccess: number | null;
}

export interface SplitComparison {
  baseline: VariantSummary;
  candidate: VariantSummary;
  /** Scenarios, and the mandatory policies in them, the baseline passed and the candidate did not. */
  regressions: { scenario: string; policies: string[] }[];
  improvements: string[];
}

export type EvaluationDecision = 'eligible' | 'rejected' | 'inconclusive';

export interface SkillEvaluation {
  id: Id;
  workspaceId: Id;
  skillId: string;
  candidateId: Id;
  candidateDigest: Digest;
  /** The version the candidate was compared with: the one active when it was evaluated. */
  baselineDigest: Digest;
  provider: string;
  model?: string;
  /** Scenarios of each split, by key. Training scenarios are listed to show they were not replayed. */
  dataset: DatasetSplit;
  /** Times each scenario was replayed with each version. */
  repetitions?: number;
  validation: SplitComparison;
  holdout: SplitComparison;
  outcomes: { split: 'validation' | 'holdout'; variant: 'baseline' | 'candidate'; outcome: ReplayOutcome }[];
  decision: EvaluationDecision;
  reasons: string[];
  /** Versions of the technologies the skill declares, in the repositories replayed. */
  testedTechnologyVersions: Record<string, string[]>;
  /** Digest of policies and quality profiles the verdicts came from. They must not change meanwhile. */
  oracleDigest: Digest;
  tokens: number;
  createdBy: Id;
  createdAt: string;
}

export interface KnowledgeFact {
  /** `technology:npm:express`, `knowledge:handbook`… */
  id: string;
  /** What is true now, in a form that compares: versions, a digest. */
  value: string;
}
