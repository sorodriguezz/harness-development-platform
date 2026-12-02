// Context OS contracts (spec §14). Context is an execution resource, not an unlimited
// conversation: every inference gets a minimal working set, and large data stays outside the
// model, recoverable by reference.
import type { Digest, Id } from './task.ts';

export type ContextKind =
  | 'policy'
  | 'requirement'
  | 'skill'
  | 'contract'
  | 'repository-map'
  | 'source-code'
  | 'documentation'
  | 'tool-result'
  | 'memory'
  | 'checkpoint';

/** Scope and authority of a piece of context (C0 kernel ... C6 working state). */
export type ContextLevel = 'C0' | 'C1' | 'C2' | 'C3' | 'C4' | 'C5' | 'C6';

export interface ContextItem {
  id: Id;
  kind: ContextKind;
  level: ContextLevel;
  title: string;
  content: string;
  contentHash: Digest;
  estimatedTokens: number;
  /** 0..1, how useful the item is expected to be for the current step. */
  relevance: number;
  /** Protected items are never dropped or summarized. If they do not fit, the call is blocked. */
  protected: boolean;
  /** Where the content can be read again, exactly. */
  sourceRef?: string;
  /** Version of the source the content was read from (a file digest, a contract hash...). */
  sourceVersion?: string;
  repositoryId?: Id;
}

export interface ContextBundle {
  taskId: Id;
  items: ContextItem[];
  /** Items that would have been useful but did not fit, with their size. */
  dropped: { id: Id; kind: ContextKind; estimatedTokens: number; repositoryId?: Id }[];
  tokenBudget: number;
  estimatedTokens: number;
  /** Digest of the ordered content. The same content always yields the same version. */
  contextVersion: Digest;
  /** Digest of the stable, protected prefix, usable as a provider prompt-cache key. */
  prefixHash: Digest;
  /** Protected instructions and contract: stable across the calls of a task. */
  system: string;
  /** Task-specific material: code, contracts, working state. */
  body: string;
}

export interface CodeSymbol {
  id: Id;
  repositoryId: Id;
  name: string;
  kind: 'function' | 'class' | 'interface' | 'type' | 'enum' | 'constant' | 'method';
  file: string;
  line: number;
  endLine: number;
  signature: string;
  exported: boolean;
}

/** A tool or check result kept in the working set of a task. */
export interface Observation {
  id: Id;
  /** What the observation is about, e.g. `build` or `tests`. A newer one supersedes an older. */
  subject: string;
  status: 'passed' | 'failed' | 'info';
  /** True while it describes a problem that is still open. Never masked. */
  pending: boolean;
  summary: string;
  /** Full original output, kept in the artifact store. */
  artifactRef?: Digest;
  originalTokens: number;
  repositoryId?: Id;
  masked: boolean;
  recordedAt: string;
}
