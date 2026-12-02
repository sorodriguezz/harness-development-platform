// Recipes (spec §15.9): repetitive source changes written once, as data, and applied the
// same way everywhere. A recipe is deterministic and uses no model. It proves nothing by
// itself: what it produces is a candidate, verified like any other.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, matchesGlob } from 'node:path';
import { z } from 'zod';
import { HdpError } from '../../core/contracts/index.ts';

const glob = z
  .string()
  .min(1)
  .refine((path) => !path.startsWith('/') && !path.split('/').includes('..'), {
    message: 'must be a path inside the repository',
  });

const recipeSchema = z
  .object({
    apiVersion: z.literal('hdp.io/v1').default('hdp.io/v1'),
    kind: z.literal('Recipe').default('Recipe'),
    metadata: z
      .object({
        id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
        version: z.string().min(1),
        description: z.string().min(1),
      })
      .strict(),
    /** The update this recipe accompanies. Without it the recipe is applied only by name. */
    appliesTo: z
      .object({
        ecosystem: z.string().min(1),
        package: z.string().min(1),
        /** Range of installed versions it migrates from, and of targets it migrates to. */
        from: z.string().min(1).optional(),
        to: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    steps: z
      .array(
        z
          .object({
            replace: z
              .object({
                files: z.array(glob).min(1),
                pattern: z.string().min(1).max(500),
                with: z.string(),
                /** `true`: the pattern is text, not a regular expression. */
                literal: z.boolean().default(false),
                /** `true`: a repository where nothing matches is a failure, not a no-op. */
                required: z.boolean().default(false),
              })
              .strict(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict()
  .superRefine((recipe, ctx) => {
    recipe.steps.forEach((step, index) => {
      if (step.replace.literal) return;
      try {
        new RegExp(step.replace.pattern, 'g');
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          path: ['steps', index, 'replace', 'pattern'],
          message: `not a regular expression: ${(error as Error).message}`,
        });
      }
    });
  });
export type Recipe = z.infer<typeof recipeSchema>;

export function parseRecipe(raw: unknown, source = 'recipe'): Recipe {
  const result = recipeSchema.safeParse(raw);
  if (!result.success) {
    throw new HdpError('invalid-config', `invalid recipe (${source})`, {
      issues: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    });
  }
  return result.data;
}

const SKIPPED = new Set(['.git', 'node_modules', '.harness', 'target', 'build', 'dist']);
const MAX_FILE_BYTES = 1_000_000;

function filesUnder(root: string, dir = ''): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!SKIPPED.has(entry.name)) found.push(...filesUnder(root, path));
    } else if (entry.isFile()) found.push(path);
  }
  return found.sort();
}

export interface RecipeResult {
  /** Files rewritten, with how many replacements each took. */
  changed: { file: string; replacements: number }[];
  steps: { index: number; files: number; replacements: number }[];
  /** Required steps that matched nothing. A recipe with one of these did not apply. */
  unmatched: number[];
}

/** Globs of the files a recipe may rewrite, for the scope of the task that applies it. */
export function recipePaths(recipe: Recipe): string[] {
  return [...new Set(recipe.steps.flatMap((step) => step.replace.files))];
}

/** Applies a recipe to a directory. Applying it twice changes nothing the second time. */
export function applyRecipe(dir: string, recipe: Recipe): RecipeResult {
  const files = filesUnder(dir);
  const changed = new Map<string, number>();
  const steps: RecipeResult['steps'] = [];
  const unmatched: number[] = [];
  recipe.steps.forEach((step, index) => {
    const { replace } = step;
    let touched = 0;
    let total = 0;
    for (const file of files) {
      if (!replace.files.some((pattern) => matchesGlob(file, pattern))) continue;
      const path = join(dir, file);
      if (statSync(path).size > MAX_FILE_BYTES) continue;
      const before = readFileSync(path, 'utf8');
      if (before.includes('\u0000')) continue;
      let count = 0;
      const after = replace.literal
        ? before.split(replace.pattern).reduce((text, part, position) => {
            if (position > 0) count += 1;
            return position === 0 ? part : `${text}${replace.with}${part}`;
          }, '')
        : before.replace(new RegExp(replace.pattern, 'g'), (...match) => {
            count += 1;
            // Group references of the replacement are honoured, as in String.replace.
            const groups = match.slice(1, -2) as (string | undefined)[];
            return replace.with.replace(
              /\$(\d)/g,
              (_whole, digit: string) => groups[Number(digit) - 1] ?? '',
            );
          });
      if (count === 0 || after === before) continue;
      writeFileSync(path, after);
      changed.set(file, (changed.get(file) ?? 0) + count);
      touched += 1;
      total += count;
    }
    steps.push({ index, files: touched, replacements: total });
    if (replace.required && total === 0) unmatched.push(index);
  });
  return {
    changed: [...changed.entries()].map(([file, replacements]) => ({ file, replacements })),
    steps,
    unmatched,
  };
}
