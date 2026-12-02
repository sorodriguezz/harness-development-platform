// Reads a pack from disk: its manifest and what it contributes. Nothing is executed. The
// integrity digest covers every file, so any change to the pack is a different pack.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { type LanguageDefinition, parseLanguageDefinition } from '../../context/index.ts';
import { type Digest, digestOf, digestOfValue, HdpError } from '../../core/contracts/index.ts';
import { type ProfileTemplate, parseProfileTemplate } from '../../engineering/verification/index.ts';
import { type PolicyDocument, parsePolicy } from '../configuration/index.ts';
import { type PackManifest, parsePackManifest } from './manifest.ts';

/** Golden cases a pack ships for its analyzers: the conformance suite runs them. */
const analyzerCasesSchema = z
  .object({
    apiVersion: z.literal('hdp.io/v1').default('hdp.io/v1'),
    kind: z.literal('AnalyzerCases'),
    analyzer: z.string().min(1),
    cases: z
      .array(
        z
          .object({
            name: z.string().min(1),
            file: z.string().min(1),
            source: z.string(),
            /** Declarations that must be found, each as `name kind`. */
            expect: z.array(z.string().min(1)),
            /** Names that must not be reported, e.g. ones that only appear in comments. */
            absent: z.array(z.string().min(1)).default([]),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();
export type AnalyzerCases = z.infer<typeof analyzerCasesSchema>;

export interface LoadedPack {
  manifest: PackManifest;
  id: string;
  version: string;
  dir: string;
  /** `builtin`: shipped with HDP. `workspace`: installed under `.harness/packs`. */
  origin: 'builtin' | 'workspace';
  integrity: Digest;
  analyzers: LanguageDefinition[];
  profiles: ProfileTemplate[];
  policies: PolicyDocument[];
  analyzerCases: AnalyzerCases[];
  skillsDir?: string;
  knowledgeManifest?: string;
  /** Tool manifests offered by the pack, relative to it. */
  tools: string[];
}

export interface PackProblem {
  pack: string;
  code:
    | 'invalid'
    | 'not-found'
    | 'incompatible'
    | 'missing-dependency'
    | 'missing-capability'
    | 'conflict'
    | 'cycle'
    | 'version-mismatch'
    | 'blocked-by-dependency';
  message: string;
}

function filesOf(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((entry) => {
      const path = join(dir, entry);
      return statSync(path).isDirectory() ? filesOf(path) : [path];
    });
}

/** Digest of a directory: every file's relative path and content. */
export function directoryDigest(dir: string): Digest {
  return digestOfValue(filesOf(dir).map((file) => [relative(dir, file), digestOf(readFileSync(file))]));
}

function yamlFiles(dir: string | undefined): { path: string; raw: unknown }[] {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => /\.ya?ml$/.test(entry))
    .sort()
    .map((entry) => ({ path: join(dir, entry), raw: parse(readFileSync(join(dir, entry), 'utf8')) }));
}

/** Loads one pack directory. Throws `invalid-config` naming what is wrong with it. */
export function loadPack(dir: string, origin: LoadedPack['origin']): LoadedPack {
  const manifestPath = join(dir, 'pack.yaml');
  if (!existsSync(manifestPath)) throw new HdpError('not-found', `${dir} has no pack.yaml`);
  let raw: unknown;
  try {
    raw = parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new HdpError('invalid-config', `cannot parse ${manifestPath}: ${(error as Error).message}`);
  }
  const manifest = parsePackManifest(raw, manifestPath);
  const at = (path: string | undefined) => (path ? join(dir, path) : undefined);
  for (const [kind, path] of Object.entries(manifest.contributes)) {
    if (path && !existsSync(join(dir, path)))
      throw new HdpError(
        'invalid-config',
        `pack ${manifest.metadata.id}: contributes.${kind} points to ${path}, which does not exist`,
      );
  }
  const toolsDir = at(manifest.contributes.tools);
  const knowledge = at(manifest.contributes.knowledge);
  const skillsDir = at(manifest.contributes.skills);
  return {
    manifest,
    id: manifest.metadata.id,
    version: manifest.metadata.version,
    dir,
    origin,
    integrity: directoryDigest(dir),
    analyzers: yamlFiles(at(manifest.contributes.analyzers)).map(({ path, raw: document }) =>
      parseLanguageDefinition(document, path),
    ),
    profiles: yamlFiles(at(manifest.contributes.profiles)).map(({ path, raw: document }) =>
      parseProfileTemplate(document, path),
    ),
    policies: yamlFiles(at(manifest.contributes.policies)).map(({ path, raw: document }) =>
      parsePolicy(document, path),
    ),
    analyzerCases: yamlFiles(at(manifest.contributes.evaluations))
      .filter(({ raw: document }) => (document as { kind?: string } | null)?.kind === 'AnalyzerCases')
      .map(({ path, raw: document }) => {
        const result = analyzerCasesSchema.safeParse(document);
        if (!result.success)
          throw new HdpError('invalid-config', `invalid analyzer cases (${path})`, {
            issues: result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
          });
        return result.data;
      }),
    ...(skillsDir ? { skillsDir } : {}),
    ...(knowledge ? { knowledgeManifest: knowledge } : {}),
    tools: toolsDir ? yamlFiles(toolsDir).map(({ path }) => relative(dir, path)) : [],
  };
}

/** Every pack directory under `root`: a directory with a `pack.yaml`, at any depth. */
export function findPackDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  if (existsSync(join(root, 'pack.yaml'))) return [root];
  return readdirSync(root)
    .sort()
    .map((entry) => join(root, entry))
    .filter((path) => statSync(path).isDirectory())
    .flatMap(findPackDirs);
}
