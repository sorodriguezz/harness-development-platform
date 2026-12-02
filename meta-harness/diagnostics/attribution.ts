// Trajectory diagnosis (spec §18.2). Many runs fail for different reasons, and not all of
// them are fixed by rewriting a skill. This groups finished runs by what their ending can be
// attributed to, names the component of the harness that cause belongs to, and says what to
// do about it. A cause that cannot be told from how a run ended is reported as such: the
// answer to it is an experiment, not a guess.
import type { Experience, FailureCause, Id } from '../../core/contracts/index.ts';
import { percentile, wilson } from '../experiments/index.ts';

export type DiagnosedComponent =
  | 'skills'
  | 'context'
  | 'tools'
  | 'workflow'
  | 'environment'
  | 'routing'
  | 'specification'
  | 'verifier'
  | 'unattributed';

const COMPONENT: Record<
  Exclude<FailureCause, 'none'>,
  { component: DiagnosedComponent; suggestion: string }
> = {
  skill: { component: 'skills', suggestion: 'improve the skill from these runs: hdp skill optimize <skill>' },
  context: {
    component: 'context',
    suggestion: 'change what is retrieved or how much (context.*), as an experiment',
  },
  specification: {
    component: 'specification',
    suggestion: 'review the contract or its scope: the task could not be done as written',
  },
  tool: { component: 'tools', suggestion: 'fix the tool or the way it is described' },
  environment: {
    component: 'environment',
    suggestion: 'fix the environment (provider, preflight); these runs say nothing about the harness',
  },
  model: { component: 'routing', suggestion: 'route the tier to another model, as an experiment' },
  strategy: {
    component: 'workflow',
    suggestion:
      'review budgets, repairs and stopping rules (execution.runtime, tasks.tiers), as an experiment',
  },
  verifier: { component: 'verifier', suggestion: 'make the check available and deterministic' },
  unknown: {
    component: 'unattributed',
    suggestion:
      'not attributable from how the runs ended: measure an ablation (hdp experiment ablate …) before changing anything',
  },
};

export interface CauseFinding {
  cause: FailureCause;
  component: DiagnosedComponent;
  runs: number;
  /** Share of the runs that did not end verified. */
  share: number;
  tokens: number;
  examples: Id[];
  basis: string[];
  suggestion: string;
}

export interface TrajectoryDiagnosis {
  runs: number;
  verified: number;
  successRate: number;
  successInterval: [number, number];
  tokens: number;
  /** Tokens of every run, failed ones included, per verified run. Null: none was verified. */
  tokensPerSuccess: number | null;
  byCause: CauseFinding[];
  /** Mandatory policies that keep failing: a rule that is broken again and again. */
  recurringPolicies: { policy: string; runs: number; examples: Id[] }[];
  byTier: { tier: number; runs: number; verified: number; tokensP50: number; tokensP95: number }[];
  /** How runs ended with each skill loaded. An association, not a cause. */
  bySkill: { skill: string; runs: number; verified: number }[];
}

const EXAMPLES = 5;

export function diagnoseTrajectories(experiences: Experience[]): TrajectoryDiagnosis {
  const verified = experiences.filter((experience) => experience.outcome === 'verified');
  const failed = experiences.filter((experience) => experience.outcome !== 'verified');
  const tokens = experiences.reduce((sum, experience) => sum + experience.tokens, 0);

  const causes = new Map<FailureCause, Experience[]>();
  for (const experience of failed) {
    const cause = experience.diagnosis.cause === 'none' ? 'unknown' : experience.diagnosis.cause;
    causes.set(cause, [...(causes.get(cause) ?? []), experience]);
  }
  const byCause = [...causes]
    .map(([cause, runs]): CauseFinding => {
      const { component, suggestion } = COMPONENT[cause as Exclude<FailureCause, 'none'>];
      return {
        cause,
        component,
        runs: runs.length,
        share: Math.round((runs.length / failed.length) * 1000) / 1000,
        tokens: runs.reduce((sum, run) => sum + run.tokens, 0),
        examples: runs.slice(0, EXAMPLES).map((run) => run.runId),
        basis: [...new Set(runs.map((run) => run.diagnosis.basis))].slice(0, EXAMPLES),
        suggestion,
      };
    })
    .sort((a, b) => b.runs - a.runs || a.cause.localeCompare(b.cause));

  const policies = new Map<string, Id[]>();
  for (const experience of failed)
    for (const policy of experience.failedPolicies)
      policies.set(policy, [...(policies.get(policy) ?? []), experience.runId]);
  const recurringPolicies = [...policies]
    .filter(([, runs]) => runs.length > 1)
    .map(([policy, runs]) => ({ policy, runs: runs.length, examples: runs.slice(0, EXAMPLES) }))
    .sort((a, b) => b.runs - a.runs || a.policy.localeCompare(b.policy));

  const tiers = [...new Set(experiences.map((experience) => experience.tier))].sort((a, b) => a - b);
  const skills = [
    ...new Set(experiences.flatMap((experience) => experience.skills.map((skill) => skill.id))),
  ].sort();
  return {
    runs: experiences.length,
    verified: verified.length,
    successRate:
      experiences.length === 0 ? 0 : Math.round((verified.length / experiences.length) * 1000) / 1000,
    successInterval: wilson(verified.length, experiences.length),
    tokens,
    tokensPerSuccess: verified.length === 0 ? null : Math.round(tokens / verified.length),
    byCause,
    recurringPolicies,
    byTier: tiers.map((tier) => {
      const runs = experiences.filter((experience) => experience.tier === tier);
      const spent = runs.map((run) => run.tokens);
      return {
        tier,
        runs: runs.length,
        verified: runs.filter((run) => run.outcome === 'verified').length,
        tokensP50: percentile(spent, 50),
        tokensP95: percentile(spent, 95),
      };
    }),
    bySkill: skills.map((skill) => {
      const runs = experiences.filter((experience) => experience.skills.some((item) => item.id === skill));
      return { skill, runs: runs.length, verified: runs.filter((run) => run.outcome === 'verified').length };
    }),
  };
}
