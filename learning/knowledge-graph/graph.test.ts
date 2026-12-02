import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDatabase } from '../../core/state/index.ts';
import { FixedClock } from '../../tests/support/technology.ts';
import {
  diffFacts,
  impactOf,
  type KnowledgeArtifact,
  KnowledgeFactStore,
  technologyFact,
  versionsOf,
  versionsValue,
} from './graph.ts';

const EXPRESS = technologyFact('npm:express');
/** Caret ranges over whole major versions are all these tests need. */
const satisfies = (version: string, range: string) =>
  range === '*'
    ? true
    : range.startsWith('^')
      ? version.split('.')[0] === range.slice(1).split('.')[0]
      : undefined;
const facts = (entries: Record<string, string>) => new Map(Object.entries(entries));
const versions = (...list: string[]) => versionsValue(list);

const ARTIFACTS: KnowledgeArtifact[] = [
  {
    kind: 'skill',
    id: 'express-four',
    dependencies: [{ fact: EXPRESS, policy: 'range', range: '^4.0.0', tested: ['4.18.0'] }],
  },
  { kind: 'skill', id: 'onboarding', dependencies: [{ fact: 'knowledge:handbook', policy: 'any-change' }] },
  { kind: 'skill', id: 'general', dependencies: [] },
  { kind: 'memory', id: 'MEM-0001', dependencies: [{ fact: EXPRESS, policy: 'any-change' }] },
  {
    kind: 'memory',
    id: 'MEM-0002',
    dependencies: [{ fact: technologyFact('npm:zod'), policy: 'any-change' }],
  },
];
const impacts = (before: Record<string, string>, after: Record<string, string>) =>
  impactOf(diffFacts(facts(before), facts(after)), ARTIFACTS, satisfies);

describe('facts', () => {
  it('are compared by value; one seen for the first time is not a change', () => {
    assert.equal(EXPRESS, 'technology:npm:express');
    assert.equal(versions('4.19.2', '4.18.0', '4.19.2'), '["4.18.0","4.19.2"]');
    assert.deepEqual(versionsOf(versions('2.0.0', '1.0.0')), ['1.0.0', '2.0.0']);
    assert.deepEqual(versionsOf('not json'), []);
    assert.deepEqual(diffFacts(facts({}), facts({ [EXPRESS]: versions('4.18.0') })), []);
    assert.deepEqual(
      diffFacts(facts({ [EXPRESS]: versions('4.18.0') }), facts({ [EXPRESS]: versions('4.18.0') })),
      [],
    );
    assert.deepEqual(
      diffFacts(facts({ [EXPRESS]: versions('4.18.0'), b: 'x' }), facts({ [EXPRESS]: versions('5.0.0') })),
      [
        { id: 'b', before: 'x' },
        { id: EXPRESS, before: versions('4.18.0'), after: versions('5.0.0') },
      ],
    );
  });
});

describe('impact of a change', () => {
  it('a new major version invalidates what was written for the old one, and only that', () => {
    const result = impacts({ [EXPRESS]: versions('4.18.0') }, { [EXPRESS]: versions('5.0.0') });
    assert.deepEqual(result, [
      {
        kind: 'memory',
        id: 'MEM-0001',
        fact: EXPRESS,
        effect: 'invalidate',
        reason: 'technology:npm:express changed',
      },
      {
        kind: 'skill',
        id: 'express-four',
        fact: EXPRESS,
        effect: 'invalidate',
        reason: 'npm:express is now 5.0.0, outside ^4.0.0',
      },
    ]);
    // Nothing happens to what stands on other facts, or on none.
    assert.equal(
      result.some((impact) => ['onboarding', 'general', 'MEM-0002'].includes(impact.id)),
      false,
    );
  });

  it('a skill stays valid while a version it was written for is still in use', () => {
    const result = impacts({ [EXPRESS]: versions('4.18.0') }, { [EXPRESS]: versions('4.18.0', '5.0.0') });
    assert.deepEqual(
      result.map((impact) => `${impact.kind}:${impact.id}:${impact.effect}`),
      ['memory:MEM-0001:invalidate'],
    );
  });

  it('a new version inside the range asks for a new evaluation, unless it was already evaluated', () => {
    const untested = impacts({ [EXPRESS]: versions('4.18.0') }, { [EXPRESS]: versions('4.19.2') });
    assert.deepEqual(
      untested.find((impact) => impact.id === 'express-four'),
      {
        kind: 'skill',
        id: 'express-four',
        fact: EXPRESS,
        effect: 'revalidate',
        reason: 'npm:express@4.19.2 is inside ^4.0.0 but was not evaluated',
      },
    );
    const tested = impacts({ [EXPRESS]: versions('4.17.0') }, { [EXPRESS]: versions('4.18.0') });
    assert.equal(
      tested.some((impact) => impact.id === 'express-four'),
      false,
    );
  });

  it('a technology that is no longer used invalidates what depends on it', () => {
    const result = impacts({ [EXPRESS]: versions('4.18.0') }, {});
    assert.deepEqual(
      result.map((impact) => [impact.id, impact.effect, impact.reason]),
      [
        ['MEM-0001', 'invalidate', 'technology:npm:express is no longer observed'],
        ['express-four', 'invalidate', 'npm:express is no longer used'],
      ],
    );
  });

  it('a document that changed makes stale the skill that stands on it', () => {
    assert.deepEqual(impacts({ 'knowledge:handbook': 'sha256:a' }, { 'knowledge:handbook': 'sha256:b' }), [
      {
        kind: 'skill',
        id: 'onboarding',
        fact: 'knowledge:handbook',
        effect: 'invalidate',
        reason: 'knowledge:handbook changed',
      },
    ]);
  });

  it('with several dependencies the strongest effect is the one reported', () => {
    const artifact: KnowledgeArtifact = {
      kind: 'skill',
      id: 'both',
      dependencies: [
        { fact: EXPRESS, policy: 'range', range: '^4.0.0' },
        { fact: 'knowledge:handbook', policy: 'any-change' },
      ],
    };
    const changes = diffFacts(
      facts({ [EXPRESS]: versions('4.18.0'), 'knowledge:handbook': 'sha256:a' }),
      facts({ [EXPRESS]: versions('4.19.0'), 'knowledge:handbook': 'sha256:b' }),
    );
    assert.deepEqual(
      impactOf(changes, [artifact], satisfies).map((impact) => impact.effect),
      ['invalidate'],
    );
  });
});

describe('fact store', () => {
  it('keeps what was last observed per workspace, and drops what is no longer watched', () => {
    const store = new KnowledgeFactStore({ db: openDatabase(':memory:'), clock: new FixedClock() });
    assert.deepEqual([...store.all('shop')], []);
    store.replace('shop', [
      { id: EXPRESS, value: versions('4.18.0') },
      { id: 'knowledge:handbook', value: 'sha256:a' },
    ]);
    store.replace('other', [{ id: EXPRESS, value: versions('5.0.0') }]);
    assert.deepEqual(
      [...store.all('shop')],
      [
        ['knowledge:handbook', 'sha256:a'],
        [EXPRESS, versions('4.18.0')],
      ],
    );
    store.replace('shop', [{ id: EXPRESS, value: versions('4.19.2') }]);
    assert.deepEqual([...store.all('shop')], [[EXPRESS, versions('4.19.2')]]);
    assert.deepEqual([...store.all('other')], [[EXPRESS, versions('5.0.0')]]);
  });
});
