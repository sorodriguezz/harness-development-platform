// Task contracts (spec §4.2, §13.2, §13.3, §16.7).

export type Id = string;
/** Content digest such as `sha256:...`. Never a Git OID. */
export type Digest = string;

export type Risk = 'low' | 'medium' | 'high' | 'critical';
export type ComplexityTier = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export type RepositoryScopeTier = 0 | 1 | 2 | 3 | 4 | 5;

export const TASK_CATEGORIES = [
  'deterministic-operation',
  'code-explanation',
  'repository-navigation',
  'code-generation',
  'micro-edit',
  'bugfix',
  'debugging',
  'feature-development',
  'refactoring',
  'testing',
  'code-review',
  'architecture',
  'database',
  'integration',
  'security',
  'performance',
  'infrastructure',
  'documentation',
  'migration',
  'incident-analysis',
  'project-generation',
  'harness-development',
  'maintenance-batch',
] as const;
export type TaskCategory = (typeof TASK_CATEGORIES)[number];

/** Independent read / write / verify sets. They are not nested subsets of each other. */
export interface RepositoryScope {
  read: Id[];
  write: Id[];
  verify: Id[];
  allowedPaths: Record<Id, string[]>;
}

export const EMPTY_SCOPE: RepositoryScope = { read: [], write: [], verify: [], allowedPaths: {} };

export interface AcceptanceCriterion {
  id: Id;
  behavior: string;
  verificationCapabilities: string[];
  mandatory: boolean;
}

export interface TaskContract {
  id: Id;
  workspaceId: Id;
  systemIds: Id[];
  objective: string;
  category: TaskCategory;
  requirements: Id[];
  invariants: string[];
  acceptance: AcceptanceCriterion[];
  scope: RepositoryScope;
  risk: Risk;
  policyVersion: string;
  specificationVersion: string;
  contractRefs: Id[];
  budgetId: Id;
  approvalRequired: boolean;
}

export type FreshnessRequirement =
  | 'local-only'
  | 'cached-verified'
  | 'fresh-before-execution'
  | 'fresh-before-delivery';

export type ClassificationSource = 'rule' | 'repository-analysis' | 'lightweight-model' | 'advanced-model';

export interface EngineeringTaskAssessment {
  category: TaskCategory;
  tier: ComplexityTier;
  repositoryScopeTier: RepositoryScopeTier;
  /** 0..1 heuristic score. A score is a hint, never ground truth. */
  complexity: number;
  uncertainty: number;
  risk: Risk;
  scope: RepositoryScope;
  affectedComponents: string[];
  affectedContracts: string[];
  unknownDependencies: string[];
  requiredCapabilities: string[];
  requiredVerification: string[];
  estimatedContextTokens: number;
  estimatedTotalTokens: number;
  freshnessRequirement: FreshnessRequirement;
  confidence: number;
  classificationSource: ClassificationSource;
}

export interface ClassificationInput {
  objective: string;
  scope: RepositoryScope;
  systemIds: Id[];
  /** Explicit category supplied by the caller; wins over inference from text. */
  category?: TaskCategory;
  /** The caller states that a known deterministic tool solves the task without a model. */
  deterministic?: boolean;
  /** The same transformation is applied repeatedly across repositories. */
  repetitive?: boolean;
  risk?: Risk;
}
