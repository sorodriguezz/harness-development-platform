// Skill Evaluation (spec §11.2 steps 6–8, §22.7). A candidate is compared with the version
// in use on scenarios the optimizer never saw. Verdicts come from the verification engine;
// here they are only counted. A candidate is eligible when it breaks nothing the baseline
// passed and something measurable got better: more scenarios verified, or the same for
// fewer tokens. Anything that could not be measured leaves the answer open, not favourable.
import type {
  EvaluationDecision,
  ReplayOutcome,
  SplitComparison,
  VariantSummary,
} from '../../core/contracts/index.ts';

/** 95% Wilson score interval for a proportion. With few scenarios it is wide, as it should be. */
export function wilson(successes: number, total: number): [number, number] {
  if (total === 0) return [0, 1];
  const z = 1.96;
  const p = successes / total;
  const denominator = 1 + (z * z) / total;
  const centre = (p + (z * z) / (2 * total)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / denominator;
  const round = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
  return [round(centre - margin), round(centre + margin)];
}

export function summarize(outcomes: ReplayOutcome[]): VariantSummary {
  const verified = outcomes.filter((outcome) => outcome.status === 'verified').length;
  const tokens = outcomes.reduce((sum, outcome) => sum + outcome.tokens, 0);
  return {
    scenarios: outcomes.length,
    verified,
    errors: outcomes.filter((outcome) => outcome.status === 'error').length,
    successRate: outcomes.length === 0 ? 0 : Math.round((verified / outcomes.length) * 1000) / 1000,
    successInterval: wilson(verified, outcomes.length),
    tokens,
    modelCalls: outcomes.reduce((sum, outcome) => sum + outcome.modelCalls, 0),
    tokensPerSuccess: verified === 0 ? null : Math.round(tokens / verified),
  };
}

/** Scenario by scenario: what the candidate lost and what it gained against the baseline. */
export function compare(baseline: ReplayOutcome[], candidate: ReplayOutcome[]): SplitComparison {
  const regressions: SplitComparison['regressions'] = [];
  const improvements: string[] = [];
  for (const before of baseline) {
    const after = candidate.find((outcome) => outcome.scenario === before.scenario);
    if (!after || before.status === 'error' || after.status === 'error') continue;
    // A mandatory check the baseline passed and the candidate does not is a critical
    // regression, even when both end up failing the scenario for other reasons.
    const broken = after.failedPolicies.filter((policy) => !before.failedPolicies.includes(policy));
    if ((before.status === 'verified' && after.status !== 'verified') || broken.length > 0)
      regressions.push({ scenario: before.scenario, policies: broken });
    else if (before.status !== 'verified' && after.status === 'verified') improvements.push(before.scenario);
  }
  return { baseline: summarize(baseline), candidate: summarize(candidate), regressions, improvements };
}

export interface DecisionOptions {
  /** Fraction of the baseline's tokens the candidate must save to count as cheaper. */
  minTokenSaving: number;
}

/** Whether a person may promote the candidate, and why. */
export function decide(
  validation: SplitComparison,
  holdout: SplitComparison,
  options: DecisionOptions,
): { decision: EvaluationDecision; reasons: string[] } {
  const reasons: string[] = [];
  const errors =
    validation.baseline.errors +
    validation.candidate.errors +
    holdout.baseline.errors +
    holdout.candidate.errors;
  if (holdout.baseline.scenarios === 0 || holdout.candidate.scenarios === 0)
    return { decision: 'inconclusive', reasons: ['there is no holdout scenario to judge the candidate on'] };
  if (holdout.baseline.scenarios !== holdout.candidate.scenarios)
    return {
      decision: 'inconclusive',
      reasons: ['baseline and candidate were not replayed on the same holdout scenarios'],
    };
  for (const [name, split] of [
    ['validation', validation],
    ['holdout', holdout],
  ] as const)
    for (const regression of split.regressions)
      reasons.push(
        `critical regression in ${name}: ${regression.scenario}${regression.policies.length ? ` (${regression.policies.join(', ')})` : ''} passed with the current version and not with the candidate`,
      );
  // A regression that was measured is a fact, whatever else could not be measured.
  if (reasons.length > 0) return { decision: 'rejected', reasons };
  if (errors > 0)
    return {
      decision: 'inconclusive',
      reasons: [`${errors} replay(s) could not be completed, so the comparison is not whole`],
    };
  const interval = `95% interval ${holdout.candidate.successInterval.join('–')} on ${holdout.candidate.scenarios} scenario(s)`;
  if (holdout.candidate.verified > holdout.baseline.verified)
    return {
      decision: 'eligible',
      reasons: [
        `holdout: ${holdout.candidate.verified}/${holdout.candidate.scenarios} verified, against ${holdout.baseline.verified}/${holdout.baseline.scenarios} with the current version (${interval})`,
      ],
    };
  if (holdout.candidate.verified < holdout.baseline.verified)
    return {
      decision: 'rejected',
      reasons: [
        `holdout: ${holdout.candidate.verified}/${holdout.candidate.scenarios} verified, fewer than the ${holdout.baseline.verified} of the current version`,
      ],
    };
  const saving =
    holdout.baseline.tokens === 0
      ? 0
      : (holdout.baseline.tokens - holdout.candidate.tokens) / holdout.baseline.tokens;
  if (holdout.candidate.verified > 0 && saving >= options.minTokenSaving)
    return {
      decision: 'eligible',
      reasons: [
        `holdout: the same ${holdout.candidate.verified}/${holdout.candidate.scenarios} verified for ${Math.round(saving * 100)}% fewer tokens (${holdout.candidate.tokens} against ${holdout.baseline.tokens}; ${interval})`,
      ],
    };
  return {
    decision: 'rejected',
    reasons: [
      `no measured benefit on holdout: ${holdout.candidate.verified}/${holdout.candidate.scenarios} verified with both, tokens ${holdout.candidate.tokens} against ${holdout.baseline.tokens}`,
    ],
  };
}
