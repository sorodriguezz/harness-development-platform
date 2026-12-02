// Strategy selection and plan validation (spec §8.1, §8.2). The choice is deterministic and
// explainable: the simplest strategy that is sufficient. A plan is a proposal; the runtime
// validates it and it never widens the task contract.
import { z } from 'zod';
import type {
  ComplexityTier,
  EngineeringTaskAssessment,
  ExecutionPlan,
  ExecutionStrategy,
  Id,
  TaskContract,
} from '../../core/contracts/index.ts';

export interface StrategyConfig {
  maxRepairs: number;
  /** Lowest complexity tier that gets a plan before implementing. */
  planFromTier: ComplexityTier;
}

export function selectStrategy(
  assessment: EngineeringTaskAssessment,
  contract: TaskContract,
  config: StrategyConfig,
): ExecutionStrategy {
  const approval = contract.approvalRequired ? 'final' : 'none';
  if (assessment.tier === 0) {
    return {
      mode: 'deterministic',
      maxRepairs: 0,
      approval,
      reason: 'T0: a deterministic operation needs no model, only verification',
    };
  }
  const coordinated = assessment.repositoryScopeTier >= 3;
  if (assessment.tier >= config.planFromTier || coordinated) {
    return {
      mode: 'planned',
      maxRepairs: config.maxRepairs,
      approval,
      reason: coordinated
        ? `R${assessment.repositoryScopeTier}: several repositories change together, so the work is ordered first`
        : `T${assessment.tier}: complexity at or above T${config.planFromTier} gets a short plan first`,
    };
  }
  return {
    mode: 'direct',
    maxRepairs: config.maxRepairs,
    approval,
    reason: `T${assessment.tier}/R${assessment.repositoryScopeTier}: a localized change is implemented directly, without a plan`,
  };
}

/**
 * The cheapest strategy that still ends in a verdict from the checks: the same strategy, with
 * a single attempt, without the plan a single repository would get, and without escalating.
 * It stops sooner, so it can end unverified where the default would have repaired; it never
 * relaxes what verification requires.
 */
export function economical(strategy: ExecutionStrategy, repositoryScopeTier: number): ExecutionStrategy {
  if (strategy.mode === 'deterministic') return strategy;
  const coordinated = repositoryScopeTier >= 3;
  return {
    ...strategy,
    mode: coordinated ? 'planned' : 'direct',
    maxRepairs: 0,
    economical: true,
    reason: `economical: one attempt, no repairs and no escalation (${strategy.reason})`,
  };
}

const planSchema = z.object({
  assumptions: z.array(z.string()).default([]),
  steps: z
    .array(
      z.object({
        id: z.string().min(1),
        objective: z.string().min(1),
        dependencies: z.array(z.string()).default([]),
        repositories: z.array(z.string()).default([]),
        acceptanceIds: z.array(z.string()).default([]),
      }),
    )
    .min(1)
    .max(12),
});

export const PLAN_INSTRUCTIONS = [
  'Propose a short plan for this task. Reply with only one JSON object:',
  '{"assumptions": [string], "steps": [{"id": string, "objective": string, "dependencies": [step id],',
  '  "repositories": [repository id to modify], "acceptanceIds": [acceptance criterion id]}]}',
  'Use as few steps as the work needs. Stay inside the write scope of the task.',
].join('\n');

/**
 * Reads and validates a proposed plan against the task contract. Returns the problems when
 * it is not acceptable: unknown repositories or criteria, missing or circular dependencies.
 */
export function parsePlan(
  text: string,
  contract: TaskContract,
  revision: number,
): { plan: ExecutionPlan } | { problems: string[] } {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return { problems: ['the reply contains no JSON object'] };
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch (error) {
    return { problems: [`the plan is not valid JSON: ${(error as Error).message}`] };
  }
  const parsed = planSchema.safeParse(raw);
  if (!parsed.success)
    return { problems: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`) };

  const problems: string[] = [];
  const ids = new Set<Id>();
  const criteria = new Set(contract.acceptance.map((criterion) => criterion.id));
  for (const step of parsed.data.steps) {
    if (ids.has(step.id)) problems.push(`duplicate step id "${step.id}"`);
    ids.add(step.id);
    for (const repository of step.repositories) {
      if (!contract.scope.write.includes(repository)) {
        problems.push(
          `step ${step.id} modifies "${repository}", which is outside the write scope of the task`,
        );
      }
    }
    for (const criterion of step.acceptanceIds) {
      if (!criteria.has(criterion))
        problems.push(
          `step ${step.id} names acceptance criterion "${criterion}", which the task does not have`,
        );
    }
  }
  for (const step of parsed.data.steps) {
    for (const dependency of step.dependencies) {
      if (!ids.has(dependency)) problems.push(`step ${step.id} depends on unknown step "${dependency}"`);
    }
  }
  if (problems.length === 0 && !orderSteps(parsed.data.steps))
    problems.push('the steps depend on each other in a cycle');
  if (problems.length > 0) return { problems };

  const ordered = orderSteps(parsed.data.steps) ?? parsed.data.steps;
  return {
    plan: {
      taskId: contract.id,
      revision,
      assumptions: parsed.data.assumptions,
      steps: ordered.map((step) => ({
        id: step.id,
        objective: step.objective,
        dependencies: step.dependencies,
        repositoryScope: { write: step.repositories },
        acceptanceIds: step.acceptanceIds,
        status: 'pending' as const,
      })),
    },
  };
}

/** Steps in an order that respects their dependencies, or undefined when there is a cycle. */
function orderSteps<T extends { id: string; dependencies: string[] }>(steps: T[]): T[] | undefined {
  const done = new Set<string>();
  const ordered: T[] = [];
  let pending = [...steps];
  while (pending.length > 0) {
    const ready = pending.filter((step) => step.dependencies.every((dependency) => done.has(dependency)));
    if (ready.length === 0) return undefined;
    for (const step of ready) {
      done.add(step.id);
      ordered.push(step);
    }
    pending = pending.filter((step) => !done.has(step.id));
  }
  return ordered;
}
