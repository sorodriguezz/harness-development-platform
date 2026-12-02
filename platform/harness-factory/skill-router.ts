// Skill Router (spec §11.5). Which skills a task loads depends on more than its category:
// the repositories it touches, the versions of the technologies there, and whether the
// installed version of a skill is one that may be loaded at all. A task of the learning
// pipeline sees exactly the versions it is measuring, in place of the installed ones.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { HdpError, type Id } from '../../core/contracts/index.ts';
import type { Database } from '../../core/state/index.ts';
import {
  type SelectionEnvironment,
  type Skill,
  type SkillRegistry,
  type SkillSelection,
  skillFromFiles,
} from '../../learning/skills/index.ts';
import { repositoryPath } from '../../systems/workspace/index.ts';
import { parseVersion, readInventory, satisfies } from '../../technology/index.ts';
import type { ExtensionsUseCases } from './extensions.ts';
import type { HarnessParts } from './harness.ts';

/** Scope of the budget everything the learning pipeline infers is charged to. */
export const LEARNING_BUDGET = 'learning';
/** Scope of the budget everything experiments on the harness infer is charged to. */
export const EXPERIMENT_BUDGET = 'experiments';

export interface LearningTask {
  /** `experiment`: a replay that measures a configuration of the harness, not a skill. */
  purpose: 'optimize' | 'replay' | 'experiment';
  /** Versions of skills the task runs with, in place of the installed ones. */
  versionIds: Id[];
}

/** What the learning pipeline recorded about a task it created. Undefined: an ordinary task. */
export function learningTask(db: Database, taskId: Id): LearningTask | undefined {
  const row = db
    .prepare('SELECT purpose, skill_override_json FROM learning_tasks WHERE task_id = ?')
    .get(taskId) as { purpose: LearningTask['purpose']; skill_override_json: string | null } | undefined;
  if (!row) return undefined;
  const override = JSON.parse(row.skill_override_json ?? '{}') as { versionIds?: Id[] };
  return { purpose: row.purpose, versionIds: override.versionIds ?? [] };
}

/**
 * Versions each technology is resolved at in the given repositories, by `ecosystem:name`.
 * An empty list means it is used and its exact version is not known.
 */
export function technologiesIn(parts: HarnessParts, repositoryIds: readonly Id[]): Map<string, string[]> {
  const { workspace, registry } = parts;
  return technologiesAt(
    parts,
    repositoryIds.map((repositoryId) => repositoryPath(workspace, registry.get(workspace.id, repositoryId))),
  );
}

/** The same, for directories: the copies a run worked on, for instance. */
export function technologiesAt(parts: HarnessParts, roots: readonly string[]): Map<string, string[]> {
  const { extensions } = parts;
  const found = new Map<string, string[]>();
  const add = (id: string, version?: string) => {
    const versions = found.get(id) ?? [];
    if (version && !versions.includes(version)) versions.push(version);
    found.set(id, versions);
  };
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const inventory = readInventory(root, extensions.registry.technologyProviders());
    for (const identity of inventory.packages)
      add(`${identity.ecosystem}:${identity.name}`, identity.version);
    // Declared without a lockfile: it is used, at a version nobody pinned.
    for (const declared of inventory.declared) add(`${declared.ecosystem}:${declared.name}`);
    for (const [name, version] of Object.entries(inventory.runtime))
      add(`runtime:${name}`, parseVersion(version) ? version : undefined);
  }
  for (const versions of found.values()) versions.sort();
  return found;
}

export class SkillRouter {
  readonly #parts: HarnessParts;
  readonly #extensions: ExtensionsUseCases;

  constructor(parts: HarnessParts, extensions: ExtensionsUseCases) {
    this.#parts = parts;
    this.#extensions = extensions;
  }

  /** A skill as one of its recorded versions has it, placed where the skill is installed. */
  skillOf(versionId: Id): Skill {
    const { workspace, skillVersions, skills } = this.#parts;
    const record = skillVersions.get(workspace.id, versionId);
    const installed = skills.get(record.skillId);
    const path = installed?.path ?? join(workspace.root, '.harness', 'skills', record.skillId);
    const skill = skillFromFiles(skillVersions.files(record), record.skillId, path);
    if ('problems' in skill)
      throw new HdpError('internal', `version ${versionId} of skill ${record.skillId} is not loadable`, {
        issues: skill.problems,
      });
    return skill;
  }

  /** The registry a task sees, and the skills in it that are pinned to a version. */
  registryFor(taskId: Id): { registry: SkillRegistry; pinned: Set<string> } {
    const { db, skills } = this.#parts;
    const overrides = (learningTask(db, taskId)?.versionIds ?? []).map((id) => this.skillOf(id));
    if (overrides.length === 0) return { registry: skills, pinned: new Set() };
    return { registry: skills.with(overrides), pinned: new Set(overrides.map((skill) => skill.id)) };
  }

  /** What the choice of skills for these repositories takes into account. */
  environment(
    repositoryIds: readonly Id[],
    registry: SkillRegistry,
    pinned: Set<string>,
  ): SelectionEnvironment {
    const { workspace, skillVersions } = this.#parts;
    const blocked = skillVersions.blocked(workspace.id, registry.list());
    // A pinned version is loaded because it is the thing being measured, whatever its status.
    for (const id of pinned) blocked.delete(id);
    let technologies: Map<string, string[]> | undefined;
    return {
      repositories: [...repositoryIds],
      technologies: () => {
        technologies ??= technologiesIn(this.#parts, repositoryIds);
        return technologies;
      },
      satisfies,
      blocked,
    };
  }

  /** Skills whose text is loaded for a task. */
  select(taskId: Id): SkillSelection {
    const { tasks, loadedConfig } = this.#parts;
    const task = tasks.get(taskId);
    const { scope } = task.contract;
    const repositoryIds = [...new Set([...scope.read, ...scope.write, ...scope.verify])];
    // Versions are those of the repositories the task changes or verifies; a repository that
    // is only read does not decide which guidance applies to the change.
    const changed = [...new Set([...scope.write, ...scope.verify])];
    const { registry, pinned } = this.registryFor(taskId);
    return registry.select(
      { category: task.assessment.category, tier: task.assessment.tier },
      loadedConfig.config.skills.maxActive,
      // Skills of a pack are candidates only where the pack applies.
      this.#extensions.packsFor(repositoryIds),
      {
        ...this.environment(changed.length > 0 ? changed : repositoryIds, registry, pinned),
        repositories: repositoryIds,
      },
    );
  }
}
