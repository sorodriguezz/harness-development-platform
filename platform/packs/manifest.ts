// Engineering Pack manifest (spec §12.2). A pack is data: knowledge, skills, analyzers,
// quality templates, policies and tool manifests. It contributes no code to the kernel.
import { z } from 'zod';
import { EXTENSION_POINTS, HdpError } from '../../core/contracts/index.ts';

const semver = z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, 'a semantic version');
const packId = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/, 'lowercase/segments');
const inside = z
  .string()
  .min(1)
  .refine((path) => !path.startsWith('/') && !path.split('/').includes('..'), {
    message: 'must be a path inside the pack',
  });

export const packManifestSchema = z
  .object({
    apiVersion: z.literal('hdp.io/v1'),
    kind: z.literal('EngineeringPack'),
    metadata: z
      .object({
        id: packId,
        version: semver,
        description: z.string().default(''),
        license: z.string().optional(),
      })
      .strict(),
    compatibility: z
      .object({
        architectureVersion: z.string().min(1).default('^9.0.0'),
        extensionApi: z.string().min(1).default('^1.0.0'),
      })
      .strict()
      .prefault({}),
    /** Capabilities other packs may require. */
    provides: z.array(z.string().min(1)).default([]),
    /** Capabilities that the foundation or another installed pack must provide. */
    requires: z.array(z.string().min(1)).default([]),
    /** Other packs this one needs, with the versions it accepts. */
    dependencies: z.record(packId, z.string().min(1)).default({}),
    /** Packs that cannot be installed together with this one. */
    conflicts: z.array(packId).default([]),
    contributes: z
      .object({
        skills: inside.optional(),
        /** A `KnowledgeSource` manifest inside the pack. */
        knowledge: inside.optional(),
        policies: inside.optional(),
        /** Tool manifests a user may connect. Installing the pack connects nothing. */
        tools: inside.optional(),
        analyzers: inside.optional(),
        profiles: inside.optional(),
        evaluations: inside.optional(),
      })
      .strict()
      .prefault({}),
    /** Repositories the pack applies to. Without rules it applies to all of them. */
    activation: z
      .object({
        anyOf: z
          .array(
            z
              .object({
                /** Any of these files exists at the repository root. */
                files: z.array(inside).min(1).optional(),
                /** The repository has files of a language one of this pack's analyzers reads. */
                language: z.string().min(1).optional(),
              })
              .strict()
              .refine((rule) => rule.files || rule.language, 'a rule needs `files` or `language`'),
          )
          .default([]),
      })
      .strict()
      .prefault({}),
    permissions: z
      .object({ requested: z.array(z.string().min(1)).default([]) })
      .strict()
      .prefault({}),
    context: z
      .object({
        /** A pack never loads content eagerly: discovery first, bodies on activation. */
        eagerLoading: z.literal(false, { error: 'packs load progressively' }).default(false),
        discoveryMaxTokens: z.number().int().min(0).default(300),
        activeSkillsMaxTokens: z.number().int().min(0).default(2_500),
      })
      .strict()
      .prefault({}),
    /** Configuration the pack proposes. Overlays patch this document. */
    defaults: z.record(z.string(), z.unknown()).default({}),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    for (const capability of manifest.provides) {
      if (capability in EXTENSION_POINTS || capability.startsWith('core.')) {
        ctx.addIssue({
          code: 'custom',
          message: `provides "${capability}": that name is reserved for the foundation`,
        });
      }
    }
  });

export type PackManifest = z.infer<typeof packManifestSchema>;

export function parsePackManifest(raw: unknown, source: string): PackManifest {
  const result = packManifestSchema.safeParse(raw);
  if (!result.success) {
    throw new HdpError('invalid-config', `invalid pack manifest (${source})`, {
      issues: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    });
  }
  return result.data;
}
