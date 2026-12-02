// Plugin protocol `hdp-extension/1` (spec §12.4). A plugin is a program in any language. For
// each call the host starts it, writes one JSON request to its standard input and reads one
// JSON response from its standard output. The plugin receives the inputs of the call and
// nothing else: no state directory, no credentials, no environment, no handle to the host.
import { z } from 'zod';
import { EXTENSION_POINTS, type ExtensionPoint } from '../../core/contracts/index.ts';

export const PLUGIN_PROTOCOL = 'hdp-extension/1';

/** Extension points an isolated plugin may provide in this version of the API. */
export const PLUGGABLE_POINTS: readonly ExtensionPoint[] = ['repository.analyzer'];

export interface PluginRequest {
  protocol: typeof PLUGIN_PROTOCOL;
  id: string;
  /** `describe`, or `<extension point>/<operation>` such as `repository.analyzer/analyze`. */
  method: string;
  params: unknown;
}

export const pluginResponseSchema = z
  .object({
    protocol: z.literal(PLUGIN_PROTOCOL),
    id: z.string(),
    result: z.unknown().optional(),
    error: z.object({ message: z.string() }).optional(),
  })
  .strict();

/** Answer to `describe`: it must say what the manifest says. */
export const describeResultSchema = z
  .object({
    id: z.string(),
    version: z.string(),
    provides: z.array(z.object({ point: z.string(), id: z.string() }).strict()),
  })
  .strict();

const symbolSchema = z
  .object({
    name: z.string().min(1).max(300),
    kind: z.enum(['function', 'class', 'interface', 'type', 'enum', 'constant', 'method']),
    line: z.number().int().min(1),
    endLine: z.number().int().min(1),
    signature: z.string().max(2_000),
    exported: z.boolean(),
  })
  .strict()
  .refine((symbol) => symbol.endLine >= symbol.line, 'endLine is before line');

/** Answer to `repository.analyzer/analyze`. */
export const analyzeResultSchema = z
  .object({
    files: z.array(z.object({ file: z.string().min(1), symbols: z.array(symbolSchema) }).strict()),
  })
  .strict();

const semver = z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, 'a semantic version');
const inside = z
  .string()
  .min(1)
  .refine((path) => !path.startsWith('/') && !path.split('/').includes('..'), {
    message: 'must be a path inside the plugin',
  });

export const pluginManifestSchema = z
  .object({
    apiVersion: z.literal('hdp.io/v1'),
    kind: z.literal('HarnessPlugin'),
    metadata: z
      .object({
        id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/),
        version: semver,
        description: z.string().default(''),
      })
      .strict(),
    compatibility: z.object({ extensionApi: z.string().min(1) }).strict(),
    runtime: z.discriminatedUnion('type', [
      /** Run by the host's Node under its permission model: it can read its own files only. */
      z.object({ type: z.literal('node'), entry: inside }).strict(),
      /** Any executable. It runs in the sandbox; without a real boundary it needs explicit trust. */
      z
        .object({
          type: z.literal('process'),
          command: z
            .array(z.string().regex(/^[A-Za-z0-9._/-]+$/, 'plain words: no quoting, no shell syntax'))
            .min(1),
        })
        .strict(),
    ]),
    provides: z
      .array(
        z
          .object({
            point: z.string().min(1),
            id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
            mode: z.enum(['extend', 'replace', 'disable']).default('extend'),
            /** Provider being replaced or disabled. */
            replaces: z.string().min(1).optional(),
            /** For an analyzer: the file extensions it takes responsibility for. */
            extensions: z.array(z.string().regex(/^\.[A-Za-z0-9]+$/)).optional(),
          })
          .strict(),
      )
      .min(1),
    /** What the plugin would like to access. Nothing is granted by asking. */
    permissions: z
      .object({ requested: z.array(z.string().min(1)).default([]) })
      .strict()
      .prefault({}),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    manifest.provides.forEach((provided, index) => {
      const issue = (message: string) => ctx.addIssue({ code: 'custom', path: ['provides', index], message });
      if (!(provided.point in EXTENSION_POINTS)) {
        issue(`"${provided.point}" is not an extension point`);
      } else if (EXTENSION_POINTS[provided.point as ExtensionPoint] === 'protected') {
        issue(`"${provided.point}" is a protected primitive: a plugin cannot provide, replace or disable it`);
      } else if (!PLUGGABLE_POINTS.includes(provided.point as ExtensionPoint)) {
        issue(`plugins cannot provide "${provided.point}" in extension API 1; packs and connections can`);
      }
      if (provided.mode !== 'extend' && !provided.replaces)
        issue(`mode "${provided.mode}" needs \`replaces\`: the provider it acts on`);
      if (
        provided.mode !== 'disable' &&
        provided.point === 'repository.analyzer' &&
        !provided.extensions?.length
      )
        issue('an analyzer declares the file extensions it is responsible for');
    });
  });

export type PluginManifest = z.infer<typeof pluginManifestSchema>;
