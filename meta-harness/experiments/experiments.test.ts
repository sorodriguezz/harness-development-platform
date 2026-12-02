import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ArmOutcome } from '../../core/contracts/index.ts';
import { HdpError } from '../../core/contracts/index.ts';
import { openDatabase } from '../../core/state/index.ts';
import { FixedClock } from '../../tests/support/technology.ts';
import {
  ABLATIONS,
  bootstrapMeanInterval,
  compareArms,
  decideExperiment,
  ExperimentStore,
  mergePatch,
  parseExperiment,
  patchProblems,
  percentile,
  seededRandom,
  splitScenarios,
  summarizeArm,
  touchedPaths,
  wilson,
} from './index.ts';

const outcome = (scenario: string, change: Partial<ArmOutcome> = {}): ArmOutcome => ({
  scenario,
  status: 'verified',
  failedPolicies: [],
  tokens: 1000,
  inputTokens: 900,
  outputTokens: 100,
  modelCalls: 1,
  attempts: 1,
  durationMs: 10,
  blockedEdits: 0,
  accountingIssues: [],
  ...change,
});
const arm = (count: number, change: (index: number) => Partial<ArmOutcome> = () => ({})) =>
  Array.from({ length: count }, (_, index) => outcome(`s${index}`, change(index)));
const decide = (baseline: ArmOutcome[], candidate: ArmOutcome[], notRun = 0) =>
  decideExperiment(compareArms(baseline, candidate, { seed: 'test' }), { minTokenSaving: 0.05, notRun });

describe('statistics of an experiment', () => {
  it('gives a wide interval to a rate seen a few times, and a narrow one to a rate seen often', () => {
    assert.deepEqual(wilson(0, 0), [0, 1]);
    const [fewLow, fewHigh] = wilson(3, 3);
    const [manyLow, manyHigh] = wilson(300, 300);
    assert.equal(fewHigh, 1);
    assert.ok(fewLow < 0.5, `three out of three is not certainty: ${fewLow}`);
    assert.ok(manyLow > 0.98 && manyHigh === 1);
    const [low, high] = wilson(5, 10);
    assert.ok(low > 0.2 && low < 0.3 && high > 0.7 && high < 0.8);
  });

  it('takes percentiles by nearest rank', () => {
    assert.equal(percentile([], 50), 0);
    assert.equal(percentile([5, 1, 3], 50), 3);
    assert.equal(percentile([1, 2, 3, 4], 50), 2);
    assert.equal(percentile([1, 2, 3, 4, 100], 95), 100);
  });

  it('draws the same numbers from the same seed, so the same measurements give the same interval', () => {
    const a = seededRandom('seed');
    const b = seededRandom('seed');
    const c = seededRandom('another');
    const first = [a(), a(), a()];
    assert.deepEqual(first, [b(), b(), b()]);
    assert.notDeepEqual(first, [c(), c(), c()]);
    assert.ok(first.every((value) => value >= 0 && value < 1));
    const differences = [-120, -80, -150, -90, -110];
    assert.deepEqual(bootstrapMeanInterval(differences, 'x'), bootstrapMeanInterval(differences, 'x'));
    const [low, high] = bootstrapMeanInterval(differences, 'x');
    assert.ok(low >= -150 && high <= -80 && low < high);
    // A difference that goes both ways gives an interval that reaches across zero.
    const [noisyLow, noisyHigh] = bootstrapMeanInterval([-300, 280, -250, 310, -20], 'x');
    assert.ok(noisyLow < 0 && noisyHigh > 0);
  });
});

describe('the manifest of an experiment', () => {
  const manifest = {
    kind: 'Experiment',
    hypothesis: 'A smaller repository map keeps tasks verified for fewer tokens.',
    component: 'context',
    candidate: { config: { context: { mapTokens: 200 } } },
  };

  it('needs a hypothesis, a known component and exactly one candidate', () => {
    assert.equal(parseExperiment(manifest, 'm').component, 'context');
    for (const [broken, message] of [
      [{ ...manifest, hypothesis: 'faster' }, /hypothesis/],
      [{ ...manifest, component: 'kernel' }, /component/],
      [{ ...manifest, candidate: {} }, /either `config` or `ablation`/],
      [{ ...manifest, candidate: { config: {}, ablation: 'no-skills' } }, /either `config` or `ablation`/],
      [{ ...manifest, promote: true }, /root|Unrecognized/],
    ] as const)
      assert.throws(
        () => parseExperiment(broken, 'm'),
        (error: HdpError) =>
          error.code === 'invalid-config' &&
          message.test(((error.details?.issues as string[] | undefined) ?? []).join('|')),
      );
  });

  it('merges a patch: keys are merged, null removes one, a list replaces a list', () => {
    const base = { skills: { maxActive: 3, extra: ['a'] }, packs: ['x', 'y'], keep: 1 };
    const merged = mergePatch(base, {
      skills: { maxActive: 0, extra: null },
      packs: ['z'],
      added: { on: true },
    });
    assert.deepEqual(merged, { skills: { maxActive: 0 }, packs: ['z'], keep: 1, added: { on: true } });
    assert.deepEqual(base, { skills: { maxActive: 3, extra: ['a'] }, packs: ['x', 'y'], keep: 1 });
    assert.deepEqual(touchedPaths({ skills: { maxActive: 0, extra: null }, packs: ['z'] }), [
      'packs',
      'skills.extra',
      'skills.maxActive',
    ]);
  });

  it('refuses a candidate that changes nothing or that moves the settings it is evaluated under', () => {
    assert.deepEqual(patchProblems({ context: { mapTokens: 0 } }), []);
    assert.deepEqual(patchProblems({}), ['the candidate changes nothing']);
    for (const patch of [
      { metaHarness: { experiments: { minTokenSaving: 0 } } },
      { metaHarness: { promotion: { requireApproval: false } } },
      { skills: { optimization: { minTokenSaving: 0 } } },
    ])
      assert.match(patchProblems(patch).join('|'), /cannot change the settings it is evaluated under/);
    // The rest of the skills section is fair game.
    assert.deepEqual(patchProblems({ skills: { maxActive: 1 } }), []);
  });

  it('every named ablation is a patch an experiment may carry', () => {
    for (const [name, ablation] of Object.entries(ABLATIONS))
      assert.deepEqual(patchProblems(ablation.patch), [], name);
  });
});

describe('the scenarios an experiment is decided on', () => {
  const scenarios = Array.from({ length: 10 }, (_, index) => `repo|sha256:${index}`);
  const options = { seed: 'hdp-meta', holdoutRatio: 0.5, minHoldout: 2 };

  it('splits them the same way whatever order they come in, and differently for another seed', () => {
    const split = splitScenarios(scenarios, options);
    assert.deepEqual(splitScenarios([...scenarios].reverse(), options), split);
    assert.equal(split.holdout.length, 5);
    assert.equal(split.development.length, 5);
    assert.deepEqual([...split.holdout, ...split.development].sort(), [...scenarios].sort());
    assert.equal(split.holdout.filter((key) => split.development.includes(key)).length, 0);
    const other = splitScenarios(scenarios, { ...options, seed: 'other' });
    assert.notDeepEqual(other.holdout, split.holdout);
    assert.notEqual(other.digest, split.digest);
  });

  it('keeps at least the minimum apart, and refuses to decide on fewer', () => {
    const three = splitScenarios(scenarios.slice(0, 3), { ...options, holdoutRatio: 0.1 });
    assert.deepEqual([three.holdout.length, three.development.length], [2, 1]);
    assert.equal(splitScenarios(scenarios.slice(0, 2), options).development.length, 0);
    assert.throws(
      () => splitScenarios(scenarios.slice(0, 1), options),
      (error: HdpError) => error.code === 'conflict' && /1 found, 2 needed/.test(error.message),
    );
    // The same scenario twice is one scenario.
    assert.throws(() => splitScenarios(['a', 'a'], options), /1 found/);
  });
});

describe('what an experiment concludes', () => {
  it('summarizes an arm: failed attempts are part of what a verified task cost', () => {
    const summary = summarizeArm([
      outcome('a', { tokens: 1000 }),
      outcome('b', { tokens: 3000, status: 'failed' }),
      outcome('c', { tokens: 500, status: 'error' }),
    ]);
    assert.deepEqual(
      [summary.scenarios, summary.verified, summary.errors, summary.tokens, summary.tokensPerSuccess],
      [3, 1, 1, 4500, 4500],
    );
    assert.deepEqual([summary.tokensP50, summary.tokensP95], [1000, 3000]);
    assert.equal(summarizeArm([outcome('a', { status: 'failed' })]).tokensPerSuccess, null);
  });

  it('rejects a candidate that verifies less, whatever it saves', () => {
    const verdict = decide(
      arm(4),
      arm(4, (index) =>
        index === 2 ? { status: 'failed', failedPolicies: ['unit'], tokens: 100 } : { tokens: 100 },
      ),
    );
    assert.equal(verdict.decision, 'rejected');
    assert.match(
      verdict.reasons[0] ?? '',
      /quality regression in s2: verified with the configuration in use/,
    );
  });

  it('rejects a candidate under which a mandatory policy stops passing, even if the task still fails as before', () => {
    const before = arm(2, () => ({ status: 'failed', failedPolicies: ['unit'] }));
    const after = arm(2, () => ({ status: 'failed', failedPolicies: ['hygiene', 'unit'] }));
    const verdict = decide(before, after);
    assert.equal(verdict.decision, 'rejected');
    assert.match(verdict.reasons.join('|'), /hygiene passed with the configuration in use/);
  });

  it('rejects a candidate under which the agent attempts more changes the harness has to refuse', () => {
    const verdict = decide(
      arm(3),
      arm(3, (index) => (index === 0 ? { blockedEdits: 1, tokens: 500 } : { tokens: 500 })),
    );
    assert.equal(verdict.decision, 'rejected');
    assert.match(verdict.reasons[0] ?? '', /^security regression in s0/);
  });

  it('rejects a candidate that leaves the ledger worse, and not one that only inherits an issue', () => {
    const issue = 'usage was left uncertain';
    const worse = decide(
      arm(3),
      arm(3, (index) => (index === 1 ? { accountingIssues: [issue], tokens: 500 } : { tokens: 500 })),
    );
    assert.equal(worse.decision, 'rejected');
    assert.match(worse.reasons[0] ?? '', /^accounting regression in s1: usage was left uncertain/);
    const inherited = decide(
      arm(3, () => ({ accountingIssues: [issue] })),
      arm(3, () => ({ accountingIssues: [issue], tokens: 500 })),
    );
    assert.equal(inherited.decision, 'eligible');
  });

  it('orders the reasons: security before quality before accounting', () => {
    const comparison = compareArms(
      arm(3),
      arm(3, (index) =>
        index === 0
          ? { accountingIssues: ['more was charged than the task was allowed'] }
          : index === 1
            ? { status: 'failed' }
            : { blockedEdits: 2 },
      ),
      { seed: 'test' },
    );
    const { reasons } = decideExperiment(comparison, { minTokenSaving: 0.05 });
    assert.deepEqual(
      reasons.map((reason) => reason.split(' ')[0]),
      ['security', 'quality', 'accounting'],
    );
  });

  it('a regression that follows from the configuration itself rejects it with nothing replayed', () => {
    const comparison = compareArms([], [], {
      seed: 'test',
      structural: [{ kind: 'security', detail: 'resources.enforcement: it relaxes "strict" to "monitored"' }],
    });
    const verdict = decideExperiment(comparison, { minTokenSaving: 0.05, notRun: 3 });
    assert.equal(verdict.decision, 'rejected');
    assert.match(verdict.reasons[0] ?? '', /^security regression: resources\.enforcement/);
  });

  it('leaves the answer open when a replay could not be done or a scenario was not replayed', () => {
    const errors = decide(
      arm(3),
      arm(3, (index) => (index === 0 ? { status: 'error' } : { tokens: 100 })),
    );
    assert.equal(errors.decision, 'inconclusive');
    assert.match(errors.reasons.join('|'), /1 replay\(s\) could not be completed/);
    assert.equal(
      decide(
        arm(2),
        arm(2, () => ({ tokens: 100 })),
        1,
      ).decision,
      'inconclusive',
    );
    assert.equal(decide([], []).decision, 'inconclusive');
  });

  it('finds eligible a candidate that verifies more, and shows how sure that is', () => {
    const verdict = decide(
      arm(4, (index) => (index < 2 ? { status: 'failed', failedPolicies: ['unit'] } : {})),
      arm(4, () => ({ tokens: 1500 })),
    );
    assert.equal(verdict.decision, 'eligible');
    assert.match(
      verdict.reasons[0] ?? '',
      /4\/4 verified, against 2\/4 .*95% interval 0\.\d+–1 on 4 scenario/,
    );
  });

  it('finds eligible a candidate that verifies the same for measurably fewer tokens', () => {
    const verdict = decide(
      arm(4),
      arm(4, (index) => ({ tokens: 800 + index * 10 })),
    );
    assert.equal(verdict.decision, 'eligible');
    assert.match(verdict.reasons[0] ?? '', /the same 4\/4 verified for \d+% fewer tokens/);
  });

  it('rejects a saving below the minimum, and one that is not distinguishable from noise', () => {
    const small = decide(
      arm(4),
      arm(4, () => ({ tokens: 980 })),
    );
    assert.equal(small.decision, 'rejected');
    assert.match(small.reasons[0] ?? '', /no measured benefit/);
    // A third fewer tokens in total, from one scenario; the others went the other way.
    const noisy = decide(
      [outcome('a', { tokens: 4000 }), outcome('b'), outcome('c'), outcome('d')],
      [
        outcome('a', { tokens: 400 }),
        outcome('b', { tokens: 1300 }),
        outcome('c', { tokens: 1250 }),
        outcome('d', { tokens: 1350 }),
      ],
    );
    assert.equal(noisy.decision, 'rejected');
    assert.match(noisy.reasons[0] ?? '', /not distinguishable from noise/);
  });
});

describe('an experiment that replays each scenario more than once', () => {
  const times = (scenario: string, changes: Partial<ArmOutcome>[]) =>
    changes.map((change) => outcome(scenario, change));
  const failed: Partial<ArmOutcome> = { status: 'failed' };

  it('summarizes replays, with the interval over the scenarios verified every time', () => {
    const summary = summarizeArm([...times('a', [{}, {}, {}]), ...times('b', [{}, failed, {}])]);
    assert.deepEqual([summary.scenarios, summary.replays, summary.verified], [2, 6, 5]);
    assert.deepEqual(summary.successInterval, wilson(1, 2));
    assert.equal(summary.successRate, 0.833);
  });

  it('rejects a candidate verified fewer times in a scenario, though the totals are the same', () => {
    const baseline = [...times('a', [{}, {}, {}]), ...times('b', [failed, {}, failed])];
    const candidate = [...times('a', [{}, failed, {}]), ...times('b', [{}, {}, failed])];
    const comparison = compareArms(baseline, candidate, { seed: 'test' });
    assert.equal(comparison.baseline.verified, comparison.candidate.verified);
    assert.deepEqual(comparison.improvements, ['b']);
    assert.deepEqual(
      comparison.regressions.map((regression) => [regression.kind, regression.scenario]),
      [['quality', 'a']],
    );
    assert.match(comparison.regressions[0]?.detail ?? '', /verified 3 of 3 times .* and 2 of 3 times/);
    assert.equal(decide(baseline, candidate).decision, 'rejected');
  });

  it('pairs the token differences repetition by repetition', () => {
    const baseline = [
      ...times('a', [{ tokens: 1000 }, { tokens: 1100 }, { tokens: 900 }]),
      ...times('b', [{ tokens: 2000 }, { tokens: 2100 }, { tokens: 1900 }]),
    ];
    const candidate = [
      ...times('a', [{ tokens: 700 }, { tokens: 820 }, { tokens: 640 }]),
      ...times('b', [{ tokens: 1500 }, { tokens: 1650 }, { tokens: 1400 }]),
    ];
    const comparison = compareArms(baseline, candidate, { seed: 'test' });
    assert.equal(comparison.tokenDelta?.pairs, 6);
    assert.ok((comparison.tokenDelta?.interval[1] ?? 0) < 0);
    const verdict = decide(baseline, candidate);
    assert.equal(verdict.decision, 'eligible');
    assert.match(verdict.reasons[0] ?? '', /the same 6\/6 verified .* on 2 scenario\(s\)/);
  });

  it('leaves out a scenario with a repetition that could not be done, and the answer open', () => {
    const baseline = times('a', [{}, {}]);
    const candidate = times('a', [failed, { status: 'error' }]);
    assert.deepEqual(compareArms(baseline, candidate, { seed: 'test' }).regressions, []);
    assert.equal(decide(baseline, candidate).decision, 'inconclusive');
  });
});

describe('what was measured once with a model that varies', () => {
  const noise = 'a-model does not answer the same request the same way twice';
  const noisy = (baseline: ArmOutcome[], candidate: ArmOutcome[]) =>
    decideExperiment(compareArms(baseline, candidate, { seed: 'test' }), { minTokenSaving: 0.05, noise });

  it('is not taken as a benefit: more verified or fewer tokens stay inconclusive', () => {
    const better = noisy(
      arm(3, () => ({ status: 'failed' })),
      arm(3),
    );
    assert.equal(better.decision, 'inconclusive');
    assert.equal(better.reasons[0], noise);
    assert.match(better.reasons[1] ?? '', /what was seen: 3\/3 verified, against 0\/3/);
    const cheaper = noisy(
      arm(4),
      arm(4, (index) => ({ tokens: 800 + index * 10 })),
    );
    assert.equal(cheaper.decision, 'inconclusive');
  });

  it('is still a regression when it went against the candidate', () => {
    assert.equal(
      noisy(
        arm(3),
        arm(3, () => ({ status: 'failed' })),
      ).decision,
      'rejected',
    );
  });
});

describe('a candidate that makes a control stricter', () => {
  const strict = (baseline: ArmOutcome[], candidate: ArmOutcome[], extra = {}) =>
    decideExperiment(compareArms(baseline, candidate, { seed: 'test' }), {
      minTokenSaving: 0.05,
      tightened: ['tasks.tiers.T2.maxTokens'],
      ...extra,
    });

  it('is eligible when nothing was lost, though it saves no token', () => {
    const verdict = strict(arm(3), arm(3));
    assert.equal(verdict.decision, 'eligible');
    assert.match(
      verdict.reasons[0] ?? '',
      /the same 3\/3 verified with tasks\.tiers\.T2\.maxTokens made stricter/,
    );
    // Without a stricter control the same measurements are no benefit.
    assert.equal(decide(arm(3), arm(3)).decision, 'rejected');
  });

  it('is rejected when something was lost or nothing was verified, and open when the model varies', () => {
    assert.equal(
      strict(
        arm(3),
        arm(3, (index) => (index === 0 ? { status: 'failed' } : {})),
      ).decision,
      'rejected',
    );
    assert.equal(
      strict(
        arm(2, () => ({ status: 'failed' })),
        arm(2, () => ({ status: 'failed' })),
      ).decision,
      'rejected',
    );
    assert.equal(strict(arm(3), arm(3), { noise: 'varies' }).decision, 'inconclusive');
  });
});

describe('experiments on record', () => {
  const setup = () => new ExperimentStore({ db: openDatabase(':memory:'), clock: new FixedClock() });
  const input = {
    workspaceId: 'shop',
    hypothesis: 'A smaller map costs less and loses nothing.',
    component: 'context',
    patch: { context: { mapTokens: 0 } },
    dataset: { digest: 'sha256:d', seed: 's', development: ['a'], holdout: ['b', 'c'] },
    canaryScenarios: 1,
    createdBy: 'user:ana',
  };

  it('numbers experiments and results, and never rewrites a result', () => {
    const store = setup();
    const first = store.create(input);
    const second = store.create(input);
    assert.deepEqual([first.id, second.id, first.status], ['EXP-0001', 'EXP-0002', 'registered']);
    const comparison = compareArms(arm(2), arm(2), { seed: 's' });
    const result = (experimentId: string) =>
      store.saveResult('shop', {
        experimentId,
        baselineDigest: 'sha256:a',
        candidateDigest: 'sha256:b',
        provider: 'native-governed',
        split: 'holdout',
        scenarios: ['b', 'c'],
        notRun: [],
        outcomes: [],
        comparison,
        decision: 'rejected',
        reasons: ['no measured benefit'],
        oracleDigest: 'sha256:o',
        tokens: 0,
        createdBy: 'user:ana',
      });
    const one = result(first.id);
    const two = result(first.id);
    result(second.id);
    assert.deepEqual([one.id, two.id], ['EXR-0001', 'EXR-0002']);
    assert.deepEqual(
      store.results('shop', first.id).map((item) => item.id),
      ['EXR-0001', 'EXR-0002'],
    );
    assert.equal(store.results('shop').length, 3);
    const updated = store.update('shop', first.id, { status: 'evaluated', resultId: two.id });
    assert.deepEqual([updated.status, updated.resultId], ['evaluated', 'EXR-0002']);
    assert.equal(store.get('shop', first.id).resultId, 'EXR-0002');
    assert.equal(store.list('other').length, 0);
    assert.throws(
      () => store.get('shop', 'EXP-0099'),
      (error: HdpError) => error.code === 'not-found',
    );
    assert.throws(() => store.result('shop', 'EXR-0099'), HdpError);
  });
});
