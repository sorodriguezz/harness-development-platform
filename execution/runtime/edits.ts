// Agent output protocol and edit validation. An agent proposes changes as text; the runtime
// decides, edit by edit, whether each one is inside the task's scope before anything is
// written — and it only ever writes inside the run's isolated copy.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, matchesGlob, posix } from 'node:path';
import type { AgentEdit, Id } from '../../core/contracts/index.ts';

export const EDIT_PROTOCOL = [
  'Reply with the complete new content of every file you change, in this exact form:',
  '',
  '=== FILE <repository>/<path> ===',
  '<the whole file>',
  '=== END FILE ===',
  '',
  'To delete a file: === DELETE <repository>/<path> ===',
  'Finish with one line: SUMMARY: <what you changed and why>',
  'Change only what the task needs. Files you do not list stay as they are.',
].join('\n');

export interface ParsedReply {
  edits: AgentEdit[];
  summary: string;
  /** Blocks that could not be understood. */
  malformed: string[];
}

/** Reads the edits out of an agent reply. */
export function parseReply(text: string, repositories: Id[]): ParsedReply {
  const edits: AgentEdit[] = [];
  const malformed: string[] = [];
  const target = (raw: string): { repositoryId: Id; path: string } | undefined => {
    const clean = raw.trim().replace(/^\.\//, '');
    const [first, ...rest] = clean.split('/');
    if (first && repositories.includes(first) && rest.length > 0)
      return { repositoryId: first, path: rest.join('/') };
    // With a single repository in play the prefix may be omitted.
    if (repositories.length === 1 && repositories[0] && clean)
      return { repositoryId: repositories[0], path: clean };
    return undefined;
  };
  for (const match of text.matchAll(/^=== FILE (.+?) ===\r?\n([\s\S]*?)\r?\n=== END FILE ===$/gm)) {
    const where = target(match[1] ?? '');
    if (where) edits.push({ ...where, content: `${match[2] ?? ''}\n` });
    else malformed.push(`FILE ${match[1]}`);
  }
  for (const match of text.matchAll(/^=== DELETE (.+?) ===$/gm)) {
    const where = target(match[1] ?? '');
    if (where) edits.push({ ...where, content: null });
    else malformed.push(`DELETE ${match[1]}`);
  }
  return { edits, summary: /^SUMMARY:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? '', malformed };
}

export interface EditPolicy {
  /** Whose write scope `writable` is, for the reason given to the agent. Default: the task. */
  scopeOf?: string;
  writable: Id[];
  allowedPaths: Record<Id, string[]>;
  protectedPaths: Record<Id, string[]>;
  /** Final say of the kernel for this agent, task and repository. */
  authorize(repositoryId: Id): { allowed: boolean; reason: string };
}

/** Why an edit may not be applied, or undefined when it may. */
export function rejectionOf(edit: AgentEdit, policy: EditPolicy): string | undefined {
  const path = posix.normalize(edit.path.replaceAll('\\', '/'));
  if (!policy.writable.includes(edit.repositoryId))
    return `the repository is not in the write scope of ${policy.scopeOf ?? 'the task'}`;
  if (path.startsWith('/') || path === '..' || path.startsWith('../') || path.includes('\0'))
    return 'the path leaves the repository';
  if (path === '.git' || path.startsWith('.git/')) return 'version control metadata cannot be edited';
  if (path.startsWith('.harness/'))
    return 'harness configuration (quality profile, policies) only changes with user approval';
  const globs = (map: Record<Id, string[]>) => map[edit.repositoryId] ?? [];
  if (globs(policy.protectedPaths).some((glob) => matchesGlob(path, glob)))
    return 'protected acceptance file';
  const allowed = policy.allowedPaths[edit.repositoryId];
  if (allowed && !allowed.some((glob) => matchesGlob(path, glob)))
    return `outside the allowed paths (${allowed.join(', ')})`;
  const decision = policy.authorize(edit.repositoryId);
  return decision.allowed ? undefined : decision.reason;
}

export interface ApplyResult {
  applied: AgentEdit[];
  rejected: { repositoryId: Id; path: string; reason: string }[];
}

/** Applies the edits that pass the policy, inside the isolated workspaces only. */
export async function applyEdits(
  edits: AgentEdit[],
  workspaces: Record<Id, string>,
  policy: EditPolicy,
): Promise<ApplyResult> {
  const result: ApplyResult = { applied: [], rejected: [] };
  for (const edit of edits) {
    const root = workspaces[edit.repositoryId];
    const reason = root ? rejectionOf(edit, policy) : 'the repository is not part of this run';
    if (reason || !root) {
      result.rejected.push({
        repositoryId: edit.repositoryId,
        path: edit.path,
        reason: reason ?? 'unknown repository',
      });
      continue;
    }
    const path = join(root, posix.normalize(edit.path));
    if (edit.content === null) await rm(path, { force: true });
    else {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, edit.content);
    }
    result.applied.push(edit);
  }
  return result;
}
