// Publication of a System Change Set (spec §17.5). There is no transaction across
// repositories, so this is a saga of independent operations: each one is recorded before it
// is attempted, checked against the base it expects, and left `uncertain` when its outcome
// is not known. An uncertain operation is looked up, never repeated blindly. Nothing here
// merges, deploys, or undoes work that is not HDP's own.
import {
  type ChangeHost,
  ChangeHostError,
  type ChangeOperation,
  type Clock,
  HdpError,
  type Id,
  type RepositoryChange,
  type SystemChangeSet,
} from '../../core/contracts/index.ts';
import type { ChangeSetStore } from './store.ts';

export interface PublishPorts {
  store: ChangeSetStore;
  host: ChangeHost;
  clock: Clock;
  principalId: Id;
  /** Order in which repositories are published: dependencies first. */
  order(changeSet: SystemChangeSet): Id[];
  /** Where the branch a change targets is now. */
  targetHead(change: RepositoryChange): Promise<string | undefined>;
  /** Where the published branch is in the destination repository, if it exists. */
  publishedHead(change: RepositoryChange): Promise<string | undefined>;
  push(change: RepositoryChange): Promise<void>;
  /** Deletes the published branch if it still is what HDP pushed. */
  withdrawBranch(change: RepositoryChange): Promise<boolean>;
  describe(change: RepositoryChange): { repository: string; title: string; body: string };
  /** Told about every operation that changes state, after it was persisted. */
  onOperation?(changeSet: SystemChangeSet, operation: ChangeOperation): void;
}

const KINDS = ['branch.push', 'change.create'] as const;
const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';

class Session {
  changeSet: SystemChangeSet;
  readonly #ports: PublishPorts;

  constructor(changeSet: SystemChangeSet, ports: PublishPorts) {
    this.changeSet = changeSet;
    this.#ports = ports;
  }

  save(change: Partial<SystemChangeSet>): SystemChangeSet {
    this.changeSet = this.#ports.store.save(this.changeSet, this.#ports.principalId, change);
    return this.changeSet;
  }

  operation(repositoryId: Id, kind: ChangeOperation['kind']): ChangeOperation {
    const found = this.changeSet.operations.find(
      (operation) => operation.repositoryId === repositoryId && operation.kind === kind,
    );
    if (!found)
      throw new HdpError('internal', `change set ${this.changeSet.id} has no ${kind} for ${repositoryId}`);
    return found;
  }

  update(
    operationId: string,
    change: Partial<ChangeOperation>,
    extra: Partial<SystemChangeSet> = {},
  ): ChangeOperation {
    const updatedAt = this.#ports.clock.now().toISOString();
    this.save({
      ...extra,
      operations: this.changeSet.operations.map((operation) => {
        if (operation.id !== operationId) return operation;
        const next = { ...operation, ...change, updatedAt };
        if (change.status === 'succeeded' || change.status === 'pending') delete next.error;
        return next;
      }),
    });
    const updated = this.changeSet.operations.find(
      (operation) => operation.id === operationId,
    ) as ChangeOperation;
    this.#ports.onOperation?.(this.changeSet, updated);
    return updated;
  }
}

/**
 * Publishes what is still pending, in dependency order, and stops at the first operation
 * that fails or whose outcome is unknown, so a partial state is never extended.
 */
export async function publishChangeSet(
  start: SystemChangeSet,
  ports: PublishPorts,
  signal?: AbortSignal,
): Promise<SystemChangeSet> {
  if (start.status !== 'verified' && start.status !== 'publishing')
    throw new HdpError(
      'conflict',
      `change set ${start.id} is ${start.status}; only a verified one can be published`,
    );
  const session = new Session(start, ports);
  if (start.status === 'verified')
    session.save({ status: 'publishing', nextAction: 'publication in progress' });

  // A process died between recording the intent and recording the result.
  for (const operation of session.changeSet.operations.filter((item) => item.status === 'executing'))
    session.update(operation.id, {
      status: 'uncertain',
      error: 'interrupted while executing; its outcome is unknown',
    });
  for (const operation of session.changeSet.operations.filter((item) => item.status === 'failed'))
    session.update(operation.id, { status: 'pending' });

  const stop = (reason: string) => {
    const applied = session.changeSet.operations.some(
      (operation) => operation.status === 'succeeded' || operation.status === 'uncertain',
    );
    const uncertain = session.changeSet.operations.some((operation) => operation.status === 'uncertain');
    return session.save({
      status: applied ? 'partially_applied' : 'blocked',
      blockedReason: reason,
      nextAction: uncertain
        ? `find out what happened: hdp changeset reconcile ${session.changeSet.id}`
        : applied
          ? `part of the change is published; resolve the cause, then hdp changeset reconcile ${session.changeSet.id}, or withdraw it with hdp changeset abandon ${session.changeSet.id}`
          : `nothing was published; resolve the cause and verify again: hdp changeset verify ${session.changeSet.id}`,
    });
  };

  for (const repositoryId of ports.order(session.changeSet)) {
    const change = session.changeSet.changes.find((item) => item.repositoryId === repositoryId);
    if (!change) continue;
    for (const kind of KINDS) {
      const operation = session.operation(repositoryId, kind);
      if (operation.status === 'succeeded') continue;
      if (operation.status === 'uncertain') return stop(`${kind} of ${repositoryId} has an unknown outcome`);
      if (signal?.aborted) return stop('publication was interrupted');

      // Optimistic concurrency: the evidence is about a change on top of this base.
      const head = await ports.targetHead(change).catch(() => undefined);
      if (head !== operation.expectedBase) {
        session.update(operation.id, {
          status: 'failed',
          error: `${change.targetBranch} of ${repositoryId} moved from ${operation.expectedBase.slice(0, 12)} to ${head?.slice(0, 12) ?? 'nowhere'}`,
        });
        return stop(`${change.targetBranch} of ${repositoryId} moved after the change was verified`);
      }

      session.update(operation.id, { status: 'executing', attempts: operation.attempts + 1 });
      try {
        if (kind === 'branch.push') {
          const published = await ports.publishedHead(change);
          if (published !== undefined && published !== operation.expectedHead)
            throw new ChangeHostError(
              'rejected',
              `branch ${change.branch} already exists in ${repositoryId} at another commit (${published.slice(0, 12)})`,
            );
          if (published === undefined) await ports.push(change);
          session.update(operation.id, {
            status: 'succeeded',
            externalRef: `${change.branch}@${operation.expectedHead}`,
          });
        } else {
          const record = await ports.host.create(
            {
              idempotencyKey: operation.idempotencyKey,
              repositoryId,
              sourceBranch: change.branch,
              targetBranch: change.targetBranch,
              headOid: change.commitOid,
              baseOid: change.baseCommitOid,
              ...ports.describe(change),
            },
            signal,
          );
          session.update(
            operation.id,
            { status: 'succeeded', externalRef: record.ref },
            {
              changes: session.changeSet.changes.map((item) =>
                item.repositoryId === repositoryId ? { ...item, changeRef: record.ref } : item,
              ),
            },
          );
        }
      } catch (error) {
        if (error instanceof ChangeHostError && error.outcome === 'rejected') {
          session.update(operation.id, { status: 'failed', error: message(error) });
          return stop(`${kind} of ${repositoryId} was refused: ${message(error)}`);
        }
        if (kind === 'branch.push') {
          // A push either moved the ref or it did not: the ref itself tells.
          const published = await ports.publishedHead(change).catch(() => null);
          if (published === operation.expectedHead) {
            session.update(operation.id, {
              status: 'succeeded',
              externalRef: `${change.branch}@${operation.expectedHead}`,
            });
            continue;
          }
          if (published === undefined) {
            session.update(operation.id, { status: 'failed', error: message(error) });
            return stop(`the branch of ${repositoryId} could not be pushed: ${message(error)}`);
          }
        }
        session.update(operation.id, { status: 'uncertain', error: message(error) });
        return stop(`${kind} of ${repositoryId} has an unknown outcome: ${message(error)}`);
      }
    }
  }
  return session.save({
    status: 'completed',
    blockedReason: undefined,
    nextAction: 'review the change requests; publishing them is not an approval, a merge or a deployment',
  });
}

/**
 * Finds out what really happened to the operations that did not end cleanly, by asking the
 * repository and the change host. Nothing is created here.
 */
export async function reconcileChangeSet(
  start: SystemChangeSet,
  ports: PublishPorts,
): Promise<SystemChangeSet> {
  if (start.status !== 'partially_applied')
    throw new HdpError(
      'conflict',
      `change set ${start.id} is ${start.status}; there is nothing to reconcile`,
    );
  const session = new Session(start, ports);
  session.save({ status: 'reconciling' });
  for (const operation of [...session.changeSet.operations]) {
    if (!['uncertain', 'executing', 'failed'].includes(operation.status)) continue;
    const change = session.changeSet.changes.find((item) => item.repositoryId === operation.repositoryId);
    if (!change) continue;
    try {
      if (operation.kind === 'branch.push') {
        const published = await ports.publishedHead(change);
        if (published === operation.expectedHead)
          session.update(operation.id, {
            status: 'succeeded',
            externalRef: `${change.branch}@${operation.expectedHead}`,
          });
        else if (published === undefined) session.update(operation.id, { status: 'pending' });
        else
          session.update(operation.id, {
            status: 'failed',
            error: `branch ${change.branch} exists at ${published.slice(0, 12)}, which HDP did not publish`,
          });
      } else {
        const record = await ports.host.find(operation.idempotencyKey);
        if (record)
          session.update(
            operation.id,
            { status: 'succeeded', externalRef: record.ref },
            {
              changes: session.changeSet.changes.map((item) =>
                item.repositoryId === operation.repositoryId ? { ...item, changeRef: record.ref } : item,
              ),
            },
          );
        else session.update(operation.id, { status: 'pending' });
      }
    } catch (error) {
      session.update(operation.id, {
        status: 'uncertain',
        error: `could not be reconciled: ${message(error)}`,
      });
    }
  }
  const operations = session.changeSet.operations;
  if (operations.every((operation) => operation.status === 'succeeded'))
    return session.save({
      status: 'completed',
      blockedReason: undefined,
      nextAction: 'review the change requests; publishing them is not an approval, a merge or a deployment',
    });
  const unresolved = operations.filter(
    (operation) => operation.status === 'uncertain' || operation.status === 'failed',
  );
  if (unresolved.length > 0)
    return session.save({
      status: 'partially_applied',
      blockedReason: unresolved
        .map((operation) => `${operation.kind} of ${operation.repositoryId}: ${operation.error}`)
        .join('; '),
      nextAction: 'a person must look at the operations that could not be reconciled',
    });
  return session.save({
    status: 'publishing',
    blockedReason: undefined,
    nextAction: `complete the publication: hdp changeset publish ${session.changeSet.id}`,
  });
}

/**
 * Withdraws what HDP published for a change set that will not be completed: closes its own
 * change requests and deletes its own branches, newest first. A branch that no longer is
 * what HDP pushed is left alone. Merged or deployed work is never reverted here.
 */
export async function abandonChangeSet(
  start: SystemChangeSet,
  ports: PublishPorts,
): Promise<SystemChangeSet> {
  if (start.status === 'completed' || start.status === 'failed' || start.status === 'publishing')
    throw new HdpError('conflict', `change set ${start.id} is ${start.status} and cannot be abandoned`);
  if (
    start.operations.some((operation) => operation.status === 'uncertain' || operation.status === 'executing')
  )
    throw new HdpError(
      'conflict',
      `reconcile change set ${start.id} first: some operations have an unknown outcome`,
    );
  const session = new Session(start, ports);
  if (start.status === 'partially_applied') session.save({ status: 'reconciling' });
  const left: string[] = [];
  for (const operation of [...session.changeSet.operations].reverse()) {
    if (operation.status !== 'succeeded') continue;
    const change = session.changeSet.changes.find((item) => item.repositoryId === operation.repositoryId);
    if (!change) continue;
    session.update(operation.id, { status: 'compensating' });
    try {
      if (operation.kind === 'change.create') {
        await ports.host.close(operation.externalRef ?? '', `change set ${start.id} was abandoned`);
        session.update(operation.id, { status: 'compensated' });
      } else if (await ports.withdrawBranch(change)) {
        session.update(operation.id, { status: 'compensated' });
      } else {
        left.push(
          `branch ${change.branch} of ${change.repositoryId} is no longer what HDP pushed and was left as it is`,
        );
        session.update(operation.id, { status: 'failed', error: left.at(-1) as string });
      }
    } catch (error) {
      left.push(`${operation.kind} of ${operation.repositoryId} could not be withdrawn: ${message(error)}`);
      session.update(operation.id, { status: 'failed', error: left.at(-1) as string });
    }
  }
  return session.save({
    status: 'failed',
    blockedReason: left.length > 0 ? left.join('; ') : 'abandoned',
    nextAction:
      left.length > 0 ? 'a person must withdraw what HDP could not' : 'none: the change set was abandoned',
  });
}
