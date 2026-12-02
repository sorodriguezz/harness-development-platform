// Learning use cases (MVP 11): what may be learned from, experiences, datasets, candidates of
// skills, their evaluation by replay, promotion and rollback, memory and the knowledge
// dependency graph. Nothing here runs as part of a developer's task: it is an offline
// pipeline with its own budget, and what it produces is a candidate until a person promotes
// it on the strength of an evaluation the optimizer had no part in.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import {
  type AuthorizationRequest,
  type BudgetState,
  type DatasetSplit,
  digestOfValue,
  type EngineeringRun,
  type EventType,
  type Experience,
  type ExperienceRef,
  HdpError,
  type Id,
  type MemoryCategory,
  type MemoryRecord,
  type MemoryStatus,
  type Namespace,
  type Principal,
  type ReplayOutcome,
  type SkillEvaluation,
  type SkillVersionRecord,
  type StopReason,
  type VerificationReport,
} from '../../core/contracts/index.ts';
import { immediate, nextSequenceId } from '../../core/state/index.ts';
import type { TaskRecord } from '../../core/tasks/index.ts';
import { buildDataset, type Dataset, type Scenario } from '../../learning/dataset/index.ts';
import { compare, decide, noiseOf } from '../../learning/evaluation/index.ts';
import {
  buildExperience,
  FINISHED,
  scenarioKey,
  scenarioRepositories,
} from '../../learning/experience/index.ts';
import {
  diffFacts,
  type Impact,
  impactOf,
  type KnowledgeArtifact,
  technologyFact,
  versionsOf,
  versionsValue,
} from '../../learning/knowledge-graph/index.ts';
import { namespaceKey, parseNamespace, taskNamespaces } from '../../learning/memory/index.ts';
import { ReflectiveSkillOptimizer, validateProposal } from '../../learning/optimizer/index.ts';
import { readSkill, type Skill, skillFromFiles } from '../../learning/skills/index.ts';
import { repositoryPath } from '../../systems/workspace/index.ts';
import { compareVersions, satisfies } from '../../technology/index.ts';
import { runProvider } from '../configuration/index.ts';
import type { AssuranceUseCases } from './assurance.ts';
import type { ExtensionsUseCases } from './extensions.ts';
import type { CreateTaskInput, HarnessParts, InferInput } from './harness.ts';
import type { RunsUseCases } from './runs.ts';
import { requireSecondPerson } from './separation.ts';
import {
  LEARNING_BUDGET,
  learningTask,
  type SkillRouter,
  technologiesAt,
  technologiesIn,
} from './skill-router.ts';

/** How far what is learned in a repository may go: no further than it, or to its system. */
export type LearningShare = 'repository' | 'system';

export interface LearningPermission {
  repositoryId: Id;
  share: LearningShare;
  grantedBy: Id;
  grantedAt: string;
}

export interface LearningDeps {
  router: SkillRouter;
  assurance: AssuranceUseCases;
  extensions: ExtensionsUseCases;
  runs: RunsUseCases;
  createTask: (input: CreateTaskInput) => Promise<{ task: TaskRecord }>;
  infer: (input: InferInput, signal?: AbortSignal) => Promise<{ text: string }>;
  /** Digest of a knowledge source as it is now. Undefined: it is not registered. */
  knowledgeDigest: (sourceId: Id) => string | undefined;
}

/** Ways a replay ends that say nothing about what is being measured. */
export const NOT_A_MEASUREMENT: StopReason[] = [
  'provider-error',
  'preflight',
  'verification-unavailable',
  'cancelled',
];
/** The namespace every task may read. */

export const mandatoryNotPassed = (report: VerificationReport | undefined): string[] =>
  [
    ...new Set(
      (report?.results ?? [])
        .filter(
          (result) => result.mandatory && result.status !== 'passed' && result.status !== 'not-applicable',
        )
        .map((result) => result.policyId),
    ),
  ].sort();

export class LearningUseCases {
  readonly #parts: HarnessParts;
  readonly #principal: () => Principal;
  readonly #deps: LearningDeps;

  constructor(parts: HarnessParts, principal: () => Principal, deps: LearningDeps) {
    this.#parts = parts;
    this.#principal = principal;
    this.#deps = deps;
  }

  #require(action: AuthorizationRequest['action'], resource: string): void {
    this.#parts.kernel.require({
      principal: this.#principal(),
      action,
      resource,
      context: { workspaceId: this.#parts.workspace.id },
    });
  }

  #event(type: EventType, payload: Record<string, unknown>): void {
    const { journal, workspace, user } = this.#parts;
    journal.append({ type, workspaceId: workspace.id, principalId: user, payload });
  }

  // ---- What may be learned from ---------------------------------------------------------

  /** Lets what happens in a repository be learned from. Without this, nothing is collected. */
  allow(repositoryId: Id, share: LearningShare = 'repository'): LearningPermission {
    const { db, workspace, registry, clock, user } = this.#parts;
    registry.get(workspace.id, repositoryId);
    this.#require('learning.use', `repository:${repositoryId}`);
    const permission: LearningPermission = {
      repositoryId,
      share,
      grantedBy: user,
      grantedAt: clock.now().toISOString(),
    };
    db.prepare(
      `INSERT INTO learning_permissions (workspace_id, repository_id, share, granted_by, granted_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, repository_id) DO UPDATE SET share = excluded.share,
         granted_by = excluded.granted_by, granted_at = excluded.granted_at`,
    ).run(workspace.id, repositoryId, share, user, permission.grantedAt);
    this.#event('learning.permission-changed', { repositoryId, allowed: true, share });
    return permission;
  }

  /** Withdraws the permission. Experiences already collected there stop being used. */
  revoke(repositoryId: Id): { repositoryId: Id; revoked: boolean } {
    const { db, workspace } = this.#parts;
    this.#require('learning.use', `repository:${repositoryId}`);
    const result = db
      .prepare('DELETE FROM learning_permissions WHERE workspace_id = ? AND repository_id = ?')
      .run(workspace.id, repositoryId);
    const revoked = Number(result.changes) > 0;
    if (revoked) this.#event('learning.permission-changed', { repositoryId, allowed: false });
    return { repositoryId, revoked };
  }

  permissions(): LearningPermission[] {
    const { db, workspace } = this.#parts;
    const rows = db
      .prepare(
        'SELECT repository_id, share, granted_by, granted_at FROM learning_permissions WHERE workspace_id = ? ORDER BY repository_id',
      )
      .all(workspace.id) as unknown as {
      repository_id: string;
      share: LearningShare;
      granted_by: string;
      granted_at: string;
    }[];
    return rows.map((row) => ({
      repositoryId: row.repository_id,
      share: row.share,
      grantedBy: row.granted_by,
      grantedAt: row.granted_at,
    }));
  }

  /** The budget of the pipeline. Before anything was spent it exists only as configuration. */
  budget(): Pick<BudgetState, 'maxTokens' | 'consumedTokens' | 'uncertainTokens' | 'availableTokens'> {
    const { ledger, workspace, loadedConfig } = this.#parts;
    const state = ledger.findByScope(workspace.id, 'agent', LEARNING_BUDGET);
    const maxTokens = loadedConfig.config.skills.optimization.trainingBudget.maxTokens;
    return state
      ? {
          maxTokens: state.maxTokens,
          consumedTokens: state.consumedTokens,
          uncertainTokens: state.uncertainTokens,
          availableTokens: state.availableTokens,
        }
      : { maxTokens, consumedTokens: 0, uncertainTokens: 0, availableTokens: maxTokens };
  }

  status() {
    const { memory, workspace, skillVersions, skills } = this.#parts;
    const experiences = memory.list(workspace.id, { category: 'experience' });
    const count = (key: (record: MemoryRecord) => string) => {
      const counts: Record<string, number> = {};
      for (const record of experiences) counts[key(record)] = (counts[key(record)] ?? 0) + 1;
      return counts;
    };
    return {
      permissions: this.permissions(),
      budget: this.budget(),
      optimizer: this.#parts.loadedConfig.config.skills.optimization.provider,
      experiences: {
        total: experiences.length,
        byStatus: count((record) => record.status),
        byNamespace: count((record) => `${record.scope}:${record.namespaceId}`),
      },
      candidates: skillVersions
        .list(workspace.id)
        .filter(
          (record) => record.origin === 'optimizer' && ['candidate', 'validated'].includes(record.status),
        )
        .map((record) => ({ id: record.id, skill: record.skillId, status: record.status })),
      notLoadable: [...skillVersions.blocked(workspace.id, skills.list())].map(([skill, reason]) => ({
        skill,
        reason,
      })),
    };
  }

  // ---- Experiences ----------------------------------------------------------------------

  /**
   * Turns finished runs into experiences, once each. A run in a repository where learning is
   * not allowed is left where it is; a replay of the pipeline itself is never an experience.
   */
  collect() {
    const { workspace, runs, tasks, db, memory, specifications, evidence, ledger, journal } = this.#parts;
    this.#require('learning.use', `workspace:${workspace.id}`);
    const permissions = new Map(
      this.permissions().map((permission) => [permission.repositoryId, permission]),
    );
    const collected: { memoryId: Id; runId: Id; namespace: string; outcome: string; status: MemoryStatus }[] =
      [];
    const skipped: { runId: Id; reason: string }[] = [];
    for (const run of runs.list(workspace.id)) {
      if (!FINISHED.includes(run.status)) continue;
      const sourceKey = `run:${run.id}`;
      if (memory.bySourceKey(workspace.id, sourceKey)) continue;
      const task = tasks.get(run.taskId);
      if (learningTask(db, task.id)) continue;
      const placed = this.#namespaceFor(task, permissions);
      if ('reason' in placed) {
        skipped.push({ runId: run.id, reason: placed.reason });
        continue;
      }
      const last = run.attempts.at(-1);
      const report = last?.verificationId
        ? evidence.list(task.id).find((item) => item.id === last.verificationId)
        : undefined;
      const history = specifications.history(task.id);
      // The specification the run was measured against, which may not be the latest.
      const approved =
        (report && history.find((version) => version.version === report.specificationVersion)) ??
        history.at(-1);
      if (!approved) {
        skipped.push({ runId: run.id, reason: 'the task has no approved specification' });
        continue;
      }
      const budget = ledger.getState(task.budgetId);
      const { scope } = task.contract;
      const { experience, redactions } = buildExperience({
        run,
        task: {
          objective: approved.specification.objective,
          category: task.assessment.category,
          tier: task.assessment.tier,
          risk: task.contract.risk,
          repositories: [...new Set([...scope.write, ...scope.verify])],
        },
        specificationDigest: approved.digest,
        skills: this.#skillsSeen(task.id),
        failedPolicies: mandatoryNotPassed(report),
        findings: (report?.results ?? []).flatMap((result) =>
          result.findings
            .filter((finding) => finding.severity === 'blocking')
            .map((finding) => `${finding.policyId}: ${finding.message}`),
        ),
        tokens: budget.consumedTokens + budget.uncertainTokens,
        modelCalls: budget.modelCalls,
      });
      let record = memory.record({
        workspaceId: workspace.id,
        category: 'experience',
        namespace: placed.namespace,
        summary: `${experience.outcome}: ${experience.objective}`.slice(0, 200),
        content: JSON.stringify(experience),
        sourceRefs: [sourceKey, ...(report ? [`verification:${report.id}`] : [])],
        classification: 'internal',
        learningAllowed: true,
        createdBy: this.#parts.user,
        sourceKey,
      });
      if (redactions > 0 && record.status !== 'quarantined')
        record = memory.setStatus(
          workspace.id,
          record.id,
          'quarantined',
          `the run carried ${redactions} value(s) that look like credentials; they were removed`,
        );
      // What a run did is on record in its evidence: the experience is verified by it.
      else if (record.status === 'candidate') record = memory.verify(workspace.id, record.id, []);
      journal.append({
        type: 'learning.experience-collected',
        workspaceId: workspace.id,
        principalId: this.#parts.user,
        taskId: task.id,
        runId: run.id,
        payload: {
          memoryId: record.id,
          namespace: namespaceKey(placed.namespace),
          outcome: experience.outcome,
          cause: experience.diagnosis.cause,
          status: record.status,
        },
      });
      collected.push({
        memoryId: record.id,
        runId: run.id,
        namespace: namespaceKey(placed.namespace),
        outcome: experience.outcome,
        status: record.status,
      });
    }
    return { collected, skipped };
  }

  /** Where the experience of a task belongs, or why it is not collected. */
  #namespaceFor(
    task: TaskRecord,
    permissions: Map<Id, LearningPermission>,
  ): { namespace: Namespace } | { reason: string } {
    const { scope, systemIds } = task.contract;
    const repositories = [...new Set([...scope.write, ...scope.verify])].sort();
    const [only] = repositories;
    if (!only) return { reason: 'the task touched no repository' };
    const missing = repositories.filter((id) => !permissions.has(id));
    if (missing.length > 0) return { reason: `learning is not allowed in ${missing.join(', ')}` };
    if (repositories.length === 1) return { namespace: { scope: 'repository', id: only } };
    const closed = repositories.filter((id) => permissions.get(id)?.share !== 'system');
    if (closed.length > 0)
      return {
        reason: `${closed.join(', ')} keep(s) what is learned inside the repository, and the task spans ${repositories.length}`,
      };
    const [system] = systemIds;
    if (!system || systemIds.length !== 1)
      return {
        reason: `the task spans ${repositories.length} repositories of ${systemIds.length} system(s): there is no one namespace for it`,
      };
    return { namespace: { scope: 'system', id: system } };
  }

  /** Skills whose text was in the context of a task, from what was recorded when it was built. */
  #skillsSeen(taskId: Id): Experience['skills'] {
    const seen = new Map<string, Experience['skills'][number]>();
    for (const event of this.#parts.journal.query({ taskId, types: ['context.assembled'], limit: 10_000 })) {
      const skills = (event.payload as { skills?: Experience['skills'] }).skills ?? [];
      for (const skill of skills) seen.set(`${skill.id}@${skill.digest}`, skill);
    }
    return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  experiences(filter: { namespace?: string } = {}) {
    const { memory, workspace } = this.#parts;
    this.#require('learning.use', `workspace:${workspace.id}`);
    return memory
      .list(workspace.id, {
        category: 'experience',
        ...(filter.namespace ? { namespace: parseNamespace(filter.namespace) } : {}),
      })
      .map((record) => {
        const experience = JSON.parse(memory.content(record)) as Experience;
        return {
          memoryId: record.id,
          namespace: `${record.scope}:${record.namespaceId}`,
          status: record.status,
          ...(record.statusReason ? { statusReason: record.statusReason } : {}),
          runId: experience.runId,
          taskId: experience.taskId,
          outcome: experience.outcome,
          category: experience.category,
          cause: experience.diagnosis.cause,
          basis: experience.diagnosis.basis,
          skills: experience.skills.map((skill) => `${skill.id}@${skill.version}`),
          tokens: experience.tokens,
          scenario: scenarioKey(experience),
        };
      });
  }

  /**
   * Experiences a skill may be improved from. A skill written for some repositories learns
   * from them; one that applies to the whole workspace only from repositories that share
   * what is learned with their system. The rest is counted and left out.
   */
  #authorized(skill: Skill): { usable: ExperienceRef[]; excluded: { memoryId: Id; reason: string }[] } {
    const { memory, workspace } = this.#parts;
    const permissions = new Map(
      this.permissions().map((permission) => [permission.repositoryId, permission]),
    );
    const usable: ExperienceRef[] = [];
    const excluded: { memoryId: Id; reason: string }[] = [];
    for (const record of memory.list(workspace.id, { category: 'experience' })) {
      const leave = (reason: string) => excluded.push({ memoryId: record.id, reason });
      if (record.status !== 'verified') {
        leave(`it is ${record.status}`);
        continue;
      }
      if (memory.expired(record) || !record.learningAllowed) {
        leave(memory.expired(record) ? 'it expired' : 'it may not be learned from');
        continue;
      }
      const experience = JSON.parse(memory.content(record)) as Experience;
      const closed = experience.repositories.filter((id) => !permissions.has(id));
      if (closed.length > 0) {
        leave(`learning is not allowed in ${closed.join(', ')}`);
        continue;
      }
      if (skill.repositories.length > 0) {
        const outside = experience.repositories.filter((id) => !skill.repositories.includes(id));
        if (outside.length > 0) {
          leave(`the skill is written for ${skill.repositories.join(', ')}, not for where this happened`);
          continue;
        }
      } else {
        const kept = experience.repositories.filter((id) => permissions.get(id)?.share !== 'system');
        if (kept.length > 0) {
          leave(
            `${kept.join(', ')} keep(s) what is learned inside the repository, and this skill applies to the whole workspace`,
          );
          continue;
        }
      }
      if (!skill.categories.includes(experience.category) || experience.tier < skill.minimumTier) {
        leave(`the skill does not apply to ${experience.category} tasks of tier T${experience.tier}`);
        continue;
      }
      usable.push({ memoryId: record.id, namespace: `${record.scope}:${record.namespaceId}`, experience });
    }
    return { usable, excluded };
  }

  /**
   * Scenarios that may be replayed to measure something other than a skill: every verified
   * experience of a repository where learning is still allowed, grouped by scenario.
   */
  scenarios(): Map<string, ExperienceRef[]> {
    const { memory, workspace } = this.#parts;
    this.#require('learning.use', `workspace:${workspace.id}`);
    const allowed = new Set(this.permissions().map((permission) => permission.repositoryId));
    const scenarios = new Map<string, ExperienceRef[]>();
    for (const record of memory.list(workspace.id, { category: 'experience' })) {
      if (record.status !== 'verified' || memory.expired(record) || !record.learningAllowed) continue;
      const experience = JSON.parse(memory.content(record)) as Experience;
      if (experience.repositories.some((id) => !allowed.has(id))) continue;
      const key = scenarioKey(experience);
      scenarios.set(key, [
        ...(scenarios.get(key) ?? []),
        { memoryId: record.id, namespace: `${record.scope}:${record.namespaceId}`, experience },
      ]);
    }
    return scenarios;
  }

  // ---- Dataset --------------------------------------------------------------------------

  #datasetFor(skill: Skill): {
    dataset: Dataset;
    authorized: number;
    excluded: { memoryId: Id; reason: string }[];
  } {
    const { usable, excluded } = this.#authorized(skill);
    const options = this.#parts.loadedConfig.config.skills.optimization.dataset;
    try {
      const dataset = buildDataset(usable, options);
      return { dataset, authorized: usable.length, excluded: [...excluded, ...dataset.excluded] };
    } catch (error) {
      if (error instanceof HdpError && excluded.length > 0)
        throw new HdpError(error.code, error.message, {
          ...error.details,
          issues: [
            ...((error.details.issues as string[] | undefined) ?? []),
            ...excluded.map((item) => `${item.memoryId} not used: ${item.reason}`),
          ],
        });
      throw error;
    }
  }

  /** How the experiences a skill may learn from would be split. Nothing is inferred. */
  dataset(skillId: string) {
    this.#require('learning.use', `skill:${skillId}`);
    const skill = this.#workspaceSkill(skillId);
    const { dataset, authorized, excluded } = this.#datasetFor(skill);
    const view = (split: Scenario[]) =>
      split.map((scenario) => ({
        scenario: scenario.key,
        runs: scenario.runs.map((run) => run.experience.runId),
        outcomes: scenario.runs.map((run) => run.experience.outcome),
      }));
    this.#event('learning.dataset-built', {
      skill: skillId,
      digest: dataset.digest,
      train: dataset.train.length,
      validation: dataset.validation.length,
      holdout: dataset.holdout.length,
      excluded: excluded.length,
    });
    return {
      skill: skillId,
      digest: dataset.digest,
      authorized,
      train: view(dataset.train),
      validation: view(dataset.validation),
      holdout: view(dataset.holdout),
      excluded,
    };
  }

  // ---- Candidates -----------------------------------------------------------------------

  /** A skill of the workspace. One that a pack provides is not rewritten in place. */
  #workspaceSkill(skillId: string): Skill {
    const skill = this.#parts.skills.get(skillId);
    if (!skill) throw new HdpError('not-found', `no skill "${skillId}" is installed`);
    if (skill.pack)
      throw new HdpError('conflict', `skill ${skillId} belongs to pack ${skill.pack}`, {
        suggestedAction: `copy it to .harness/skills/${skillId} (hdp skill add) and improve the copy`,
      });
    return skill;
  }

  /** The record of the version that is installed, kept the first time it is needed. */
  #installed(skill: Skill): SkillVersionRecord {
    const { skillVersions, workspace, user } = this.#parts;
    const known = skillVersions.findByDigest(workspace.id, skill.id, skill.digest);
    if (known && known.status !== 'archived') return known;
    // New to the record, or put back by hand after being replaced by hand: it is in use.
    const record = known
      ? skillVersions.update(workspace.id, known.id, { status: 'active', statusReason: '' })
      : skillVersions.register(workspace.id, skill, {
          status: 'active',
          origin: 'installed',
          createdBy: user,
        });
    // What was in use before someone changed the files by hand is no longer what is in use.
    for (const other of skillVersions.list(workspace.id, skill.id))
      if (other.id !== record.id && other.status === 'active')
        skillVersions.update(workspace.id, other.id, {
          status: 'archived',
          statusReason: `replaced by ${record.id}, a change made outside the pipeline`,
        });
    return record;
  }

  /**
   * Asks the optimizer for a better text of a skill, from the training scenarios only. What
   * comes back is checked to be the body of a skill and nothing else, and kept as a
   * candidate: it is not installed and no task loads it.
   */
  async optimize(skillId: string, signal?: AbortSignal) {
    const { loadedConfig, skillVersions, workspace, skills, user, ledger } = this.#parts;
    this.#require('learning.use', `skill:${skillId}`);
    const skill = this.#workspaceSkill(skillId);
    const config = loadedConfig.config.skills.optimization;
    if (config.provider !== 'reflective')
      throw new HdpError('invalid-config', `skill optimizer "${config.provider}" is not available`, {
        issues: ['only the built-in "reflective" optimizer is implemented'],
        suggestedAction: 'set skills.optimization.provider to reflective',
      });
    const baseline = this.#installed(skill);
    const { dataset, excluded } = this.#datasetFor(skill);
    // The optimizer reads what was learned: objectives, findings, how runs ended. Allowing a
    // repository to be learned from does not allow that to be sent out of this machine (K-07).
    const provider = loadedConfig.config.agents.default;
    if (
      !config.allowExternalModel &&
      this.#parts.gateway.describeProvider(provider).capabilities.location !== 'local'
    )
      throw new HdpError(
        'governance-rejected',
        `the optimizer would send what was learned from ${dataset.train.length} scenario(s) to ${provider}, which runs outside this machine`,
        {
          issues: ['skills.optimization.allowExternalModel is false'],
          suggestedAction: 'set skills.optimization.allowExternalModel to true to allow it',
        },
      );
    const split: DatasetSplit = {
      digest: dataset.digest,
      train: dataset.train.map((scenario) => scenario.key),
      validation: dataset.validation.map((scenario) => scenario.key),
      holdout: dataset.holdout.map((scenario) => scenario.key),
    };
    const train = dataset.train.flatMap((scenario) => scenario.runs);
    const { task } = await this.#deps.createTask({
      objective: `Propose a better text for skill ${skillId} from ${train.length} experience(s)`,
      category: 'harness-development',
      learning: { purpose: 'optimize' },
    });
    const reject = (reason: string, issues: string[]): never => {
      this.#event('skill.candidate-rejected', { skill: skillId, taskId: task.id, reason, issues });
      throw new HdpError('governance-rejected', reason, { issues, taskId: task.id });
    };
    const optimizer = new ReflectiveSkillOptimizer(async (request, abort) => {
      const result = await this.#deps.infer(
        {
          taskId: task.id,
          agentId: 'agent:skill-optimizer',
          system: request.system,
          prompt: request.prompt,
          context: false,
        },
        abort,
      );
      return result.text;
    });
    const text = {
      id: skill.id,
      version: skill.version,
      description: skill.description,
      body: skill.body,
      activationMaxTokens: skill.activationMaxTokens,
    };
    let proposal: Awaited<ReturnType<ReflectiveSkillOptimizer['propose']>>;
    try {
      proposal = await optimizer.propose(
        { skill: text, train: train.map((item) => item.experience), objectives: config.objectives },
        signal,
      );
    } catch (error) {
      if (error instanceof HdpError && error.code === 'governance-rejected')
        return reject('the optimizer did not answer with the text of a skill', [error.message]);
      throw error;
    }
    const problems = validateProposal(text, proposal);
    if (problems.length > 0) return reject('what the optimizer proposed is not usable as a skill', problems);

    const versions = skillVersions.list(workspace.id, skillId).map((record) => record.version);
    const files = {
      skill: withBody(skill.files.skill, proposal.body),
      manifest: withVersion(skill.files.manifest, nextVersion([skill.version, ...versions])),
    };
    const candidate = skillFromFiles(files, skill.id, skill.path);
    if ('problems' in candidate)
      return reject('the proposed text does not make a valid skill', candidate.problems);
    const composition = skills
      .with([candidate])
      .problems()
      .filter((problem) => problem.path === candidate.path)
      .flatMap((problem) => problem.problems);
    if (composition.length > 0)
      return reject('the proposed text does not fit where the skill is used', composition);
    // The same text under another version number is the same proposal: what was decided
    // about it the first time stands.
    const repeated = skillVersions
      .list(workspace.id, skillId)
      .find(
        (record) => record.digest === candidate.digest || skillVersions.files(record).skill === files.skill,
      );
    if (repeated)
      return reject(`the optimizer proposed a text that already was ${repeated.id}`, [
        `${repeated.id} is ${repeated.status}${repeated.statusReason ? `: ${repeated.statusReason}` : ''}`,
      ]);

    const record = skillVersions.register(workspace.id, candidate, {
      status: 'candidate',
      origin: 'optimizer',
      optimizer: optimizer.id,
      parentId: baseline.id,
      learnedFrom: train.map((item) => item.namespace),
      dataset: split,
      createdBy: user,
    });
    this.#event('skill.candidate-created', {
      skill: skillId,
      candidate: record.id,
      version: record.version,
      parent: baseline.id,
      optimizer: optimizer.id,
      learnedFrom: record.learnedFrom,
      dataset: split.digest,
      trainScenarios: split.train.length,
      heldOut: split.validation.length + split.holdout.length,
      taskId: task.id,
    });
    const budget = ledger.getState(task.budgetId);
    return {
      candidate: record,
      rationale: proposal.rationale,
      taskId: task.id,
      tokens: budget.consumedTokens + budget.uncertainTokens,
      dataset: {
        digest: split.digest,
        train: split.train.length,
        validation: split.validation.length,
        holdout: split.holdout.length,
        excluded: excluded.length,
      },
      next: `hdp skill evaluate ${record.id}`,
    };
  }

  /** Versions of skills on record: what is installed, candidates, and what was replaced. */
  versions(skillId?: string) {
    const { skillVersions, workspace, skills } = this.#parts;
    return skillVersions.list(workspace.id, skillId).map((record) => ({
      ...record,
      installed: skills.get(record.skillId)?.digest === record.digest,
    }));
  }

  /** The text of a version, to read before deciding about it. */
  show(versionId: Id) {
    const { skillVersions, workspace } = this.#parts;
    const record = skillVersions.get(workspace.id, versionId);
    const skill = this.#deps.router.skillOf(versionId);
    return {
      ...record,
      body: skill.body,
      activationTokens: skill.activationTokens,
      ...(record.evaluationId ? { evaluation: this.evaluation(record.evaluationId) } : {}),
    };
  }

  /** Everything that happened to a skill: its versions, their evaluations, and the events. */
  history(skillId: string) {
    const { workspace, journal } = this.#parts;
    const versions = this.versions(skillId);
    if (versions.length === 0 && !this.#parts.skills.get(skillId))
      throw new HdpError('not-found', `no skill "${skillId}" is installed or on record`);
    return {
      skill: skillId,
      versions,
      evaluations: this.#evaluations().filter((evaluation) => evaluation.skillId === skillId),
      events: journal
        .query({
          types: [
            'skill.candidate-created',
            'skill.candidate-rejected',
            'skill.evaluated',
            'skill.promoted',
            'skill.rolled-back',
            'skill.status-changed',
          ],
          limit: 10_000,
        })
        .filter(
          (event) =>
            event.workspaceId === workspace.id && (event.payload as { skill?: string }).skill === skillId,
        )
        .map((event) => ({
          at: event.occurredAt,
          type: event.type,
          by: event.principalId,
          ...event.payload,
        })),
    };
  }

  // ---- Evaluation -----------------------------------------------------------------------

  #evaluations(): SkillEvaluation[] {
    const { db, workspace } = this.#parts;
    const rows = db
      .prepare('SELECT state_json FROM skill_evaluations WHERE workspace_id = ? ORDER BY created_at, id')
      .all(workspace.id) as unknown as { state_json: string }[];
    return rows.map((row) => JSON.parse(row.state_json) as SkillEvaluation);
  }

  evaluation(evaluationId: Id): SkillEvaluation {
    const { db, workspace } = this.#parts;
    const row = db
      .prepare('SELECT state_json FROM skill_evaluations WHERE workspace_id = ? AND id = ?')
      .get(workspace.id, evaluationId) as { state_json: string } | undefined;
    if (!row) throw new HdpError('not-found', `evaluation ${evaluationId} does not exist`);
    return JSON.parse(row.state_json) as SkillEvaluation;
  }

  /** Repositories a skill applies to that exist on disk and the person may read. */
  #repositoriesOf(skill: Skill): Id[] {
    const { workspace, registry, kernel } = this.#parts;
    return registry
      .list(workspace.id)
      .map((repository) => repository.id)
      .filter((id) => skill.repositories.length === 0 || skill.repositories.includes(id))
      .filter((id) => existsSync(repositoryPath(workspace, registry.get(workspace.id, id))))
      .filter(
        (id) =>
          kernel.check({
            principal: this.#principal(),
            action: 'repository.read',
            resource: `repository:${id}`,
            context: { workspaceId: workspace.id },
          }).allowed,
      );
  }

  /** Technologies a skill declares that, as used now, are outside what it was written for. */
  #incompatibilities(skill: Skill): string[] {
    if (skill.technologies.length === 0) return [];
    const inUse = technologiesIn(this.#parts, this.#repositoriesOf(skill));
    const problems: string[] = [];
    for (const technology of skill.technologies) {
      const versions = inUse.get(technology.id);
      if (!versions) problems.push(`${technology.id} is not used where the skill applies`);
      else if (
        versions.length > 0 &&
        !versions.some((version) => satisfies(version, technology.versionRange) === true)
      )
        problems.push(
          `${technology.id} is now ${versions.join(', ')}, outside ${technology.versionRange}, which the skill is written for`,
        );
    }
    return problems;
  }

  /** Digest of what verdicts come from: policies and the approved quality profiles. */
  #oracleDigest(repositoryIds: Id[]): string {
    const { profiles, workspace } = this.#parts;
    return digestOfValue({
      policy: this.#deps.assurance.policyVersion(),
      profiles: Object.fromEntries(
        [...new Set(repositoryIds)].sort().map((id) => [id, profiles.get(workspace.id, id)?.digest ?? null]),
      ),
    });
  }

  /**
   * Measures a candidate against the installed version on the scenarios that were kept
   * apart when it was written. Each scenario is replayed twice, from the exact commits of
   * the original run, in an isolated copy: nothing is applied to a working tree.
   */
  async evaluate(candidateId: Id, options: { provider?: string } = {}, signal?: AbortSignal) {
    const { skillVersions, workspace, loadedConfig, db, clock, user } = this.#parts;
    const candidate = skillVersions.get(workspace.id, candidateId);
    this.#require('learning.use', `skill:${candidate.skillId}`);
    const { dataset } = candidate;
    if (candidate.origin !== 'optimizer' || !dataset)
      throw new HdpError('conflict', `${candidateId} is not a candidate of the optimizer`);
    if (candidate.status !== 'candidate' && candidate.status !== 'validated')
      throw new HdpError('conflict', `${candidateId} is ${candidate.status}; it is not evaluated again`, {
        issues: candidate.statusReason ? [candidate.statusReason] : [],
      });
    const skill = this.#workspaceSkill(candidate.skillId);
    const baseline = this.#installed(skill);
    if (baseline.digest === candidate.digest)
      throw new HdpError('conflict', `${candidateId} is the version already installed`);
    const config = loadedConfig.config;
    const provider = options.provider ?? runProvider(config);
    const model = config.agents.models[provider]?.default;
    const candidateSkill = this.#deps.router.skillOf(candidateId);
    const replayed = [...dataset.validation, ...dataset.holdout];
    const outcomes: SkillEvaluation['outcomes'] = [];
    const tested = new Map<string, Set<string>>();

    const finish = (decision: SkillEvaluation['decision'], reasons: string[]): SkillEvaluation => {
      const pick = (splitName: 'validation' | 'holdout', variant: 'baseline' | 'candidate') =>
        outcomes
          .filter((item) => item.split === splitName && item.variant === variant)
          .map((item) => item.outcome);
      const evaluation: SkillEvaluation = immediate(db, () => {
        const saved: SkillEvaluation = {
          id: nextSequenceId(db, 'skill_evaluation', 'SEV'),
          workspaceId: workspace.id,
          skillId: candidate.skillId,
          candidateId,
          candidateDigest: candidate.digest,
          baselineDigest: baseline.digest,
          provider,
          ...(model ? { model } : {}),
          dataset,
          repetitions: config.skills.optimization.repetitions,
          validation: compare(pick('validation', 'baseline'), pick('validation', 'candidate')),
          holdout: compare(pick('holdout', 'baseline'), pick('holdout', 'candidate')),
          outcomes,
          decision,
          reasons,
          testedTechnologyVersions: Object.fromEntries(
            [...tested].map(([id, versions]) => [id, [...versions].sort()]),
          ),
          oracleDigest: this.#oracleDigest(replayed.flatMap(scenarioRepositories)),
          tokens: outcomes.reduce((sum, item) => sum + item.outcome.tokens, 0),
          createdBy: user,
          createdAt: clock.now().toISOString(),
        };
        db.prepare(
          `INSERT INTO skill_evaluations (id, workspace_id, candidate_id, decision, state_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(saved.id, workspace.id, candidateId, decision, JSON.stringify(saved), saved.createdAt);
        skillVersions.update(workspace.id, candidateId, {
          evaluationId: saved.id,
          status:
            decision === 'eligible' ? 'validated' : decision === 'rejected' ? 'quarantined' : 'candidate',
          statusReason: decision === 'eligible' ? '' : (reasons[0] ?? decision),
        });
        return saved;
      });
      this.#event('skill.evaluated', {
        skill: candidate.skillId,
        candidate: candidateId,
        evaluation: evaluation.id,
        decision,
        reasons,
        holdout: {
          scenarios: evaluation.holdout.candidate.scenarios,
          baselineVerified: evaluation.holdout.baseline.verified,
          candidateVerified: evaluation.holdout.candidate.verified,
        },
        tokens: evaluation.tokens,
      });
      return evaluation;
    };

    // Written for versions nobody uses any more: there is nothing to measure it on.
    const incompatible = this.#incompatibilities(candidateSkill);
    if (incompatible.length > 0)
      return finish(
        'rejected',
        incompatible.map((problem) => `incompatible: ${problem}`),
      );

    const byScenario = new Map<string, ExperienceRef[]>();
    for (const item of this.#authorized(skill).usable) {
      const key = scenarioKey(item.experience);
      byScenario.set(key, [...(byScenario.get(key) ?? []), item]);
    }
    const missing = replayed.filter((key) => !byScenario.has(key));
    if (missing.length > 0)
      throw new HdpError('conflict', `${candidateId} cannot be evaluated on the scenarios kept for it`, {
        issues: missing.map((key) => `${key} is no longer available or authorized`),
        suggestedAction: `hdp skill optimize ${candidate.skillId}`,
      });

    const repetitions = config.skills.optimization.repetitions;
    for (const splitName of ['validation', 'holdout'] as const) {
      for (const key of dataset[splitName]) {
        const scenario: Scenario = { key, runs: byScenario.get(key) ?? [] };
        // The versions take turns, so that what changes over time touches both alike.
        for (let repetition = 0; repetition < repetitions; repetition += 1) {
          // What must hold before anything is verified (the approved profile, the policies)
          // and does not hold for the installed version either: the scenario says nothing.
          let unmeasurable: string | undefined;
          for (const [variant, version] of [
            ['baseline', baseline],
            ['candidate', candidate],
          ] as const) {
            const replay = await this.#replay(scenario, version, provider, signal);
            if (variant === 'baseline') unmeasurable = replay.unmet[0];
            const outcome: ReplayOutcome =
              unmeasurable && replay.outcome.status !== 'verified'
                ? {
                    ...replay.outcome,
                    status: 'error',
                    detail: `the scenario can no longer be measured as it was: ${unmeasurable}`,
                  }
                : replay.outcome;
            outcomes.push({ split: splitName, variant, outcome });
            for (const technology of candidateSkill.technologies) {
              const versions = replay.technologies.get(technology.id) ?? [];
              const seen = tested.get(technology.id) ?? new Set<string>();
              for (const version of versions) seen.add(version);
              tested.set(technology.id, seen);
            }
          }
        }
      }
    }
    const pick = (splitName: 'validation' | 'holdout', variant: 'baseline' | 'candidate') =>
      outcomes
        .filter((item) => item.split === splitName && item.variant === variant)
        .map((item) => item.outcome);
    let deterministic = false;
    try {
      deterministic = this.#parts.gateway.describeProvider(provider).capabilities.deterministic;
    } catch {
      // A provider that is not registered: its replays failed by themselves.
    }
    const noise = noiseOf(provider, deterministic, repetitions, 'skills.optimization.repetitions');
    const verdict = decide(
      compare(pick('validation', 'baseline'), pick('validation', 'candidate')),
      compare(pick('holdout', 'baseline'), pick('holdout', 'candidate')),
      { minTokenSaving: config.skills.optimization.minTokenSaving, ...(noise ? { noise } : {}) },
    );
    return finish(verdict.decision, verdict.reasons);
  }

  /** One scenario, run again with one version of the skill in place of the installed one. */
  async #replay(
    scenario: Scenario,
    version: SkillVersionRecord,
    provider: string,
    signal?: AbortSignal,
  ): Promise<{ outcome: ReplayOutcome; technologies: Map<string, string[]>; unmet: string[] }> {
    const { tasks, specifications, ledger, evidence } = this.#parts;
    const none = new Map<string, string[]>();
    const base = { scenario: scenario.key, failedPolicies: [], tokens: 0, modelCalls: 0, attempts: 0 };
    const unable = (detail: string, extra: Partial<ReplayOutcome> = {}) => ({
      outcome: { ...base, ...extra, status: 'error' as const, detail },
      technologies: none,
      unmet: [] as string[],
    });
    const experience = scenario.runs[0]?.experience;
    if (!experience) return unable('there is no experience of the scenario');
    let original: TaskRecord;
    try {
      original = tasks.get(experience.taskId);
    } catch {
      return unable(`task ${experience.taskId} is no longer on record`);
    }
    const approved = specifications
      .history(original.id)
      .find((item) => item.digest === experience.specificationDigest);
    if (!approved) return unable('the specification the run was measured against is no longer on record');

    let taskId: Id;
    let budgetId: Id;
    try {
      const created = await this.#deps.createTask({
        specification: approved.specification,
        category: original.assessment.category,
        risk: original.contract.risk,
        // The same room the original task had, so that tokens compare.
        maxTokens: ledger.getState(original.budgetId).maxTokens,
        // The exact commits of the run. Where the repositories are now does not matter.
        baselines: experience.baselines,
        learning: { purpose: 'replay', skillVersionIds: [version.id] },
      });
      taskId = created.task.id;
      budgetId = created.task.budgetId;
    } catch (error) {
      return unable(`the scenario could not be set up: ${(error as Error).message}`);
    }
    // A replay in which the skill is not loaded measures something else.
    const selection = this.#deps.router.select(taskId);
    const loaded = selection.active.some(
      (skill) => skill.id === version.skillId || skill.composedFrom?.includes(version.skillId),
    );
    if (!loaded) {
      const why =
        selection.excluded.find((item) => item.id === version.skillId)?.reason ??
        (selection.deferred.includes(version.skillId)
          ? 'other skills took the places available'
          : 'it does not apply to the task');
      return unable(`skill ${version.skillId} is not loaded for this scenario: ${why}`, { taskId });
    }
    let run: EngineeringRun;
    try {
      run = await this.#deps.runs.start(taskId, { provider }, signal);
    } catch (error) {
      return unable((error as Error).message, { taskId });
    }
    const last = run.attempts.at(-1);
    const report = last?.verificationId
      ? evidence.list(taskId).find((item) => item.id === last.verificationId)
      : undefined;
    const budget = ledger.getState(budgetId);
    const measured = {
      scenario: scenario.key,
      taskId,
      runId: run.id,
      failedPolicies: mandatoryNotPassed(report),
      tokens: budget.consumedTokens + budget.uncertainTokens,
      modelCalls: budget.modelCalls,
      attempts: run.attempts.length,
    };
    const technologies = technologiesAt(this.#parts, Object.values(run.workspaces));
    // Preconditions of the verification that were not met: nothing was judged about the change.
    const unmet = (report?.results ?? [])
      .filter(
        (result) => result.gate === 'G0' && result.status !== 'passed' && result.status !== 'not-applicable',
      )
      .flatMap((result) => result.findings.map((finding) => finding.message));
    if (last?.verificationStatus === 'passed')
      return { outcome: { ...measured, status: 'verified' }, technologies, unmet };
    const detail = [run.stopReason, run.stopDetail].filter(Boolean).join(': ');
    // What ran out was the pipeline's budget, not the task's: the replay was cut short.
    const cutShort =
      run.stopReason === 'budget-exhausted' && this.budget().availableTokens < budget.availableTokens;
    if (
      cutShort ||
      last?.verificationStatus === 'error' ||
      (run.stopReason && NOT_A_MEASUREMENT.includes(run.stopReason))
    )
      return {
        outcome: {
          ...measured,
          status: 'error',
          detail: cutShort ? 'the learning budget ran out before the replay finished' : detail,
        },
        technologies,
        unmet,
      };
    return { outcome: { ...measured, status: 'failed', ...(detail ? { detail } : {}) }, technologies, unmet };
  }

  // ---- Promotion and rollback -----------------------------------------------------------

  /** Why an evaluation no longer speaks for what would be installed. Empty: it does. */
  #staleness(evaluation: SkillEvaluation, candidate: SkillVersionRecord, installed: Skill): string[] {
    const { config } = this.#parts.loadedConfig;
    const problems: string[] = [];
    if (evaluation.decision !== 'eligible')
      problems.push(
        `evaluation ${evaluation.id} ended ${evaluation.decision}: ${evaluation.reasons.join('; ')}`,
      );
    if (evaluation.candidateDigest !== candidate.digest)
      problems.push('the candidate is not the text that was evaluated');
    if (evaluation.baselineDigest !== installed.digest)
      problems.push(
        'the installed version changed since the evaluation: the comparison was with another text',
      );
    const replayed = [...evaluation.dataset.validation, ...evaluation.dataset.holdout];
    if (evaluation.oracleDigest !== this.#oracleDigest(replayed.flatMap(scenarioRepositories)))
      problems.push('policies or approved quality profiles changed since the evaluation');
    const provider = config.agents.default;
    const model = config.agents.models[provider]?.default;
    if (evaluation.provider !== provider || evaluation.model !== model)
      problems.push(
        `it was evaluated with ${evaluation.provider}${evaluation.model ? `/${evaluation.model}` : ''}; tasks now run with ${provider}${model ? `/${model}` : ''}`,
      );
    const skill = this.#deps.router.skillOf(candidate.id);
    problems.push(...this.#incompatibilities(skill));
    if (skill.technologies.length > 0) {
      const inUse = technologiesIn(this.#parts, this.#repositoriesOf(skill));
      for (const technology of skill.technologies) {
        const evaluated = evaluation.testedTechnologyVersions[technology.id] ?? [];
        const unseen = (inUse.get(technology.id) ?? []).filter(
          (version) => satisfies(version, technology.versionRange) === true && !evaluated.includes(version),
        );
        if (unseen.length > 0)
          problems.push(`${technology.id}@${unseen.join(', ')} is in use and was not part of the evaluation`);
      }
    }
    return problems;
  }

  /** Writes a recorded version where the skill lives and makes it the one tasks load. */
  #install(record: SkillVersionRecord, path: string): Skill {
    const { skillVersions, skills } = this.#parts;
    const files = skillVersions.files(record);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'SKILL.md'), files.skill);
    writeFileSync(join(path, 'manifest.yaml'), files.manifest);
    const installed = readSkill(path);
    if ('problems' in installed || installed.digest !== record.digest)
      throw new HdpError('internal', `${record.id} did not install as it was recorded`, {
        issues: 'problems' in installed ? installed.problems : ['its digest differs'],
      });
    skills.add(installed);
    return installed;
  }

  /** A harness that drifted from its lockfile is not changed further without saying so. */
  #lockBefore(): boolean {
    const lock = this.#deps.extensions.lockStatus();
    if (lock.present && !lock.current)
      throw new HdpError('conflict', 'harness.lock is out of date; a skill is not changed on top of that', {
        issues: lock.drift.map((drift) => `${drift.section}: ${drift.id}`),
        suggestedAction: 'hdp harness build',
      });
    return lock.present;
  }

  /**
   * A person installs a candidate. It needs an evaluation that found it eligible and that
   * still describes it: the same text, against the version installed now, under the same
   * policies, model and versions of the technologies it is written for.
   */
  promote(candidateId: Id) {
    const { skillVersions, workspace } = this.#parts;
    const candidate = skillVersions.get(workspace.id, candidateId);
    this.#require('skill.promote', `skill:${candidate.skillId}`);
    if (candidate.origin !== 'optimizer' || candidate.status !== 'validated' || !candidate.evaluationId)
      throw new HdpError(
        'governance-rejected',
        `${candidateId} is ${candidate.status}: only a candidate an evaluation found eligible is promoted`,
        {
          issues: candidate.statusReason ? [candidate.statusReason] : [],
          suggestedAction: candidate.status === 'candidate' ? `hdp skill evaluate ${candidateId}` : undefined,
        },
      );
    const evaluation = this.evaluation(candidate.evaluationId);
    requireSecondPerson(this.#parts.loadedConfig.config, 'skill-promotion', this.#parts.user, [
      { id: candidate.createdBy, did: 'had the candidate written' },
      { id: evaluation.createdBy, did: 'ran its evaluation' },
    ]);
    const skill = this.#workspaceSkill(candidate.skillId);
    const problems = this.#staleness(evaluation, candidate, skill);
    if (problems.length > 0)
      throw new HdpError('governance-rejected', `the evaluation of ${candidateId} no longer speaks for it`, {
        issues: problems,
        suggestedAction: `hdp skill evaluate ${candidateId}`,
      });
    const locked = this.#lockBefore();
    const previous = this.#installed(skill);
    const installed = this.#install(candidate, skill.path);
    // The version it replaces stays on record, validated: it is what a rollback returns to.
    skillVersions.update(workspace.id, previous.id, {
      status: 'validated',
      statusReason: `replaced by ${candidateId}`,
    });
    const active = skillVersions.update(workspace.id, candidateId, { status: 'active', statusReason: '' });
    if (locked) this.#deps.extensions.buildLock();
    this.#event('skill.promoted', {
      skill: candidate.skillId,
      candidate: candidateId,
      version: installed.version,
      digest: installed.digest,
      previous: previous.id,
      evaluation: evaluation.id,
      lockRebuilt: locked,
    });
    return {
      skill: candidate.skillId,
      version: active,
      previous,
      evaluation: evaluation.id,
      lockRebuilt: locked,
    };
  }

  /**
   * Goes back to the version a promotion replaced. The version that is withdrawn is kept,
   * deprecated, with the reason: it is not proposed again.
   */
  rollback(skillId: string, reason: string) {
    const { skillVersions, workspace } = this.#parts;
    this.#require('skill.promote', `skill:${skillId}`);
    if (!reason.trim()) throw new HdpError('usage', 'a rollback needs a reason (--reason)');
    const skill = this.#workspaceSkill(skillId);
    const current = this.#installed(skill);
    const evaluation = current.evaluationId ? this.evaluation(current.evaluationId) : undefined;
    const target =
      current.origin === 'optimizer' && evaluation
        ? skillVersions.findByDigest(workspace.id, skillId, evaluation.baselineDigest)
        : undefined;
    if (!evaluation || !target)
      throw new HdpError('conflict', `skill ${skillId} has no earlier version on record to go back to`, {
        issues: [`${current.id} (version ${current.version}) was not installed by a promotion`],
      });
    const locked = this.#lockBefore();
    const restored = this.#install(target, skill.path);
    const withdrawn = skillVersions.update(workspace.id, current.id, {
      status: 'deprecated',
      statusReason: `rolled back: ${reason.trim()}`,
    });
    const active = skillVersions.update(workspace.id, target.id, { status: 'active', statusReason: '' });
    if (locked) this.#deps.extensions.buildLock();
    this.#event('skill.rolled-back', {
      skill: skillId,
      from: current.id,
      to: target.id,
      version: restored.version,
      digest: restored.digest,
      reason: reason.trim(),
      evaluation: evaluation.id,
      lockRebuilt: locked,
    });
    return { skill: skillId, version: active, withdrawn, lockRebuilt: locked };
  }

  /** A person takes an installed skill out of use, or puts a stale one back, saying why. */
  setStatus(skillId: string, status: 'quarantined' | 'active', reason: string) {
    const { skillVersions, workspace, skills } = this.#parts;
    this.#require('skill.promote', `skill:${skillId}`);
    if (!reason.trim())
      throw new HdpError('usage', 'changing the status of a skill needs a reason (--reason)');
    const skill = skills.get(skillId);
    if (!skill) throw new HdpError('not-found', `no skill "${skillId}" is installed`);
    const record = this.#installed(skill);
    if (record.status === status) return record;
    const updated = skillVersions.update(workspace.id, record.id, {
      status,
      statusReason: status === 'active' ? '' : reason.trim(),
    });
    this.#event('skill.status-changed', {
      skill: skillId,
      version: record.id,
      from: record.status,
      to: status,
      reason: reason.trim(),
    });
    return updated;
  }

  // ---- Memory ---------------------------------------------------------------------------

  #assertNamespace(namespace: Namespace): void {
    const { workspace, registry, tasks, user } = this.#parts;
    if (namespace.scope === 'repository') registry.get(workspace.id, namespace.id);
    if (namespace.scope === 'task') tasks.get(namespace.id);
    if (namespace.scope === 'system' && !registry.listSystems(workspace.id).includes(namespace.id))
      throw new HdpError('not-found', `system "${namespace.id}" is not declared in this workspace`);
    if (namespace.scope === 'user' && namespace.id !== user)
      throw new HdpError('governance-rejected', `the memory of ${namespace.id} is not yours`);
  }

  /** Reading the memory of a repository needs what reading the repository needs. */
  #readable(namespace: Namespace): void {
    this.#assertNamespace(namespace);
    if (namespace.scope === 'repository') this.#require('repository.read', `repository:${namespace.id}`);
  }

  remember(input: {
    namespace: string;
    category: Exclude<MemoryCategory, 'experience'>;
    summary: string;
    content: string;
    sources?: string[];
    classification?: string;
    expiresAt?: string;
    dependsOn?: string[];
    supersedes?: Id;
  }): MemoryRecord {
    const { memory, workspace, user } = this.#parts;
    const namespace = parseNamespace(input.namespace);
    // What is kept about a repository is kept by someone who may read it.
    this.#readable(namespace);
    this.#require('learning.use', `memory:${namespaceKey(namespace)}`);
    const record = memory.record({
      workspaceId: workspace.id,
      category: input.category,
      namespace,
      summary: input.summary,
      content: input.content,
      createdBy: user,
      ...(input.sources ? { sourceRefs: input.sources } : {}),
      ...(input.classification ? { classification: input.classification } : {}),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      ...(input.dependsOn ? { dependsOn: input.dependsOn } : {}),
      ...(input.supersedes ? { supersedes: input.supersedes } : {}),
    });
    this.#event('memory.recorded', {
      memoryId: record.id,
      namespace: namespaceKey(namespace),
      category: record.category,
      status: record.status,
    });
    return record;
  }

  /** Every record, for the person who administers memory. */
  memories(filter: { namespace?: string; category?: MemoryCategory; status?: MemoryStatus } = {}) {
    const { memory, workspace } = this.#parts;
    this.#require('learning.use', `workspace:${workspace.id}`);
    const namespace = filter.namespace ? parseNamespace(filter.namespace) : undefined;
    if (namespace) this.#readable(namespace);
    return memory
      .list(workspace.id, {
        ...(namespace ? { namespace } : {}),
        ...(filter.category ? { category: filter.category } : {}),
        ...(filter.status ? { status: filter.status } : {}),
      })
      .map((record) => ({ ...record, expired: memory.expired(record) }));
  }

  verifyMemory(memoryId: Id, evidence: string[]): MemoryRecord {
    const { memory, workspace } = this.#parts;
    const before = memory.get(workspace.id, memoryId);
    this.#require('learning.use', `memory:${before.scope}:${before.namespaceId}`);
    const record = memory.verify(workspace.id, memoryId, evidence);
    this.#event('memory.status-changed', { memoryId, from: before.status, to: record.status, evidence });
    return record;
  }

  invalidateMemory(memoryId: Id, reason: string): MemoryRecord {
    const { memory, workspace } = this.#parts;
    const before = memory.get(workspace.id, memoryId);
    this.#require('learning.use', `memory:${before.scope}:${before.namespaceId}`);
    if (!reason.trim()) throw new HdpError('usage', 'invalidating a record needs a reason (--reason)');
    const record = memory.setStatus(workspace.id, memoryId, 'invalidated', reason.trim());
    this.#event('memory.status-changed', { memoryId, from: before.status, to: record.status, reason });
    return record;
  }

  /** A person copies a verified record to a scope that reaches further, if it may go there. */
  promoteMemory(memoryId: Id, target: string): MemoryRecord {
    const { memory, workspace, user } = this.#parts;
    const namespace = parseNamespace(target);
    this.#assertNamespace(namespace);
    this.#require('memory.promote', `memory:${namespaceKey(namespace)}`);
    const copy = memory.promote(workspace.id, memoryId, namespace, user);
    this.#event('memory.promoted', { memoryId, copy: copy.id, to: namespaceKey(namespace) });
    return copy;
  }

  /** Namespaces a task may read memory from: its own, its repositories and systems, the user's. */
  namespacesOf(taskId: Id): Namespace[] {
    const { tasks, user } = this.#parts;
    const { scope, systemIds } = tasks.get(taskId).contract;
    return taskNamespaces({
      taskId,
      repositories: [...scope.read, ...scope.write, ...scope.verify],
      systemIds,
      userId: user,
    });
  }

  /**
   * Verified memory about a question, from the namespaces of a task or the ones named. A
   * record of another namespace is not returned, however well it matches.
   */
  searchMemory(query: string, options: { taskId?: Id; namespaces?: string[]; limit?: number } = {}) {
    const { memory, workspace } = this.#parts;
    const namespaces = options.taskId
      ? this.namespacesOf(options.taskId)
      : (options.namespaces ?? []).map(parseNamespace);
    if (namespaces.length === 0)
      throw new HdpError('usage', 'say where to look: --task ID or --namespace scope:id');
    for (const namespace of namespaces) this.#readable(namespace);
    return {
      namespaces: namespaces.map(namespaceKey),
      results: memory.search(workspace.id, namespaces, query, options.limit ?? 5).map((record) => ({
        id: record.id,
        namespace: `${record.scope}:${record.namespaceId}`,
        category: record.category,
        summary: record.summary,
        content: memory.content(record),
        sources: record.sourceRefs,
        classification: record.classification,
      })),
    };
  }

  // ---- Knowledge dependency graph -------------------------------------------------------

  /** What stands on which fact: installed skills and live memory records. */
  #artifacts(): KnowledgeArtifact[] {
    const { skills, memory, workspace, skillVersions } = this.#parts;
    const evaluations = this.#evaluations();
    const artifacts: KnowledgeArtifact[] = [];
    for (const skill of skills.list()) {
      const record = skillVersions.findByDigest(workspace.id, skill.id, skill.digest);
      const evaluated = evaluations.find(
        (item) => item.id === record?.evaluationId,
      )?.testedTechnologyVersions;
      const dependencies = [
        ...skill.technologies.map((technology) => ({
          fact: technologyFact(technology.id),
          policy: 'range' as const,
          range: technology.versionRange,
          tested: [
            ...(skill.testedTechnologyVersions[technology.id] ?? []),
            ...(evaluated?.[technology.id] ?? []),
          ],
        })),
        ...skill.knowledgeDependencies.map((dependency) => ({
          fact: `knowledge:${dependency.id}`,
          policy: 'any-change' as const,
        })),
      ];
      if (dependencies.length > 0) artifacts.push({ kind: 'skill', id: skill.id, dependencies });
    }
    for (const record of memory.list(workspace.id)) {
      if (record.dependsOn.length === 0 || !['candidate', 'verified'].includes(record.status)) continue;
      artifacts.push({
        kind: 'memory',
        id: record.id,
        dependencies: record.dependsOn.map((fact) => ({ fact, policy: 'any-change' as const })),
      });
    }
    return artifacts;
  }

  /** What is true now for the facts something depends on. Nothing else is looked at. */
  #observe(facts: Set<string>): Map<string, string> {
    const { workspace, registry, kernel } = this.#parts;
    const current = new Map<string, string>();
    const technologies = [...facts].filter((fact) => fact.startsWith('technology:'));
    if (technologies.length > 0) {
      const readable = registry
        .list(workspace.id)
        .map((repository) => repository.id)
        .filter(
          (id) =>
            kernel.check({
              principal: this.#principal(),
              action: 'repository.read',
              resource: `repository:${id}`,
              context: { workspaceId: workspace.id },
            }).allowed,
        );
      const inUse = technologiesIn(this.#parts, readable);
      for (const fact of technologies) {
        const versions = inUse.get(fact.slice('technology:'.length));
        if (versions) current.set(fact, versionsValue(versions));
      }
    }
    for (const fact of facts) {
      if (!fact.startsWith('knowledge:')) continue;
      const digest = this.#deps.knowledgeDigest(fact.slice('knowledge:'.length));
      if (digest) current.set(fact, digest);
    }
    return current;
  }

  /**
   * Compares the facts skills and memory stand on with the last time they were looked at,
   * and marks what no longer holds. Only artifacts that depend on a changed fact are
   * touched. No model is involved. The first time, what is found is the baseline.
   */
  refreshKnowledge() {
    const { workspace, knowledgeFacts, skills, skillVersions, memory } = this.#parts;
    this.#require('learning.use', `workspace:${workspace.id}`);
    const artifacts = this.#artifacts();
    const watched = new Set(artifacts.flatMap((artifact) => artifact.dependencies.map((item) => item.fact)));
    const previous = knowledgeFacts.all(workspace.id);
    const current = this.#observe(watched);
    // A fact that is watched for the first time has no earlier value to differ from.
    const changes = diffFacts(new Map([...previous].filter(([id]) => watched.has(id))), current);
    const impacts = impactOf(changes, artifacts, satisfies);
    const applied: (Impact & { applied: boolean })[] = [];
    for (const impact of impacts) {
      let done = false;
      if (impact.effect === 'invalidate' && impact.kind === 'skill') {
        const skill = skills.get(impact.id);
        const record = skill ? this.#installed(skill) : undefined;
        if (record && (record.status === 'active' || record.status === 'validated')) {
          skillVersions.update(workspace.id, record.id, { status: 'stale', statusReason: impact.reason });
          this.#event('skill.status-changed', {
            skill: impact.id,
            version: record.id,
            from: record.status,
            to: 'stale',
            reason: impact.reason,
          });
          done = true;
        }
      } else if (impact.effect === 'invalidate') {
        const record = memory.get(workspace.id, impact.id);
        memory.setStatus(workspace.id, impact.id, 'invalidated', impact.reason);
        this.#event('memory.status-changed', {
          memoryId: impact.id,
          from: record.status,
          to: 'invalidated',
          reason: impact.reason,
        });
        done = true;
      }
      applied.push({ ...impact, applied: done });
    }
    knowledgeFacts.replace(
      workspace.id,
      [...current].map(([id, value]) => ({ id, value })),
    );
    const untouched = artifacts.filter(
      (artifact) => !impacts.some((impact) => impact.kind === artifact.kind && impact.id === artifact.id),
    ).length;
    this.#event('knowledge.refreshed', {
      facts: current.size,
      baseline: previous.size === 0,
      changes: changes.map((change) => change.id),
      invalidated: applied
        .filter((item) => item.effect === 'invalidate')
        .map((item) => `${item.kind}:${item.id}`),
      revalidate: applied
        .filter((item) => item.effect === 'revalidate')
        .map((item) => `${item.kind}:${item.id}`),
    });
    return {
      baseline: previous.size === 0,
      facts: current.size,
      unobserved: [...watched].filter((fact) => !current.has(fact)).sort(),
      changes: changes.map((change) => ({
        fact: change.id,
        before: change.id.startsWith('technology:') ? versionsOf(change.before).join(', ') : change.before,
        after:
          change.after === undefined
            ? null
            : change.id.startsWith('technology:')
              ? versionsOf(change.after).join(', ')
              : change.after,
      })),
      impacts: applied,
      untouched,
    };
  }

  /** The graph as it stands: each artifact, the facts under it and what was last observed. */
  knowledgeGraph() {
    const { workspace, knowledgeFacts, skillVersions, skills, memory } = this.#parts;
    const observed = knowledgeFacts.all(workspace.id);
    const blocked = skillVersions.blocked(workspace.id, skills.list());
    return {
      artifacts: this.#artifacts().map((artifact) => ({
        kind: artifact.kind,
        id: artifact.id,
        status:
          artifact.kind === 'skill'
            ? (blocked.get(artifact.id) ?? 'active')
            : memory.get(workspace.id, artifact.id).status,
        dependsOn: artifact.dependencies.map((dependency) => {
          const value = observed.get(dependency.fact);
          return {
            fact: dependency.fact,
            ...(dependency.range ? { range: dependency.range } : {}),
            observed:
              value === undefined
                ? null
                : dependency.fact.startsWith('technology:')
                  ? versionsOf(value).join(', ') || 'version unknown'
                  : value,
          };
        }),
      })),
      facts: observed.size,
    };
  }
}

/** The SKILL.md of a skill with another body under the same frontmatter. */
function withBody(skillFile: string, body: string): string {
  const frontmatter = /^---\r?\n[\s\S]*?\r?\n---/.exec(skillFile)?.[0];
  if (!frontmatter) throw new HdpError('internal', 'the installed skill has no frontmatter');
  return `${frontmatter}\n\n${body.trim()}\n`;
}

/** The manifest of a skill with another version and nothing else changed. */
function withVersion(manifest: string, version: string): string {
  const document = parseDocument(manifest);
  document.set('version', version);
  return document.toString();
}

/** The patch version after the highest one a skill ever had. */
function nextVersion(versions: string[]): string {
  const highest = [...versions].sort(compareVersions).at(-1) ?? '0.0.0';
  const [major = '0', minor = '0', patch = '0'] = highest.split('.');
  return `${major}.${minor}.${Number(patch) + 1}`;
}
