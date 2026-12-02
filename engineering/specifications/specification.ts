// Task specification (spec §6.1, §6.2): authorized intent, kept apart from mutable planning.
// A model may change its plan; it may not change the requirement to make its solution pass.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, readFile, readlink } from 'node:fs/promises';
import { join, matchesGlob } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { type Digest, digestOfValue, HdpError, TASK_CATEGORIES } from '../../core/contracts/index.ts';

const id = z.string().min(1);

export const taskSpecificationSchema = z
  .object({
    /** External reference, e.g. `SCH-001`. HDP assigns its own task id. */
    id: id.optional(),
    objective: z.string().min(1),
    category: z.enum(TASK_CATEGORIES).optional(),
    requirements: z.array(id).default([]),
    invariants: z.array(z.string().min(1)).default([]),
    acceptance: z
      .array(
        z.object({
          id,
          behavior: z.string().min(1),
          /** Verification capabilities that must give evidence, e.g. `unit`, `boundary`, `mutation`. */
          verification: z.array(id).min(1),
          mandatory: z.boolean().default(true),
        }),
      )
      .default([]),
    scope: z
      .object({
        read: z.array(id).default([]),
        write: z.array(id).default([]),
        verify: z.array(id).default([]),
        allowedPaths: z.record(id, z.array(z.string().min(1))).default({}),
      })
      .prefault({}),
    risk: z.enum(['low', 'medium', 'high', 'critical']).optional(),
    /**
     * Per repository, files that hold the acceptance oracle (protected tests and fixtures).
     * Their content is fixed at approval: a candidate that alters them is rejected.
     */
    protectedPaths: z.record(id, z.array(z.string().min(1))).default({}),
  })
  .superRefine((spec, ctx) => {
    const seen = new Set<string>();
    for (const criterion of spec.acceptance) {
      if (seen.has(criterion.id))
        ctx.addIssue({ code: 'custom', message: `duplicate acceptance id "${criterion.id}"` });
      seen.add(criterion.id);
    }
    const inScope = new Set([...spec.scope.read, ...spec.scope.write, ...spec.scope.verify]);
    for (const [field, repositories] of [
      ['protectedPaths', Object.keys(spec.protectedPaths)],
      ['scope.allowedPaths', Object.keys(spec.scope.allowedPaths)],
    ] as const) {
      for (const repository of repositories) {
        if (!inScope.has(repository)) {
          ctx.addIssue({
            code: 'custom',
            message: `${field} names repository "${repository}", which is not in scope`,
          });
        }
      }
    }
  });

export type TaskSpecification = z.infer<typeof taskSpecificationSchema>;

export function parseSpecification(raw: unknown, source = 'specification'): TaskSpecification {
  const result = taskSpecificationSchema.safeParse(raw);
  if (!result.success) {
    throw new HdpError('invalid-config', `invalid task specification (${source})`, {
      issues: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    });
  }
  return result.data;
}

export function loadSpecification(path: string): TaskSpecification {
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new HdpError('invalid-config', `cannot read specification ${path}: ${(error as Error).message}`);
  }
  return parseSpecification(raw, path);
}

export function specificationDigest(specification: TaskSpecification): Digest {
  return digestOfValue(specification);
}

/** Content of the protected files of one repository at a point in time. */
export interface Oracle {
  digest: Digest;
  files: Record<string, string>;
}

export function matchesAny(file: string, globs: string[]): boolean {
  return globs.some((glob) => matchesGlob(file, glob));
}

/** Hashes every file of `files` that matches a protected glob, under `base`. */
export async function computeOracle(base: string, files: string[], globs: string[]): Promise<Oracle> {
  const hashes: Record<string, string> = {};
  for (const file of files.filter((candidate) => matchesAny(candidate, globs)).sort()) {
    const path = join(base, file);
    const stat = await lstat(path);
    const content = stat.isSymbolicLink() ? `link:${await readlink(path)}` : await readFile(path);
    hashes[file] = createHash('sha256').update(content).digest('hex');
  }
  return { digest: digestOfValue(hashes), files: hashes };
}

export interface OracleDifference {
  changed: string[];
  removed: string[];
  added: string[];
}

export function compareOracle(approved: Oracle, current: Oracle): OracleDifference {
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [file, hash] of Object.entries(approved.files)) {
    if (!(file in current.files)) removed.push(file);
    else if (current.files[file] !== hash) changed.push(file);
  }
  const added = Object.keys(current.files).filter((file) => !(file in approved.files));
  return { changed, removed, added };
}
