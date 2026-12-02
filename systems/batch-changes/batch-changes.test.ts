import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type BatchChange, type BatchItem, HdpError } from '../../core/contracts/index.ts';
import { openDatabase } from '../../core/state/index.ts';
import { FixedClock } from '../../tests/support/technology.ts';
import { BatchStore, CANARY, itemOf, nextCohort, planCohorts, statusOf } from './index.ts';

const rejects = (code: string, message?: RegExp) => (error: unknown) =>
  error instanceof HdpError && error.code === code && (!message || message.test(error.message));

type Status = BatchItem['status'];

/** A batch of a canary and two waves of two, with the given item statuses in order. */
function batch(statuses: Status[], status: BatchChange['status'] = 'planned'): BatchChange {
  const cohorts = planCohorts(['a', 'b', 'c', 'd', 'e'], { canary: ['c'], cohortSize: 2 });
  const items = cohorts.flatMap((cohort) =>
    cohort.repositories.map((repositoryId) => ({
      repositoryId,
      cohort: cohort.name,
      status: 'pending' as Status,
    })),
  );
  statuses.forEach((value, index) => {
    (items[index] as BatchItem).status = value;
  });
  return {
    id: 'BATCH-0001',
    workspaceId: 'shop',
    title: 'Update x',
    subject: { kind: 'dependency-upgrade', advisories: [] },
    cohorts,
    items,
    excluded: [],
    status,
    revision: 1,
    createdBy: 'user:ana',
    createdAt: '',
    updatedAt: '',
  };
}

describe('batch cohorts', () => {
  it('puts the configured canary first and the rest in waves of the configured size', () => {
    assert.deepEqual(planCohorts(['e', 'a', 'd', 'b', 'c', 'a'], { canary: ['c'], cohortSize: 2 }), [
      { name: CANARY, repositories: ['c'] },
      { name: 'wave-1', repositories: ['a', 'b'] },
      { name: 'wave-2', repositories: ['d', 'e'] },
    ]);
  });

  it('never starts everywhere at once: with no canary configured, the first repository is one', () => {
    assert.deepEqual(planCohorts(['b', 'a', 'c'], { canary: [], cohortSize: 10 }), [
      { name: CANARY, repositories: ['a'] },
      { name: 'wave-1', repositories: ['b', 'c'] },
    ]);
    // A configured canary that is not part of this batch does not leave it without one.
    assert.deepEqual(planCohorts(['b', 'a'], { canary: ['zzz'], cohortSize: 10 })[0], {
      name: CANARY,
      repositories: ['a'],
    });
    assert.deepEqual(planCohorts(['a'], { canary: [], cohortSize: 5 }), [
      { name: CANARY, repositories: ['a'] },
    ]);
    assert.deepEqual(planCohorts([], { canary: ['a'], cohortSize: 5 }), []);
    // A size that makes no sense still makes progress.
    assert.equal(planCohorts(['a', 'b', 'c'], { canary: [], cohortSize: 0 }).length, 3);
  });

  it('several canaries run together', () => {
    assert.deepEqual(planCohorts(['a', 'b', 'c'], { canary: ['c', 'a'], cohortSize: 5 }), [
      { name: CANARY, repositories: ['a', 'c'] },
      { name: 'wave-1', repositories: ['b'] },
    ]);
  });
});

describe('batch progress', () => {
  const next = (statuses: Status[]) => {
    const cohort = nextCohort(batch(statuses));
    return cohort ? [cohort.name, cohort.items.map((item) => item.repositoryId)] : undefined;
  };

  it('runs the canary, then one wave at a time', () => {
    assert.deepEqual(next([]), ['canary', ['c']]);
    assert.deepEqual(next(['verified']), ['wave-1', ['a', 'b']]);
    assert.deepEqual(next(['verified', 'verified', 'verified']), ['wave-2', ['d', 'e']]);
    assert.equal(next(['verified', 'verified', 'verified', 'verified', 'verified']), undefined);
    // Only what is still pending in a cohort is run again.
    assert.deepEqual(next(['verified', 'verified', 'pending']), ['wave-1', ['b']]);
  });

  it('a canary that failed or went stale blocks every later cohort', () => {
    for (const bad of ['failed', 'stale'] as const)
      assert.throws(
        () => nextCohort(batch([bad])),
        (error: unknown) =>
          rejects('conflict', /does not expand: cohort canary has repositories that did not pass/)(error) &&
          /a canary cannot be skipped/.test(String((error as HdpError).details?.suggestedAction)),
      );
  });

  it('a wave that did not pass blocks the next one, until it is retried or left out', () => {
    assert.throws(
      () => nextCohort(batch(['verified', 'verified', 'failed'])),
      (error: unknown) =>
        rejects('conflict', /cohort wave-1/)(error) &&
        String((((error as HdpError).details?.issues ?? []) as string[])[0]).startsWith('b (failed)'),
    );
    assert.deepEqual(next(['verified', 'verified', 'skipped']), ['wave-2', ['d', 'e']]);
    assert.deepEqual(next(['verified', 'delivered', 'skipped']), ['wave-2', ['d', 'e']]);
  });

  it('a batch that was abandoned or delivered does not run again', () => {
    assert.throws(() => nextCohort(batch([], 'abandoned')), rejects('conflict', /is abandoned/));
    assert.throws(() => nextCohort(batch([], 'delivered')), rejects('conflict', /is delivered/));
  });

  it('the status of a batch is what its items say', () => {
    const of = (statuses: Status[]) => statusOf(batch(statuses)).status;
    assert.equal(of([]), 'planned');
    assert.equal(of(['verified']), 'in_progress');
    assert.equal(of(['verified', 'verified', 'verified', 'verified', 'verified']), 'verified');
    assert.equal(of(['verified', 'verified', 'verified', 'verified', 'skipped']), 'verified');
    assert.equal(of(['delivered', 'delivered', 'delivered', 'delivered', 'skipped']), 'delivered');
    // Partly delivered is not delivered.
    assert.equal(of(['delivered', 'delivered', 'verified', 'verified', 'verified']), 'verified');
    assert.deepEqual(statusOf(batch(['verified', 'failed', 'stale'])), {
      status: 'blocked',
      blockedReason: 'a (wave-1): failed; b (wave-1): stale',
    });
    // Abandoning is a decision, not something derived.
    assert.equal(statusOf(batch(['verified'], 'abandoned')).status, 'abandoned');
  });

  it('finds an item by repository, or says it is not part of the batch', () => {
    assert.equal(itemOf(batch([]), 'd').cohort, 'wave-2');
    assert.throws(
      () => itemOf(batch([]), 'zzz'),
      rejects('not-found', /zzz is not part of batch BATCH-0001/),
    );
  });
});

describe('batch store', () => {
  const setup = () => {
    const clock = new FixedClock();
    const store = new BatchStore({ db: openDatabase(':memory:'), clock });
    const {
      id: _id,
      revision: _revision,
      createdAt: _created,
      updatedAt: _updated,
      status: _status,
      ...input
    } = batch([]);
    return { clock, store, create: () => store.create(input) };
  };

  it('creates batches with consecutive ids, planned, at revision 1', () => {
    const { create, store } = setup();
    const first = create();
    assert.deepEqual(
      [first.id, first.status, first.revision, first.createdAt],
      ['BATCH-0001', 'planned', 1, '2026-12-01T12:00:00.000Z'],
    );
    assert.equal(create().id, 'BATCH-0002');
    assert.deepEqual(
      store.list('shop').map((item) => item.id),
      ['BATCH-0001', 'BATCH-0002'],
    );
    assert.deepEqual(store.list('elsewhere'), []);
    assert.throws(() => store.get('elsewhere', 'BATCH-0001'), rejects('not-found'));
  });

  it('derives the status on every update and keeps it durable', () => {
    const { create, store, clock } = setup();
    const created = create();
    clock.advanceHours(1);
    const updated = store.update('shop', created.id, 1, (current) => {
      (current.items[0] as BatchItem).status = 'failed';
    });
    assert.deepEqual(
      [updated.status, updated.blockedReason, updated.revision, updated.updatedAt],
      ['blocked', 'c (canary): failed', 2, '2026-12-01T13:00:00.000Z'],
    );
    const retried = store.update('shop', created.id, 2, (current) => {
      (current.items[0] as BatchItem).status = 'pending';
    });
    assert.deepEqual([retried.status, retried.blockedReason], ['planned', undefined]);
    assert.deepEqual(store.get('shop', created.id), retried);
  });

  it('refuses an update made on a revision that is no longer the current one', () => {
    const { create, store } = setup();
    const created = create();
    store.update('shop', created.id, 1, () => {});
    assert.throws(
      () =>
        store.update('shop', created.id, 1, (current) => {
          (current.items[0] as BatchItem).status = 'verified';
        }),
      rejects('conflict', /changed meanwhile \(revision 2, expected 1\)/),
    );
    assert.equal(store.get('shop', created.id).items[0]?.status, 'pending');
  });

  it('an abandoned batch stays abandoned whatever its items say', () => {
    const { create, store } = setup();
    const created = create();
    const abandoned = store.update('shop', created.id, 1, (current) => {
      current.status = 'abandoned';
    });
    assert.equal(abandoned.status, 'abandoned');
    assert.equal(store.update('shop', created.id, 2, () => {}).status, 'abandoned');
  });
});
