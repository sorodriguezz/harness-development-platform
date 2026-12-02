// Rules of a batch: how repositories are grouped in cohorts, which cohort may run next, and
// what the batch as a whole can be said to be. Pure functions over the batch record.
import {
  type BatchChange,
  type BatchItem,
  type BatchStatus,
  HdpError,
  type Id,
} from '../../core/contracts/index.ts';

export const CANARY = 'canary';

/**
 * Cohorts for a set of repositories. The canary is what the workspace configured, limited
 * to the repositories of this batch; with nothing configured it is the first repository, so
 * that no batch ever starts everywhere at once.
 */
export function planCohorts(
  repositories: Id[],
  options: { canary: Id[]; cohortSize: number },
): { name: string; repositories: Id[] }[] {
  const ordered = [...new Set(repositories)].sort();
  if (ordered.length === 0) return [];
  const configured = options.canary.filter((repositoryId) => ordered.includes(repositoryId));
  const canary = configured.length > 0 ? [...configured].sort() : [ordered[0] as Id];
  const rest = ordered.filter((repositoryId) => !canary.includes(repositoryId));
  const size = Math.max(1, Math.floor(options.cohortSize));
  const cohorts = [{ name: CANARY, repositories: canary }];
  for (let start = 0; start < rest.length; start += size)
    cohorts.push({ name: `wave-${cohorts.length}`, repositories: rest.slice(start, start + size) });
  return cohorts;
}

const settled = (item: BatchItem) =>
  item.status === 'verified' || item.status === 'delivered' || item.status === 'skipped';

/**
 * The cohort to run now: the first one with something pending. A cohort before it with an
 * item that is not verified (or, outside the canary, skipped by a person) blocks expansion.
 */
export function nextCohort(batch: BatchChange): { name: string; items: BatchItem[] } | undefined {
  if (batch.status === 'abandoned' || batch.status === 'delivered')
    throw new HdpError('conflict', `batch ${batch.id} is ${batch.status}`);
  for (const cohort of batch.cohorts) {
    const items = batch.items.filter((item) => item.cohort === cohort.name);
    const unsettled = items.filter((item) => !settled(item) && item.status !== 'pending');
    if (unsettled.length > 0) {
      throw new HdpError(
        'conflict',
        `batch ${batch.id} does not expand: cohort ${cohort.name} has repositories that did not pass`,
        {
          issues: unsettled.map(
            (item) => `${item.repositoryId} (${item.status}): ${item.detail ?? 'no detail'}`,
          ),
          suggestedAction:
            cohort.name === CANARY
              ? 'fix the cause and `hdp upgrade retry`; a canary cannot be skipped'
              : '`hdp upgrade retry` after fixing it, or `hdp upgrade skip` to leave the repository out',
        },
      );
    }
    const pending = items.filter((item) => item.status === 'pending');
    if (pending.length > 0) return { name: cohort.name, items: pending };
  }
  return undefined;
}

/** What the batch is, from its items. */
export function statusOf(batch: BatchChange): { status: BatchStatus; blockedReason?: string } {
  if (batch.status === 'abandoned') return { status: 'abandoned' };
  const { items } = batch;
  const bad = items.filter((item) => item.status === 'failed' || item.status === 'stale');
  if (bad.length > 0) {
    return {
      status: 'blocked',
      blockedReason: bad.map((item) => `${item.repositoryId} (${item.cohort}): ${item.status}`).join('; '),
    };
  }
  if (items.every((item) => item.status === 'pending')) return { status: 'planned' };
  if (items.some((item) => item.status === 'pending')) return { status: 'in_progress' };
  const changed = items.filter((item) => item.status !== 'skipped');
  if (changed.length > 0 && changed.every((item) => item.status === 'delivered'))
    return { status: 'delivered' };
  return { status: 'verified' };
}

export function itemOf(batch: BatchChange, repositoryId: Id): BatchItem {
  const item = batch.items.find((candidate) => candidate.repositoryId === repositoryId);
  if (!item) throw new HdpError('not-found', `${repositoryId} is not part of batch ${batch.id}`);
  return item;
}
