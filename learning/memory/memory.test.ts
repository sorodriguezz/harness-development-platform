import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HdpError } from '../../core/contracts/index.ts';
import { openDatabase } from '../../core/state/index.ts';
import { InMemoryArtifacts } from '../../tests/support/artifacts.ts';
import { FixedClock } from '../../tests/support/technology.ts';
import { MemoryStore, namespaceKey, parseNamespace, type RecordInput, taskNamespaces } from './store.ts';

const WS = 'shop';
const ORDERS = { scope: 'repository', id: 'orders' } as const;
const BILLING = { scope: 'repository', id: 'billing' } as const;
const rejects = (code: string, message?: RegExp) => (error: unknown) =>
  error instanceof HdpError && error.code === code && (!message || message.test(error.message));

function setup() {
  const clock = new FixedClock();
  const store = new MemoryStore({ db: openDatabase(':memory:'), clock, artifacts: new InMemoryArtifacts() });
  const record = (overrides: Partial<RecordInput> = {}) =>
    store.record({
      workspaceId: WS,
      category: 'decision',
      namespace: ORDERS,
      summary: 'Orders are cancelled, never deleted',
      content: 'A cancelled order keeps its rows so that invoices still resolve.',
      sourceRefs: ['adr:0007'],
      createdBy: 'user:ana',
      ...overrides,
    });
  return { clock, store, record };
}

describe('namespaces', () => {
  it('are written scope:id and nothing else', () => {
    assert.deepEqual(parseNamespace('repository:orders'), ORDERS);
    assert.deepEqual(parseNamespace('module:orders:src/domain'), {
      scope: 'module',
      id: 'orders:src/domain',
    });
    assert.equal(namespaceKey(ORDERS), 'repository:orders');
    assert.throws(() => parseNamespace('orders'), rejects('usage', /is not a namespace/));
    assert.throws(() => parseNamespace('team:core'), rejects('usage'));
    assert.throws(() => parseNamespace('repository:'), rejects('usage'));
  });
});

describe('memory records', () => {
  it('start as candidates with provenance, and become verified only with a source', () => {
    const { store, record } = setup();
    const candidate = record();
    assert.equal(candidate.id, 'MEM-0001');
    assert.equal(candidate.status, 'candidate');
    assert.equal(candidate.classification, 'internal');
    assert.equal(candidate.learningAllowed, false);
    assert.deepEqual(candidate.sourceRefs, ['adr:0007']);
    assert.equal(
      store.content(candidate),
      'A cancelled order keeps its rows so that invoices still resolve.',
    );
    assert.equal(store.verify(WS, candidate.id, []).status, 'verified');
    assert.throws(
      () => store.verify(WS, candidate.id, []),
      rejects('conflict', /only a candidate is verified/),
    );

    const unsourced = record({ sourceRefs: [], summary: 'Someone said so' });
    assert.throws(() => store.verify(WS, unsourced.id, []), rejects('governance-rejected', /has no source/));
    assert.deepEqual(store.verify(WS, unsourced.id, ['run:RUN-0004']).sourceRefs, ['run:RUN-0004']);

    // A hypothesis is not verified by the sources it was proposed with.
    const hypothesis = record({ category: 'hypothesis', summary: 'The cache causes the timeouts' });
    assert.throws(
      () => store.verify(WS, hypothesis.id, []),
      rejects('governance-rejected', /needs new evidence/),
    );
    assert.equal(store.verify(WS, hypothesis.id, ['verification:VER-0009']).status, 'verified');
  });

  it('only verified records of the namespaces asked for are visible, however similar the rest is', () => {
    const { store, record } = setup();
    const orders = store.verify(WS, record().id, []);
    record({ namespace: BILLING, summary: 'Orders are cancelled, never deleted (billing copy)' });
    const billing = store.verify(
      WS,
      record({ namespace: BILLING, summary: 'Invoices of cancelled orders are kept' }).id,
      [],
    );
    record({ summary: 'Not verified yet: cancelled orders may be archived' });
    assert.deepEqual(
      store.visible(WS, [ORDERS]).map((item) => item.id),
      [orders.id],
    );
    assert.deepEqual(
      store.search(WS, [ORDERS], 'cancelled orders invoices').map((item) => item.id),
      [orders.id],
    );
    assert.deepEqual(
      store.search(WS, [BILLING], 'cancelled orders').map((item) => item.id),
      [billing.id],
    );
    assert.deepEqual(store.search(WS, [{ scope: 'repository', id: 'gateway' }], 'cancelled orders'), []);
    assert.deepEqual(store.search(WS, [ORDERS], 'the and'), []);
    // Another workspace sees nothing.
    assert.deepEqual(store.visible('other', [ORDERS]), []);
    assert.equal(store.visible(WS, [ORDERS], { includeCandidates: true }).length, 2);
  });

  it('removes what looks like a credential and quarantines the record', () => {
    const { store, record } = setup();
    const leaked = record({
      summary: 'Deploy with token=ghp_abcdefghijklmnopqrstuvwxyz0123',
      content: 'export API_KEY="sk-live-0123456789abcdefghij" before running',
      learningAllowed: true,
    });
    assert.equal(leaked.status, 'quarantined');
    assert.match(leaked.statusReason ?? '', /2 value\(s\) that look like credentials/);
    assert.equal(leaked.learningAllowed, false);
    assert.ok(!leaked.summary.includes('ghp_'));
    assert.ok(!store.content(leaked).includes('sk-live'));
    assert.match(store.content(leaked), /\[REDACTED\]/);
    assert.deepEqual(store.visible(WS, [ORDERS], { includeCandidates: true }), []);
    assert.throws(() => store.verify(WS, leaked.id, ['adr:1']), rejects('conflict'));
    assert.throws(
      () => store.promote(WS, leaked.id, { scope: 'system', id: 'shop' }, 'user:ana'),
      rejects('governance-rejected'),
    );
  });

  it('a record that expired is no longer visible nor promoted', () => {
    const { store, record, clock } = setup();
    const temporary = store.verify(WS, record({ expiresAt: '2026-12-02T00:00:00Z' }).id, []);
    assert.equal(store.visible(WS, [ORDERS]).length, 1);
    clock.advanceHours(24);
    assert.equal(store.expired(temporary), true);
    assert.deepEqual(store.visible(WS, [ORDERS]), []);
    assert.throws(
      () => store.promote(WS, temporary.id, { scope: 'system', id: 'shop' }, 'user:ana'),
      rejects('governance-rejected', /is expired/),
    );
    assert.throws(() => record({ expiresAt: 'soon' }), rejects('usage', /is not a date/));
  });

  it('a record that replaces another leaves the old one on record, deprecated', () => {
    const { store, record } = setup();
    const old = store.verify(WS, record().id, []);
    const next = record({ summary: 'Orders are archived after seven years', supersedes: old.id });
    assert.equal(next.supersedes, old.id);
    const replaced = store.get(WS, old.id);
    assert.equal(replaced.status, 'deprecated');
    assert.equal(replaced.statusReason, `superseded by ${next.id}`);
    assert.deepEqual(store.visible(WS, [ORDERS]), []);
    assert.throws(() => record({ supersedes: 'MEM-0099' }), rejects('not-found'));
  });

  it('the same run is recorded once', () => {
    const { store, record } = setup();
    const first = record({ category: 'experience', sourceKey: 'run:RUN-0001' });
    const again = record({ category: 'experience', sourceKey: 'run:RUN-0001', summary: 'something else' });
    assert.deepEqual(again, first);
    assert.equal(store.list(WS, { category: 'experience' }).length, 1);
    assert.equal(store.bySourceKey(WS, 'run:RUN-0001')?.id, first.id);
    assert.equal(store.bySourceKey('other', 'run:RUN-0001'), undefined);
  });
});

describe('promotion', () => {
  it('copies a verified record to a scope that reaches further and keeps where it came from', () => {
    const { store, record } = setup();
    const local = store.verify(WS, record({ dependsOn: ['technology:npm:express'] }).id, []);
    const shared = store.promote(WS, local.id, { scope: 'system', id: 'shop' }, 'user:bo');
    assert.equal(shared.status, 'verified');
    assert.equal(shared.scope, 'system');
    assert.equal(shared.createdBy, 'user:bo');
    assert.deepEqual(shared.sourceRefs, ['adr:0007', `memory:${local.id}`]);
    assert.deepEqual(shared.dependsOn, ['technology:npm:express']);
    assert.equal(store.content(shared), store.content(local));
    // The original stays where it was.
    assert.equal(store.get(WS, local.id).scope, 'repository');
  });

  it('refuses what is not verified, what does not reach further, and what the target may not hold', () => {
    const { store, record } = setup();
    const candidate = record();
    assert.throws(
      () => store.promote(WS, candidate.id, { scope: 'system', id: 'shop' }, 'user:ana'),
      rejects('governance-rejected', /only verified memory is promoted/),
    );
    const verified = store.verify(WS, candidate.id, []);
    assert.throws(
      () => store.promote(WS, verified.id, { scope: 'module', id: 'orders:src' }, 'user:ana'),
      rejects('usage', /does not reach further/),
    );
    assert.throws(
      () => store.promote(WS, verified.id, { scope: 'user', id: 'user:ana' }, 'user:ana'),
      rejects('usage'),
    );
    // Internal knowledge of a private system does not become global.
    assert.throws(
      () => store.promote(WS, verified.id, { scope: 'global', id: 'global' }, 'user:ana'),
      rejects('governance-rejected', /is internal: the global scope holds at most public records/),
    );
    const restricted = store.verify(
      WS,
      record({ classification: 'restricted', summary: 'Customer data layout' }).id,
      [],
    );
    assert.throws(
      () => store.promote(WS, restricted.id, { scope: 'system', id: 'shop' }, 'user:ana'),
      rejects('governance-rejected', /holds at most confidential/),
    );
    const open = store.verify(
      WS,
      record({ classification: 'public', summary: 'Use half-open intervals' }).id,
      [],
    );
    assert.equal(store.promote(WS, open.id, { scope: 'global', id: 'global' }, 'user:ana').scope, 'global');
  });

  it('a record cannot be created in a scope that may not hold its classification', () => {
    const { record } = setup();
    assert.throws(
      () => record({ namespace: { scope: 'global', id: 'global' }, classification: 'confidential' }),
      rejects('governance-rejected', /cannot be kept in the global scope/),
    );
    assert.throws(() => record({ classification: 'secret' }), rejects('usage', /unknown classification/));
    assert.throws(() => record({ summary: '  ' }), rejects('usage', /needs a summary/));
  });
});

describe('what a task may be given', () => {
  it('reads from its own namespace, its repositories and systems, the user and what is for everyone', () => {
    assert.deepEqual(
      taskNamespaces({
        taskId: 'TASK-0007',
        repositories: ['orders', 'billing', 'orders'],
        systemIds: ['shop'],
        userId: 'user:ana',
      }).map(namespaceKey),
      [
        'task:TASK-0007',
        'repository:billing',
        'repository:orders',
        'system:shop',
        'user:user:ana',
        'global:global',
      ],
    );
  });

  it('ranks verified records by how many terms of the question they mention, of the categories asked', () => {
    const { store, record } = setup();
    const both = store.verify(WS, record().id, []);
    const one = store.verify(
      WS,
      record({ summary: 'Invoices are numbered', content: 'In sequence.' }).id,
      [],
    );
    const experience = store.verify(
      WS,
      record({ category: 'experience', summary: 'A run about cancelled orders and invoices', content: '{}' })
        .id,
      [],
    );
    const ranked = store.rank(WS, [ORDERS], 'cancelled orders invoices', { limit: 10 });
    assert.deepEqual(
      ranked.map((entry) => [entry.record.id, entry.hits, entry.of]),
      [
        [both.id, 3, 3],
        [experience.id, 3, 3],
        [one.id, 1, 3],
      ],
    );
    assert.deepEqual(
      store
        .rank(WS, [ORDERS], 'cancelled orders invoices', { categories: ['fact', 'decision'] })
        .map((entry) => entry.record.id),
      [both.id, one.id],
    );
  });

  it('a record is within a classification when it is no more sensitive than it', () => {
    const { record } = setup();
    const internal = record();
    const restricted = record({ classification: 'restricted', summary: 'Keys of the vault' });
    assert.deepEqual(
      [
        MemoryStore.within(internal, 'internal'),
        MemoryStore.within(internal, 'public'),
        MemoryStore.within(restricted, 'confidential'),
        MemoryStore.within(restricted, 'restricted'),
        // A classification nobody defined is not within anything.
        MemoryStore.within({ ...internal, classification: 'whatever' }, 'restricted'),
      ],
      [true, false, false, true, false],
    );
  });
});
