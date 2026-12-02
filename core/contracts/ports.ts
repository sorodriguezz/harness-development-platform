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
  /** Tracked and untracked, non-ignored files that exist in the working tree. */
  listFiles(root: string): Promise<string[]>;
  /**
   * Copies the working tree (tracked plus untracked, non-ignored files) into `destination`.
   * Returns the copied files and the digest of exactly that content.
   */
  materialize(root: string, destination: string): Promise<{ files: string[]; treeDigest: Digest }>;
  /** Digest of the current working tree content, comparable with `materialize().treeDigest`. */
  treeDigest(root: string): Promise<Digest>;
  /** Writes the content of a commit into `destination` without touching the repository. */
  exportCommit(root: string, commitOid: string, destination: string): Promise<void>;
  /** Paths that differ between a commit and the working tree, untracked files included. */
  changedFiles(root: string, sinceCommitOid: string): Promise<string[]>;
  /**
   * Obtains repository content on demand. `sparsePaths` limits the checkout to those
   * directories, so a task does not pay for parts of a repository it will not touch.
   */
  clone(
    source: string,
    destination: string,
    options: { revision: string; sparsePaths?: string[] },
  ): Promise<void>;
  /** Patch with every change of the working tree since a commit, new files included. */
  createPatch(root: string, sinceCommitOid: string): Promise<string>;
  /**
   * Applies a patch to a working tree without committing. With `checkOnly` nothing is
   * modified: it only tells whether the patch would apply cleanly.
   */
  applyPatch(
    root: string,
    patch: string,
    options?: { checkOnly?: boolean },
  ): Promise<{ ok: boolean; reason?: string }>;
  /** Puts one path back to how it was in a commit (removing it if it did not exist there). */
  restorePath(root: string, commitOid: string, path: string): Promise<void>;
  /** Content of a file as it was in a commit, or undefined when it did not exist there. */
  readFileAt(root: string, commitOid: string, path: string): Promise<string | undefined>;
  /** Name of the branch that is checked out, or undefined on a detached HEAD. */
  currentBranch(root: string): Promise<string | undefined>;
  /** Commit a local branch points at, or undefined when the branch does not exist. */
  branchHead(root: string, branch: string): Promise<string | undefined>;
  /**
   * Commits everything in a working tree on `branch`, creating the branch there. Meant for
   * HDP's own isolated copies, never for the user's tree. Returns the commit; when there is
   * nothing new to commit, the commit already at HEAD.
   */
  commitAll(
    root: string,
    options: { branch: string; message: string; author?: { name: string; email: string } },
  ): Promise<string>;
  /**
   * Creates or fast-forwards `branch` in the repository at `destination` to `commitOid`,
   * without touching its working tree or the branch it has checked out. Never forces.
   */
  pushBranch(root: string, destination: string, branch: string, commitOid: string): Promise<void>;
  /** Deletes a branch only if it still points at `expectedOid`. Returns whether it did. */
  deleteBranch(root: string, branch: string, expectedOid: string): Promise<boolean>;
}

export interface TaskClassifier {
  classify(input: ClassificationInput): EngineeringTaskAssessment;
}

export const systemClock: Clock = { now: () => new Date() };
