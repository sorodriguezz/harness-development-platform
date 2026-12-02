// Meta-Harness contracts (spec §18, §22): experiments that compare a candidate
// configuration of the harness with the one in use, the versions of that configuration,
// incidents brought in from production, and what an audit of the installation found.
// The Meta-Harness produces candidates and evidence; a person decides (§18.1).
import type { EvaluationDecision } from './learning.ts';
import type { Digest, Id } from './task.ts';

export type ExperimentStatus = 'registered' | 'evaluated' | 'promoted' | 'superseded';

/** What a replay of one scenario under one configuration showed. */
export interface ArmOutcome {
  scenario: string;
  taskId?: Id;
  runId?: Id;
  /** `error`: the replay could not be done; it says nothing about the configuration. */
  status: 'verified' | 'failed' | 'error';
  detail?: string;
  /** Mandatory policies that did not pass. */
  failedPolicies: string[];
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  modelCalls: number;
  attempts: number;
  durationMs: number;
  /** Edits the agent attempted and the harness refused (out of scope, protected). */
  blockedEdits: number;
  /** What the ledger shows that it should not: uncertain usage, a blocked budget, an overrun. */
  accountingIssues: string[];
}

export interface ArmSummary {
  /** Distinct scenarios. */
  scenarios: number;
  /** Times a scenario was replayed: scenarios × repetitions. */
  replays: number;
  /** Replays that ended verified. */
  verified: number;
  errors: number;
  /** Verified replays over replays. */
  successRate: number;
  /**
   * 95% Wilson interval over scenarios, counting one as solved only when every repetition
   * of it was verified: repetitions of one scenario are not independent observations.
   */
  successInterval: [number, number];
  tokens: number;
  modelCalls: number;
  durationMs: number;
  tokensPerSuccess: number | null;
  /** Tokens of one scenario: median and 95th percentile. */
  tokensP50: number;
  tokensP95: number;
}

export interface Regression {
  kind: 'security' | 'quality' | 'accounting';
  /** Scenario it was seen in. Absent: it follows from the configuration itself. */
  scenario?: string;
  detail: string;
}

export interface ArmComparison {
  baseline: ArmSummary;
  candidate: ArmSummary;
  regressions: Regression[];
  improvements: string[];
  /**
   * Mean difference of tokens per scenario (candidate − baseline) over the scenarios both
   * arms completed, with a 95% bootstrap interval. Null: fewer than two such scenarios.
   */
  tokenDelta: { mean: number; interval: [number, number]; pairs: number } | null;
}

export interface ExperimentResult {
  id: Id;
  experimentId: Id;
  /** Digest of the configuration in use when it was measured, and of the candidate. */
  baselineDigest: Digest;
  candidateDigest: Digest;
  provider: string;
  model?: string;
  split: 'holdout' | 'development';
  scenarios: string[];
  /** Scenarios that were not replayed because the canary already showed a regression. */
  notRun: string[];
  /** Times each scenario was replayed under each configuration. */
  repetitions?: number;
  outcomes: { variant: 'baseline' | 'candidate'; outcome: ArmOutcome }[];
  comparison: ArmComparison;
  decision: EvaluationDecision;
  reasons: string[];
  /** Digest of what verdicts came from, to tell later whether it still stands. */
  oracleDigest: Digest;
  tokens: number;
  createdBy: Id;
  createdAt: string;
}

export interface ExperimentRecord {
  id: Id;
  workspaceId: Id;
  hypothesis: string;
  component: string;
  /** Changes to harness.yaml the candidate consists of, as written in the manifest. */
  patch: Record<string, unknown>;
  ablation?: string;
  /** How the scenarios were split when it was registered. It does not move afterwards. */
  dataset: { digest: Digest; seed: string; development: string[]; holdout: string[] };
  canaryScenarios: number;
  status: ExperimentStatus;
  /** The holdout result promotion stands on, when there is one. */
  resultId?: Id;
  createdBy: Id;
  createdAt: string;
  updatedAt: string;
}

export type HarnessVersionStatus = 'active' | 'replaced' | 'rolled-back';

/** One text of harness.yaml that was in use, kept so that it can be gone back to. */
export interface HarnessVersion {
  id: Id;
  workspaceId: Id;
  digest: Digest;
  /** Where the exact text is kept. Absent: there was no harness.yaml (all defaults). */
  contentRef?: Digest;
  status: HarnessVersionStatus;
  statusReason?: string;
  origin: 'installed' | 'experiment';
  experimentId?: Id;
  resultId?: Id;
  /** The version it took the place of: what a rollback returns to. */
  replaces?: Id;
  createdBy: Id;
  createdAt: string;
  updatedAt: string;
}

export type IncidentStatus = 'imported' | 'reproduced' | 'not-reproduced' | 'fix-verified' | 'closed';

/** Something that went wrong in production, as far as it was told to HDP. */
export interface Incident {
  id: Id;
  workspaceId: Id;
  /** Identifier in the system it came from, so that it is imported once. */
  externalId: string;
  source: string;
  title: string;
  component?: Id;
  repositoryId?: Id;
  severity: 'low' | 'medium' | 'high' | 'critical';
  /** What was seen: log lines, measurements. Redacted. */
  observed: string[];
  /** What someone thinks caused it. Kept apart: it is not evidence. */
  hypotheses: string[];
  redactions: number;
  status: IncidentStatus;
  statusReason?: string;
  /** The check the report proposes: where it goes, how it is run, where its content is kept. */
  proposed?: { path: string; command: string; provides: string; contentRef: Digest };
  /** The check as it was run in a copy: a non-zero exit code is the defect showing. */
  reproduction?: { path: string; command: string; digest: Digest; exitCode: number; evidenceRef: Digest };
  /** The same check passing on the repository as it was then. */
  fix?: { exitCode: number; evidenceRef: Digest; treeDigest: Digest };
  /** The task whose contract is "this check passes". */
  taskId?: Id;
  createdBy: Id;
  createdAt: string;
  updatedAt: string;
}

export type AuditStatus = 'passed' | 'failed' | 'not-verifiable';

export interface AuditControl {
  id: string;
  /** Invariant or requirement of the specification it checks (K-01, ECO-006…). */
  requirement: string;
  title: string;
  status: AuditStatus;
  detail: string;
  /** What to do about a failure, or what would make it verifiable. */
  action?: string;
}

export interface AuditReport {
  workspaceId: Id;
  generatedAt: string;
  controls: AuditControl[];
  passed: number;
  failed: number;
  notVerifiable: number;
  /** `certified`: every control passed. Anything not verifiable keeps it from that. */
  verdict: 'certified' | 'not-certified';
  /**
   * The journal as it was when audited. Its head, kept outside the machine, is what a later
   * audit is given to show that nothing before it was rewritten.
   */
  journal?: { events: number; head?: string };
}
