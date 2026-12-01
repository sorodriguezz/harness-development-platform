// Ports the kernel depends on. Adapters implement them; the composition root wires them.
import type { ClassificationInput, Digest, EngineeringTaskAssessment } from './task.ts';

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** Random unique id for records that need no human-readable form. */
  uuid(): string;
}

export interface RepositoryHead {
  /** Full commit OID, or undefined for a repository without commits. */
  commitOid?: string;
  dirty: boolean;
}

/** Read access to a version-controlled repository. MVP 1 never mutates a repository. */
export interface RepositoryProvider {
  /** Top-level directory when `path` is inside a repository, otherwise undefined. */
  findRoot(path: string): Promise<string | undefined>;
  head(root: string): Promise<RepositoryHead>;
  /** Stable identity independent from path and branch. */
  identity(root: string): Promise<string>;
  remoteUrl(root: string): Promise<string | undefined>;
  /** Digest of the exact uncommitted content, including relevant untracked files. */
  overlayDigest(root: string): Promise<Digest>;
}

export interface TaskClassifier {
  classify(input: ClassificationInput): EngineeringTaskAssessment;
}

export const systemClock: Clock = { now: () => new Date() };
