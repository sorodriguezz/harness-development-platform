// Batch Changes (spec §15.9, §21.6): one deterministic change applied to many repositories,
// in cohorts. The first cohort is the canary: nothing expands past a cohort that failed.
// Each item is independent evidence about one repository; there is no global success that
// the items do not add up to, and nothing is merged or deployed by a batch.
import type { Digest, Id } from './task.ts';

export type BatchItemStatus =
  /** Not attempted yet. */
  | 'pending'
  /** Applied in isolation and verified by the engine. */
  | 'verified'
  /** Could not be applied, or its verification did not pass. */
  | 'failed'
  /** Left out by a person, with a reason. Never the canary. */
  | 'skipped'
  /** It was verified, but what it was verified against is no longer true. */
  | 'stale'
  /** Its verified change was put in the working tree of the repository. */
  | 'delivered';

export interface BatchItem {
  repositoryId: Id;
  cohort: string;
  status: BatchItemStatus;
  taskId?: Id;
  verificationId?: Id;
  /** Commit the candidate was built on. */
  baselineCommitOid?: string;
  /** Tree the verification evidence is about. */
  candidateDigest?: Digest;
  /** Approved quality profile the candidate was verified with. */
  profileDigest?: Digest;
  patchRef?: Digest;
  changedFiles?: string[];
  /** Why it failed, was skipped or went stale. */
  detail?: string;
  /** What a person should do next for this repository. */
  followUp?: string;
}

export type BatchStatus = 'planned' | 'in_progress' | 'blocked' | 'verified' | 'delivered' | 'abandoned';

export interface BatchChangeSubject {
  kind: 'dependency-upgrade' | 'recipe';
  ecosystem?: string;
  name?: string;
  /** Exact version every repository of the batch moves to. */
  version?: string;
  recipeId?: string;
  recipeDigest?: Digest;
  /** Advisories the change is meant to resolve. */
  advisories: string[];
}

export interface BatchChange {
  id: Id;
  workspaceId: Id;
  title: string;
  subject: BatchChangeSubject;
  cohorts: { name: string; repositories: Id[] }[];
  items: BatchItem[];
  /** Repositories the change would concern that are not part of the batch, and why. */
  excluded: { repositoryId: Id; reason: string }[];
  status: BatchStatus;
  blockedReason?: string;
  revision: number;
  createdBy: Id;
  createdAt: string;
  updatedAt: string;
}
