// Composition root. This is the only place that knows concrete adapters: the kernel and the
// economics modules depend on ports, and model providers are reachable only through the
// Inference Gateway built here (K-10).
import { randomUUID } from 'node:crypto';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { AgyAdapter } from '../../adapters/agents/agy/index.ts';
import { ClaudeCodeAdapter } from '../../adapters/agents/claude-code/index.ts';
import { CodexAdapter } from '../../adapters/agents/codex/index.ts';
import { OpenCodeAdapter } from '../../adapters/agents/opencode/index.ts';
import { LocalChangeHost } from '../../adapters/change-hosts/index.ts';
import { GitRepositoryProvider } from '../../adapters/git/index.ts';
import { EndOfLifeDateSource, FileLifecycleSource } from '../../adapters/lifecycle/index.ts';
import {
  type NativeGovernedOptions,
  NativeGovernedProvider,
} from '../../adapters/models/native-governed/index.ts';
import { FixtureTechnologySource, NpmRegistrySource } from '../../adapters/registries/index.ts';
import { OsvAdvisorySource } from '../../adapters/security/index.ts';
import { RepositoryIndex, WorkingSetManager } from '../../context/index.ts';
import {
  type AdvisorySource,
  type ChangeHost,
  type Clock,
  type DocumentationSource,
  HdpError,
  type LifecycleSource,
  type ModelProvider,
  type PackageRegistrySource,
  type PolicyLayer,
  type RepositoryProvider,
  type Sandbox,
  systemClock,
} from '../../core/contracts/index.ts';
import { Kernel } from '../../core/kernel/index.ts';
import { EventJournal, openDatabase } from '../../core/state/index.ts';
import { TaskStore } from '../../core/tasks/index.ts';
import { TokenLedger } from '../../economics/budget/index.ts';
import { InferenceGateway } from '../../economics/inference-gateway/index.ts';
import { SpecificationStore } from '../../engineering/specifications/index.ts';
import {
  BaselineMetricCache,
  EvidenceStore,
  FileArtifactStore,
  QualityProfileStore,
  VerificationEngine,
} from '../../engineering/verification/index.ts';
import { RunStore } from '../../execution/runtime/index.ts';
import {
  ContainerSandbox,
  ProcessSandbox,
  SeatbeltConfinement,
  SeatbeltSandbox,
  seatbeltAvailable,
} from '../../execution/sandbox/index.ts';
import { KnowledgeFactStore } from '../../learning/knowledge-graph/index.ts';
import { MemoryStore } from '../../learning/memory/index.ts';
import { SkillRegistry, SkillVersionStore } from '../../learning/skills/index.ts';
import { ExperimentStore } from '../../meta-harness/experiments/index.ts';
import { IncidentStore } from '../../meta-harness/feedback/index.ts';
import { HarnessVersionStore } from '../../meta-harness/promotion/index.ts';
import { BatchStore } from '../../systems/batch-changes/index.ts';
import { ChangeSetStore } from '../../systems/change-sets/index.ts';
import { ContractRegistry } from '../../systems/contract-registry/index.ts';
import { Blackboard } from '../../systems/coordination/index.ts';
import { RepositoryRegistry } from '../../systems/repository-registry/index.ts';
import { SnapshotManager } from '../../systems/snapshots/index.ts';
import { SystemGraph } from '../../systems/system-graph/index.ts';
import { resolveWorkspace, stateDirFor } from '../../systems/workspace/index.ts';
import {
  AdmissionController,
  AdmissionGate,
  dependencyManifests,
  ExceptionStore,
  SourceGateway,
} from '../../technology/index.ts';
import type { HarnessConfig } from '../configuration/index.ts';
import { ExtensionHost, PluginStore } from '../plugins/index.ts';
import { composeConfiguration, Extensions } from './composition.ts';
import { Harness } from './harness.ts';
import { EXPERIMENT_BUDGET, LEARNING_BUDGET } from './skill-router.ts';

export interface CreateHarnessOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  clock?: Clock;
  /** Replaces the default providers. Used by tests to inject scripted behaviour. */
  providers?: ModelProvider[];
  repositoryProvider?: RepositoryProvider;
  /** Replaces the sandbox chosen by configuration. */
  sandbox?: Sandbox;
  /** Where change requests are published. Default: records kept locally, nothing leaves the machine. */
  changeHost?: ChangeHost;
  /** Replaces the technology sources chosen by configuration. */
  technologySources?: {
    registry: PackageRegistrySource;
    advisories: AdvisorySource;
    lifecycle?: LifecycleSource;
  };
  documentationSource?: DocumentationSource;
  userId?: string;
  /**
   * Build the harness even if its composition has problems (a pack that does not resolve, a
   * rejected override), so that they can be inspected. Nothing else should use it.
   */
  tolerant?: boolean;
  /**
   * The content of harness.yaml to use instead of the file. Set by the experiment engine to
   * measure a configuration without installing it; such a harness is an arm of an experiment.
   */
  systemConfig?: Record<string, unknown>;
}

/**
 * Default organization layer for a local, single-owner workspace: the user who owns the
 * machine may create tasks, invoke governed inference and expand budgets. Repository read and
 * write stay grant-based, and agents get nothing from this layer.
 */
const LOCAL_OWNER_LAYER: PolicyLayer = {
  name: 'organization',
  version: 'local-owner/1',
  rules: (
    [
      'task.create',
      'snapshot.create',
      'repository.discover',
      'inference.invoke',
      'budget.expand',
      'specification.approve',
      'quality.approve',
      'verification.run',
      'dependency.admit',
      'technology.query',
      'approval.decide',
      'connection.approve',
      'snippet.approve',
      'integration.approve',
      'changeset.manage',
      'blackboard.write',
      'extension.manage',
      'dependency.except',
      'batch.manage',
      'learning.use',
      'skill.promote',
      'memory.promote',
      'meta.use',
      'harness.promote',
      'agent.integrate',
    ] as const
  ).map((action) => ({
    id: `local-owner.${action}`,
    effect: 'allow' as const,
    action,
    resource: '*',
    principalKind: 'user' as const,
    reason: 'local workspace owner',
  })),
};

/**
 * The sandbox the configuration asks for. `auto` is the strongest one this machine can run
 * now: a container when an image is named and the runtime answers, the sandbox of the
 * operating system where there is one, and otherwise a process with a clean environment.
 */
async function chooseSandbox(
  settings: HarnessConfig['execution']['sandbox'],
  env: NodeJS.ProcessEnv,
  workspaceRoot: string,
): Promise<Sandbox> {
  const container = () =>
    new ContainerSandbox({ image: settings.image ?? '', memory: settings.memory, cpus: settings.cpus });
  const os = () =>
    new SeatbeltSandbox(env, {
      allowLoopback: settings.allowLoopback,
      readable: settings.readable.map((path) =>
        path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : resolve(workspaceRoot, path),
      ),
    });
  if (settings.mode === 'container') return container();
  if (settings.mode === 'os') return os();
  if (settings.mode === 'process') return new ProcessSandbox(env);
  if (settings.image) {
    const candidate = container();
    if ((await candidate.available()).ok) return candidate;
  }
  return (await seatbeltAvailable()).ok ? os() : new ProcessSandbox(env);
}

export async function createHarness(options: CreateHarnessOptions): Promise<Harness> {
  const env = options.env ?? process.env;
  const clock = options.clock ?? systemClock;
  const repositoryProvider = options.repositoryProvider ?? new GitRepositoryProvider();
  const user = options.userId ?? `user:${userInfo().username}`;

  const workspace = await resolveWorkspace(options.cwd, repositoryProvider);
  const composition = composeConfiguration(workspace.root, env, options.systemConfig);
  if (composition.fatal.length > 0 && !options.tolerant) {
    throw new HdpError('invalid-config', 'the harness cannot be composed as configured', {
      issues: composition.fatal,
    });
  }
  const loadedConfig = composition.configuration.loaded;
  const { config } = loadedConfig;
  const stateDir = stateDirFor(workspace.id, env);

  const db = openDatabase(join(stateDir, 'hdp.sqlite'));
  const ids = { uuid: randomUUID };
  const journal = new EventJournal(db, clock);
  const kernel = new Kernel({
    db,
    journal,
    clock,
    ids,
    workspaceId: workspace.id,
    policyLayers: [LOCAL_OWNER_LAYER],
  });
  const ledger = new TokenLedger({ db, journal, clock, ids });
  const registry = new RepositoryRegistry({ db, journal, clock, provider: repositoryProvider });
  const snapshots = new SnapshotManager({ db, journal, clock, provider: repositoryProvider });
  const tasks = new TaskStore(db);

  await registry.sync(workspace, user);
  // Startup recovery: reservations left open by a process that died stay charged as uncertain.
  const recoveredReservations = ledger.recoverInterrupted(user);

  const providers = options.providers ?? defaultProviders(env, config.agents.models);
  const gateway = new InferenceGateway({
    kernel,
    ledger,
    journal,
    clock,
    ids,
    providers,
    defaultProvider: config.agents.default,
    governance: {
      enforcement: config.resources.enforcement,
      rejectUnobservableAgents: config.agents.governance.rejectUnobservableAgents,
      monitoredConsent: config.agents.governance.monitoredConsent,
    },
    estimation: config.resources.estimation,
    defaultTimeoutMs: config.agents.inference.timeoutMs,
    modelFor: (providerId) => config.agents.models[providerId]?.default,
    budgetsFor: (taskId) => {
      const budgetIds = [tasks.get(taskId).budgetId];
      const quota = config.resources.quotas.workspaceMaxTokens;
      if (quota !== undefined) {
        const workspaceBudget = ledger.ensureBudget({
          workspaceId: workspace.id,
          scopeKind: 'workspace',
          scopeRef: workspace.id,
          maxTokens: quota,
          principalId: user,
        });
        budgetIds.push(workspaceBudget.id);
      }
      // What the learning pipeline spends is also charged to its own budget, so that it
      // stops there however many tasks it creates.
      const pipeline = db.prepare('SELECT purpose FROM learning_tasks WHERE task_id = ?').get(taskId) as
        | { purpose: string }
        | undefined;
      if (pipeline) {
        // Experiments on the harness and the learning of skills each stop at their own limit.
        const experiment = pipeline.purpose === 'experiment';
        budgetIds.push(
          ledger.ensureBudget({
            workspaceId: workspace.id,
            scopeKind: 'agent',
            scopeRef: experiment ? EXPERIMENT_BUDGET : LEARNING_BUDGET,
            maxTokens: experiment
              ? config.metaHarness.experiments.budget.maxTokens
              : config.skills.optimization.trainingBudget.maxTokens,
            principalId: user,
          }).id,
        );
      }
      return budgetIds;
    },
  });

  const sandbox = options.sandbox ?? (await chooseSandbox(config.execution.sandbox, env, workspace.root));
  // What HDP starts itself (programs of tools, plugins) is confined the same way where it can be.
  const confinement = (await seatbeltAvailable()).ok ? new SeatbeltConfinement() : undefined;
  const artifacts = new FileArtifactStore(db, join(stateDir, 'artifacts'), clock);
  const techConfig = config.technology;
  const fixtureSource = (dir: string | undefined) => {
    if (!dir) throw new HdpError('invalid-config', 'a fixture technology source needs fixturesDir');
    return FixtureTechnologySource.fromDirectory(join(workspace.root, dir));
  };
  const technologySources = options.technologySources ?? {
    registry:
      techConfig.registry.kind === 'fixture'
        ? fixtureSource(techConfig.registry.fixturesDir)
        : new NpmRegistrySource(techConfig.registry.url ? { baseUrl: techConfig.registry.url } : {}),
    advisories:
      techConfig.advisories.kind === 'fixture'
        ? fixtureSource(techConfig.advisories.fixturesDir)
        : new OsvAdvisorySource(),
  };
  const lifecycleSource =
    options.technologySources?.lifecycle ??
    (techConfig.lifecycle.kind === 'file'
      ? new FileLifecycleSource(join(workspace.root, techConfig.lifecycle.file))
      : techConfig.lifecycle.kind === 'endoflife'
        ? new EndOfLifeDateSource({ products: techConfig.lifecycle.products })
        : undefined);
  const technology = new SourceGateway({
    db,
    clock,
    registry: technologySources.registry,
    advisories: technologySources.advisories,
    ...(lifecycleSource ? { lifecycle: lifecycleSource } : {}),
    mode: techConfig.mode,
    ttlHours: techConfig.ttlHours,
    privateScopes: techConfig.privateScopes,
  });
  const exceptions = new ExceptionStore({ db, clock, maxDays: techConfig.exceptions.maxDays });
  // An admission is valid for as long as the advisory evidence behind it.
  const admission = new AdmissionController({
    db,
    clock,
    ids,
    gateway: technology,
    validityHours: techConfig.ttlHours.advisories,
    exceptions,
    requireSupportedVersions: techConfig.policy.requireSupportedVersions,
  });
  const batches = new BatchStore({ db, clock });

  const extensions = new Extensions({
    workspaceRoot: workspace.root,
    env,
    composition,
    store: new PluginStore(db, clock, workspace.id),
    host: new ExtensionHost({
      sandbox,
      limits: config.extensions.plugins,
      ...(confinement ? { confinement } : {}),
    }),
    maxConsecutiveFailures: config.extensions.plugins.maxConsecutiveFailures,
    onStopped: (pluginId, error) =>
      journal.append({
        type: 'extension.failed',
        workspaceId: workspace.id,
        principalId: user,
        payload: { plugin: pluginId, error: error.slice(0, 500) },
      }),
  });
  const technologyProviders = () => extensions.registry.technologyProviders();

  const engine = new VerificationEngine({
    repositories: repositoryProvider,
    dependencyGate: new AdmissionGate(admission, technologyProviders),
    dependencyFiles: () => dependencyManifests(technologyProviders()),
    sandbox,
    artifacts,
    baselines: new BaselineMetricCache(db, clock),
    clock,
  });
  // Skills of the packs in force, then the workspace's own, which may override them.
  const skills = new SkillRegistry();
  for (const pack of composition.packs) if (pack.skillsDir) skills.load(pack.skillsDir, pack.id);
  skills.load(join(workspace.root, '.harness', 'skills'));

  const contracts = new ContractRegistry(db, clock);
  const graph = new SystemGraph({
    db,
    clock,
    provider: repositoryProvider,
    contracts,
    technology: technologyProviders,
    sourceExtensions: () => extensions.registry.analyzers().extensions(),
  });

  return new Harness({
    graph,
    contracts,
    runs: new RunStore({ db, journal, clock }),
    sandbox,
    changeSets: new ChangeSetStore({ db, journal, clock }),
    blackboard: new Blackboard(db, clock),
    changeHost:
      options.changeHost ?? new LocalChangeHost(join(stateDir, 'change-host'), localChangeHostOptions(env)),
    index: new RepositoryIndex({
      db,
      clock,
      provider: repositoryProvider,
      analyzers: () => extensions.registry.analyzers(),
    }),
    extensions,
    workingSets: new WorkingSetManager({
      db,
      clock,
      artifacts,
      maxInlineTokens: config.context.maxInlineTokens,
    }),
    artifacts,
    technology,
    admission,
    exceptions,
    batches,
    ...(options.documentationSource ? { documentationSource: options.documentationSource } : {}),
    specifications: new SpecificationStore(db),
    profiles: new QualityProfileStore(db, clock),
    evidence: new EvidenceStore(db),
    engine,
    skills,
    skillVersions: new SkillVersionStore({ db, clock, artifacts }),
    memory: new MemoryStore({ db, clock, artifacts }),
    knowledgeFacts: new KnowledgeFactStore({ db, clock }),
    experiments: new ExperimentStore({ db, clock }),
    harnessVersions: new HarnessVersionStore({ db, clock, artifacts }),
    incidents: new IncidentStore({ db, clock }),
    ...(confinement ? { confinement } : {}),
    arm: options.systemConfig !== undefined,
    configurationNow: () => {
      try {
        return composeConfiguration(workspace.root, env).configuration.resolvedHash;
      } catch {
        return 'unreadable';
      }
    },
    // Replaced by the harness once what it compares with exists.
    assertCurrent: () => undefined,
    // The same workspace, state and providers under another configuration.
    openArm: (systemConfig) => createHarness({ ...options, systemConfig, tolerant: false }),
    reopen: () => {
      const { systemConfig: _measured, ...installed } = options;
      return createHarness({ ...installed, tolerant: false });
    },
    workspace,
    stateDir,
    env,
    loadedConfig,
    db,
    clock,
    journal,
    kernel,
    ledger,
    registry,
    snapshots,
    gateway,
    tasks,
    repositoryProvider,
    user,
    recoveredReservations,
  });
}

type ModelSettings = { default?: string | undefined; effort?: 'low' | 'medium' | 'high' | undefined };

function defaultProviders(env: NodeJS.ProcessEnv, models: Record<string, ModelSettings>): ModelProvider[] {
  const claude = models['claude-code'];
  const agent = models['claude-code-agent'] ?? claude;
  const codex = models.codex;
  const codexAgent = models['codex-agent'] ?? codex;
  const agy = models.agy;
  const agyAgent = models['agy-agent'] ?? agy;
  const opencode = models.opencode;
  const opencodeAgent = models['opencode-agent'] ?? opencode;
  // Real inference goes through the CLIs the user is logged in to with a subscription.
  return [
    new NativeGovernedProvider(nativeGovernedOptions(env)),
    new ClaudeCodeAdapter({
      env,
      ...(claude?.default ? { defaultModel: claude.default } : {}),
      ...(claude?.effort ? { effort: claude.effort } : {}),
    }),
    // The same CLI, allowed to edit files inside an isolated copy of the candidate.
    new ClaudeCodeAdapter({
      env,
      agentic: true,
      ...(agent?.default ? { defaultModel: agent.default } : {}),
      effort: agent?.effort ?? 'medium',
    }),
    new CodexAdapter({
      env,
      ...(codex?.default ? { defaultModel: codex.default } : {}),
      ...(codex?.effort ? { effort: codex.effort } : {}),
    }),
    new CodexAdapter({
      env,
      agentic: true,
      ...(codexAgent?.default ? { defaultModel: codexAgent.default } : {}),
      effort: codexAgent?.effort ?? 'medium',
    }),
    new AgyAdapter({
      env,
      ...(agy?.default ? { defaultModel: agy.default } : {}),
      ...(agy?.effort ? { effort: agy.effort } : {}),
    }),
    new AgyAdapter({
      env,
      agentic: true,
      ...(agyAgent?.default ? { defaultModel: agyAgent.default } : {}),
      ...(agyAgent?.effort ? { effort: agyAgent.effort } : {}),
    }),
    new OpenCodeAdapter({ env, ...(opencode?.default ? { defaultModel: opencode.default } : {}) }),
    new OpenCodeAdapter({
      env,
      agentic: true,
      ...(opencodeAgent?.default ? { defaultModel: opencodeAgent.default } : {}),
    }),
  ];
}

/** Test hook: `HDP_LOCAL_CHANGE_HOST_OPTIONS` (JSON) slows the local change host down. */
function localChangeHostOptions(env: NodeJS.ProcessEnv): { createDelayMs?: number } {
  const raw = env.HDP_LOCAL_CHANGE_HOST_OPTIONS;
  if (!raw) return {};
  try {
    return JSON.parse(raw) as { createDelayMs?: number };
  } catch {
    throw new HdpError('invalid-config', 'HDP_LOCAL_CHANGE_HOST_OPTIONS is not valid JSON');
  }
}

/**
 * Test hook: `HDP_NATIVE_GOVERNED_OPTIONS` (JSON) scripts the deterministic provider so
 * end-to-end tests can inject latency and failures through the real CLI.
 */
function nativeGovernedOptions(env: NodeJS.ProcessEnv): NativeGovernedOptions {
  const raw = env.HDP_NATIVE_GOVERNED_OPTIONS;
  if (!raw) return {};
  try {
    return JSON.parse(raw) as NativeGovernedOptions;
  } catch {
    throw new HdpError('invalid-config', 'HDP_NATIVE_GOVERNED_OPTIONS is not valid JSON');
  }
}
