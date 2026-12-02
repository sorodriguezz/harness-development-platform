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

/** Outcomes by scenario, in the order they were replayed. */
function byScenario(outcomes: ReplayOutcome[]): Map<string, ReplayOutcome[]> {
  const groups = new Map<string, ReplayOutcome[]>();
  for (const outcome of outcomes)
    groups.set(outcome.scenario, [...(groups.get(outcome.scenario) ?? []), outcome]);
  return groups;
}

const verifiedIn = (outcomes: ReplayOutcome[]) =>
  outcomes.filter((outcome) => outcome.status === 'verified').length;
const policiesOf = (outcomes: ReplayOutcome[]) => [
  ...new Set(outcomes.flatMap((outcome) => outcome.failedPolicies)),
];

export function summarize(outcomes: ReplayOutcome[]): VariantSummary {
  const verified = verifiedIn(outcomes);
  const tokens = outcomes.reduce((sum, outcome) => sum + outcome.tokens, 0);
  const groups = [...byScenario(outcomes).values()];
  // Repetitions of one scenario are not independent: the interval is over scenarios, and one
  // counts as solved only when it was verified every time.
  const solved = groups.filter((group) => verifiedIn(group) === group.length).length;
  return {
    scenarios: groups.length,
    replays: outcomes.length,
    verified,
    errors: outcomes.filter((outcome) => outcome.status === 'error').length,
    successRate: outcomes.length === 0 ? 0 : Math.round((verified / outcomes.length) * 1000) / 1000,
    successInterval: wilson(solved, groups.length),
    tokens,
    modelCalls: outcomes.reduce((sum, outcome) => sum + outcome.modelCalls, 0),
    tokensPerSuccess: verified === 0 ? null : Math.round(tokens / verified),
  };
}

/**
 * Scenario by scenario: what the candidate lost and what it gained against the baseline.
 * A scenario may have been replayed several times with each: the candidate regresses where
 * it was verified fewer times.
 */
export function compare(baseline: ReplayOutcome[], candidate: ReplayOutcome[]): SplitComparison {
  const regressions: SplitComparison['regressions'] = [];
  const improvements: string[] = [];
  const after = byScenario(candidate);
  for (const [scenario, reference] of byScenario(baseline)) {
    const replayed = after.get(scenario);
    if (!replayed || [...reference, ...replayed].some((outcome) => outcome.status === 'error')) continue;
    // A mandatory check the baseline passed and the candidate does not is a critical
    // regression, even when both end up failing the scenario for other reasons.
    const known = policiesOf(reference);
    const broken = policiesOf(replayed).filter((policy) => !known.includes(policy));
    const was = verifiedIn(reference);
    const is = verifiedIn(replayed);
    if (is < was || broken.length > 0) regressions.push({ scenario, policies: broken });
    else if (is > was) improvements.push(scenario);
  }
  return { baseline: summarize(baseline), candidate: summarize(candidate), regressions, improvements };
}

export interface DecisionOptions {
  /** Fraction of the baseline's tokens the candidate must save to count as cheaper. */
  minTokenSaving: number;
  /**
   * Set when the provider is not deterministic and each scenario was replayed too few times
   * to tell an effect from the variation between two runs of the same thing.
   */
  noise?: string;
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
  if (
    holdout.baseline.scenarios !== holdout.candidate.scenarios ||
    holdout.baseline.replays !== holdout.candidate.replays
  )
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
  const size = holdout.candidate.replays;
  const interval = `95% interval ${holdout.candidate.successInterval.join('–')} on ${holdout.candidate.scenarios} scenario(s)`;
  // A benefit measured once per scenario with a model that varies from run to run may be
  // that variation: the answer stays open until it is measured more than once.
  const eligible = (reason: string): { decision: EvaluationDecision; reasons: string[] } =>
    options.noise
      ? { decision: 'inconclusive', reasons: [options.noise, `what was seen: ${reason}`] }
      : { decision: 'eligible', reasons: [reason] };
  if (holdout.candidate.verified > holdout.baseline.verified)
    return eligible(
      `holdout: ${holdout.candidate.verified}/${size} verified, against ${holdout.baseline.verified}/${size} with the current version (${interval})`,
    );
  if (holdout.candidate.verified < holdout.baseline.verified)
    return {
      decision: 'rejected',
      reasons: [
        `holdout: ${holdout.candidate.verified}/${size} verified, fewer than the ${holdout.baseline.verified} of the current version`,
      ],
    };
  const saving =
    holdout.baseline.tokens === 0
      ? 0
      : (holdout.baseline.tokens - holdout.candidate.tokens) / holdout.baseline.tokens;
  if (holdout.candidate.verified > 0 && saving >= options.minTokenSaving)
    return eligible(
      `holdout: the same ${holdout.candidate.verified}/${size} verified for ${Math.round(saving * 100)}% fewer tokens (${holdout.candidate.tokens} against ${holdout.baseline.tokens}; ${interval})`,
    );
  return {
    decision: 'rejected',
    reasons: [
      `no measured benefit on holdout: ${holdout.candidate.verified}/${size} verified with both, tokens ${holdout.candidate.tokens} against ${holdout.baseline.tokens}`,
    ],
  };
}

/** Repetitions of a scenario below which a model that varies cannot show an effect. */
export const MIN_REPETITIONS_FOR_A_MODEL = 3;

/**
 * Why a favourable comparison cannot be taken as one. Undefined: it can. A provider that
 * gives the same answer to the same request needs no repetition; a model does.
 */
export function noiseOf(
  provider: string,
  deterministic: boolean,
  repetitions: number,
  setting: string,
): string | undefined {
  if (deterministic || repetitions >= MIN_REPETITIONS_FOR_A_MODEL) return undefined;
  return `${provider} does not answer the same request the same way twice, and each scenario was replayed ${repetitions === 1 ? 'once' : `${repetitions} times`}: at least ${MIN_REPETITIONS_FOR_A_MODEL} are needed to tell an effect from that variation (${setting})`;
}
