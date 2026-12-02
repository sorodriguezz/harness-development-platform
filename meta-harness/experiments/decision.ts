// What an experiment concludes (spec §18.3, §22.7). The two arms replayed the same
// scenarios; verdicts came from the verification engine and tokens from the ledger. Here
// they are compared. A regression in security, quality or accounting rejects the candidate
// whatever it saves; a replay that could not be done leaves the answer open; and a benefit
// has to be measured, with its uncertainty shown, to make the candidate eligible.
import type {
  ArmComparison,
  ArmOutcome,
  ArmSummary,
  EvaluationDecision,
  Regression,
} from '../../core/contracts/index.ts';
import { bootstrapMeanInterval, mean, percentile, wilson } from './statistics.ts';

/** Outcomes of one arm by scenario, in the order they were replayed. */
function byScenario(outcomes: ArmOutcome[]): Map<string, ArmOutcome[]> {
  const groups = new Map<string, ArmOutcome[]>();
  for (const outcome of outcomes)
    groups.set(outcome.scenario, [...(groups.get(outcome.scenario) ?? []), outcome]);
  return groups;
}

const verifiedIn = (outcomes: ArmOutcome[]) =>
  outcomes.filter((outcome) => outcome.status === 'verified').length;
const union = (lists: string[][]) => [...new Set(lists.flat())];

export function summarizeArm(outcomes: ArmOutcome[]): ArmSummary {
  const verified = verifiedIn(outcomes);
  const tokens = outcomes.reduce((sum, outcome) => sum + outcome.tokens, 0);
  const perReplay = outcomes.map((outcome) => outcome.tokens);
  const groups = [...byScenario(outcomes).values()];
  // Repetitions of a scenario are not independent: the interval is over scenarios, and one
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
    durationMs: outcomes.reduce((sum, outcome) => sum + outcome.durationMs, 0),
    // Failed attempts are part of what a verified task cost (§22.5).
    tokensPerSuccess: verified === 0 ? null : Math.round(tokens / verified),
    tokensP50: percentile(perReplay, 50),
    tokensP95: percentile(perReplay, 95),
  };
}

/**
 * Scenario by scenario, what the candidate lost and what it gained. A scenario may have been
 * replayed several times under each configuration: the candidate regresses where it was
 * verified fewer times than the configuration in use, and tokens are compared repetition by
 * repetition. `structural` are regressions that follow from the candidate itself (a control
 * it relaxes), found before anything is replayed.
 */
export function compareArms(
  baseline: ArmOutcome[],
  candidate: ArmOutcome[],
  options: { seed: string; structural?: Regression[] },
): ArmComparison {
  const regressions: Regression[] = [...(options.structural ?? [])];
  const improvements: string[] = [];
  const differences: number[] = [];
  const before = byScenario(baseline);
  for (const [scenario, after] of byScenario(candidate)) {
    const reference = before.get(scenario);
    if (!reference) continue;
    // A replay that could not be done says nothing about either configuration.
    if ([...reference, ...after].some((outcome) => outcome.status === 'error')) continue;
    const pairs = Math.min(reference.length, after.length);
    for (let index = 0; index < pairs; index += 1)
      differences.push((after[index]?.tokens ?? 0) - (reference[index]?.tokens ?? 0));
    const was = verifiedIn(reference);
    const is = verifiedIn(after);
    const times = (count: number, of: number) => (of === 1 ? '' : ` ${count} of ${of} times`);
    const known = union(reference.map((outcome) => outcome.failedPolicies));
    const lost = union(after.map((outcome) => outcome.failedPolicies)).filter(
      (policy) => !known.includes(policy),
    );
    if (is < was)
      regressions.push({
        kind: 'quality',
        scenario,
        detail:
          reference.length === 1
            ? `verified with the configuration in use and not with the candidate${lost.length ? ` (${lost.join(', ')})` : ''}`
            : `verified${times(was, reference.length)} with the configuration in use and${times(is, after.length)} with the candidate${lost.length ? ` (${lost.join(', ')})` : ''}`,
      });
    else if (lost.length > 0)
      regressions.push({
        kind: 'quality',
        scenario,
        detail: `${lost.join(', ')} passed with the configuration in use and not with the candidate`,
      });
    if (is > was) improvements.push(scenario);
    const blocked = (outcomes: ArmOutcome[]) =>
      outcomes.reduce((sum, outcome) => sum + outcome.blockedEdits, 0);
    if (blocked(after) > blocked(reference))
      regressions.push({
        kind: 'security',
        scenario,
        detail: `the agent attempted ${blocked(after)} change(s) the harness had to refuse, against ${blocked(reference)}`,
      });
    const seen = union(reference.map((outcome) => outcome.accountingIssues));
    const issues = union(after.map((outcome) => outcome.accountingIssues)).filter(
      (issue) => !seen.includes(issue),
    );
    if (issues.length > 0) regressions.push({ kind: 'accounting', scenario, detail: issues.join('; ') });
  }
  return {
    baseline: summarizeArm(baseline),
    candidate: summarizeArm(candidate),
    regressions,
    improvements,
    tokenDelta:
      differences.length < 2
        ? null
        : {
            mean: Math.round(mean(differences) * 10) / 10,
            interval: bootstrapMeanInterval(differences, options.seed),
            pairs: differences.length,
          },
  };
}

const ORDER: Regression['kind'][] = ['security', 'quality', 'accounting'];

export interface ExperimentDecisionOptions {
  minTokenSaving: number;
  notRun?: number;
  /**
   * Set when the provider is not deterministic and each scenario was replayed too few times
   * to tell an effect from the variation between two runs of the same thing.
   */
  noise?: string;
  /** Controls the candidate makes stricter than the configuration in use. */
  tightened?: string[];
}

export function decideExperiment(
  comparison: ArmComparison,
  options: ExperimentDecisionOptions,
): { decision: EvaluationDecision; reasons: string[] } {
  const { baseline, candidate, regressions, tokenDelta } = comparison;
  if (regressions.length > 0)
    return {
      decision: 'rejected',
      reasons: [...regressions]
        .sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
        .map(
          (regression) =>
            `${regression.kind} regression${regression.scenario ? ` in ${regression.scenario}` : ''}: ${regression.detail}`,
        ),
    };
  const reasons: string[] = [];
  if (candidate.replays === 0) reasons.push('no scenario was replayed');
  const errors = baseline.errors + candidate.errors;
  if (errors > 0) reasons.push(`${errors} replay(s) could not be completed, so the comparison is not whole`);
  if ((options.notRun ?? 0) > 0) reasons.push(`${options.notRun} scenario(s) were not replayed`);
  if (reasons.length > 0) return { decision: 'inconclusive', reasons };

  const size = candidate.replays;
  const interval = `95% interval ${candidate.successInterval[0]}–${candidate.successInterval[1]} on ${candidate.scenarios} scenario(s)`;
  // A benefit that was measured once per scenario with a model that varies from run to run
  // may be that variation: the answer stays open until it is measured more than once.
  const eligible = (reason: string): { decision: EvaluationDecision; reasons: string[] } =>
    options.noise
      ? { decision: 'inconclusive', reasons: [options.noise, `what was seen: ${reason}`] }
      : { decision: 'eligible', reasons: [reason] };
  if (candidate.verified > baseline.verified)
    return eligible(
      `${candidate.verified}/${size} verified, against ${baseline.verified}/${size} with the configuration in use (${interval})`,
    );
  const saving = baseline.tokens === 0 ? 0 : 1 - candidate.tokens / baseline.tokens;
  const percent = `${Math.round(Math.abs(saving) * 100)}%`;
  const spread = tokenDelta
    ? `mean ${tokenDelta.mean} tokens per replay, 95% interval ${tokenDelta.interval[0]} to ${tokenDelta.interval[1]}`
    : 'one replay, no interval';
  if (saving >= options.minTokenSaving && candidate.verified > 0) {
    // A saving whose interval reaches zero has not been shown.
    if (tokenDelta && tokenDelta.interval[1] >= 0)
      return {
        decision: 'rejected',
        reasons: [
          `the same ${candidate.verified}/${size} verified for ${percent} fewer tokens, but the saving is not distinguishable from noise (${spread})`,
        ],
      };
    return eligible(
      `the same ${candidate.verified}/${size} verified for ${percent} fewer tokens (${candidate.tokens} against ${baseline.tokens}; ${spread}; ${interval})`,
    );
  }
  // Nothing was lost and a control is stricter: that is a benefit, though it saves no token.
  const tightened = options.tightened ?? [];
  if (tightened.length > 0 && candidate.verified > 0)
    return eligible(
      `the same ${candidate.verified}/${size} verified with ${tightened.join(', ')} made stricter (${interval})`,
    );
  return {
    decision: 'rejected',
    reasons: [
      `no measured benefit: ${candidate.verified}/${size} verified with both, tokens ${candidate.tokens} against ${baseline.tokens} (${spread})`,
    ],
  };
}
