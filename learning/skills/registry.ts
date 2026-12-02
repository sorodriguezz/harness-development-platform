// Skill Registry (spec §11.1). A skill is reusable procedural knowledge in Agent Skills
// format (SKILL.md with frontmatter). It is not an authorization and not an agent. Skills are
// selected per task and loaded progressively: only the description is visible for discovery,
// the body only when the skill is activated.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import {
  approximateTokens,
  type ComplexityTier,
  type Digest,
  digestOf,
  type Id,
  TASK_CATEGORIES,
  type TaskCategory,
} from '../../core/contracts/index.ts';

const frontmatterSchema = z.looseObject({
  name: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'lowercase words separated by hyphens'),
  description: z.string().min(1),
});

const manifestSchema = z.object({
  id: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+$/, 'semantic version'),
  namespace: z.string().default('global'),
  /** Skill whose text this one builds on. The parent's body comes first when it is loaded. */
  extends: z.string().min(1).optional(),
  activation: z
    .object({
      categories: z.array(z.enum(TASK_CATEGORIES)).default([]),
      minimumTier: z.number().int().min(0).max(6).default(1),
      /** Repositories it is written for. Empty: any repository of the workspace. */
      repositories: z.array(z.string().min(1)).default([]),
    })
    .prefault({}),
  compatibility: z
    .object({
      /** Technologies it is written for, as `ecosystem:name`, with the versions it holds for. */
      technologies: z
        .array(z.object({ id: z.string().min(1), versionRange: z.string().min(1) }).strict())
        .default([]),
    })
    .prefault({}),
  /** Facts it stands on. `on-version-change`: any change of that fact makes it stale. */
  knowledgeDependencies: z
    .array(
      z
        .object({
          id: z.string().min(1),
          refreshPolicy: z.enum(['on-version-change', 'on-source-change']).default('on-version-change'),
        })
        .strict(),
    )
    .default([]),
  validation: z
    .object({ testedTechnologyVersions: z.record(z.string(), z.array(z.string())).default({}) })
    .prefault({}),
  context: z
    .object({
      discoveryMaxTokens: z.number().int().min(1).default(80),
      activationMaxTokens: z.number().int().min(1).default(800),
    })
    .prefault({}),
});

export interface Skill {
  id: string;
  version: string;
  namespace: string;
  description: string;
  body: string;
  digest: Digest;
  path: string;
  categories: TaskCategory[];
  minimumTier: number;
  discoveryTokens: number;
  activationTokens: number;
  /** Pack that contributed the skill. Undefined: the workspace's own. */
  pack?: string;
  extends?: string;
  /** Repositories it is limited to. Empty: any. */
  repositories: string[];
  technologies: { id: string; versionRange: string }[];
  knowledgeDependencies: { id: string; refreshPolicy: 'on-version-change' | 'on-source-change' }[];
  testedTechnologyVersions: Record<string, string[]>;
  activationMaxTokens: number;
  /** The two files as written, to keep a version of the skill apart from its directory. */
  files: { skill: string; manifest: string };
  /** When loaded for a task: the skills whose text it carries, the root first. */
  composedFrom?: string[];
}

/** What a task brings to the choice of skills, beyond its category and tier. */
export interface SelectionEnvironment {
  /** Repositories of the task. */
  repositories?: Id[];
  /**
   * Versions each technology is resolved at in those repositories (`[]`: used, version not
   * known). Asked for only when a candidate skill declares a technology.
   */
  technologies?: () => ReadonlyMap<string, string[]>;
  /** Whether a version is inside a range, in the semantics of the ecosystem. */
  satisfies?: (version: string, range: string) => boolean | undefined;
  /** Skills that must not be loaded, and why: stale, quarantined, deprecated. */
  blocked?: ReadonlyMap<string, string>;
}

export interface SkillProblem {
  path: string;
  problems: string[];
}

export interface SkillSelection {
  /** Skills whose body would be loaded for the task. */
  active: Skill[];
  activationTokens: number;
  /** Applicable skills left out by the limit, most relevant first. */
  deferred: string[];
  /** Skills of the right category that do not apply here, and why. */
  excluded: { id: string; reason: string }[];
}

/** Splits a SKILL.md into its YAML frontmatter and its Markdown body. */
export function parseSkillFile(text: string): { frontmatter: unknown; body: string } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) return undefined;
  return { frontmatter: parse(match[1] ?? ''), body: (match[2] ?? '').trim() };
}

export class SkillRegistry {
  readonly #skills = new Map<string, Skill>();
  readonly #problems: SkillProblem[] = [];

  /**
   * Loads every skill directory under `skillsDir`. A later source overrides an earlier id.
   * `pack` names the pack the skills belong to.
   */
  load(skillsDir: string, pack?: string): this {
    if (!existsSync(skillsDir)) return this;
    for (const entry of readdirSync(skillsDir).sort()) {
      const dir = join(skillsDir, entry);
      if (!statSync(dir).isDirectory()) continue;
      const loaded = loadSkill(dir, entry);
      if ('problems' in loaded) this.#problems.push(loaded);
      else this.#skills.set(loaded.id, pack ? { ...loaded, pack } : loaded);
    }
    return this;
  }

  /** Puts one validated skill in the registry, replacing whatever had its id. */
  add(skill: Skill): void {
    this.#skills.set(skill.id, skill);
  }

  get(id: string): Skill | undefined {
    return this.#skills.get(id);
  }

  list(): Skill[] {
    return [...this.#skills.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Skills that failed validation. They are reported, never loaded partially. */
  problems(): SkillProblem[] {
    return [...this.#problems, ...this.#compositionProblems()];
  }

  /** A copy of the registry where the given skills take the place of the ones with their id. */
  with(overrides: Skill[]): SkillRegistry {
    const copy = new SkillRegistry();
    for (const skill of this.#skills.values()) copy.#skills.set(skill.id, skill);
    for (const skill of overrides) copy.#skills.set(skill.id, skill);
    return copy;
  }

  /** The skill and what it extends, the root first. Undefined when the chain is broken. */
  chain(id: string): Skill[] | undefined {
    const chain: Skill[] = [];
    const seen = new Set<string>();
    for (let current = this.#skills.get(id); current; current = this.#skills.get(current.extends)) {
      if (seen.has(current.id)) return undefined;
      seen.add(current.id);
      chain.unshift(current);
      if (!current.extends) return chain;
      if (!this.#skills.has(current.extends)) return undefined;
    }
    return undefined;
  }

  /** The skill as it is loaded: its text after the text of what it extends. */
  compose(id: string): Skill | undefined {
    const chain = this.chain(id);
    const skill = chain?.at(-1);
    if (!chain || !skill) return undefined;
    if (chain.length === 1) return skill;
    const body = chain.map((item) => item.body).join('\n\n');
    return {
      ...skill,
      body,
      activationTokens: approximateTokens(body),
      digest: digestOf(chain.map((item) => item.digest).join('\n')),
      composedFrom: chain.map((item) => item.id),
    };
  }

  #compositionProblems(): SkillProblem[] {
    const problems: SkillProblem[] = [];
    for (const skill of this.list()) {
      if (!skill.extends) continue;
      const composed = this.compose(skill.id);
      if (!composed)
        problems.push({
          path: skill.path,
          problems: [
            this.#skills.has(skill.extends)
              ? `extends "${skill.extends}", which leads back to itself`
              : `extends "${skill.extends}", which is not installed`,
          ],
        });
      else if (composed.activationTokens > skill.activationMaxTokens)
        problems.push({
          path: skill.path,
          problems: [
            `with what it extends it is ~${composed.activationTokens} tokens, over its activation limit of ${skill.activationMaxTokens}`,
          ],
        });
    }
    return problems;
  }

  /**
   * Skills for a task: matching category, at or above the skill's minimum tier, limited in
   * number. A T0 task activates none, because nothing is inferred.
   */
  select(
    task: { category: TaskCategory; tier: ComplexityTier },
    limit = 3,
    /**
     * Packs that apply to the repositories of the task, each with the tokens its skills may
     * take when active. Skills of other packs are not candidates. Undefined: no pack filter.
     */
    packs?: ReadonlyMap<string, { activeSkillsMaxTokens: number }>,
    environment: SelectionEnvironment = {},
  ): SkillSelection {
    if (task.tier === 0) return { active: [], activationTokens: 0, deferred: [], excluded: [] };
    const excluded: { id: string; reason: string }[] = [];
    const matching = this.list()
      .filter((skill) => skill.categories.includes(task.category) && task.tier >= skill.minimumTier)
      .filter((skill) => !packs || !skill.pack || packs.has(skill.pack));
    const usable: Skill[] = [];
    for (const skill of matching) {
      const reason = this.#notApplicable(skill, environment);
      if (reason) excluded.push({ id: skill.id, reason });
      else usable.push(skill);
    }
    // A skill carries the text of what it extends: its ancestors are not loaded a second time.
    const ancestors = new Set(
      usable.flatMap((skill) => (this.chain(skill.id) ?? []).slice(0, -1).map((item) => item.id)),
    );
    const applicable = usable
      .filter((skill) => !ancestors.has(skill.id))
      .map((skill) => this.compose(skill.id) ?? skill)
      // Narrower skills first: one written for few categories is more specific to this task.
      .sort((a, b) => a.categories.length - b.categories.length || a.id.localeCompare(b.id));
    // With packs in play each one contributes in turn, in the order given (the workspace's
    // own skills first), so that a language's skills and the general discipline both get a
    // place. Within a pack the order above holds.
    const ranked = packs ? interleave(applicable, ['', ...packs.keys()]) : applicable;
    const active: Skill[] = [];
    const deferred: string[] = [];
    const spent = new Map<string, number>();
    for (const skill of ranked) {
      const cap = skill.pack ? packs?.get(skill.pack)?.activeSkillsMaxTokens : undefined;
      const used = skill.pack ? (spent.get(skill.pack) ?? 0) : 0;
      if (active.length >= limit || (cap !== undefined && used + skill.activationTokens > cap)) {
        deferred.push(skill.id);
        continue;
      }
      active.push(skill);
      if (skill.pack) spent.set(skill.pack, used + skill.activationTokens);
    }
    return {
      active,
      activationTokens: active.reduce((sum, skill) => sum + skill.activationTokens, 0),
      deferred,
      excluded,
    };
  }

  /** Why a skill of the right category does not apply to this task, if it does not. */
  #notApplicable(skill: Skill, environment: SelectionEnvironment): string | undefined {
    const chain = this.chain(skill.id);
    if (!chain) return `extends "${skill.extends}", which cannot be resolved`;
    for (const item of chain) {
      const blocked = environment.blocked?.get(item.id);
      if (blocked) return item.id === skill.id ? blocked : `extends ${item.id}, which is ${blocked}`;
      if (
        item.repositories.length > 0 &&
        environment.repositories &&
        !environment.repositories.some((repositoryId) => item.repositories.includes(repositoryId))
      )
        return `written for ${item.repositories.join(', ')}`;
      for (const technology of item.technologies) {
        // Without anything to compare with, a declared technology cannot be shown to hold.
        const versions = environment.technologies?.().get(technology.id);
        if (!versions) return `${technology.id} is not used by the repositories of the task`;
        if (versions.length === 0) return `the version of ${technology.id} is not known`;
        const outside = versions.find(
          (version) => environment.satisfies?.(version, technology.versionRange) !== true,
        );
        if (outside)
          return `${technology.id}@${outside} is outside ${technology.versionRange}, which it was written for`;
      }
    }
    return undefined;
  }
}

/** Takes one skill of each group in turn, groups in the order given, until none are left. */
function interleave(skills: Skill[], order: string[]): Skill[] {
  const groups = order.map((key) => skills.filter((skill) => (skill.pack ?? '') === key));
  const result: Skill[] = [];
  for (let round = 0; groups.some((group) => group.length > round); round += 1) {
    for (const group of groups) {
      const skill = group[round];
      if (skill) result.push(skill);
    }
  }
  return result;
}

/** Reads and validates one skill directory. Nothing is registered. */
export function readSkill(dir: string): Skill | SkillProblem {
  return loadSkill(dir, basename(dir));
}

function loadSkill(dir: string, directoryName: string): Skill | SkillProblem {
  const skillPath = join(dir, 'SKILL.md');
  const manifestPath = join(dir, 'manifest.yaml');
  if (!existsSync(skillPath)) return { path: dir, problems: ['SKILL.md is missing'] };
  return skillFromFiles(
    {
      skill: readFileSync(skillPath, 'utf8'),
      ...(existsSync(manifestPath) ? { manifest: readFileSync(manifestPath, 'utf8') } : {}),
    },
    directoryName,
    dir,
  );
}

/**
 * Validates the two files of a skill, wherever they are kept. `path` is where the skill
 * lives, or would live: nothing is read from it.
 */
export function skillFromFiles(
  files: { skill: string; manifest?: string },
  directoryName: string,
  dir: string,
): Skill | SkillProblem {
  const problems: string[] = [];
  const text = files.skill;
  const parsed = parseSkillFile(text);
  if (!parsed) return { path: dir, problems: ['SKILL.md has no YAML frontmatter'] };
  const frontmatter = frontmatterSchema.safeParse(parsed.frontmatter);
  if (!frontmatter.success) {
    problems.push(
      ...frontmatter.error.issues.map((issue) => `frontmatter.${issue.path.join('.')}: ${issue.message}`),
    );
  }

  let rawManifest: unknown = { id: directoryName, version: '0.0.0' };
  const manifestText = files.manifest ?? '';
  if (files.manifest !== undefined) {
    try {
      rawManifest = parse(manifestText);
    } catch (error) {
      problems.push(`manifest.yaml: ${(error as Error).message}`);
    }
  } else {
    problems.push('manifest.yaml is missing');
  }
  const manifest = manifestSchema.safeParse(rawManifest);
  if (!manifest.success) {
    problems.push(
      ...manifest.error.issues.map((issue) => `manifest.${issue.path.join('.')}: ${issue.message}`),
    );
  }
  if (!frontmatter.success || !manifest.success) return { path: dir, problems };

  const { name, description } = frontmatter.data;
  if (name !== directoryName) problems.push(`name "${name}" must match its directory "${directoryName}"`);
  if (manifest.data.id !== name)
    problems.push(`manifest id "${manifest.data.id}" must match the skill name "${name}"`);
  const discoveryTokens = approximateTokens(description);
  const activationTokens = approximateTokens(parsed.body);
  const { discoveryMaxTokens, activationMaxTokens } = manifest.data.context;
  if (discoveryTokens > discoveryMaxTokens) {
    problems.push(
      `description is ~${discoveryTokens} tokens, over its discovery limit of ${discoveryMaxTokens}`,
    );
  }
  if (activationTokens > activationMaxTokens) {
    problems.push(`body is ~${activationTokens} tokens, over its activation limit of ${activationMaxTokens}`);
  }
  if (problems.length) return { path: dir, problems };

  return {
    id: name,
    version: manifest.data.version,
    namespace: manifest.data.namespace,
    description,
    body: parsed.body,
    // Both files: when a skill applies is as much part of it as what it says.
    digest: digestOf(`${text}\n---manifest---\n${manifestText}`),
    path: dir,
    categories: manifest.data.activation.categories,
    minimumTier: manifest.data.activation.minimumTier,
    discoveryTokens,
    activationTokens,
    ...(manifest.data.extends ? { extends: manifest.data.extends } : {}),
    repositories: manifest.data.activation.repositories,
    technologies: manifest.data.compatibility.technologies,
    knowledgeDependencies: manifest.data.knowledgeDependencies,
    testedTechnologyVersions: manifest.data.validation.testedTechnologyVersions,
    activationMaxTokens,
    files: { skill: text, manifest: manifestText },
  };
}
