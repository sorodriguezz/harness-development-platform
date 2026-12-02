// Assurance contracts (spec §6.2, §7.1, §7.2, §7.7) and the sandbox port (§9.3).
import type { Digest, Id, Risk } from './task.ts';

export type Severity = 'blocking' | 'warning' | 'advisory';
/** `not-applicable` always carries the authorized reason. A required check is never skipped. */
export type CheckStatus = 'passed' | 'failed' | 'error' | 'skipped' | 'not-applicable';
export type Gate = 'G0' | 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6';

export interface Finding {
  id: Id;
  policyId: string;
  severity: Severity;
  message: string;
  repositoryId?: Id;
  file?: string;
  line?: number;
  expected?: string;
  actual?: string;
  acceptanceIds: string[];
  evidenceRefs: string[];
  suggestedAction?: string;
}

export interface PolicyResult {
  policyId: string;
  policyVersion: string;
  gate: Gate;
  repositoryId?: Id;
  status: CheckStatus;
  mandatory: boolean;
  /** Verification capabilities this check gives evidence for when it passes. */
  provides: string[];
  findings: Finding[];
  /** Digests of raw outputs kept in the artifact store. */
  evidenceRefs: Digest[];
  durationMs: number;
  applicabilityReason?: string;
  isolation?: IsolationLevel;
  metrics?: Record<string, number>;
}

/** `error`: a mandatory check could not be evaluated, so nothing can be declared verified. */
export type VerificationStatus = 'passed' | 'failed' | 'error';

export interface CandidateIdentity {
  /** Commit the working tree is based on. */
  baseCommitOid: string;
  /** Commit recorded when the specification was approved. Changes are measured against it. */
  baselineCommitOid: string;
  /** Digest of exactly the content that was evaluated. */
  treeDigest: Digest;
  profileDigest: Digest;
}

export type CriterionStatus = 'verified' | 'failed' | 'unverifiable';

export interface CriterionResult {
  id: Id;
  mandatory: boolean;
  status: CriterionStatus;
  /** Verification capabilities that no passing check provided. */
  missing: string[];
}

export interface VerificationReport {
  id: Id;
  taskId: Id;
  workspaceId: Id;
  status: VerificationStatus;
  risk: Risk;
  specificationVersion: number;
  policyVersion: string;
  candidates: Record<Id, CandidateIdentity>;
  results: PolicyResult[];
  criteria: CriterionResult[];
  startedAt: string;
  finishedAt: string;
}

/**
 * `process`: a clean environment, not a boundary. `os-sandbox`: confined by the operating
 * system (no network, writes only in the copy, the user's home hidden). `container`: its own
 * file system and no network.
 */
export type IsolationLevel = 'process' | 'os-sandbox' | 'container';

/** Whether code run at this level cannot reach the network or the files of the user by itself. */
export function isBoundary(level: IsolationLevel): boolean {
  return level === 'os-sandbox' || level === 'container';
}

export interface SandboxRequest {
  /** Shell command line, as written in an approved profile. */
  command: string;
  /** Directory the command runs in: a disposable copy of the candidate, never the user's tree. */
  cwd: string;
  env?: Record<string, string>;
  /** Paths outside `cwd` the command reads: what the copy links to instead of copying. */
  readable?: string[];
  timeoutMs: number;
  maxOutputBytes?: number;
}

export interface SandboxResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
  isolation: IsolationLevel;
  /** Set when the command could not be started at all (tool or sandbox unavailable). */
  startFailure?: string;
}

/** Executes untrusted code (candidate builds and tests) away from the host's secrets. */
export interface Sandbox {
  readonly isolation: IsolationLevel;
  available(): Promise<{ ok: boolean; detail: string }>;
  run(request: SandboxRequest, signal?: AbortSignal): Promise<SandboxResult>;
}

export interface ConfinedCommand {
  executable: string;
  args: string[];
}

export interface ConfinementPolicy {
  /** Directories the command may write to. They are readable too. */
  writable: string[];
  /** Directories and files the command may read where reading is otherwise hidden. */
  readable: string[];
  allowLoopback?: boolean;
}

/**
 * Confinement by the operating system for a process HDP starts itself (a program of tools, a
 * plugin): the command is rewritten so that the system refuses what the policy does not allow.
 */
export interface ProcessConfinement {
  readonly kind: 'os-sandbox';
  wrap(command: ConfinedCommand, policy: ConfinementPolicy): ConfinedCommand;
}

/** Content-addressed store for raw outputs. Evidence refers to artifacts by digest. */
export interface ArtifactStore {
  put(content: string | Uint8Array, mediaType?: string): Digest;
  get(digest: Digest): Uint8Array | undefined;
}
