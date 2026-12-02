import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ReplayOutcome } from '../../core/contracts/index.ts';
import { compare, decide, MIN_REPETITIONS_FOR_A_MODEL, noiseOf, summarize, wilson } from './evaluate.ts';

const outcome = (
  scenario: string,
  status: ReplayOutcome['status'],
  tokens = 1000,
  failedPolicies: string[] = [],
) => ({
  scenario,
  status,
  failedPolicies,
  tokens,
  modelCalls: 1,
  attempts: 1,
});
const all = (status: ReplayOutcome['status'], count: number, tokens = 1000) =>
  Array.from({ length: count }, (_, index) => outcome(`s${index}`, status, tokens));
const NONE = compare([], []);
const OPTIONS = { minTokenSaving: 0.1 };

describe('summary of a variant', () => {
  it('counts what was verified and what it cost, failures included', () => {
    const summary = summarize([
      outcome('a', 'verified', 400),
      outcome('b', 'failed', 900),
      outcome('c', 'error', 100),
    ]);
    assert.deepEqual(summary, {
      scenarios: 3,
      replays: 3,
      verified: 1,
      errors: 1,
      successRate: 0.333,
      successInterval: [0.061, 0.792],
      tokens: 1400,
      modelCalls: 3,
      tokensPerSuccess: 1400,
    });
    assert.equal(summarize([outcome('a', 'failed')]).tokensPerSuccess, null);
    assert.deepEqual(summarize([]).successInterval, [0, 1]);
  });

  it('the interval is wide with few scenarios and narrows with many', () => {
    assert.deepEqual(wilson(2, 2), [0.342, 1]);
    assert.deepEqual(wilson(0, 2), [0, 0.658]);
    const many = wilson(200, 200);
    assert.ok(many[0] > 0.98 && many[1] === 1);
    const [low, high] = wilson(50, 100);
    assert.ok(low > 0.4 && low < 0.5 && high > 0.5 && high < 0.6);
  });
});

describe('comparison with the installed version', () => {
  it('finds what the candidate lost and what it gained, scenario by scenario', () => {
    const comparison = compare(
      [
        outcome('a', 'verified'),
        outcome('b', 'failed', 1000, ['unit']),
        outcome('c', 'failed', 1000, ['unit']),
      ],
      [
        outcome('a', 'failed', 1000, ['lint']),
        outcome('b', 'verified'),
        outcome('c', 'failed', 1000, ['unit', 'security']),
      ],
    );
    assert.deepEqual(comparison.regressions, [
      { scenario: 'a', policies: ['lint'] },
      // Both fail the scenario, and the candidate also breaks a check the installed one passed.
      { scenario: 'c', policies: ['security'] },
    ]);
    assert.deepEqual(comparison.improvements, ['b']);
  });

  it('a replay that could not be done is neither a regression nor an improvement', () => {
    const comparison = compare(
      [outcome('a', 'verified'), outcome('b', 'error')],
      [outcome('a', 'error'), outcome('b', 'verified')],
    );
    assert.deepEqual(comparison.regressions, []);
    assert.deepEqual(comparison.improvements, []);
  });
});

describe('decision', () => {
  it('is eligible when more holdout scenarios are verified and nothing regressed', () => {
    const verdict = decide(NONE, compare(all('failed', 3), all('verified', 3)), OPTIONS);
    assert.equal(verdict.decision, 'eligible');
    assert.match(
      verdict.reasons[0] ?? '',
      /holdout: 3\/3 verified, against 0\/3 with the current version \(95% interval 0\.438–1 on 3 scenario\(s\)\)/,
    );
  });

  it('is eligible at equal correctness only when it is measurably cheaper', () => {
    const cheaper = decide(NONE, compare(all('verified', 3, 1000), all('verified', 3, 850)), OPTIONS);
    assert.equal(cheaper.decision, 'eligible');
    assert.match(cheaper.reasons[0] ?? '', /the same 3\/3 verified for 15% fewer tokens/);
    const marginal = decide(NONE, compare(all('verified', 3, 1000), all('verified', 3, 950)), OPTIONS);
    assert.equal(marginal.decision, 'rejected');
    assert.match(marginal.reasons[0] ?? '', /no measured benefit on holdout/);
    // Cheaper at failing everything is not a benefit.
    assert.equal(
      decide(NONE, compare(all('failed', 3, 1000), all('failed', 3, 100)), OPTIONS).decision,
      'rejected',
    );
  });

  it('rejects a critical regression, in validation or in holdout, whatever else improved', () => {
    const holdout = compare(
      [outcome('a', 'verified', 1000), outcome('b', 'failed', 1000), outcome('c', 'failed', 1000)],
      [
        outcome('a', 'failed', 100, ['security']),
        outcome('b', 'verified', 100),
        outcome('c', 'verified', 100),
      ],
    );
    const verdict = decide(NONE, holdout, OPTIONS);
    assert.equal(verdict.decision, 'rejected');
    assert.match(
      verdict.reasons[0] ?? '',
      /critical regression in holdout: a \(security\) passed with the current version/,
    );
    const inValidation = decide(
      compare([outcome('v', 'verified')], [outcome('v', 'failed', 1000, ['unit'])]),
      compare(all('failed', 2), all('verified', 2)),
      OPTIONS,
    );
    assert.equal(inValidation.decision, 'rejected');
    assert.match(inValidation.reasons[0] ?? '', /critical regression in validation/);
    assert.equal(decide(NONE, compare(all('verified', 3), all('failed', 3)), OPTIONS).decision, 'rejected');
  });

  it('stays open when the comparison is not whole', () => {
    assert.deepEqual(decide(NONE, NONE, OPTIONS), {
      decision: 'inconclusive',
      reasons: ['there is no holdout scenario to judge the candidate on'],
    });
    const cut = decide(
      NONE,
      compare(
        [outcome('a', 'failed'), outcome('b', 'failed')],
        [outcome('a', 'verified'), outcome('b', 'error')],
      ),
      OPTIONS,
    );
    assert.equal(cut.decision, 'inconclusive');
    assert.match(cut.reasons[0] ?? '', /1 replay\(s\) could not be completed/);
    assert.equal(
      decide(NONE, compare(all('failed', 3), all('verified', 2)), OPTIONS).decision,
      'inconclusive',
    );
    // A regression that was measured stands even if another replay could not be done.
    const both = decide(
      NONE,
      compare(
        [outcome('a', 'verified'), outcome('b', 'failed')],
        [outcome('a', 'failed'), outcome('b', 'error')],
      ),
      OPTIONS,
    );
    assert.equal(both.decision, 'rejected');
  });
});

describe('scenarios replayed more than once', () => {
  const times = (scenario: string, statuses: ReplayOutcome['status'][], tokens = 1000) =>
    statuses.map((status) => outcome(scenario, status, tokens));

  it('counts replays, and gives the interval over scenarios verified every time', () => {
    const summary = summarize([
      ...times('a', ['verified', 'verified', 'verified']),
      ...times('b', ['verified', 'failed', 'verified']),
    ]);
    assert.deepEqual(
      [summary.scenarios, summary.replays, summary.verified, summary.successRate],
      [2, 6, 5, 0.833],
    );
    // One scenario of two was verified every time: repetitions do not narrow the interval.
    assert.deepEqual(summary.successInterval, wilson(1, 2));
  });

  it('a candidate verified fewer times in a scenario regressed there, and more times improved', () => {
    const comparison = compare(
      [
        ...times('a', ['verified', 'verified', 'verified']),
        ...times('b', ['failed', 'verified', 'failed']),
        ...times('c', ['verified', 'verified', 'verified']),
      ],
      [
        ...times('a', ['verified', 'failed', 'verified']),
        ...times('b', ['verified', 'verified', 'failed']),
        ...times('c', ['verified', 'verified', 'verified']),
      ],
    );
    assert.deepEqual(comparison.regressions, [{ scenario: 'a', policies: [] }]);
    assert.deepEqual(comparison.improvements, ['b']);
    // The totals are the same: only the scenario by scenario comparison shows the loss.
    assert.equal(comparison.baseline.verified, comparison.candidate.verified);
    assert.equal(decide(NONE, comparison, OPTIONS).decision, 'rejected');
  });

  it('a scenario with a repetition that could not be done is left out of the comparison', () => {
    const comparison = compare(times('a', ['verified', 'verified']), times('a', ['failed', 'error']));
    assert.deepEqual(comparison.regressions, []);
    assert.equal(decide(NONE, comparison, OPTIONS).decision, 'inconclusive');
  });

  it('a different number of repetitions on each side is not a comparison', () => {
    const verdict = decide(
      NONE,
      compare(times('a', ['failed', 'failed']), times('a', ['verified'])),
      OPTIONS,
    );
    assert.equal(verdict.decision, 'inconclusive');
  });
});

describe('a model that varies from run to run', () => {
  it('needs each scenario repeated before a benefit is believed; a deterministic provider does not', () => {
    assert.equal(noiseOf('scripted', true, 1, 'x.repetitions'), undefined);
    assert.equal(noiseOf('a-model', false, MIN_REPETITIONS_FOR_A_MODEL, 'x.repetitions'), undefined);
    assert.match(
      noiseOf('a-model', false, 1, 'x.repetitions') ?? '',
      /replayed once: at least 3 .*x\.repetitions/,
    );
    assert.match(noiseOf('a-model', false, 2, 'x.repetitions') ?? '', /replayed 2 times/);
  });

  it('leaves a favourable comparison open, saying what was seen', () => {
    const noise = noiseOf('a-model', false, 1, 'skills.optimization.repetitions') as string;
    const better = decide(NONE, compare(all('failed', 3), all('verified', 3)), { ...OPTIONS, noise });
    assert.equal(better.decision, 'inconclusive');
    assert.equal(better.reasons[0], noise);
    assert.match(better.reasons[1] ?? '', /what was seen: holdout: 3\/3 verified, against 0\/3/);
    const cheaper = decide(NONE, compare(all('verified', 3), all('verified', 3, 500)), { ...OPTIONS, noise });
    assert.equal(cheaper.decision, 'inconclusive');
  });

  it('still rejects what was measured against the candidate', () => {
    const noise = noiseOf('a-model', false, 1, 'skills.optimization.repetitions') as string;
    assert.equal(
      decide(NONE, compare(all('verified', 3), all('failed', 3)), { ...OPTIONS, noise }).decision,
      'rejected',
    );
    assert.equal(
      decide(NONE, compare(all('verified', 3), all('verified', 3)), { ...OPTIONS, noise }).decision,
      'rejected',
    );
  });
});
