// Context use cases (MVP 5): assemble the minimal context of a task, keep its working set,
// and recover offloaded artifacts under the access rules of where they came from.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import {
  compileContext,
  contextDelta,
  profileContext,
  type RecordInput,
  rankSymbols,
  repositoryMap,
  type ScopeRole,
  symbolItem,
} from '../../context/index.ts';
import {
  approximateTokens,
  type ContextBundle,
  type ContextItem,
  type ContextLevel,
  type Digest,
  digestOf,
  HdpError,
  type Id,
  type MemoryCategory,
  type MemoryScope,
  type Principal,
} from '../../core/contracts/index.ts';
import { loadConstitution } from '../../engineering/knowledge/index.ts';
import { MemoryStore, namespaceKey, taskNamespaces } from '../../learning/memory/index.ts';
import { repositoryPath } from '../../systems/workspace/index.ts';
import type { HarnessParts } from './harness.ts';
import type { SkillRouter } from './skill-router.ts';
import { TASK_RULES } from './task-rules.ts';

/**
 * What is remembered and given to a task. An experience is material to learn from, read by
 * the optimizer; it is not guidance for the next step.
 */
const MEMORY_FOR_A_TASK: readonly MemoryCategory[] = ['fact', 'decision', 'procedure', 'hypothesis'];
/** Whose a record is decides the level it is given at: memory is never a rule (C0). */
const MEMORY_LEVEL: Record<MemoryScope, ContextLevel> = {
  task: 'C6',
  user: 'C6',
  module: 'C4',
  repository: 'C3',
  system: 'C2',
  organization: 'C1',
  framework: 'C1',
  language: 'C1',
  global: 'C1',
};
/** Below anything protected and any skill in use; above code that barely matches. */
const MEMORY_RELEVANCE = 0.6;
/**
 * Terms of what the task is doing that a record must mention to be given to it. The search
 * is by words: one word in common ("src", "list") says nothing about being about the same.
 */
const MEMORY_MIN_TERMS = 2;

export interface AssembleOptions {
  /** What the next step is about. Defaults to the objective of the task. */
  query?: string;
  tokenBudget?: number;
}

export interface AssembledContext {
  bundle: ContextBundle;
  /** Repositories considered, and why each one is in or out. */
  repositories: { repositoryId: Id; role: ScopeRole; included: boolean; reason?: string }[];
  registeredRepositories: number;
}

export class ContextUseCases {
  readonly #parts: HarnessParts;
  readonly #principal: () => Principal;
  readonly #last = new Map<Id, ContextBundle>();
  readonly #router: SkillRouter;

  constructor(parts: HarnessParts, principal: () => Principal, router: SkillRouter) {
    this.#parts = parts;
    this.#principal = principal;
    this.#router = router;
  }

  /**
   * Compiles the context for the next inference of a task. Only repositories that the task
   * needs and the user may read are consulted, however many the workspace registers.
   */
  async assemble(taskId: Id, options: AssembleOptions = {}): Promise<AssembledContext> {
    const {
      workspace,
      tasks,
      specifications,
      registry,
      graph,
      contracts,
      index,
      workingSets,
      repositoryProvider,
      journal,
      user,
      loadedConfig,
      ledger,
      memory,
    } = this.#parts;
    const config = loadedConfig.config.context;
    const task = tasks.get(taskId);
    const specification = specifications.current(taskId)?.specification;
    const { scope } = task.contract;
    const query = `${task.contract.objective} ${options.query ?? ''}`;
    const items: ContextItem[] = [];
    const item = (fields: Omit<ContextItem, 'contentHash' | 'estimatedTokens'>): ContextItem => ({
      ...fields,
      contentHash: digestOf(fields.content),
      estimatedTokens: approximateTokens(fields.content),
    });

    // C0 — protected rules, and the task contract every step must honour.
    const constitution = loadConstitution();
    items.push(
      item({
        id: 'policy:task-rules',
        kind: 'policy',
        level: 'C0',
        title: `Rules (engineering constitution v${constitution.version})`,
        content: TASK_RULES,
        relevance: 1,
        protected: true,
      }),
    );
    const allowed = Object.entries(scope.allowedPaths).map(([id, paths]) => `${id}: ${paths.join(', ')}`);
    const protectedPaths = Object.entries(specification?.protectedPaths ?? {}).map(
      ([id, paths]) => `${id}: ${paths.join(', ')}`,
    );
    items.push(
      item({
        id: `requirement:${taskId}`,
        kind: 'requirement',
        level: 'C2',
        title: `Task ${taskId}`,
        content: [
          `Objective: ${task.contract.objective}`,
          `Risk: ${task.contract.risk}`,
          `Write scope: ${scope.write.join(', ') || '(none)'}`,
          `Verify scope: ${scope.verify.join(', ') || '(none)'}`,
          ...(allowed.length ? [`Allowed paths: ${allowed.join('; ')}`] : []),
          ...(protectedPaths.length ? [`Protected paths: ${protectedPaths.join('; ')}`] : []),
          ...(task.contract.invariants.length
            ? ['Invariants:', ...task.contract.invariants.map((invariant) => `- ${invariant}`)]
            : []),
          ...(task.contract.acceptance.length
            ? [
                'Acceptance criteria:',
                ...task.contract.acceptance.map(
                  (criterion) =>
                    `- ${criterion.id}: ${criterion.behavior} [${criterion.verificationCapabilities.join(', ')}]`,
                ),
              ]
            : []),
        ].join('\n'),
        relevance: 1,
        protected: true,
      }),
    );

    // Skills that apply to this task, and no others.
    const activeSkills = this.#router.select(taskId).active;
    for (const skill of activeSkills) {
      items.push(
        item({
          id: `skill:${skill.id}@${skill.version}`,
          kind: 'skill',
          level: 'C1',
          title: `Skill: ${skill.id}`,
          content: skill.body,
          relevance: 0.7,
          protected: false,
          sourceVersion: skill.digest,
        }),
      );
    }

    // Which repositories matter: the task scope, plus what its components depend on.
    const roles = new Map<Id, ScopeRole>();
    const assign = (ids: Id[], role: ScopeRole) => {
      for (const id of ids) if (!roles.has(id)) roles.set(id, role);
    };
    assign(scope.write, 'write');
    assign(scope.verify, 'verify');
    assign(scope.read, 'read');
    const components = graph.components(workspace.id);
    const repositoryOf = new Map(components.map((component) => [component.id, component.repositoryId]));
    const scoped = new Set(
      components
        .filter((component) => scope.write.includes(component.repositoryId))
        .map((component) => component.id),
    );
    const relationships = graph.relationships(workspace.id);
    assign(
      relationships
        .filter((r) => scoped.has(r.sourceComponent))
        .flatMap((r) => repositoryOf.get(r.targetComponent) ?? []),
      'dependency',
    );

    // Contracts the scope provides or consumes: identity and surface, always kept.
    for (const contract of contracts.list(workspace.id)) {
      const consumedByScope = relationships.some(
        (r) => r.contractId === contract.id && r.type === 'consumes-api' && scoped.has(r.sourceComponent),
      );
      if (!scope.write.includes(contract.provider.repositoryId) && !consumedByScope) continue;
      items.push(
        item({
          id: `contract:${contract.id}@${contract.contentHash.slice(7, 19)}`,
          kind: 'contract',
          level: 'C2',
          title: `Contract ${contract.id}`,
          content: [
            `${contract.id} (${contract.type}) version ${contract.version}, content ${contract.contentHash}`,
            `Provider: ${contract.provider.componentId} in ${contract.provider.repositoryId}; file ${contract.sourceRef}`,
            `Compatibility policy: ${contract.compatibilityPolicy}`,
            ...(contract.surface.length ? [`Surface: ${contract.surface.join(', ')}`] : []),
            `Role of this task: ${consumedByScope ? 'consumer' : 'provider'}`,
          ].join('\n'),
          relevance: 1,
          protected: true,
          sourceVersion: contract.contentHash,
          repositoryId: contract.provider.repositoryId,
        }),
      );
    }

    // Authorized, selective retrieval. A repository outside `roles` is never opened.
    const considered: AssembledContext['repositories'] = [];
    const readable: Id[] = [];
    for (const [repositoryId, role] of roles) {
      const root = repositoryPath(workspace, registry.get(workspace.id, repositoryId));
      const exclude = (reason: string) => considered.push({ repositoryId, role, included: false, reason });
      if (!this.#allowed('repository.read', repositoryId)) {
        exclude('no read permission');
        continue;
      }
      if (!existsSync(root) || !(await repositoryProvider.findRoot(root))) {
        exclude('not materialized on disk');
        continue;
      }
      if (!this.#allowed('repository.index', repositoryId)) {
        exclude('no index permission: its symbols are not available');
        continue;
      }
      await index.refresh(workspace.id, repositoryId, root);
      readable.push(repositoryId);
      considered.push({ repositoryId, role, included: true });
    }

    const symbols = index.symbols(workspace.id, readable);
    const readableRoles = new Map([...roles].filter(([id]) => readable.includes(id)));
    const ranked = rankSymbols(symbols, query, readableRoles).slice(0, config.maxSymbols);
    const sources = new Map<string, { text: string; digest: Digest }>();
    for (const entry of ranked) {
      const key = `${entry.symbol.repositoryId}/${entry.symbol.file}`;
      if (!sources.has(key)) {
        const root = repositoryPath(workspace, registry.get(workspace.id, entry.symbol.repositoryId));
        const text = await readFile(join(root, entry.symbol.file), 'utf8');
        sources.set(key, { text, digest: digestOf(text) });
      }
      const source = sources.get(key);
      if (source) items.push(symbolItem(entry, source.text, source.digest, ranked[0]?.score ?? 1));
    }
    for (const repositoryId of readable.filter((id) => roles.get(id) === 'write')) {
      const map = repositoryMap(repositoryId, symbols, config.mapTokens, query);
      if (map) items.push(map);
    }

    items.push(...workingSets.items(taskId));

    // What was verified earlier about what this task is doing (spec §11.4). Only from the
    // namespaces of the task that the user may read, never more than its own budget, and
    // never a record more sensitive than what the workspace lets a model be sent.
    const remembered: Id[] = [];
    let withheld = 0;
    if (config.memory.maxRecords > 0 && config.memory.maxTokens > 0) {
      const namespaces = taskNamespaces({
        taskId,
        repositories: [...scope.read, ...scope.write, ...scope.verify],
        systemIds: task.contract.systemIds,
        userId: user,
      }).filter(
        (namespace) => namespace.scope !== 'repository' || this.#allowed('repository.read', namespace.id),
      );
      const found = memory.rank(workspace.id, namespaces, query, {
        limit: Number.MAX_SAFE_INTEGER,
        categories: MEMORY_FOR_A_TASK,
      });
      let spent = 0;
      for (const { record, hits, of } of found) {
        if (remembered.length >= config.memory.maxRecords) break;
        if (hits < Math.min(MEMORY_MIN_TERMS, of)) break;
        if (!MemoryStore.within(record, config.memory.maxClassification)) {
          withheld += 1;
          continue;
        }
        const namespace = namespaceKey({ scope: record.scope, id: record.namespaceId });
        const entry = item({
          id: `memory:${record.id}`,
          kind: 'memory',
          level: MEMORY_LEVEL[record.scope],
          // Said where it is read: what is remembered informs, it does not decide.
          title: `Remembered, not a rule: ${record.category} ${record.id} of ${namespace}`,
          content: [
            record.summary,
            memory.content(record),
            ...(record.sourceRefs.length ? [`Sources: ${record.sourceRefs.join(', ')}`] : []),
          ].join('\n'),
          relevance: MEMORY_RELEVANCE * (hits / of),
          protected: false,
          sourceRef: `memory:${record.id}`,
          sourceVersion: record.contentRef,
          ...(record.scope === 'repository' ? { repositoryId: record.namespaceId } : {}),
        });
        if (spent + entry.estimatedTokens > config.memory.maxTokens) continue;
        spent += entry.estimatedTokens;
        remembered.push(record.id);
        items.push(entry);
      }
    }

    // The context must fit in what the budget still allows for input, leaving room to answer.
    const budget = ledger.getState(task.budgetId);
    const tierBudget = config.budgetByTier[`T${task.assessment.tier}`];
    const outputReserve = loadedConfig.config.agents.inference.defaultMaxOutputTokens;
    const tokenBudget = Math.max(
      0,
      Math.min(options.tokenBudget ?? tierBudget, budget.availableBeforeFinalizationTokens - outputReserve),
    );
    const bundle = compileContext({ taskId, items, tokenBudget });
    journal.append({
      type: 'context.assembled',
      workspaceId: workspace.id,
      principalId: user,
      taskId,
      payload: {
        contextVersion: bundle.contextVersion,
        prefixHash: bundle.prefixHash,
        estimatedTokens: bundle.estimatedTokens,
        tokenBudget,
        items: bundle.items.length,
        dropped: bundle.dropped.length,
        // Which guidance the model had: an experience is read against it later.
        skills: activeSkills.map((skill) => ({ id: skill.id, version: skill.version, digest: skill.digest })),
        // What the input was made of, for the profile of where tokens go.
        byKind: Object.fromEntries(profileContext(bundle).byKind.map((row) => [row.kind, row.tokens])),
        skillTokens: Object.fromEntries(
          bundle.items
            .filter((entry) => entry.kind === 'skill')
            .map((entry) => [entry.id.replace(/^skill:/, '').replace(/@[^@]*$/, ''), entry.estimatedTokens]),
        ),
        repositories: readable,
        // What was remembered and reached the model, and what was kept from it for being
        // more sensitive than the workspace allows to send.
        memory: remembered.filter((id) => bundle.items.some((entry) => entry.id === `memory:${id}`)),
        memoryWithheld: withheld,
      },
    });
    return { bundle, repositories: considered, registeredRepositories: registry.list(workspace.id).length };
  }

  /** Assembled context with where its tokens go and what changed since the last assembly. */
  async inspect(taskId: Id, options: AssembleOptions = {}) {
    const previous = this.#last.get(taskId);
    const assembled = await this.assemble(taskId, options);
    this.#last.set(taskId, assembled.bundle);
    const { bundle } = assembled;
    return {
      taskId,
      contextVersion: bundle.contextVersion,
      prefixHash: bundle.prefixHash,
      profile: profileContext(bundle),
      delta: contextDelta(previous, bundle),
      repositories: assembled.repositories,
      registeredRepositories: assembled.registeredRepositories,
      items: bundle.items.map((item) => ({
        id: item.id,
        kind: item.kind,
        level: item.level,
        repositoryId: item.repositoryId ?? null,
        tokens: item.estimatedTokens,
        protected: item.protected,
        relevance: Math.round(item.relevance * 100) / 100,
        sourceRef: item.sourceRef ?? null,
      })),
      dropped: bundle.dropped,
      workingSet: { savedTokens: this.#parts.workingSets.load(taskId).savedTokens },
    };
  }

  /** Records a tool or check result in the working set of a task. */
  record(taskId: Id, input: RecordInput) {
    this.#parts.tasks.get(taskId);
    return this.#parts.workingSets.record(taskId, input);
  }

  compact(taskId: Id) {
    const { workingSets, journal, workspace, user, tasks } = this.#parts;
    tasks.get(taskId);
    const result = workingSets.compact(taskId);
    journal.append({
      type: 'context.compacted',
      workspaceId: workspace.id,
      principalId: user,
      taskId,
      payload: result,
    });
    return result;
  }

  /**
   * Reads an offloaded artifact back in full. An artifact inherits the restrictions of the
   * repository it came from: without read access to it, the artifact is not returned.
   */
  rehydrate(digest: Digest, principal: Principal = this.#principal()): string {
    const { db, workspace, artifacts, kernel, journal } = this.#parts;
    const acl = db
      .prepare('SELECT task_id, repository_id FROM artifact_acl WHERE digest = ? AND workspace_id = ?')
      .get(digest, workspace.id) as { task_id: string | null; repository_id: string | null } | undefined;
    if (!acl) throw new HdpError('not-found', `artifact ${digest} is not known in this workspace`);
    if (acl.repository_id) {
      kernel.require({
        principal: {
          ...principal,
          ...(acl.task_id && principal.agentId ? { taskId: principal.taskId ?? acl.task_id } : {}),
        },
        action: 'repository.read',
        resource: `repository:${acl.repository_id}`,
        context: { workspaceId: workspace.id },
      });
    }
    const content = artifacts.get(digest);
    if (!content)
      throw new HdpError('not-found', `artifact ${digest} is missing or does not match its digest`);
    journal.append({
      type: 'artifact.read',
      workspaceId: workspace.id,
      principalId: principal.agentId ?? principal.userId ?? 'anonymous',
      ...(acl.task_id ? { taskId: acl.task_id } : {}),
      payload: { digest, repositoryId: acl.repository_id },
    });
    return Buffer.from(content).toString('utf8');
  }

  /** Overview of one repository under a token budget. */
  async map(repositoryId: Id, maxTokens: number, query = '') {
    const { workspace, registry, index, kernel } = this.#parts;
    const root = repositoryPath(workspace, registry.get(workspace.id, repositoryId));
    for (const action of ['repository.read', 'repository.index'] as const) {
      kernel.require({
        principal: this.#principal(),
        action,
        resource: `repository:${repositoryId}`,
        context: { workspaceId: workspace.id },
      });
    }
    const state = await index.refresh(workspace.id, repositoryId, root);
    const map = repositoryMap(repositoryId, index.symbols(workspace.id, [repositoryId]), maxTokens, query);
    return { repositoryId, ...state, tokens: map?.estimatedTokens ?? 0, map: map?.content ?? '' };
  }

  /** Declarations with a given name across the repositories already indexed and readable. */
  findSymbol(name: string) {
    const { workspace, index } = this.#parts;
    const readable = index.indexed(workspace.id).filter((id) => this.#allowed('repository.read', id));
    return index.find(workspace.id, name, readable);
  }

  /**
   * What sending "everything readable" would cost, against the assembled context. Measured on
   * the actual workspace; it is not a target.
   */
  async compare(taskId: Id, options: AssembleOptions = {}) {
    const { workspace, registry, repositoryProvider, index } = this.#parts;
    const assembled = await this.assemble(taskId, options);
    const indexedExtensions = index.extensions();
    let naiveTokens = 0;
    const naiveRepositories: Id[] = [];
    for (const repository of registry.list(workspace.id)) {
      const root = repositoryPath(workspace, repository);
      if (
        !this.#allowed('repository.read', repository.id) ||
        !existsSync(root) ||
        !(await repositoryProvider.findRoot(root))
      )
        continue;
      naiveRepositories.push(repository.id);
      for (const file of await repositoryProvider.listFiles(root)) {
        if (!indexedExtensions.has(extname(file))) continue;
        naiveTokens += approximateTokens(await readFile(join(root, file), 'utf8'));
      }
    }
    const selectiveTokens = assembled.bundle.estimatedTokens;
    return {
      taskId,
      registeredRepositories: assembled.registeredRepositories,
      naive: { repositories: naiveRepositories.length, tokens: naiveTokens },
      selective: {
        repositories: assembled.repositories.filter((item) => item.included).length,
        tokens: selectiveTokens,
        items: assembled.bundle.items.map((item) => item.id),
      },
      measuredReductionPercent:
        naiveTokens > 0 ? Math.round((1 - selectiveTokens / naiveTokens) * 1000) / 10 : 0,
      note: 'Estimated input tokens for one inference on this workspace. A measurement, not a target.',
    };
  }

  #allowed(action: 'repository.read' | 'repository.index', repositoryId: Id): boolean {
    const { kernel, workspace } = this.#parts;
    return kernel.authorize(
      {
        principal: this.#principal(),
        action,
        resource: `repository:${repositoryId}`,
        context: { workspaceId: workspace.id },
      },
      { recordAllowed: false },
    ).allowed;
  }
}
