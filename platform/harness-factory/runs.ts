// Run use cases (MVP 6): start, resume and cancel a run; approve and deliver its result.
// A run builds its candidate in an isolated copy of the repositories. The user's working
// tree changes only when the user applies the verified patch.
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type EngineeringRun,
  type ExecutionPlan,
  HdpError,
  type Id,
  type Principal,
} from '../../core/contracts/index.ts';
import { routeModel } from '../../economics/model-router/index.ts';
import { RunEngine } from '../../execution/runtime/index.ts';
import { repositoryPath } from '../../systems/workspace/index.ts';
import { runProvider } from '../configuration/index.ts';
import type { AssuranceUseCases } from './assurance.ts';
import type { ContextUseCases } from './context.ts';
import type { HarnessParts, InferInput } from './harness.ts';
import { requireSecondPerson } from './separation.ts';

/** Identity under which a run's agent acts. It has only what the task's scope grants. */
const RUN_AGENT = 'agent:run';

export class RunsUseCases {
  readonly #guard: () => void;
  readonly #parts: HarnessParts;
  readonly #principal: () => Principal;
  readonly #assurance: AssuranceUseCases;
  readonly #engine: RunEngine;

  constructor(
    parts: HarnessParts,
    principal: () => Principal,
    assurance: AssuranceUseCases,
    context: ContextUseCases,
    infer: (input: InferInput, signal?: AbortSignal) => Promise<{ text: string; model: string }>,
    coordinate: (taskId: Id) => ExecutionPlan | undefined,
    /** Throws when the harness is not in a state agents may run under. */
    guard: () => void = () => undefined,
  ) {
    this.#guard = guard;
    this.#parts = parts;
    this.#principal = principal;
    this.#assurance = assurance;
    const { config } = parts.loadedConfig;
    const {
      workspace,
      runs,
      repositoryProvider,
      artifacts,
      tasks,
      registry,
      profiles,
      kernel,
      ledger,
      workingSets,
      journal,
      gateway,
      user,
    } = parts;

    this.#engine = new RunEngine({
      store: runs,
      repositories: repositoryProvider,
      artifacts,
      principalId: user,
      strategy: {
        maxRepairs: config.execution.runtime.maxRepairs,
        planFromTier: config.execution.runtime.planFromTier as 1 | 2 | 3 | 4 | 5 | 6,
      },
      maxRepeatedFailures: config.execution.runtime.maxRepeatedFailures,
      ...(config.agents.routing.escalation ? { escalationModel: config.agents.routing.escalation } : {}),
      task: (taskId) => tasks.get(taskId),
      coordinate,
      specification: (taskId) => {
        const approved = assurance.specification(taskId);
        return { baselines: approved.baselines, protectedPaths: approved.specification.protectedPaths };
      },
      preflight: async (taskId, provider) => {
        const problems: string[] = [];
        if (!gateway.providerIds().includes(provider)) return [`unknown provider "${provider}"`];
        const governance = gateway.describeProvider(provider).governance;
        if (!governance.admitted) problems.push(governance.reason);
        const approved = assurance.specification(taskId);
        const { scope } = approved.specification;
        for (const repositoryId of new Set([...scope.write, ...scope.verify])) {
          const root = repositoryPath(workspace, registry.get(workspace.id, repositoryId));
          if (!existsSync(root) || !approved.baselines[repositoryId])
            problems.push(`repository ${repositoryId} is not available with a baseline commit`);
          // Finding this out after spending tokens would be waste.
          if (!profiles.get(workspace.id, repositoryId))
            problems.push(
              `${repositoryId} has no approved quality profile (hdp quality approve ${repositoryId})`,
            );
        }
        return problems;
      },
      prepareWorkspaces: async (runId, taskId) => {
        const approved = assurance.specification(taskId);
        const { scope } = approved.specification;
        const roots: Record<Id, string> = {};
        const base = join(parts.stateDir, 'runs', runId);
        await mkdir(base, { recursive: true });
        for (const repositoryId of new Set([...scope.write, ...scope.verify])) {
          const baseline = approved.baselines[repositoryId];
          if (!baseline) continue;
          const destination = join(base, repositoryId);
          // The copy starts at the baseline commit. Uncommitted work of the user is not taken.
          if (!existsSync(destination)) {
            await repositoryProvider.clone(
              repositoryPath(workspace, registry.get(workspace.id, repositoryId)),
              destination,
              { revision: baseline },
            );
          }
          roots[repositoryId] = destination;
        }
        return roots;
      },
      assemble: async (taskId, query) => {
        const { bundle } = await context.assemble(taskId, { query });
        return { system: bundle.system, body: bundle.body };
      },
      infer: (request, signal) =>
        infer(
          {
            taskId: request.taskId,
            agentId: RUN_AGENT,
            phase: request.phase,
            system: request.system,
            prompt: request.prompt,
            provider: request.provider,
            maxOutputTokens: config.execution.runtime.maxOutputTokens,
            ...(request.model ? { model: request.model } : {}),
            ...(request.budgetIds ? { budgetIds: request.budgetIds } : {}),
            ...(request.workingDirectory ? { workingDirectory: request.workingDirectory } : {}),
          },
          signal,
        ),
      verify: (taskId, roots) => assurance.verify(taskId, { roots }),
      authorizeWrite: (taskId, repositoryId) => {
        const decision = kernel.authorize(
          {
            principal: { agentId: RUN_AGENT, taskId },
            action: 'repository.write',
            resource: `repository:${repositoryId}`,
            context: { workspaceId: workspace.id },
          },
          { recordAllowed: false },
        );
        return { allowed: decision.allowed, reason: decision.reason };
      },
      delegateBudget: (taskId, runId, stepId, remainingSteps) => {
        const available = ledger.getState(tasks.get(taskId).budgetId).availableBeforeFinalizationTokens;
        const share = Math.floor(available / Math.max(1, remainingSteps));
        if (share <= 0) return undefined;
        return ledger.createBudget({
          workspaceId: workspace.id,
          scopeKind: 'phase',
          scopeRef: `${runId}:${stepId}`,
          maxTokens: share,
          principalId: user,
          taskId,
        }).id;
      },
      observe: (taskId, observation) => {
        workingSets.record(taskId, observation);
      },
      emit: (event) => {
        journal.append({ ...event, workspaceId: workspace.id, principalId: user });
      },
      route: ({ tier, escalated }) => {
        const route = routeModel(config.agents.routing, { tier, escalated });
        return route.model ? { model: route.model } : {};
      },
      // An agent that edits files by itself works in the copy; any other answers with edits.
      agentKind: (provider) =>
        gateway.providerIds().includes(provider) &&
        gateway.describeProvider(provider).capabilities.workspaceAgent
          ? 'workspace'
          : 'protocol',
    });
  }

  /** Starts a run of a task and drives it until it completes, needs a person, or is blocked. */
  async start(
    taskId: Id,
    options: { provider?: string; economical?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<EngineeringRun> {
    this.#guard();
    return this.#engine.start(
      taskId,
      {
        provider: options.provider ?? runProvider(this.#parts.loadedConfig.config),
        ...(options.economical ? { economical: true } : {}),
      },
      signal,
    );
  }

  async resume(runId: Id, signal?: AbortSignal): Promise<EngineeringRun> {
    this.#guard();
    return this.#engine.resume(runId, signal);
  }

  cancel(runId: Id): EngineeringRun {
    return this.#parts.runs.requestCancel(runId, this.#parts.user);
  }

  get(runId: Id): EngineeringRun {
    return this.#parts.runs.get(runId);
  }

  list(): EngineeringRun[] {
    return this.#parts.runs.list(this.#parts.workspace.id);
  }

  /** State a person or another process needs to continue the run (spec §9.1). */
  handoff(runId: Id) {
    const { tasks, ledger, evidence } = this.#parts;
    const run = this.get(runId);
    const task = tasks.get(run.taskId);
    const last = run.attempts.at(-1);
    const report = last?.verificationId
      ? evidence.list(run.taskId).find((item) => item.id === last.verificationId)
      : undefined;
    const budget = ledger.getState(task.budgetId);
    return {
      run: run.id,
      task: run.taskId,
      state: run.status,
      reason: run.stopReason ?? null,
      detail: run.stopDetail ?? null,
      strategy: `${run.strategy.mode} — ${run.strategy.reason}`,
      attempts: run.attempts.length,
      escalatedTo: run.escalatedTo ?? null,
      verified: (report?.criteria ?? [])
        .filter((criterion) => criterion.status === 'verified')
        .map((criterion) => criterion.id),
      pending: (report?.criteria ?? [])
        .filter((criterion) => criterion.status !== 'verified')
        .map((criterion) => criterion.id),
      openFindings: last?.blockingFindings ?? 0,
      lastVerification: last?.verificationId ?? null,
      candidates: last?.candidates ?? {},
      budget: {
        consumed: budget.consumedTokens,
        uncertain: budget.uncertainTokens,
        available: budget.availableTokens,
        status: budget.status,
      },
      plan:
        run.plan?.steps.map((step) => ({ id: step.id, status: step.status, objective: step.objective })) ??
        null,
      patches: run.patchRefs,
      nextAction: run.nextAction ?? null,
    };
  }

  /**
   * A user approves the verified candidate of a run. The approval is bound to the exact
   * content that was verified: if the candidate changed since, it is refused.
   */
  async approve(runId: Id): Promise<EngineeringRun> {
    const { kernel, workspace, runs, repositoryProvider, journal, user, clock, tasks, loadedConfig } =
      this.#parts;
    const run = this.get(runId);
    kernel.require({
      principal: this.#principal(),
      action: 'approval.decide',
      resource: `run:${runId}`,
      context: { workspaceId: workspace.id },
    });
    if (run.status !== 'awaiting_approval')
      throw new HdpError('conflict', `run ${runId} is ${run.status}, not awaiting approval`);
    const task = tasks.get(run.taskId);
    requireSecondPerson(
      loadedConfig.config,
      'delivery',
      user,
      [
        { id: task.createdBy, did: 'created the task' },
        {
          id: journal
            .query({ taskId: run.taskId, types: ['run.created'] })
            .find((event) => event.runId === runId)?.principalId,
          did: 'started the run',
        },
      ],
      { risk: task.contract.risk },
    );
    const verified = run.attempts.at(-1)?.candidates ?? {};
    for (const [repositoryId, root] of Object.entries(run.workspaces)) {
      if ((await repositoryProvider.treeDigest(root)) !== verified[repositoryId]) {
        throw new HdpError(
          'conflict',
          `${repositoryId} changed after it was verified; verify again before approving`,
        );
      }
    }
    const approval = { decidedBy: user, decidedAt: clock.now().toISOString(), candidates: verified };
    const saved = runs.save(run, user, {
      status: 'completed',
      approval,
      nextAction: 'apply the change: hdp apply',
    });
    journal.append({
      type: 'approval.decided',
      workspaceId: workspace.id,
      principalId: user,
      taskId: run.taskId,
      runId,
      payload: { decision: 'approved', candidates: verified },
    });
    return saved;
  }

  /** The patch of a completed run, per repository. */
  patches(runId: Id): Record<Id, string> {
    const run = this.get(runId);
    const patches: Record<Id, string> = {};
    for (const [repositoryId, digest] of Object.entries(run.patchRefs)) {
      const content = this.#parts.artifacts.get(digest);
      if (content) patches[repositoryId] = Buffer.from(content).toString('utf8');
    }
    return patches;
  }

  /**
   * Applies the verified change of a completed run to the user's working tree. Nothing is
   * committed. Every patch must apply cleanly or none is applied; the result is then
   * verified in place.
   */
  async apply(runId: Id) {
    const { kernel, workspace, registry, repositoryProvider, journal, user } = this.#parts;
    const run = this.get(runId);
    if (run.status !== 'completed')
      throw new HdpError('conflict', `run ${runId} is ${run.status}; only a completed run can be applied`);
    const patches = this.patches(runId);
    const roots: Record<Id, string> = {};
    for (const repositoryId of Object.keys(patches)) {
      kernel.require({
        principal: this.#principal(),
        action: 'repository.write',
        resource: `repository:${repositoryId}`,
        context: { workspaceId: workspace.id },
      });
      roots[repositoryId] = repositoryPath(workspace, registry.get(workspace.id, repositoryId));
    }
    for (const [repositoryId, patch] of Object.entries(patches)) {
      const check = await repositoryProvider.applyPatch(roots[repositoryId] as string, patch, {
        checkOnly: true,
      });
      if (!check.ok) {
        throw new HdpError(
          'conflict',
          `the change does not apply cleanly to ${repositoryId} (${check.reason}); the working tree moved since the run started`,
        );
      }
    }
    for (const [repositoryId, patch] of Object.entries(patches))
      await repositoryProvider.applyPatch(roots[repositoryId] as string, patch);
    journal.append({
      type: 'delivery.applied',
      workspaceId: workspace.id,
      principalId: user,
      taskId: run.taskId,
      runId,
      payload: { repositories: Object.keys(patches) },
    });
    // What was verified was the isolated copy. The tree it was applied to is verified too.
    const verification = await this.#assurance.verify(run.taskId);
    return {
      runId,
      applied: Object.keys(patches),
      verification: { id: verification.id, status: verification.status },
    };
  }
}
