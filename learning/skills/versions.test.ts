import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { digestOf, HdpError } from '../../core/contracts/index.ts';
import { openDatabase } from '../../core/state/index.ts';
import { InMemoryArtifacts } from '../../tests/support/artifacts.ts';
import { FixedClock } from '../../tests/support/technology.ts';
import { SkillVersionStore } from './versions.ts';

const WS = 'shop';
const skill = (body: string, version = '1.0.0', id = 'reviews') => ({
  id,
  version,
  digest: digestOf(`${id}\n${body}`),
  files: { skill: `---\nname: ${id}\n---\n\n${body}\n`, manifest: `id: ${id}\nversion: ${version}\n` },
});

function setup() {
  const clock = new FixedClock();
  const store = new SkillVersionStore({
    db: openDatabase(':memory:'),
    clock,
    artifacts: new InMemoryArtifacts(),
  });
  return { clock, store };
}

describe('skill versions', () => {
  it('keeps each text of a skill once, with its exact files', () => {
    const { store } = setup();
    const first = store.register(WS, skill('One.'), {
      status: 'active',
      origin: 'installed',
      createdBy: 'user:ana',
    });
    assert.equal(first.id, 'SKV-0001');
    assert.equal(first.status, 'active');
    // The same text again is the same version, whatever is asked for it now.
    const again = store.register(WS, skill('One.'), {
      status: 'candidate',
      origin: 'optimizer',
      createdBy: 'user:bo',
    });
    assert.deepEqual(again, first);
    assert.deepEqual(store.files(first), skill('One.').files);
    assert.equal(store.list(WS).length, 1);
  });

  it('records where a candidate comes from: its parent, the optimizer and what it learned from', () => {
    const { store } = setup();
    const parent = store.register(WS, skill('One.'), {
      status: 'active',
      origin: 'installed',
      createdBy: 'user:ana',
    });
    const dataset = { digest: 'sha256:d' as const, train: ['a'], validation: [], holdout: ['b', 'c'] };
    const candidate = store.register(WS, skill('Two.', '1.0.1'), {
      status: 'candidate',
      origin: 'optimizer',
      optimizer: 'reflective',
      parentId: parent.id,
      learnedFrom: ['repository:orders', 'repository:orders', 'repository:billing'],
      dataset,
      createdBy: 'user:ana',
    });
    assert.equal(candidate.parentId, 'SKV-0001');
    assert.equal(candidate.optimizer, 'reflective');
    assert.deepEqual(candidate.learnedFrom, ['repository:billing', 'repository:orders']);
    assert.deepEqual(candidate.dataset, dataset);
    assert.deepEqual(store.findByDigest(WS, 'reviews', candidate.digest), candidate);
    assert.deepEqual(
      store.list(WS, 'reviews').map((record) => record.id),
      ['SKV-0001', 'SKV-0002'],
    );
    assert.deepEqual(store.list(WS, 'other'), []);
  });

  it('changes status with a reason, and drops the reason when it no longer applies', () => {
    const { store, clock } = setup();
    const record = store.register(WS, skill('One.'), {
      status: 'active',
      origin: 'installed',
      createdBy: 'user:ana',
    });
    clock.advanceHours(1);
    const stale = store.update(WS, record.id, { status: 'stale', statusReason: 'npm:express is now 5.0.0' });
    assert.equal(stale.status, 'stale');
    assert.equal(stale.statusReason, 'npm:express is now 5.0.0');
    assert.ok(stale.updatedAt > record.updatedAt);
    const back = store.update(WS, record.id, { status: 'active', statusReason: '' });
    assert.equal(back.status, 'active');
    assert.equal('statusReason' in back, false);
    assert.throws(
      () => store.get(WS, 'SKV-0099'),
      (error: unknown) => error instanceof HdpError && error.code === 'not-found',
    );
    // Versions of one workspace are not visible from another.
    assert.throws(() => store.get('other', record.id));
  });

  it('says which installed skills must not be loaded, by the text that is installed', () => {
    const { store } = setup();
    const installed = [
      skill('One.'),
      skill('Rules.', '1.0.0', 'style'),
      skill('Never recorded.', '1.0.0', 'new'),
    ];
    const reviews = store.register(WS, installed[0] as ReturnType<typeof skill>, {
      status: 'active',
      origin: 'installed',
      createdBy: 'user:ana',
    });
    const style = store.register(WS, installed[1] as ReturnType<typeof skill>, {
      status: 'active',
      origin: 'installed',
      createdBy: 'user:ana',
    });
    assert.deepEqual([...store.blocked(WS, installed)], []);
    store.update(WS, reviews.id, { status: 'stale', statusReason: 'the handbook changed' });
    store.update(WS, style.id, { status: 'quarantined' });
    assert.deepEqual(
      [...store.blocked(WS, installed)],
      [
        ['reviews', 'stale: the handbook changed'],
        ['style', 'quarantined'],
      ],
    );
    // Once the files change, the verdict about the old text does not follow them.
    assert.deepEqual([...store.blocked(WS, [skill('Rewritten.')])], []);
    for (const status of ['candidate', 'deprecated'] as const) {
      store.update(WS, reviews.id, { status });
      assert.ok(store.blocked(WS, installed).has('reviews'), status);
    }
    // Replaced by hand and put back by hand: nothing was ever found wrong with it.
    for (const status of ['validated', 'archived'] as const) {
      store.update(WS, reviews.id, { status });
      assert.equal(store.blocked(WS, installed).has('reviews'), false, status);
    }
  });
});
