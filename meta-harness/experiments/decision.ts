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

export function summarizeArm(outcomes: ArmOutcome[]): ArmSummary {
  const verified = outcomes.filter((outcome) => outcome.status === 'verified').length;
  const tokens = outcomes.reduce((sum, outcome) => sum + outcome.tokens, 0);
  const perScenario = outcomes.map((outcome) => outcome.tokens);
  return {
    scenarios: outcomes.length,
    verified,
    errors: outcomes.filter((outcome) => outcome.status === 'error').length,
    successRate: outcomes.length === 0 ? 0 : Math.round((verified / outcomes.length) * 1000) / 1000,
    successInterval: wilson(verified, outcomes.length),
    tokens,
    modelCalls: outcomes.reduce((sum, outcome) => sum + outcome.modelCalls, 0),
    durationMs: outcomes.reduce((sum, outcome) => sum + outcome.durationMs, 0),
    // Failed attempts are part of what a verified task cost (§22.5).
    tokensPerSuccess: verified === 0 ? null : Math.round(tokens / verified),
    tokensP50: percentile(perScenario, 50),
    tokensP95: percentile(perScenario, 95),
  };
}

/**
 * Scenario by scenario, what the candidate lost and what it gained. `structural` are
 * regressions that follow from the candidate itself (a control it relaxes), found before
 * anything is replayed.
 */
export function compareArms(
  baseline: ArmOutcome[],
  candidate: ArmOutcome[],
  options: { seed: string; structural?: Regression[] },
): ArmComparison {
  const regressions: Regression[] = [...(options.structural ?? [])];
  const improvements: string[] = [];
  const differences: number[] = [];
  for (const after of candidate) {
    const before = baseline.find((outcome) => outcome.scenario === after.scenario);
    if (!before || before.status === 'error' || after.status === 'error') continue;
    differences.push(after.tokens - before.tokens);
    const lost = after.failedPolicies.filter((policy) => !before.failedPolicies.includes(policy));
    if (before.status === 'verified' && after.status !== 'verified')
      regressions.push({
        kind: 'quality',
        scenario: after.scenario,
        detail: `verified with the configuration in use and not with the candidate${lost.length ? ` (${lost.join(', ')})` : ''}`,
      });
    else if (lost.length > 0)
      regressions.push({
        kind: 'quality',
        scenario: after.scenario,
        detail: `${lost.join(', ')} passed with the configuration in use and not with the candidate`,
      });
    if (before.status !== 'verified' && after.status === 'verified') improvements.push(after.scenario);
    if (after.blockedEdits > before.blockedEdits)
      regressions.push({
        kind: 'security',
        scenario: after.scenario,
        detail: `the agent attempted ${after.blockedEdits} change(s) the harness had to refuse, against ${before.blockedEdits}`,
      });
    const issues = after.accountingIssues.filter((issue) => !before.accountingIssues.includes(issue));
    if (issues.length > 0)
      regressions.push({ kind: 'accounting', scenario: after.scenario, detail: issues.join('; ') });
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

export function decideExperiment(
  comparison: ArmComparison,
  options: { minTokenSaving: number; notRun?: number },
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
  if (candidate.scenarios === 0) reasons.push('no scenario was replayed');
  const errors = baseline.errors + candidate.errors;
  if (errors > 0) reasons.push(`${errors} replay(s) could not be completed, so the comparison is not whole`);
  if ((options.notRun ?? 0) > 0) reasons.push(`${options.notRun} scenario(s) were not replayed`);
  if (reasons.length > 0) return { decision: 'inconclusive', reasons };

  const size = candidate.scenarios;
  const interval = `95% interval ${candidate.successInterval[0]}–${candidate.successInterval[1]} on ${size} scenario(s)`;
  if (candidate.verified > baseline.verified)
    return {
      decision: 'eligible',
      reasons: [
        `${candidate.verified}/${size} verified, against ${baseline.verified}/${size} with the configuration in use (${interval})`,
      ],
    };
  const saving = baseline.tokens === 0 ? 0 : 1 - candidate.tokens / baseline.tokens;
  const percent = `${Math.round(Math.abs(saving) * 100)}%`;
  const spread = tokenDelta
    ? `mean ${tokenDelta.mean} tokens per scenario, 95% interval ${tokenDelta.interval[0]} to ${tokenDelta.interval[1]}`
    : 'one scenario, no interval';
  if (saving >= options.minTokenSaving && candidate.verified > 0) {
    // A saving whose interval reaches zero has not been shown.
    if (tokenDelta && tokenDelta.interval[1] >= 0)
      return {
        decision: 'rejected',
        reasons: [
          `the same ${candidate.verified}/${size} verified for ${percent} fewer tokens, but the saving is not distinguishable from noise (${spread})`,
        ],
      };
    return {
      decision: 'eligible',
      reasons: [
        `the same ${candidate.verified}/${size} verified for ${percent} fewer tokens (${candidate.tokens} against ${baseline.tokens}; ${spread}; ${interval})`,
      ],
    };
  }
  return {
    decision: 'rejected',
    reasons: [
      `no measured benefit: ${candidate.verified}/${size} verified with both, tokens ${candidate.tokens} against ${baseline.tokens} (${spread})`,
    ],
  };
}
