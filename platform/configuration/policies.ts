// Declarative policies (spec §7.1, §12.5). A policy adds obligations to the repositories in
// its scope. Policies are never merged away: every applicable one is kept and the strictest
// value of each rule applies. Nothing a lower layer writes can remove one.
import { z } from 'zod';
import { HdpError, type Id } from '../../core/contracts/index.ts';
import type { QualityRequirements } from '../../engineering/verification/index.ts';

const policySchema = z
  .object({
    apiVersion: z.literal('hdp.io/v1'),
    kind: z.literal('Policy'),
    metadata: z
      .object({
        id: z.string().regex(/^[a-z0-9]+([-.][a-z0-9]+)*$/),
        version: z.string().regex(/^\d+\.\d+\.\d+$/),
        description: z.string().default(''),
      })
      .strict(),
    /** Where it applies. Without a scope: every repository of the workspace. */
    scope: z
      .object({
        repositories: z.array(z.string().min(1)).optional(),
        /** Repositories with sources of one of these languages (analyzer ids). */
        languages: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .prefault({}),
    rules: z
      .object({
        /** Paths an agent may not change. They are verified like protected acceptance files. */
        protectedPaths: z.array(z.string().min(1)).default([]),
        /** Capabilities the quality profile must cover with a blocking check at every risk. */
        requiredCapabilities: z.array(z.string().min(1)).default([]),
        /** Lowest score a mutation check may ask for. */
        mutationMinimumScore: z.number().min(0).max(100).optional(),
      })
      .strict(),
  })
  .strict();

export type PolicyDocument = z.infer<typeof policySchema>;

export function parsePolicy(raw: unknown, source: string): PolicyDocument {
  const result = policySchema.safeParse(raw);
  if (!result.success) {
    throw new HdpError('invalid-config', `invalid policy (${source})`, {
      issues: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    });
  }
  return result.data;
}

/** A policy and the layer that contributed it. */
export interface PolicyEntry {
  policy: PolicyDocument;
  /** `pack:<id>`, `workspace`, `repository:<id>` or `configuration`. */
  origin: string;
  /** Packs apply their policies only where the pack itself is active. */
  onlyRepositories?: ReadonlySet<Id>;
}

export interface RepositoryFacts {
  repositoryId: Id;
  /** Ids of the analyzers that find sources in the repository. */
  languages: ReadonlySet<string>;
}

export function applies(entry: PolicyEntry, repository: RepositoryFacts): boolean {
  if (entry.onlyRepositories && !entry.onlyRepositories.has(repository.repositoryId)) return false;
  const { repositories, languages } = entry.policy.scope;
  if (repositories && !repositories.includes(repository.repositoryId)) return false;
  if (languages && !languages.some((language) => repository.languages.has(language))) return false;
  return true;
}

export interface EffectivePolicy extends QualityRequirements {
  protectedPaths: string[];
}

/** What the applicable policies demand of one repository, combined. */
export function effectivePolicy(entries: PolicyEntry[], repository: RepositoryFacts): EffectivePolicy {
  const applicable = entries.filter((entry) => applies(entry, repository));
  const scores = applicable
    .map((entry) => entry.policy.rules.mutationMinimumScore)
    .filter((score): score is number => score !== undefined);
  return {
    protectedPaths: [...new Set(applicable.flatMap((entry) => entry.policy.rules.protectedPaths))].sort(),
    requiredCapabilities: [
      ...new Set(applicable.flatMap((entry) => entry.policy.rules.requiredCapabilities)),
    ].sort(),
    ...(scores.length ? { mutationMinimumScore: Math.max(...scores) } : {}),
    sources: applicable
      .filter(
        ({ policy }) =>
          policy.rules.requiredCapabilities.length > 0 || policy.rules.mutationMinimumScore !== undefined,
      )
      .map(({ policy }) => `${policy.metadata.id}@${policy.metadata.version}`)
      .sort(),
  };
}
