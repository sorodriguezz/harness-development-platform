// Use-case layer shared by every surface (CLI today; SDK, API and MCP later, spec §20.5).
// Rules live here and below, never in a command handler.
import { existsSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import type { RepositoryIndex, WorkingSetManager } from '../../context/index.ts';
import {
  type ArtifactStore,
  type BudgetState,
  type CapabilityGrant,
  type ChangeHost,
  type ClassificationInput,
  type Clock,
  type ComplexityTier,
  type DocumentationSource,
  digestOfValue,
  type EngineeringTaskAssessment,
  type EventEnvelope,
  HdpError,
  type Id,
  type InferenceResult,
  isBoundary,
  type Phase,
  type Principal,
  type ProcessConfinement,
  type RepositoryProvider,
  type RepositoryRecord,
  type RepositoryScope,
  type ResolvedWorkspace,
  type Risk,
  type Sandbox,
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
import type { SpecificationStore, TaskSpecification } from '../../engineering/specifications/index.ts';
import type {
  EvidenceStore,
  QualityProfileStore,
  VerificationEngine,
} from '../../engineering/verification/index.ts';
import type { RunStore } from '../../execution/runtime/index.ts';
import type { KnowledgeFactStore } from '../../learning/knowledge-graph/index.ts';
import type { MemoryStore } from '../../learning/memory/index.ts';
import type { SkillRegistry, SkillVersionStore } from '../../learning/skills/index.ts';
import type { ExperimentStore } from '../../meta-harness/experiments/index.ts';
import type { IncidentStore } from '../../meta-harness/feedback/index.ts';
import type { HarnessVersionStore } from '../../meta-harness/promotion/index.ts';
import type { BatchStore } from '../../systems/batch-changes/index.ts';
import type { ChangeSetStore } from '../../systems/change-sets/index.ts';
import type { ContractRegistry } from '../../systems/contract-registry/index.ts';
import type { Blackboard } from '../../systems/coordination/index.ts';
import type { RepositoryRegistry } from '../../systems/repository-registry/index.ts';
import type { SnapshotManager, SnapshotResult } from '../../systems/snapshots/index.ts';
import type { SystemGraph } from '../../systems/system-graph/index.ts';
import {
  addRepositoryToManifest,
  repositoryPath,
  resolveWorkspace,
  sanitizeId,
} from '../../systems/workspace/index.ts';
import type { AdmissionController, ExceptionStore, SourceGateway } from '../../technology/index.ts';
import { type LoadedHarnessConfig, runProvider, tierLimits } from '../configuration/index.ts';
import { AssuranceUseCases } from './assurance.ts';
import type { Extensions } from './composition.ts';
import { ContextUseCases } from './context.ts';
import { CoordinationUseCases } from './coordination.ts';
import { ExtensionsUseCases } from './extensions.ts';
import { FeedbackUseCases } from './feedback.ts';
import { IntegrationUseCases } from './integrations.ts';
import { LearningUseCases } from './learning.ts';
import { LifecycleUseCases } from './lifecycle.ts';
import { MaintenanceUseCases } from './maintenance.ts';
import { ManagedUseCases } from './managed.ts';
import { MetaUseCases } from './meta.ts';
import { RunsUseCases } from './runs.ts';
import { SessionUseCases } from './session.ts';
import { SkillRouter } from './skill-router.ts';
import { SystemsUseCases } from './systems.ts';
import { TechnologyUseCases } from './technology.ts';
import { ToolsUseCases } from './tools.ts';

export interface HarnessParts {
  workspace: ResolvedWorkspace;
  stateDir: string;
  /** Environment of the process: where secret references are resolved from. */
  env: NodeJS.ProcessEnv;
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
  graph: SystemGraph;
  contracts: ContractRegistry;
  runs: RunStore;
  index: RepositoryIndex;
  workingSets: WorkingSetManager;
  artifacts: ArtifactStore;
  technology: SourceGateway;
  admission: AdmissionController;
  exceptions: ExceptionStore;
  batches: BatchStore;
  documentationSource?: DocumentationSource;
  specifications: SpecificationStore;
  profiles: QualityProfileStore;
  evidence: EvidenceStore;
  engine: VerificationEngine;
  skills: SkillRegistry;
  /** Every version of a skill that was a candidate, was promoted or was replaced. */
  skillVersions: SkillVersionStore;
  memory: MemoryStore;
  knowledgeFacts: KnowledgeFactStore;
  experiments: ExperimentStore;
  harnessVersions: HarnessVersionStore;
  incidents: IncidentStore;
  /** This harness runs a configuration that is being measured, not the installed one. */
  arm: boolean;
  /** Hash of the configuration as the files of the workspace compose it right now. */
  configurationNow: () => string;
  /**
   * Refuses to act on a configuration that is no longer the one on disk, or that is not what
   * its lockfile says. A harness is composed once, when it is opened: a process that stays
   * open across a promotion, a rollback or an edit would otherwise keep running the old one.
   */
  assertCurrent: (what: string, options?: { lock?: boolean }) => void;
  /** Opens the same workspace under another content of harness.yaml, to measure it. */
  openArm: (systemConfig: Record<string, unknown>) => Promise<Harness>;
  /** Opens the workspace again as its files are now: after harness.yaml was rewritten. */
  reopen: () => Promise<Harness>;
  sandbox: Sandbox;
  /** Confinement by the operating system for processes HDP starts itself, where there is one. */
  confinement?: ProcessConfinement;
  changeSets: ChangeSetStore;
  blackboard: Blackboard;
  changeHost: ChangeHost;
  /** Packs, policies and plugins in force, and the registry of what they provide. */
  extensions: Extensions;
}

export interface CreateTaskInput {
  /** Required unless a specification supplies it. */
  objective?: string;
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
  /** Requirements, invariants, acceptance criteria and protected paths of the task. */
  specification?: TaskSpecification;
  /**
   * Commit each repository is measured against, instead of where it is now. A replay starts
   * from the exact commits of the run it repeats.
   */
  baselines?: Record<Id, string>;
  /**
   * Marks a task of the learning pipeline: it is charged to the learning budget as well, and
   * runs with exactly the given versions of skills in place of the installed ones.
   */
  learning?: { purpose: 'optimize' | 'replay' | 'experiment'; skillVersionIds?: Id[] };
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
  /** Prepend the compiled context of the task (rules, contract, skills, code, working set). */
  context?: boolean;
  budgetIds?: Id[];
  workingDirectory?: string;
}

/** `write` includes `read`. `index` and `materialize` are separate permissions. */
export type RepositoryAccess = 'none' | 'read' | 'write' | 'index' | 'materialize' | 'publish';

const ACCESS_ACTIONS = {
  none: [],
  read: ['repository.read'],
  write: ['repository.read', 'repository.write'],
  index: ['repository.index'],
  materialize: ['repository.materialize'],
  /** Create a branch and a review request. Never a merge or a deployment. */
  publish: ['repository.branch.create', 'repository.pr.create'],
} as const;

export class Harness {
  readonly #parts: HarnessParts;
  readonly #classifier: RuleBasedClassifier;
  readonly #tiers: TierBudgets;
  /** Specifications, quality profiles, verification, evidence and skills. */
  readonly assurance: AssuranceUseCases;
  /** System graph, contracts, impact analysis, lock, materialization and snapshot restore. */
  readonly systems: SystemsUseCases;
  /** Inventory, version selection, dependency admission, security scan and documentation. */
  readonly technology: TechnologyUseCases;
  /** Context assembly, working set, artifact rehydration and repository maps. */
  readonly context: ContextUseCases;
  /** Runs: the engineering loop, its recovery, approval and delivery. */
  readonly runs: RunsUseCases;
  /** Tools outside the model: connections, discovery, calls, Code Mode, knowledge. */
  readonly tools: ToolsUseCases;
  /** Dependency DAG, blackboard, system change sets and their verification and delivery. */
  readonly coordination: CoordinationUseCases;
  /** Packs, plugins, policies, layered configuration, lockfile and harness factory. */
  readonly extensions: ExtensionsUseCases;
  /** System SBOM, shared dependency graph, lifecycle, exceptions, update proposals and batches. */
  readonly lifecycle: LifecycleUseCases;
  /** Experiences, datasets, candidates of skills and their evaluation, memory, knowledge graph. */
  readonly learning: LearningUseCases;
  /** Experiments on the harness itself, promotion and rollback of its configuration, diagnosis. */
  readonly meta: MetaUseCases;
  /** Incidents from production: imported, reproduced in a copy, turned into a contract. */
  readonly feedback: FeedbackUseCases;
  /** What has gone stale, what may be cleaned, backups of the state and the audit of the installation. */
  readonly maintenance: MaintenanceUseCases;
  /** The few engineering tools a coding agent the user already works with is given. */
  readonly session: SessionUseCases;
  /** Managed mode: the person asks in words and HDP opens the task and runs it. */
  readonly managed: ManagedUseCases;
  /** Letting the coding agent the user already works with use HDP: its files in the project. */
  readonly integrations: IntegrationUseCases;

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
    this.extensions = new ExtensionsUseCases(parts, () => this.#principal);
    const opened = parts.extensions.composition.configuration.resolvedHash;
    parts.assertCurrent = (what, { lock = true } = {}) => {
      // An arm of an experiment runs a configuration that, by design, is not the installed one.
      if (parts.arm) return;
      if (parts.configurationNow() !== opened)
        throw new HdpError(
          'conflict',
          `the configuration changed since this harness was opened: ${what} needs it opened again`,
          {
            suggestedAction:
              'run the command again; a process that stays open (hdp mcp serve) has to be restarted',
          },
        );
      if (lock) this.extensions.assertLocked();
    };
    const router = new SkillRouter(parts, this.extensions);
    this.assurance = new AssuranceUseCases(parts, () => this.#principal, this.extensions, router);
    this.technology = new TechnologyUseCases(parts, () => this.#principal);
    this.context = new ContextUseCases(parts, () => this.#principal, router);
    this.coordination = new CoordinationUseCases(parts, () => this.#principal, this.assurance);
    this.runs = new RunsUseCases(
      parts,
      () => this.#principal,
      this.assurance,
      this.context,
      (input, signal) => this.infer(input, signal),
      (taskId) => this.coordination.planFor(taskId),
      () => parts.assertCurrent('a run'),
    );
    this.tools = new ToolsUseCases(parts, () => this.#principal);
    this.lifecycle = new LifecycleUseCases(
      parts,
      () => this.#principal,
      this.assurance,
      (input) => this.createTask(input),
    );
    this.learning = new LearningUseCases(parts, () => this.#principal, {
      router,
      assurance: this.assurance,
      extensions: this.extensions,
      runs: this.runs,
      createTask: (input) => this.createTask(input),
      infer: (input, signal) => this.infer(input, signal),
      knowledgeDigest: (sourceId) => this.tools.knowledgeDigest(sourceId),
    });
    this.meta = new MetaUseCases(parts, () => this.#principal, {
      assurance: this.assurance,
      extensions: this.extensions,
      runs: this.runs,
      learning: this.learning,
      createTask: (input) => this.createTask(input),
    });
    this.feedback = new FeedbackUseCases(parts, () => this.#principal, {
      createTask: (input) => this.createTask(input),
    });
    this.maintenance = new MaintenanceUseCases(parts, () => this.#principal, {
      extensions: this.extensions,
      meta: this.meta,
    });
    this.systems = new SystemsUseCases(
      parts,
      () => this.#principal,
      () => this.harnessLockHash(),
    );
    this.integrations = new IntegrationUseCases(parts, () => this.#principal, this.assurance);
    this.session = new SessionUseCases(parts, {
      createTask: (input) => this.createTask(input),
      context: this.context,
      assurance: this.assurance,
      technology: this.technology,
      runs: this.runs,
    });
    this.managed = new ManagedUseCases({
      classify: (input) => this.classify(input),
      createTask: (input) => this.createTask(input),
      runs: this.runs,
      session: this.session,
    });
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

  /** How checks are isolated here: what the configuration asks for and what that resolved to. */
  async sandboxStatus() {
    const { sandbox, loadedConfig } = this.#parts;
    const available = await sandbox.available();
    return {
      configured: loadedConfig.config.execution.sandbox.mode,
      isolation: sandbox.isolation,
      boundary: isBoundary(sandbox.isolation),
      available: available.ok,
      detail: available.detail,
    };
  }

  close(): void {
    this.tools.close();
    // Restoring a copy of the state closes the database itself.
    if (this.#parts.db.isOpen) this.#parts.db.close();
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
    access?: RepositoryAccess | RepositoryAccess[];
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

  grantRepositoryAccess(repositoryId: Id, access: RepositoryAccess | RepositoryAccess[]): void {
    const { kernel, registry, workspace } = this.#parts;
    registry.get(workspace.id, repositoryId);
    const actions = new Set(
      (Array.isArray(access) ? access : [access]).flatMap((item) => ACCESS_ACTIONS[item]),
    );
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

  /**
   * Takes back permissions on a repository. Reading is what writing stands on: taking
   * `read` back takes `write` with it; taking `write` back leaves reading as it was.
   */
  revokeRepositoryAccess(repositoryId: Id, access: RepositoryAccess | RepositoryAccess[]): CapabilityGrant[] {
    const { kernel, registry, workspace } = this.#parts;
    registry.get(workspace.id, repositoryId);
    const actions = new Set<string>(
      (Array.isArray(access) ? access : [access]).flatMap((item) =>
        item === 'read'
          ? ACCESS_ACTIONS.write
          : item === 'write'
            ? ['repository.write']
            : ACCESS_ACTIONS[item],
      ),
    );
    return kernel
      .listGrants()
      .filter(
        (grant) =>
          !grant.revokedAt &&
          grant.principalKind === 'user' &&
          grant.principalId === this.user &&
          grant.resource === `repository:${repositoryId}` &&
          actions.has(grant.action),
      )
      .map((grant) => kernel.revoke({ revokedBy: this.#principal, grantId: grant.id }));
  }

  /** Every grant of the workspace, with the ones taken back when asked for. */
  grants(options: { all?: boolean } = {}): CapabilityGrant[] {
    return this.#parts.kernel.listGrants().filter((grant) => options.all || !grant.revokedAt);
  }

  revokeGrant(grantId: Id): CapabilityGrant {
    return this.#parts.kernel.revoke({ revokedBy: this.#principal, grantId });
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
  async createSnapshot(
    input: { repositoryIds?: Id[]; taskId?: Id; kind?: 'baseline' | 'candidate' } = {},
  ): Promise<SnapshotResult> {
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
      graphHash: this.#parts.graph.hash(workspace.id),
      // Contracts provided by the frozen repositories, as last recorded by discovery.
      contractDigests: Object.fromEntries(
        this.#parts.contracts
          .list(workspace.id)
          .filter((contract) =>
            readable.some((repository) => repository.id === contract.provider.repositoryId),
          )
          .map((contract) => [contract.id, contract.contentHash]),
      ),
      principalId: this.user,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
    });
    return { snapshot: result.snapshot, skipped: [...denied, ...result.skipped] };
  }

  /** Digest of the resolved configuration and manifest a run would execute under. */
  harnessLockHash(): string {
    const { loadedConfig, workspace, extensions } = this.#parts;
    return digestOfValue({
      config: loadedConfig.config,
      manifest: workspace.manifest,
      policy: KERNEL_LAYER.version,
      extensions: extensions.identity(),
    });
  }

  // ---- Tasks ----------------------------------------------------------------------------

  /** Pure rule-based classification: no inference, nothing persisted. */
  classify(input: CreateTaskInput): EngineeringTaskAssessment {
    return this.#classifier.classify(this.#classificationInput(withSpecification(input)));
  }

  async createTask(
    input: CreateTaskInput,
  ): Promise<{ task: TaskRecord; budget: BudgetState; notes: string[] }> {
    const { workspace, db, clock, journal, kernel, ledger, registry, tasks, loadedConfig } = this.#parts;
    const { config } = loadedConfig;
    // Recording a task runs nothing: it only has to be classified with the tiers on disk.
    this.#parts.assertCurrent('a new task', { lock: false });
    const resolved = withSpecification(input);
    const classification = this.#classificationInput(resolved);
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

    if (
      resolved.maxTokens !== undefined &&
      (!Number.isInteger(resolved.maxTokens) || resolved.maxTokens < 0)
    ) {
      throw new HdpError('usage', '--max-tokens must be a non-negative integer');
    }
    if (assessment.tier === 6 && resolved.maxTokens === undefined) {
      throw new HdpError(
        'usage',
        'a T6 initiative needs an explicitly approved global budget (--max-tokens)',
      );
    }

    const now = clock.now().toISOString();
    const created = immediate(db, () => {
      const taskId = nextSequenceId(db, 'task', 'TASK');
      // The provisional budget exists before any classification inference can run.
      const provisional =
        config.tasks.classification.provisionalTokens + this.#overheadOf(config.agents.default);
      const limits = wantsModel
        ? { maxTokens: provisional, ceilingTokens: provisional, maxModelCalls: 1 }
        : this.#limitsFor(assessment.tier, resolved.maxTokens, notes);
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
        objective: resolved.objective,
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
      if (resolved.learning)
        db.prepare(
          'INSERT INTO learning_tasks (task_id, workspace_id, purpose, skill_override_json, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(
          taskId,
          workspace.id,
          resolved.learning.purpose,
          JSON.stringify({ versionIds: resolved.learning.skillVersionIds ?? [] }),
          now,
        );
      journal.append({
        type: 'task.created',
        workspaceId: workspace.id,
        principalId: this.user,
        taskId,
        payload: { objective: resolved.objective, budgetId: budget.id },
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
      const limits = this.#limitsFor(assessment.tier, resolved.maxTokens, notes);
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
    // Every task has an approved specification, even a minimal one: it fixes the baseline
    // commits and the protected oracle that verification is measured against.
    await this.assurance.approveSpecification(
      tasks.get(created.id),
      {
        ...(resolved.specification ?? {
          objective: resolved.objective,
          requirements: [],
          invariants: [],
          acceptance: [],
          protectedPaths: {},
        }),
        scope,
        risk: assessment.risk,
      },
      resolved.baselines ? { baselines: resolved.baselines } : {},
    );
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
      tierCeilingTokens: tier === 6 ? budget.ceilingTokens : this.#tierBudget(tier).ceilingTokens,
      authorizedTokens: budget.maxTokens,
      basis:
        'Tier starting values from configuration; they are not measurements. What the provider of runs adds to every model call is measured, and allowed on top.',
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
    if (input.context) {
      // Tokens are counted before inferring: the bundle is sized to the budget, and the
      // gateway then reserves for exactly what is sent.
      const { bundle } = await this.context.assemble(input.taskId, { query: input.prompt });
      input = {
        ...input,
        context: false,
        system: [input.system, bundle.system].filter(Boolean).join('\n\n'),
        prompt: [bundle.body, `## Request\n${input.prompt}`].filter(Boolean).join('\n\n'),
      };
    }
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
        ...(input.budgetIds ? { budgetIds: input.budgetIds } : {}),
        ...(input.workingDirectory ? { workingDirectory: input.workingDirectory } : {}),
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

  /**
   * Opens a budget that an incident blocked, with the reason on record. The same authority
   * as raising a limit: a person's, never an agent's.
   */
  unblockBudget(taskId: Id, reason: string): BudgetState {
    const { kernel, ledger, workspace } = this.#parts;
    const task = this.getTask(taskId);
    kernel.require({
      principal: this.#principal,
      action: 'budget.expand',
      resource: `budget:${task.budgetId}`,
      context: { workspaceId: workspace.id },
    });
    return ledger.unblock(task.budgetId, { principalId: this.user, taskId, reason });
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

  #classificationInput(input: ResolvedTaskInput): ClassificationInput {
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
    const limits = this.#tierBudget(tier);
    if (explicitMax !== undefined) {
      return { maxTokens: explicitMax, ceilingTokens: explicitMax, maxModelCalls: limits.maxModelCalls };
    }
    if (limits.allowance > 0)
      notes.push(
        `${limits.provider} reads about ${limits.perCall} tokens again in every model call (${limits.perCallDetail}): the budget allows them for the ${limits.maxModelCalls} call(s) of T${tier}, on top of the ${limits.maxTokens - limits.allowance} for the work.`,
      );
    return {
      maxTokens: limits.maxTokens,
      ceilingTokens: limits.ceilingTokens,
      maxModelCalls: limits.maxModelCalls,
    };
  }

  /**
   * What a tier allows with the provider that runs tasks. The tiers size the work. Every
   * model call also reads again what was there before it (spec §13.1: n calls cost n times
   * the starting context): the instructions and tools a CLI sends on its own, and, for an
   * agent that runs its own loop, the context HDP gave it. No task can make that smaller, so
   * it is allowed on top, for as many calls as the tier allows: the budget of the work is
   * then not spent before the work starts.
   */
  #tierBudget(tier: 1 | 2 | 3 | 4 | 5 | 0) {
    const { config } = this.#parts.loadedConfig;
    const { gateway } = this.#parts;
    const limits = tierLimits(config, tier);
    const provider = runProvider(config);
    const capabilities = gateway.providerIds().includes(provider)
      ? gateway.describeProvider(provider).capabilities
      : undefined;
    const overhead = capabilities?.fixedOverheadTokens ?? 0;
    // Only when there is a CLI in between: a provider HDP calls directly is what the tiers assume.
    const context = capabilities?.workspaceAgent ? config.context.budgetByTier[`T${tier}`] : 0;
    const perCall = overhead > 0 ? overhead + context : 0;
    const allowance = perCall * limits.maxModelCalls;
    return {
      provider,
      perCall,
      perCallDetail:
        context > 0
          ? `${overhead} of its own and up to ${context} of context`
          : 'its own instructions and tools',
      allowance,
      maxTokens: limits.initialTokens + allowance,
      ceilingTokens: limits.maxTokens + allowance,
      maxModelCalls: limits.maxModelCalls,
    };
  }

  /** Tokens a provider adds to every model call. A provider that is not there adds nothing. */
  #overheadOf(provider: string): number {
    const { gateway } = this.#parts;
    return gateway.providerIds().includes(provider)
      ? gateway.describeProvider(provider).capabilities.fixedOverheadTokens
      : 0;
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

type ResolvedTaskInput = CreateTaskInput & { objective: string };

/** A specification, when given, is the source of the objective, scope, risk and category. */
function withSpecification(input: CreateTaskInput): ResolvedTaskInput {
  const { specification } = input;
  if (!specification) {
    if (!input.objective) throw new HdpError('usage', 'missing the task objective');
    return { ...input, objective: input.objective };
  }
  const merged: ResolvedTaskInput = {
    ...input,
    objective: specification.objective,
    read: specification.scope.read,
    write: specification.scope.write,
    verify: specification.scope.verify,
    allowedPaths: specification.scope.allowedPaths,
  };
  if (specification.risk) merged.risk = specification.risk;
  if (specification.category) merged.category = specification.category;
  return merged;
}
