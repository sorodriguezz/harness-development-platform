// Composition root. This is the only place that knows concrete adapters: the kernel and the
// economics modules depend on ports, and model providers are reachable only through the
// Inference Gateway built here (K-10).
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { ClaudeCodeAdapter } from '../../adapters/agents/claude-code/index.ts';
import { GitRepositoryProvider } from '../../adapters/git/index.ts';
import {
  type NativeGovernedOptions,
  NativeGovernedProvider,
} from '../../adapters/models/native-governed/index.ts';
import {
  type Clock,
  HdpError,
  type ModelProvider,
  type PolicyLayer,
  type RepositoryProvider,
  systemClock,
} from '../../core/contracts/index.ts';
import { Kernel } from '../../core/kernel/index.ts';
import { EventJournal, openDatabase } from '../../core/state/index.ts';
import { TaskStore } from '../../core/tasks/index.ts';
import { TokenLedger } from '../../economics/budget/index.ts';
import { InferenceGateway } from '../../economics/inference-gateway/index.ts';
import { RepositoryRegistry } from '../../systems/repository-registry/index.ts';
import { SnapshotManager } from '../../systems/snapshots/index.ts';
import { resolveWorkspace, stateDirFor } from '../../systems/workspace/index.ts';
import { loadHarnessConfig } from '../configuration/index.ts';
import { Harness } from './harness.ts';

export interface CreateHarnessOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  clock?: Clock;
  /** Replaces the default providers. Used by tests to inject scripted behaviour. */
  providers?: ModelProvider[];
  repositoryProvider?: RepositoryProvider;
  userId?: string;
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
    ['task.create', 'snapshot.create', 'repository.discover', 'inference.invoke', 'budget.expand'] as const
  ).map((action) => ({
    id: `local-owner.${action}`,
    effect: 'allow' as const,
    action,
    resource: '*',
    principalKind: 'user' as const,
    reason: 'local workspace owner',
  })),
};

export async function createHarness(options: CreateHarnessOptions): Promise<Harness> {
  const env = options.env ?? process.env;
  const clock = options.clock ?? systemClock;
  const repositoryProvider = options.repositoryProvider ?? new GitRepositoryProvider();
  const user = options.userId ?? `user:${userInfo().username}`;

  const workspace = await resolveWorkspace(options.cwd, repositoryProvider);
  const loadedConfig = loadHarnessConfig(workspace.root);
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
      return budgetIds;
    },
  });

  return new Harness({
    workspace,
    stateDir,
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
  return [
    new NativeGovernedProvider(nativeGovernedOptions(env)),
    new ClaudeCodeAdapter({
      env,
      ...(claude?.default ? { defaultModel: claude.default } : {}),
      ...(claude?.effort ? { effort: claude.effort } : {}),
    }),
  ];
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
