import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import {
  type Experience,
  type ExperienceRef,
  type FailureCause,
  HdpError,
} from '../../core/contracts/index.ts';
import { assertDisjoint, buildDataset, type DatasetOptions, groupScenarios } from './builder.ts';

const OPTIONS: DatasetOptions = {
  seed: 'hdp',
  holdoutRatio: 0.3,
  validationRatio: 0.2,
  minHoldout: 2,
  minTrain: 1,
};

let sequence = 0;
function ref(
  scenario: string,
  overrides: Partial<Experience> = {},
  cause: FailureCause = 'unknown',
): ExperienceRef {
  sequence += 1;
  const id = String(sequence).padStart(4, '0');
  return {
    memoryId: `MEM-${id}`,
    namespace: 'repository:orders',
    experience: {
      runId: `RUN-${id}`,
      taskId: `TASK-${id}`,
      repositories: ['orders'],
      baselines: { orders: 'a'.repeat(40) },
      objective: `Scenario ${scenario}`,
      category: 'bugfix',
      tier: 2,
      risk: 'low',
      specificationDigest: `sha256:${scenario}`,
      skills: [],
      provider: 'native-governed',
      outcome: cause === 'none' ? 'verified' : 'blocked',
      attempts: 1,
      failedPolicies: [],
      findings: [],
      tokens: 100,
      modelCalls: 1,
      diagnosis: { cause, basis: 'test' },
      ...overrides,
    },
  };
}
const scenarios = (count: number) => Array.from({ length: count }, (_, index) => ref(`s${index}`));
const keys = (split: { key: string }[]) => split.map((scenario) => scenario.key);

describe('dataset of a skill', () => {
  it('splits by scenario: every run of one scenario lands in the same split', () => {
    const experiences = [...scenarios(10), ref('s0'), ref('s0', {}, 'none'), ref('s3')];
    const dataset = buildDataset(experiences, OPTIONS);
    assert.equal(dataset.holdout.length, 3);
    assert.equal(dataset.validation.length, 2);
    assert.equal(dataset.train.length, 5);
    const all = [...dataset.train, ...dataset.validation, ...dataset.holdout];
    assert.equal(new Set(keys(all)).size, 10);
    const s0 = all.find((scenario) => scenario.key === 'orders|sha256:s0');
    assert.equal(s0?.runs.length, 3);
    // Failed and verified runs of a scenario are both kept, oldest first.
    assert.deepEqual(
      s0?.runs.map((run) => run.experience.outcome),
      ['blocked', 'blocked', 'verified'],
    );
    assert.doesNotThrow(() => assertDisjoint(dataset));
  });

  it('is the same for the same experiences and seed, and different for another seed', () => {
    const experiences = scenarios(12);
    const first = buildDataset(experiences, OPTIONS);
    const again = buildDataset([...experiences].reverse(), OPTIONS);
    assert.equal(again.digest, first.digest);
    assert.deepEqual(keys(again.holdout), keys(first.holdout));
    const other = buildDataset(experiences, { ...OPTIONS, seed: 'another' });
    assert.notEqual(other.digest, first.digest);
  });

  it('the same specification in another repository is another scenario', () => {
    const { scenarios: grouped } = groupScenarios([ref('same'), ref('same', { repositories: ['billing'] })]);
    assert.deepEqual(keys(grouped), ['billing|sha256:same', 'orders|sha256:same']);
  });

  it('leaves out, and counts, what says nothing about a skill and what is recorded twice', () => {
    const duplicate = ref('s1');
    const experiences = [
      ...scenarios(4),
      ref('outage', {}, 'environment'),
      ref('flaky-check', {}, 'verifier'),
      ref('no-budget', {}, 'strategy'),
      { ...duplicate, memoryId: 'MEM-copy-a' },
      { ...duplicate, memoryId: 'MEM-copy-b' },
    ];
    const dataset = buildDataset(experiences, { ...OPTIONS, validationRatio: 0 });
    assert.equal(dataset.train.length + dataset.holdout.length, 4);
    assert.deepEqual(
      dataset.excluded.map((item) => item.reason.split(':')[0]),
      [
        'attributed to environment',
        'attributed to verifier',
        'attributed to strategy',
        `duplicate of run ${duplicate.experience.runId}`,
      ],
    );
  });

  it('refuses to build one without enough independent scenarios to hold out', () => {
    const many = Array.from({ length: 9 }, () => ref('only-one'));
    assert.throws(
      () => buildDataset(many, OPTIONS),
      (error: unknown) =>
        error instanceof HdpError &&
        error.code === 'conflict' &&
        /not enough independent scenarios: 1 found, 1 needed to train and 2 to hold out/.test(error.message),
    );
    assert.throws(() => buildDataset(scenarios(2), OPTIONS), /not enough independent scenarios/);
    // Three scenarios: two are held out, one trains.
    const smallest = buildDataset(scenarios(3), { ...OPTIONS, validationRatio: 0 });
    assert.equal(smallest.holdout.length, 2);
    assert.equal(smallest.train.length, 1);
  });

  it('detects a scenario or a run that appears in more than one split', () => {
    const dataset = buildDataset(scenarios(6), OPTIONS);
    const [leaked] = dataset.holdout;
    assert.ok(leaked);
    const mixed = (error: unknown) =>
      error instanceof HdpError &&
      error.code === 'governance-rejected' &&
      /mixes training and evaluation/.test(error.message);
    assert.throws(() => assertDisjoint({ ...dataset, train: [...dataset.train, leaked] }), mixed);
    // The same run filed under another scenario's name is still the same run.
    const [trained] = dataset.train;
    assert.ok(trained);
    const smuggled = { key: trained.key, runs: [...trained.runs, ...leaked.runs] };
    assert.throws(
      () => assertDisjoint({ ...dataset, train: [smuggled, ...dataset.train.slice(1)] }),
      (error: unknown) =>
        mixed(error) &&
        ((error as HdpError).details.issues as string[]).some((issue) =>
          /does not belong to scenario/.test(issue),
        ),
    );
  });

  it('never puts a scenario in two splits, whatever the experiences and the seed (property)', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            scenario: fc.integer({ min: 0, max: 14 }),
            repository: fc.constantFrom('orders', 'billing'),
          }),
          {
            minLength: 6,
            maxLength: 60,
          },
        ),
        fc.string({ maxLength: 8 }),
        (items, seed) => {
          const experiences = items.map((item) =>
            ref(`p${item.scenario}`, { repositories: [item.repository] }),
          );
          let dataset: ReturnType<typeof buildDataset>;
          try {
            dataset = buildDataset(experiences, { ...OPTIONS, seed });
          } catch (error) {
            return error instanceof HdpError && error.code === 'conflict';
          }
          const where = new Map<string, string>();
          for (const [name, split] of Object.entries({
            train: dataset.train,
            validation: dataset.validation,
            holdout: dataset.holdout,
          }))
            for (const scenario of split)
              for (const run of scenario.runs) {
                const id = `${run.experience.repositories.join('+')}|${run.experience.specificationDigest}`;
                if (where.has(id) && where.get(id) !== name) return false;
                where.set(id, name);
              }
          const total = dataset.train.length + dataset.validation.length + dataset.holdout.length;
          return dataset.holdout.length >= 2 && dataset.train.length >= 1 && total === where.size;
        },
      ),
      { numRuns: 200 },
    );
  });
});
