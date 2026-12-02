// The manifest of an experiment (spec §18.3): a hypothesis, the component it is about and
// the candidate, which is a set of changes to harness.yaml or a named ablation. An
// experiment cannot change the settings it is itself evaluated under.
import { z } from 'zod';
import { HdpError } from '../../core/contracts/index.ts';

export const COMPONENTS = [
  'skills',
  'prompt',
  'tools',
  'context',
  'workflow',
  'environment',
  'routing',
] as const;
export type Component = (typeof COMPONENTS)[number];

const manifestSchema = z
  .object({
    apiVersion: z.literal('hdp.io/v1').optional(),
    kind: z.literal('Experiment'),
    hypothesis: z.string().min(10, 'say what is expected to change, and why'),
    component: z.enum(COMPONENTS),
    candidate: z
      .object({
        /** Changes to harness.yaml: keys are merged, `null` removes one, a list replaces a list. */
        config: z.record(z.string(), z.unknown()).optional(),
        /** A named ablation: a mechanism switched off to see what it is worth. */
        ablation: z.string().min(1).optional(),
      })
      .strict()
      .refine((candidate) => (candidate.config === undefined) !== (candidate.ablation === undefined), {
        message: 'give either `config` or `ablation`',
      }),
  })
  .strict();

export type ExperimentManifest = z.infer<typeof manifestSchema>;

export function parseExperiment(raw: unknown, source: string): ExperimentManifest {
  const result = manifestSchema.safeParse(raw);
  if (!result.success)
    throw new HdpError('invalid-config', `${source} is not a valid experiment`, {
      issues: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    });
  return result.data;
}

const isPlain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** `base` with the changes of `patch` applied. Neither is modified. */
export function mergePatch(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = structuredClone(base);
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else if (isPlain(value) && isPlain(result[key])) result[key] = mergePatch(result[key], value);
    else result[key] = structuredClone(value);
  }
  return result;
}

/** Paths of the settings a patch changes, such as `context.mapTokens`. */
export function touchedPaths(patch: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(patch)
    .flatMap(([key, value]) => {
      const path = prefix ? `${prefix}.${key}` : key;
      return isPlain(value) && Object.keys(value).length > 0 ? touchedPaths(value, path) : [path];
    })
    .sort();
}

/**
 * Sections a candidate may not touch: how experiments and learning are budgeted, split and
 * promoted. Whatever is being measured does not get to move the yardstick (§18.5).
 */
const EVALUATOR_SETTINGS = ['metaHarness', 'skills.optimization'];

/** Why a patch cannot be an experiment. Empty: it can. */
export function patchProblems(patch: Record<string, unknown>): string[] {
  const paths = touchedPaths(patch);
  if (paths.length === 0) return ['the candidate changes nothing'];
  return paths
    .filter((path) =>
      EVALUATOR_SETTINGS.some((section) => path === section || path.startsWith(`${section}.`)),
    )
    .map((path) => `${path}: an experiment cannot change the settings it is evaluated under`);
}
