// Use-case layer shared by every surface (CLI today; SDK, API and MCP later, spec §20.5).
// Rules live here and below, never in a command handler.
import { existsSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import {
  type BudgetState,
  type ClassificationInput,
  type Clock,
  type ComplexityTier,
  digestOfValue,
  type EngineeringTaskAssessment,
  type EventEnvelope,
  HdpError,
  type Id,
  type InferenceResult,
  type Phase,
  type Principal,
  type RepositoryProvider,
  type RepositoryRecord,
  type RepositoryScope,
  type ResolvedWorkspace,
  type Risk,
  type TaskCategory,
  type TaskContract,
} from '../../core/contracts/index.ts';
import type { Kernel } from '../../core/kernel/index.ts';
import { KERNEL_LAYER } from '../../core/policies/index.ts';
import {
  type Database,
  type EventJournal,
  type EventQuery,
  immediate,
  nextSequenceId,
} from '../../core/state/index.ts';
import type { TaskRecord, TaskStore } from '../../core/tasks/index.ts';
import {
  type ReservationHistoryEntry,
  reservationHistory,
  type UsageSummary,
  usageByPhase,
  usageByRepository,
  usageByTask,
} from '../../economics/accounting/index.ts';
import type { TokenLedger } from '../../economics/budget/index.ts';
import {
  CLASSIFICATION_SYSTEM_PROMPT,
  mergeModelClassification,
  parseClassificationReply,
  RuleBasedClassifier,
  type TierBudgets,
} from '../../economics/classification/index.ts';
import type { InferenceGateway } from '../../economics/inference-gateway/index.ts';
import type { RepositoryRegistry } from '../../systems/repository-registry/index.ts';
import type { SnapshotManager, SnapshotResult } from '../../systems/snapshots/index.ts';
import {
  addRepositoryToManifest,
  repositoryPath,
  resolveWorkspace,
  sanitizeId,
} from '../../systems/workspace/index.ts';
import { type LoadedHarnessConfig, tierLimits } from '../configuration/index.ts';

export interface HarnessParts {
  workspace: ResolvedWorkspace;
  stateDir: string;
  loadedConfig: LoadedHarnessConfig;
  db: Database;
  clock: Clock;
  journal: EventJournal;
  kernel: Kernel;
  ledger: TokenLedger;
  registry: RepositoryRegistry;
  snapshots: SnapshotManager;
  gateway: InferenceGateway;
  tasks: TaskStore;
  repositoryProvider: RepositoryProvider;
  user: Id;
  recoveredReservations: Id[];
}

export interface CreateTaskInput {
  objective: string;
  read?: Id[];
  write?: Id[];
  verify?: Id[];
  allowedPaths?: Record<Id, string[]>;
  systemIds?: Id[];
  category?: TaskCategory;
  deterministic?: boolean;
  repetitive?: boolean;
  risk?: Risk;
  /** Explicit authorized limit for the whole task. Overrides the tier's initial allocation. */
  maxTokens?: number;
}

export interface InferInput {
  taskId: Id;
  prompt: string;
  system?: string;
  phase?: Phase;
  maxOutputTokens?: number;
  provider?: string;
  model?: string;
  repositoryId?: Id;
  agentId?: Id;
  idempotencyKey?: string;
}

export type RepositoryAccess = 'none' | 'read' | 'write';

export class Harness {
  readonly #parts: HarnessParts;
  readonly #classifier: RuleBasedClassifier;
  readonly #tiers: TierBudgets;

  constructor(parts: HarnessParts) {
    this.#parts = parts;
    const { config } = parts.loadedConfig;
    this.#tiers = {
      0: tierLimits(config, 0),
      1: tierLimits(config, 1),
      2: tierLimits(config, 2),
      3: tierLimits(config, 3),
      4: tierLimits(config, 4),
      5: tierLimits(config, 5),
      // T6 has no default: its global budget must be approved explicitly.
      6: { initialTokens: 0 },
    };
    this.#classifier = new RuleBasedClassifier(this.#tiers);
  }

  get workspace(): ResolvedWorkspace {
    return this.#parts.workspace;
  }

  get stateDir(): string {
    return this.#parts.stateDir;
  }

  get user(): Id {
    return this.#parts.user;
  }

  get gateway(): InferenceGateway {
    return this.#parts.gateway;
  }

  get ledger(): TokenLedger {
    return this.#parts.ledger;
  }

  get recoveredReservations(): Id[] {
    return this.#parts.recoveredReservations;
  }

  get #principal(): Principal {
    return { userId: this.#parts.user };
  }

  close(): void {
    this.#parts.db.close();
  }

  // ---- Workspace and repositories -------------------------------------------------------

  inspectWorkspace() {
    const { workspace, registry, kernel, loadedConfig, stateDir } = this.#parts;
    const grants = kernel.listGrants().filter((grant) => !grant.revokedAt);
    const repositories = registry.list(workspace.id).map((repository) => ({
      ...repository,
      materialized: existsSync(repositoryPath(workspace, repository)),
      systems: registry.systemsOf(workspace.id, repository.id),
      access: grants
        .filter((grant) => grant.resource === `repository:${repository.id}` && grant.principalKind === 'user')
        .map((grant) => grant.action)
        .sort(),
    }));
    return {
      id: workspace.id,
      mode: workspace.mode,
      root: workspace.root,
      manifestPath: workspace.manifestPath ?? null,
      stateDir,
      repositories,
      systems: registry.listSystems(workspace.id),
      config: {
        path: loadedConfig.path ?? null,
        enforcement: loadedConfig.config.resources.enforcement,
        defaultProvider: loadedConfig.config.agents.default,
        notImplemented: loadedConfig.notImplemented,
      },
    };
  }

  /**
   * Registers a local repository in the manifest. Registration alone grants nothing; access
   * is a separate, explicit decision of the user (`--access`).
   */
  async addRepository(input: {
    path: string;
    id?: Id;
    access?: RepositoryAccess;
  }): Promise<RepositoryRecord> {
    const { workspace, registry, repositoryProvider } = this.#parts;
    if (workspace.mode !== 'manifest' || !workspace.manifestPath) {
      throw new HdpError('usage', 'this directory has no workspace.yaml; run `hdp workspace init` first');
    }
    const absolute = resolve(input.path);
    const root = await repositoryProvider.findRoot(absolute);
    if (!root) throw new HdpError('usage', `${input.path} is not inside a Git repository`);
    const id = sanitizeId(input.id ?? root.split('/').pop() ?? 'repository');
    const manifestPath = relative(workspace.root, root) || '.';
    const source = await repositoryProvider.remoteUrl(root);
    addRepositoryToManifest(workspace.manifestPath, {
      id,
      path: manifestPath.startsWith('.') ? manifestPath : `./${manifestPath}`,
      revision: 'HEAD',
      packs: [],
      ...(source ? { source } : {}),
    });
    const refreshed = await this.#reloadWorkspace();
    await registry.sync(refreshed, this.user);
    this.grantRepositoryAccess(id, input.access ?? 'read');
    return registry.get(refreshed.id, id);
  }

  grantRepositoryAccess(repositoryId: Id, access: RepositoryAccess): void {
    const { kernel, registry, workspace } = this.#parts;
    registry.get(workspace.id, repositoryId);
    if (access === 'none') return;
    const actions =
      access === 'write'
        ? (['repository.read', 'repository.write'] as const)
        : (['repository.read'] as const);
    for (const action of actions) {
      kernel.grant({
        grantedBy: this.#principal,
        principalKind: 'user',
        principalId: this.user,
        action,
        resource: `repository:${repositoryId}`,
      });
    }
  }

  discoverRepositories(directory: string) {
    const { workspace, registry, kernel } = this.#parts;
    kernel.require({
      principal: this.#principal,
      action: 'repository.discover',
      resource: `workspace:${workspace.id}`,
      context: { workspaceId: workspace.id },
    });
    return registry.discover(workspace, directory, this.user);
  }

  /** Freezes the repositories the user may read, or an explicit subset of them. */
  async createSnapshot(input: { repositoryIds?: Id[]; taskId?: Id } = {}): Promise<SnapshotResult> {
    const { workspace, registry, kernel, snapshots, tasks } = this.#parts;
    kernel.require({
      principal: this.#principal,
      action: 'snapshot.create',
      resource: `workspace:${workspace.id}`,
      context: { workspaceId: workspace.id },
    });
    const task = input.taskId ? tasks.get(input.taskId) : undefined;
    const scope = task?.contract.scope;
    const requested =
      input.repositoryIds ??
      (scope
        ? [...new Set([...scope.read, ...scope.write, ...scope.verify])]
        : registry.list(workspace.id).map((r) => r.id));

    const readable: RepositoryRecord[] = [];
    const denied: { repositoryId: Id; reason: string }[] = [];
    for (const repositoryId of requested) {
      const repository = registry.get(workspace.id, repositoryId);
      const decision = kernel.authorize({
        principal: this.#principal,
        action: 'repository.read',
        resource: `repository:${repositoryId}`,
        context: { workspaceId: workspace.id },
      });
      if (decision.allowed) readable.push(repository);
      else if (input.repositoryIds)
        throw new HdpError(
          'authorization-denied',
          `repository.read on ${repositoryId} denied: ${decision.reason}`,
        );
      else denied.push({ repositoryId, reason: 'no read access' });
    }
    const result = await snapshots.create({
      workspace,
      repositories: readable,
      writable: scope?.write ?? [],
      harnessLockHash: this.harnessLockHash(),
      principalId: this.user,
      ...(input.taskId ? { taskId: input.taskId } : {}),
    });
    return { snapshot: result.snapshot, skipped: [...denied, ...result.skipped] };
  }

  /** Digest of the resolved configuration and manifest a run would execute under. */
  harnessLockHash(): string {
    const { loadedConfig, workspace } = this.#parts;
    return digestOfValue({
      config: loadedConfig.config,
      manifest: workspace.manifest,
      policy: KERNEL_LAYER.version,
    });
  }

  // ---- Tasks ----------------------------------------------------------------------------

  /** Pure rule-based classification: no inference, nothing persisted. */
  classify(input: CreateTaskInput): EngineeringTaskAssessment {
    return this.#classifier.classify(this.#classificationInput(input));
  }

  async createTask(
    input: CreateTaskInput,
  ): Promise<{ task: TaskRecord; budget: BudgetState; notes: string[] }> {
    const { workspace, db, clock, journal, kernel, ledger, registry, tasks, loadedConfig } = this.#parts;
    const { config } = loadedConfig;
    const classification = this.#classificationInput(input);
    const { scope } = classification;
    const notes: string[] = [];

    for (const repositoryId of new Set([...scope.read, ...scope.write, ...scope.verify])) {
      registry.get(workspace.id, repositoryId);
    }
    for (const systemId of classification.systemIds) {
      if (!registry.listSystems(workspace.id).includes(systemId)) {
        throw new HdpError('not-found', `system "${systemId}" is not declared in this workspace`);
      }
    }

    // Scope approval (K-08): the requesting user must already hold every permission the task
    // asks for. A task can never widen what its creator is allowed to do.
    kernel.require({
      principal: this.#principal,
      action: 'task.create',
      resource: `workspace:${workspace.id}`,
      context: { workspaceId: workspace.id },
    });
    for (const repositoryId of new Set([...scope.read, ...scope.verify])) {
      kernel.require({
        principal: this.#principal,
        action: 'repository.read',
        resource: `repository:${repositoryId}`,
        context: { workspaceId: workspace.id },
      });
    }
    for (const repositoryId of new Set(scope.write)) {
      kernel.require({
        principal: this.#principal,
        action: 'repository.write',
        resource: `repository:${repositoryId}`,
        context: { workspaceId: workspace.id },
      });
    }

    let assessment = this.#classifier.classify(classification);
    const wantsModel =
      config.tasks.classification.modelAssist &&
      assessment.tier !== 0 &&
      assessment.confidence < config.tasks.classification.confidenceThreshold;

    if (input.maxTokens !== undefined && (!Number.isInteger(input.maxTokens) || input.maxTokens < 0)) {
      throw new HdpError('usage', '--max-tokens must be a non-negative integer');
    }
    if (assessment.tier === 6 && input.maxTokens === undefined) {
      throw new HdpError(
        'usage',
        'a T6 initiative needs an explicitly approved global budget (--max-tokens)',
      );
    }

    const now = clock.now().toISOString();
    const created = immediate(db, () => {
      const taskId = nextSequenceId(db, 'task', 'TASK');
      // The provisional budget exists before any classification inference can run.
      const limits = wantsModel
        ? {
            maxTokens: config.tasks.classification.provisionalTokens,
            ceilingTokens: config.tasks.classification.provisionalTokens,
            maxModelCalls: 1,
          }
        : this.#limitsFor(assessment.tier, input.maxTokens, notes);
      const budget = ledger.createBudget({
        workspaceId: workspace.id,
        scopeKind: 'task',
        scopeRef: taskId,
        ...limits,
        finalizationReservePercent: wantsModel ? 0 : config.resources.budgets.finalizationReservePercent,
        principalId: this.user,
        taskId,
      });
      const contract: TaskContract = {
        id: taskId,
        workspaceId: workspace.id,
        systemIds: classification.systemIds,
        objective: input.objective,
        category: assessment.category,
        requirements: [],
        invariants: [],
        acceptance: [],
        scope,
        risk: assessment.risk,
        policyVersion: KERNEL_LAYER.version,
        specificationVersion: '0',
        contractRefs: [],
        budgetId: budget.id,
        approvalRequired: assessment.risk === 'high' || assessment.risk === 'critical',
      };
      const record: TaskRecord = {
        id: taskId,
        workspaceId: workspace.id,
        status: 'created',
        contract,
        assessment,
        budgetId: budget.id,
        createdBy: this.user,
        createdAt: now,
        updatedAt: now,
      };
      tasks.insert(record);
      journal.append({
        type: 'task.created',
        workspaceId: workspace.id,
        principalId: this.user,
        taskId,
        payload: { objective: input.objective, budgetId: budget.id },
      });
      journal.append({
        type: 'scope.approved',
        workspaceId: workspace.id,
        principalId: this.user,
        taskId,
        payload: { read: scope.read, write: scope.write, verify: scope.verify },
      });
      // Task-scoped grants: an agent working on this task gets exactly this scope, no more.
      for (const repositoryId of new Set([...scope.read, ...scope.verify, ...scope.write])) {
        kernel.grant({
          grantedBy: this.#principal,
          principalKind: 'task',
          principalId: taskId,
          action: 'repository.read',
          resource: `repository:${repositoryId}`,
        });
      }
      for (const repositoryId of new Set(scope.write)) {
        kernel.grant({
          grantedBy: this.#principal,
          principalKind: 'task',
          principalId: taskId,
          action: 'repository.write',
          resource: `repository:${repositoryId}`,
        });
      }
      return record;
    });

    if (wantsModel) {
      assessment = await this.#refineWithModel(created, assessment, notes);
      const limits = this.#limitsFor(assessment.tier, input.maxTokens, notes);
      immediate(db, () => {
        ledger.resize(
          created.budgetId,
          { ...limits, finalizationReservePercent: config.resources.budgets.finalizationReservePercent },
          { principalId: this.user, taskId: created.id, reason: 'classification completed' },
        );
        const contract = { ...created.contract, category: assessment.category, risk: assessment.risk };
        tasks.updateAssessment(created.id, contract, assessment, clock.now().toISOString());
      });
    }

    journal.append({
      type: 'task.classified',
      workspaceId: workspace.id,
      principalId: this.user,
      taskId: created.id,
      payload: {
        category: assessment.category,
        tier: assessment.tier,
        repositoryScopeTier: assessment.repositoryScopeTier,
        risk: assessment.risk,
        confidence: assessment.confidence,
        source: assessment.classificationSource,
      },
    });
    return { task: tasks.get(created.id), budget: ledger.getState(created.budgetId), notes };
  }

  getTask(taskId: Id): TaskRecord {
    return this.#parts.tasks.get(taskId);
  }

  listTasks(): TaskRecord[] {
    return this.#parts.tasks.list(this.workspace.id);
  }

  estimateTask(taskId: Id) {
    const task = this.getTask(taskId);
    const tier = task.assessment.tier;
    const budget = this.#parts.ledger.getState(task.budgetId);
    return {
      taskId,
      tier: `T${tier}`,
      repositoryScopeTier: `R${task.assessment.repositoryScopeTier}`,
      risk: task.assessment.risk,
      estimatedTotalTokens: task.assessment.estimatedTotalTokens,
      estimatedContextTokens: task.assessment.estimatedContextTokens,
      tierCeilingTokens:
        tier === 6 ? budget.ceilingTokens : tierLimits(this.#parts.loadedConfig.config, tier).maxTokens,
      authorizedTokens: budget.maxTokens,
      basis: 'Tier starting values from configuration; they are not measurements.',
    };
  }

  /** Cancels a task: no new reservation is admitted for it. In-flight usage stays accounted. */
  cancelTask(taskId: Id): TaskRecord {
    const { db, tasks, ledger, journal, clock, workspace } = this.#parts;
    const task = tasks.get(taskId);
    immediate(db, () => {
      tasks.setStatus(taskId, 'cancelled', clock.now().toISOString());
      ledger.close(task.budgetId);
      journal.append({
        type: 'task.cancelled',
        workspaceId: workspace.id,
        principalId: this.user,
        taskId,
        payload: {},
      });
    });
    return tasks.get(taskId);
  }

  // ---- Governed inference ---------------------------------------------------------------

  async infer(input: InferInput, signal?: AbortSignal): Promise<InferenceResult> {
    const { gateway, loadedConfig } = this.#parts;
    const task = this.getTask(input.taskId);
    if (task.status === 'cancelled') throw new HdpError('budget-blocked', `task ${task.id} is cancelled`);
    return gateway.invoke(
      {
        taskId: input.taskId,
        agentId: input.agentId ?? 'agent:cli',
        phase: input.phase ?? 'resolution',
        prompt: input.prompt,
        maxOutputTokens: input.maxOutputTokens ?? loadedConfig.config.agents.inference.defaultMaxOutputTokens,
        ...(input.system ? { system: input.system } : {}),
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.repositoryId ? { repositoryId: input.repositoryId } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      },
      this.#principal,
      signal,
    );
  }

  // ---- Budget and usage -----------------------------------------------------------------

  budget(taskId: Id): BudgetState {
    return this.#parts.ledger.getState(this.getTask(taskId).budgetId);
  }

  /** Raising a limit is a user decision; beyond the ceiling it must be stated explicitly. */
  expandBudget(
    taskId: Id,
    maxTokens: number,
    options: { reason: string; authorizeBeyondCeiling?: boolean },
  ): BudgetState {
    const { kernel, ledger, workspace } = this.#parts;
    const task = this.getTask(taskId);
    kernel.require({
      principal: this.#principal,
      action: 'budget.expand',
      resource: `budget:${task.budgetId}`,
      context: { workspaceId: workspace.id },
    });
    return ledger.expand(task.budgetId, maxTokens, {
      principalId: this.user,
      taskId,
      reason: options.reason,
      beyondCeilingAuthorized: options.authorizeBeyondCeiling ?? false,
    });
  }

  budgetHistory(taskId: Id): ReservationHistoryEntry[] {
    this.getTask(taskId);
    return reservationHistory(this.#parts.db, taskId);
  }

  usage(by: 'task' | 'repository' | 'phase', taskId?: Id): UsageSummary[] {
    const { db, workspace } = this.#parts;
    if (by === 'task') return usageByTask(db, workspace.id);
    if (by === 'repository') return usageByRepository(db, workspace.id);
    return usageByPhase(db, workspace.id, taskId);
  }

  audit(query: EventQuery = {}): EventEnvelope[] {
    return this.#parts.journal.query(query);
  }

  recordEvaluation(payload: Record<string, unknown>): void {
    this.#parts.journal.append({
      type: 'evaluation.recorded',
      workspaceId: this.workspace.id,
      principalId: this.user,
      payload,
    });
  }

  // ---- Internals ------------------------------------------------------------------------

  #classificationInput(input: CreateTaskInput): ClassificationInput {
    const scope: RepositoryScope = {
      read: [...new Set(input.read ?? [])],
      write: [...new Set(input.write ?? [])],
      verify: [...new Set(input.verify ?? [])],
      allowedPaths: input.allowedPaths ?? {},
    };
    const systemIds = input.systemIds ?? this.#systemsOf(scope);
    return {
      objective: input.objective,
      scope,
      systemIds,
      ...(input.category ? { category: input.category } : {}),
      ...(input.deterministic !== undefined ? { deterministic: input.deterministic } : {}),
      ...(input.repetitive !== undefined ? { repetitive: input.repetitive } : {}),
      ...(input.risk ? { risk: input.risk } : {}),
    };
  }

  /** Systems are derived from the repositories a task writes to, through their components. */
  #systemsOf(scope: RepositoryScope): Id[] {
    const { registry, workspace } = this.#parts;
    const systems = new Set<Id>();
    for (const repositoryId of scope.write) {
      for (const systemId of registry.systemsOf(workspace.id, repositoryId)) systems.add(systemId);
    }
    return [...systems].sort();
  }

  #limitsFor(tier: ComplexityTier, explicitMax: number | undefined, notes: string[]) {
    if (tier === 0) {
      if (explicitMax)
        notes.push('T0 is deterministic: --max-tokens was ignored and no inference is authorized.');
      return { maxTokens: 0, ceilingTokens: 0, maxModelCalls: 0 };
    }
    if (tier === 6) {
      const maxTokens = explicitMax ?? 0;
      return { maxTokens, ceilingTokens: maxTokens };
    }
    const limits = tierLimits(this.#parts.loadedConfig.config, tier);
    if (explicitMax !== undefined) {
      return { maxTokens: explicitMax, ceilingTokens: explicitMax, maxModelCalls: limits.maxModelCalls };
    }
    return {
      maxTokens: limits.initialTokens,
      ceilingTokens: limits.maxTokens,
      maxModelCalls: limits.maxModelCalls,
    };
  }

  async #refineWithModel(
    task: TaskRecord,
    rule: EngineeringTaskAssessment,
    notes: string[],
  ): Promise<EngineeringTaskAssessment> {
    const { config } = this.#parts.loadedConfig;
    try {
      const result = await this.infer({
        taskId: task.id,
        phase: 'classification',
        system: CLASSIFICATION_SYSTEM_PROMPT,
        prompt: task.contract.objective,
        maxOutputTokens: config.tasks.classification.maxOutputTokens,
        agentId: 'agent:classifier',
      });
      const reply = parseClassificationReply(result.text);
      if (!reply) {
        notes.push('Model classification returned no usable answer; the rule-based assessment was kept.');
        return rule;
      }
      return mergeModelClassification(rule, reply, this.#tiers);
    } catch (error) {
      notes.push(
        `Model classification was not possible (${(error as Error).message}); the rule-based assessment was kept.`,
      );
      return rule;
    }
  }

  async #reloadWorkspace(): Promise<ResolvedWorkspace> {
    const refreshed = await resolveWorkspace(this.#parts.workspace.root, this.#parts.repositoryProvider);
    this.#parts.workspace = refreshed;
    return refreshed;
  }
}
