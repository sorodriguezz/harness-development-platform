// Trajectory Collector (spec §11.2, steps 1–3). Turns a finished run into an experience:
// what was asked, on which exact commits, with which skills, and how it ended. It also says
// what the failure can be attributed to, so that a provider outage or an exhausted budget is
// not used to rewrite a skill.
import type {
  Digest,
  EngineeringRun,
  Experience,
  FailureCause,
  Id,
  Risk,
  TaskCategory,
} from '../../core/contracts/index.ts';
import { redactSecrets } from '../../core/contracts/index.ts';

/** Runs in these states are over: there is nothing more to learn by waiting. */
export const FINISHED: EngineeringRun['status'][] = ['completed', 'awaiting_approval', 'blocked', 'failed'];

/**
 * What a run's ending can be attributed to, from how it stopped. `unknown` is an honest
 * answer: repeated verification failures may come from a skill, the context or the model.
 */
export function diagnose(run: EngineeringRun): { cause: FailureCause; basis: string } {
  const last = run.attempts.at(-1);
  if (last?.verificationStatus === 'passed') return { cause: 'none', basis: 'the candidate was verified' };
  switch (run.stopReason) {
    case 'provider-error':
      return { cause: 'environment', basis: 'the model provider failed' };
    case 'preflight':
      return { cause: 'environment', basis: 'the run could not start' };
    case 'verification-unavailable':
      return { cause: 'verifier', basis: 'a mandatory check could not be evaluated' };
    case 'budget-exhausted':
      return { cause: 'strategy', basis: 'the budget ran out before a candidate was verified' };
    case 'invalid-plan':
      return { cause: 'model', basis: 'the plan the model produced could not be used' };
    case 'cancelled':
      return { cause: 'unknown', basis: 'the run was cancelled' };
    default:
      break;
  }
  const rejected = run.attempts.reduce((sum, attempt) => sum + attempt.rejectedEdits.length, 0);
  const applied = run.attempts.reduce((sum, attempt) => sum + attempt.appliedEdits, 0);
  if (rejected > 0 && applied === 0)
    return {
      cause: 'specification',
      basis: 'every change the agent proposed was outside what the task may write',
    };
  if (last?.verificationStatus === 'failed')
    return {
      cause: 'unknown',
      basis: `verification failed after ${run.attempts.length} attempt(s); a skill, the context or the model may be the cause`,
    };
  return { cause: 'unknown', basis: `the run ended ${run.status} without a verification` };
}

/** Causes that say nothing about a skill: an experience with one of them does not train one. */
export const NOT_ABOUT_SKILLS: FailureCause[] = [
  'environment',
  'verifier',
  'strategy',
  'tool',
  'specification',
];

export interface ExperienceInput {
  run: EngineeringRun;
  task: {
    objective: string;
    category: TaskCategory;
    tier: number;
    risk: Risk;
    repositories: Id[];
  };
  specificationDigest: Digest;
  skills: Experience['skills'];
  failedPolicies: string[];
  findings: string[];
  tokens: number;
  modelCalls: number;
}

const MAX_FINDINGS = 8;
const MAX_FINDING_LENGTH = 300;

/** The experience of a run, with anything that looks like a credential removed. */
export function buildExperience(input: ExperienceInput): { experience: Experience; redactions: number } {
  const { run, task } = input;
  let redactions = 0;
  const clean = (text: string) => {
    const result = redactSecrets(text);
    redactions += result.found;
    return result.text;
  };
  const last = run.attempts.at(-1);
  const experience: Experience = {
    runId: run.id,
    taskId: run.taskId,
    repositories: [...task.repositories].sort(),
    baselines: run.baselines,
    objective: clean(task.objective),
    category: task.category,
    tier: task.tier,
    risk: task.risk,
    specificationDigest: input.specificationDigest,
    skills: input.skills,
    provider: run.provider,
    ...(last?.model ? { model: last.model } : {}),
    outcome:
      last?.verificationStatus === 'passed' ? 'verified' : run.status === 'blocked' ? 'blocked' : 'failed',
    ...(run.stopReason ? { stopReason: run.stopReason } : {}),
    attempts: run.attempts.length,
    failedPolicies: [...new Set(input.failedPolicies)].sort(),
    findings: input.findings
      .slice(0, MAX_FINDINGS)
      .map((finding) => clean(finding).slice(0, MAX_FINDING_LENGTH)),
    tokens: input.tokens,
    modelCalls: input.modelCalls,
    diagnosis: diagnose(run),
  };
  return { experience, redactions };
}

/** The repositories a scenario key names. */
export const scenarioRepositories = (key: string): Id[] =>
  (key.split('|')[0] ?? '').split('+').filter(Boolean);

/** What identifies a scenario: the same specification on the same repositories. */
export const scenarioKey = (experience: Pick<Experience, 'repositories' | 'specificationDigest'>) =>
  `${experience.repositories.join('+')}|${experience.specificationDigest}`;
