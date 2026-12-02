// Quality profile templates (spec §7.3, §12.2). A pack describes, as data, which checks a
// repository of its kind usually has and how to tell. The engine knows no build tool: it
// evaluates the conditions and proposes the checks. A proposal is never applied on its own.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { HdpError, type ProfileDetector, type ProfileProposal } from '../../core/contracts/index.ts';

const relativePath = z
  .string()
  .min(1)
  .refine((path) => !path.startsWith('/') && !path.split('/').includes('..'), {
    message: 'must be a path inside the repository',
  });

const condition = z
  .object({
    /** Every file must exist. */
    files: z.array(relativePath).optional(),
    /** At least one of the files must exist. */
    anyFiles: z.array(relativePath).min(1).optional(),
    /** A JSON file must have this dotted key. */
    json: z.object({ file: relativePath, key: z.string().min(1) }).optional(),
    /** A text file must match this regular expression. */
    text: z.object({ file: relativePath, pattern: z.string().min(1) }).optional(),
  })
  .strict();
type Condition = z.infer<typeof condition>;

const templateSchema = z
  .object({
    apiVersion: z.literal('hdp.io/v1').default('hdp.io/v1'),
    kind: z.literal('QualityProfileTemplate').default('QualityProfileTemplate'),
    id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
    when: condition,
    /** Named values for commands: the first alternative whose condition holds. */
    variables: z
      .record(
        z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/),
        z.array(z.object({ when: condition.optional(), value: z.string().min(1) }).strict()).min(1),
      )
      .default({}),
    /** Ignored paths of the working tree linked into the candidate copy, when they exist. */
    link: z.array(relativePath).default([]),
    checks: z
      .array(
        z
          .object({
            id: z.string().min(1),
            gate: z.enum(['G1', 'G2', 'G3', 'G4', 'G5']).default('G1'),
            command: z.string().min(1),
            provides: z.array(z.string().min(1)).default([]),
            when: condition.optional(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict()
  .superRefine((template, ctx) => {
    // A placeholder that names no variable would reach the shell as written.
    template.checks.forEach((check, index) => {
      for (const [, name] of check.command.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)) {
        if (name === undefined || !(name in template.variables))
          ctx.addIssue({
            code: 'custom',
            path: ['checks', index, 'command'],
            message: `{{${name}}} is not one of the template's variables`,
          });
      }
    });
  });
export type ProfileTemplate = z.infer<typeof templateSchema>;

export function parseProfileTemplate(raw: unknown, source = 'profile template'): ProfileTemplate {
  const result = templateSchema.safeParse(raw);
  if (!result.success) {
    throw new HdpError('invalid-config', `invalid quality profile template (${source})`, {
      issues: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    });
  }
  return result.data;
}

function read(root: string, file: string): string | undefined {
  try {
    return readFileSync(join(root, file), 'utf8');
  } catch {
    return undefined;
  }
}

function holds(root: string, rule: Condition | undefined): boolean {
  if (!rule) return true;
  if (rule.files && !rule.files.every((file) => existsSync(join(root, file)))) return false;
  if (rule.anyFiles && !rule.anyFiles.some((file) => existsSync(join(root, file)))) return false;
  if (rule.json) {
    let value: unknown;
    try {
      value = JSON.parse(read(root, rule.json.file) ?? '');
    } catch {
      return false;
    }
    for (const part of rule.json.key.split('.')) {
      if (!value || typeof value !== 'object' || !(part in value)) return false;
      value = (value as Record<string, unknown>)[part];
    }
  }
  if (rule.text) {
    const text = read(root, rule.text.file);
    let matches = false;
    try {
      matches = text !== undefined && new RegExp(rule.text.pattern).test(text);
    } catch {
      matches = false;
    }
    if (!matches) return false;
  }
  return true;
}

/** `verification.profile` driven by a template. `owner` names the pack it came from. */
export class TemplateProfileDetector implements ProfileDetector {
  readonly id: string;
  readonly #template: ProfileTemplate;

  constructor(template: ProfileTemplate, owner: string) {
    this.#template = template;
    this.id = `${owner}:${template.id}`;
  }

  detect(repositoryRoot: string): ProfileProposal | undefined {
    const template = this.#template;
    if (!holds(repositoryRoot, template.when)) return undefined;
    const values = new Map<string, string>();
    for (const [name, alternatives] of Object.entries(template.variables)) {
      const chosen = alternatives.find((alternative) => holds(repositoryRoot, alternative.when));
      if (chosen) values.set(name, chosen.value);
    }
    const checks = [];
    for (const check of template.checks) {
      if (!holds(repositoryRoot, check.when)) continue;
      let unresolved = false;
      const command = check.command.replace(
        /\{\{\s*([a-zA-Z][a-zA-Z0-9]*)\s*\}\}/g,
        (_whole, name: string) => {
          const value = values.get(name);
          if (value === undefined) unresolved = true;
          return value ?? '';
        },
      );
      // A command with a variable that has no value is not proposed: it would not be what it says.
      if (!unresolved) checks.push({ id: check.id, gate: check.gate, command, provides: check.provides });
    }
    if (checks.length === 0) return undefined;
    return {
      source: this.id,
      checks,
      link: template.link.filter((path) => existsSync(join(repositoryRoot, path))),
    };
  }
}
