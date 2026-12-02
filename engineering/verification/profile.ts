// Quality profile of a repository (spec §7.2, §7.3): which checks exist, how they run and
// from which risk they are required. It is tool-agnostic: commands come from the project.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { type Digest, digestOfValue, HdpError, type ProfileDetector } from '../../core/contracts/index.ts';

export const PROFILE_PATH = '.harness/quality.yaml';

const base = {
  id: z.string().min(1),
  gate: z.enum(['G1', 'G2', 'G3', 'G4', 'G5']).default('G1'),
  /** `blocking` checks are mandatory. Warnings and advisories never block. */
  severity: z.enum(['blocking', 'warning', 'advisory']).default('blocking'),
  /** Lowest task risk at which the check applies. Below it the check is not applicable. */
  requiredFrom: z.enum(['low', 'medium', 'high', 'critical']).default('low'),
  /** Verification capabilities this check gives evidence for. */
  provides: z.array(z.string().min(1)).default([]),
  timeoutSeconds: z.number().int().min(1).default(300),
};

const commandCheck = z.object({
  ...base,
  kind: z.literal('command').default('command'),
  command: z.string().min(1),
  /**
   * Legacy ratchet: instead of the exit code, compare a number printed by the command with
   * the same number on the baseline. The candidate may not make it worse.
   */
  ratchet: z.object({ pattern: z.string().min(1) }).optional(),
});

const mutationCheck = z.object({
  ...base,
  kind: z.literal('mutation'),
  /** Globs of the source files whose boundary operators are mutated. */
  targets: z.array(z.string().min(1)).min(1),
  /** Command that must fail for a mutant to count as killed. */
  testCommand: z.string().min(1),
  maxMutants: z.number().int().min(1).default(50),
  /** Percentage of mutants that must be killed. */
  minimumScore: z.number().min(0).max(100).default(100),
});

export const qualityProfileSchema = z
  .object({
    apiVersion: z.literal('hdp.io/v1').default('hdp.io/v1'),
    kind: z.literal('QualityProfile').default('QualityProfile'),
    profile: z.string().default('professional'),
    environment: z
      .object({
        /** Ignored paths of the working tree linked into the candidate copy, e.g. node_modules. */
        link: z.array(z.string().min(1)).default([]),
        env: z.record(z.string(), z.string()).default({}),
      })
      .prefault({}),
    checks: z.array(z.union([mutationCheck, commandCheck])).min(1),
  })
  .superRefine((profile, ctx) => {
    const seen = new Set<string>();
    for (const check of profile.checks) {
      if (seen.has(check.id)) ctx.addIssue({ code: 'custom', message: `duplicate check id "${check.id}"` });
      seen.add(check.id);
      if (check.kind === 'command' && check.ratchet) {
        let problem: string | undefined;
        try {
          new RegExp(check.ratchet.pattern);
          if (!/\((?!\?)/.test(check.ratchet.pattern)) problem = 'it needs one capture group for the number';
        } catch (error) {
          problem = (error as Error).message;
        }
        if (problem) {
          ctx.addIssue({
            code: 'custom',
            message: `check "${check.id}": invalid ratchet pattern: ${problem}`,
          });
        }
      }
    }
  });

export type QualityProfile = z.infer<typeof qualityProfileSchema>;
export type QualityCheck = QualityProfile['checks'][number];
export type CommandCheck = z.infer<typeof commandCheck>;
export type MutationCheck = z.infer<typeof mutationCheck>;

export interface ApprovedProfile {
  digest: Digest;
  profile: QualityProfile;
  approvedBy: string;
  approvedAt: string;
}

export function parseProfile(raw: unknown, source = PROFILE_PATH): QualityProfile {
  const result = qualityProfileSchema.safeParse(raw);
  if (!result.success) {
    throw new HdpError('invalid-config', `invalid quality profile (${source})`, {
      issues: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    });
  }
  return result.data;
}

/** Reads the profile file of a repository, or undefined when it has none. */
export function readProfile(repositoryRoot: string): { profile: QualityProfile; digest: Digest } | undefined {
  const path = join(repositoryRoot, PROFILE_PATH);
  if (!existsSync(path)) return undefined;
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new HdpError('invalid-config', `cannot parse ${path}: ${(error as Error).message}`);
  }
  const profile = parseProfile(raw, path);
  return { profile, digest: digestOfValue(profile) };
}

/**
 * Proposes a profile from what the repository declares (preflight stack detection), using
 * the detectors that packs contribute. It is a proposal for a person to review and approve,
 * never applied on its own.
 */
export function detectProfile(
  repositoryRoot: string,
  detectors: readonly ProfileDetector[],
): { yaml: string; detected: string[]; sources: string[] } | undefined {
  const proposals = detectors.flatMap((detector) => {
    const proposal = detector.detect(repositoryRoot);
    return proposal && proposal.checks.length > 0 ? [proposal] : [];
  });
  if (proposals.length === 0) return undefined;
  // One stack: its check ids as they are. Several: prefixed, so that they cannot collide.
  const prefix = (source: string) => (proposals.length > 1 ? `${source.split(':').at(-1)}-` : '');
  const checks = proposals.flatMap((proposal) =>
    proposal.checks.map((check) => ({ ...check, id: `${prefix(proposal.source)}${check.id}` })),
  );
  const yaml = stringify(
    {
      apiVersion: 'hdp.io/v1',
      kind: 'QualityProfile',
      profile: 'professional',
      environment: { link: [...new Set(proposals.flatMap((proposal) => proposal.link))] },
      checks,
    },
    // A command stays on one line: it is read and approved by a person.
    { lineWidth: 0 },
  );
  return {
    yaml,
    detected: checks.map((check) => check.id),
    sources: proposals.map((proposal) => proposal.source),
  };
}
