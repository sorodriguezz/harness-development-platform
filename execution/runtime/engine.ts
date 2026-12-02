// Run engine (spec §8.6): the engineering loop. It drives one run through its states,
// persisting each step so the run can be resumed, and it decides to continue, repair, escalate
// or stop from verification evidence only. It knows no provider, repository host or language:
// everything it touches comes through the ports below.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type AgentEdit,
  type ArtifactStore,
  type AttemptRecord,
  type Digest,
  type EngineeringRun,
  type EngineeringTaskAssessment,
  type EventInput,
  type ExecutionPlan,
  HdpError,
  type Id,
  type Phase,
  type PlanStep,
  type RepositoryProvider,
  type RunStatus,
  type StopReason,
  type TaskContract,
  TERMINAL_STATUSES,
  type VerificationReport,
} from '../../core/contracts/index.ts';
import { applyEdits, EDIT_PROTOCOL, type EditPolicy, parseReply, rejectionOf } from './edits.ts';
import type { RunStore } from './run-store.ts';
import { economical, PLAN_INSTRUCTIONS, parsePlan, type StrategyConfig, selectStrategy } from './strategy.ts';
import { decide, failureLines, findingsFingerprint } from './termination.ts';

export interface RunInference {
  taskId: Id;
  runId: Id;
  phase: Phase;
  system: string;
  prompt: string;
  provider: string;
  model?: string;
  budgetIds?: Id[];
  workingDirectory?: string;
}

export interface RunPorts {
  store: RunStore;
  repositories: RepositoryProvider;
  artifacts: ArtifactStore;
  principalId: Id;
  task(taskId: Id): { contract: TaskContract; assessment: EngineeringTaskAssessment; status: string };
  specification(taskId: Id): { baselines: Record<Id, string>; protectedPaths: Record<Id, string[]> };
  /** Problems that make starting pointless (no approved profile, provider not admitted...). */
  preflight(taskId: Id, provider: string): Promise<string[]>;
  /** Creates the isolated copy of each repository in scope, at its baseline commit. */
  prepareWorkspaces(runId: Id, taskId: Id): Promise<Record<Id, string>>;
  assemble(taskId: Id, query: string): Promise<{ system: string; body: string }>;
  infer(request: RunInference, signal?: AbortSignal): Promise<{ text: string; model: string }>;
  verify(taskId: Id, roots: Record<Id, string>): Promise<VerificationReport>;
  authorizeWrite(taskId: Id, repositoryId: Id): { allowed: boolean; reason: string };
  /**
   * The plan of a task whose order follows from known dependencies between repositories.
   * When it returns one, no model is asked to plan.
   */
  coordinate?(taskId: Id): ExecutionPlan | undefined;
  /** Carves a share of the task budget for one plan step. Returns the limit to charge. */
  delegateBudget(taskId: Id, runId: Id, stepId: string, remainingSteps: number): Id | undefined;
  observe(
    taskId: Id,
    observation: { subject: string; status: 'passed' | 'failed' | 'info'; output: string; pending?: boolean },
  ): void;
  emit(event: Omit<EventInput, 'workspaceId' | 'principalId'>): void;
  /** Model for a phase, and the one to escalate to, when configuration names any. */
  route(input: { tier: number; phase: Phase; escalated: boolean }): { model?: string };
  /** `protocol`: the reply carries the edits. `workspace`: the provider edits files in place. */
  agentKind(provider: string): 'protocol' | 'workspace';
  strategy: StrategyConfig;
  maxRepeatedFailures: number;
  escalationModel?: string;
}

export class RunEngine {
  readonly #ports: RunPorts;

  constructor(ports: RunPorts) {
    this.#ports = ports;
  }

  async start(
    taskId: Id,
    options: { provider: string; economical?: boolean },
    signal?: AbortSignal,
  ): Promise<EngineeringRun> {
    const { store, principalId } = this.#ports;
    const task = this.#ports.task(taskId);
    if (task.status === 'cancelled') throw new HdpError('conflict', `task ${taskId} is cancelled`);
    const run = store.create(
      {
        taskId,
        workspaceId: task.contract.workspaceId,
        status: 'pending',
        attempt: 0,
        strategy: options.economical
          ? economical(
              selectStrategy(task.assessment, task.contract, this.#ports.strategy),
              task.assessment.repositoryScopeTier,
            )
          : selectStrategy(task.assessment, task.contract, this.#ports.strategy),
        provider: options.provider,
        attempts: [],
        editedFiles: {},
        workspaces: {},
        baselines: this.#ports.specification(taskId).baselines,
        patchRefs: {},
      },
      principalId,
    );
    this.#ports.emit({ type: 'strategy.selected', taskId, runId: run.id, payload: { ...run.strategy } });
    return this.#drive(run.id, signal);
  }

  /** Continues a run from its persisted state, in this or in another process. */
  async resume(runId: Id, signal?: AbortSignal): Promise<EngineeringRun> {
    const run = this.#ports.store.get(runId);
    if (TERMINAL_STATUSES.includes(run.status) || run.status === 'awaiting_approval') {
      throw new HdpError('conflict', `run ${runId} is ${run.status}; there is nothing to resume`);
    }
    return this.#drive(runId, signal);
  }

  async #drive(runId: Id, signal?: AbortSignal): Promise<EngineeringRun> {
    const { store } = this.#ports;
    store.acquireLease(runId);
    try {
      return await this.#loop(runId, signal);
    } finally {
      store.releaseLease(runId);
    }
  }

  async #loop(runId: Id, signal?: AbortSignal): Promise<EngineeringRun> {
    const { store, principalId } = this.#ports;
    let run = store.get(runId);
    const save = (change: Partial<EngineeringRun>) => {
      run = store.save(run, principalId, change);
      return run;
    };
    const block = (reason: StopReason, detail: string, nextAction: string) => {
      this.#ports.emit({
        type: 'checkpoint.created',
        taskId: run.taskId,
        runId,
        payload: { reason, detail, attempt: run.attempt },
      });
      return save({ status: 'blocked', stopReason: reason, stopDetail: detail, nextAction });
    };
    const cancelled = () => signal?.aborted || store.get(runId).status === 'cancelled';

    // Where to pick up. A run interrupted while implementing repeats that step: its copy on
    // disk may hold a half-applied attempt, and the earlier inference is already accounted.
    let stage: 'initialize' | 'implement' | 'verify' =
      run.status === 'pending' || run.status === 'initializing'
        ? 'initialize'
        : run.status === 'verifying'
          ? 'verify'
          : 'implement';
    if (run.status === 'blocked') {
      const fromVerifier = run.stopReason === 'verification-unavailable';
      stage = Object.keys(run.workspaces).length === 0 ? 'initialize' : fromVerifier ? 'verify' : 'implement';
      save({ status: fromVerifier && stage === 'verify' ? 'verifying' : 'ready' });
    }

    if (stage === 'initialize') {
      if (run.status === 'pending') save({ status: 'initializing' });
      const problems = await this.#ports.preflight(run.taskId, run.provider);
      if (problems.length > 0)
        return block('preflight', problems.join('; '), 'resolve the preflight problems, then: hdp resume');
      save({ status: 'ready', workspaces: await this.#ports.prepareWorkspaces(runId, run.taskId) });
      stage = run.strategy.mode === 'deterministic' ? 'verify' : 'implement';
    }

    for (;;) {
      if (cancelled())
        return store.get(runId).status === 'cancelled'
          ? store.get(runId)
          : store.requestCancel(runId, principalId);

      if (stage === 'implement') {
        // An attempt whose result was never recorded is repeated, not skipped.
        const attempt = run.attempts.length + 1;
        save({ status: 'implementing', attempt });
        try {
          await this.#implement(run, save, signal);
        } catch (error) {
          if (!(error instanceof HdpError)) throw error;
          if (error.code === 'budget-exhausted' || error.code === 'budget-blocked') {
            return block(
              'budget-exhausted',
              error.message,
              'raise the budget (hdp budget expand), then: hdp resume',
            );
          }
          if (error.code === 'cancelled') return store.requestCancel(runId, principalId);
          if (error.code === 'provider-error' || error.code === 'governance-rejected') {
            return block('provider-error', error.message, 'check the provider, then: hdp resume');
          }
          if (error.code === 'invalid-config')
            return block('invalid-plan', error.message, 'review the task; the plan could not be validated');
          throw error;
        }
      }

      save({ status: 'verifying' });
      const report = await this.#ports.verify(run.taskId, run.workspaces);
      const record = await this.#record(run, report);
      save({ attempts: [...run.attempts.filter((item) => item.attempt !== record.attempt), record] });
      this.#observeVerification(run, report);

      const decision = decide(run.attempts, report, {
        maxRepairs: run.strategy.maxRepairs,
        maxRepeatedFailures: this.#ports.maxRepeatedFailures,
        escalationAvailable:
          run.strategy.mode !== 'deterministic' &&
          !run.strategy.economical &&
          !!this.#ports.escalationModel &&
          !run.escalatedTo,
      });

      if (decision.action === 'stop') {
        const patchRefs = await this.#patches(run);
        const awaiting = run.strategy.approval === 'final';
        return save({
          status: awaiting ? 'awaiting_approval' : 'completed',
          stopReason: 'verified',
          patchRefs,
          nextAction: awaiting ? 'a user reviews and approves: hdp approve' : 'apply the change: hdp apply',
        });
      }
      if (run.strategy.mode === 'deterministic') {
        return block(
          'no-progress',
          'verification did not pass and a deterministic task has no agent to repair it',
          'fix the candidate and verify again',
        );
      }
      if (decision.action === 'block') {
        return block(decision.reason, decision.detail, 'a person reviews the findings; then: hdp resume');
      }
      if (decision.action === 'escalate' && this.#ports.escalationModel) {
        this.#ports.emit({
          type: 'strategy.escalated',
          taskId: run.taskId,
          runId,
          payload: { because: decision.because, detail: decision.detail, model: this.#ports.escalationModel },
        });
        save({ escalatedTo: this.#ports.escalationModel });
      }
      save({ status: 'repairing' });
      stage = 'implement';
    }
  }

  /** One implementation attempt: a plan when the strategy asks for one, then the edits. */
  async #implement(
    run: EngineeringRun,
    save: (change: Partial<EngineeringRun>) => EngineeringRun,
    signal?: AbortSignal,
  ): Promise<void> {
    const task = this.#ports.task(run.taskId);
    const { model } = this.#ports.route({
      tier: task.assessment.tier,
      phase: 'resolution',
      escalated: !!run.escalatedTo,
    });
    const chosen = run.escalatedTo ?? model;
    const base = {
      taskId: run.taskId,
      runId: run.id,
      provider: run.provider,
      ...(chosen ? { model: chosen } : {}),
    };
    const firstAttempt = run.attempts.length === 0;

    if (run.strategy.mode === 'planned' && !run.plan) {
      const derived = this.#ports.coordinate?.(run.taskId);
      if (derived) {
        run = save({ plan: derived });
        this.#ports.emit({
          type: 'plan.created',
          taskId: run.taskId,
          runId: run.id,
          payload: {
            revision: derived.revision,
            steps: derived.steps.map((step) => step.id),
            source: 'dependency-graph',
          },
        });
      }
    }
    // An agent that works in the repository plans inside its own loop, and asking it for a plan
    // first would need a working directory in which it could edit: HDP does not ask.
    if (run.strategy.mode === 'planned' && !run.plan && this.#ports.agentKind(run.provider) !== 'workspace') {
      const context = await this.#ports.assemble(run.taskId, task.contract.objective);
      let problems: string[] = [];
      for (let revision = 1; revision <= 2 && !run.plan; revision += 1) {
        const prompt = [
          context.body,
          PLAN_INSTRUCTIONS,
          ...(problems.length ? [`Your previous plan was rejected:\n- ${problems.join('\n- ')}`] : []),
        ]
          .filter(Boolean)
          .join('\n\n');
        const reply = await this.#ports.infer(
          { ...base, phase: 'coordination', system: context.system, prompt },
          signal,
        );
        const parsed = parsePlan(reply.text, task.contract, revision);
        if ('plan' in parsed) {
          run = save({ plan: parsed.plan });
          this.#ports.emit({
            type: 'plan.created',
            taskId: run.taskId,
            runId: run.id,
            payload: { revision, steps: parsed.plan.steps.map((step) => step.id) },
          });
        } else {
          problems = parsed.problems;
          this.#ports.emit({
            type: 'plan.rejected',
            taskId: run.taskId,
            runId: run.id,
            payload: { revision, problems },
          });
        }
      }
      if (!run.plan)
        throw new HdpError('invalid-config', `no valid plan after two proposals: ${problems.join('; ')}`);
    }

    const pending = firstAttempt ? (run.plan?.steps.filter((step) => step.status === 'pending') ?? []) : [];
    const units =
      pending.length > 0
        ? pending.map((step) => ({ step, objective: step.objective }))
        : [{ step: undefined, objective: task.contract.objective }];

    for (const [position, unit] of units.entries()) {
      const context = await this.#ports.assemble(run.taskId, unit.objective);
      const kind = this.#ports.agentKind(run.provider);
      const prompt = [
        context.body,
        `## Instruction\n${unit.step ? `Step ${unit.step.id} of the plan: ` : ''}${unit.objective}`,
        ...(firstAttempt
          ? []
          : [
              'Fix the open findings listed in the observations above. Address their cause, not their symptom.',
            ]),
        await this.#currentFiles(run),
        kind === 'protocol'
          ? `## Output format\n${EDIT_PROTOCOL}`
          : `## How to work\nEdit the files in place, inside: ${Object.keys(run.workspaces).join(', ')}. Do not run commands. End with one line: SUMMARY: <what you changed>.`,
      ]
        .filter(Boolean)
        .join('\n\n');
      const budgetId = unit.step
        ? this.#ports.delegateBudget(run.taskId, run.id, unit.step.id, units.length - position)
        : undefined;
      const reply = await this.#ports.infer(
        {
          ...base,
          phase: 'resolution',
          system: context.system,
          prompt,
          ...(budgetId ? { budgetIds: [budgetId] } : {}),
          ...(kind === 'workspace'
            ? { workingDirectory: commonDirectory(Object.values(run.workspaces)) }
            : {}),
        },
        signal,
      );
      const outcome =
        kind === 'protocol'
          ? await this.#applyReply(run, reply.text, unit.step)
          : await this.#collectWorkspaceEdits(run, unit.step);
      const editedFiles = { ...run.editedFiles };
      for (const edit of outcome.applied)
        editedFiles[edit.repositoryId] = [...new Set([...(editedFiles[edit.repositoryId] ?? []), edit.path])];
      run = save({
        editedFiles,
        ...(unit.step && run.plan
          ? {
              plan: {
                ...run.plan,
                steps: run.plan.steps.map((step) =>
                  step.id === unit.step?.id ? { ...step, status: 'done' as const } : step,
                ),
              },
            }
          : {}),
      });
      this.#ports.emit({
        type: 'agent.edits',
        taskId: run.taskId,
        runId: run.id,
        payload: {
          attempt: run.attempt,
          model: reply.model,
          applied: outcome.applied.map((edit) => `${edit.repositoryId}/${edit.path}`),
          rejected: outcome.rejected,
        },
      });
      this.#ports.observe(run.taskId, {
        subject: 'edits',
        status: outcome.rejected.length > 0 ? 'failed' : 'info',
        pending: outcome.rejected.length > 0,
        output:
          outcome.rejected.length > 0
            ? `These edits were NOT applied:\n${outcome.rejected.map((item) => `- ${item.repositoryId}/${item.path}: ${item.reason}`).join('\n')}`
            : `Applied: ${outcome.applied.map((edit) => `${edit.repositoryId}/${edit.path}`).join(', ') || 'nothing'}`,
      });
      this.#pendingRejections = outcome.rejected;
      this.#pendingApplied += outcome.applied.length;
    }
  }

  #pendingRejections: AttemptRecord['rejectedEdits'] = [];
  #pendingApplied = 0;

  /** What may be edited now. A plan step narrows the task's write scope, never widens it. */
  #policy(run: EngineeringRun, step?: PlanStep): EditPolicy {
    const task = this.#ports.task(run.taskId);
    const stepScope = step?.repositoryScope.write ?? [];
    return {
      ...(stepScope.length > 0 ? { scopeOf: `step ${step?.id} of the plan` } : {}),
      writable:
        stepScope.length > 0
          ? task.contract.scope.write.filter((repositoryId) => stepScope.includes(repositoryId))
          : task.contract.scope.write,
      allowedPaths: task.contract.scope.allowedPaths,
      protectedPaths: this.#ports.specification(run.taskId).protectedPaths,
      authorize: (repositoryId) => this.#ports.authorizeWrite(run.taskId, repositoryId),
    };
  }

  async #applyReply(run: EngineeringRun, text: string, step?: PlanStep) {
    const parsed = parseReply(text, Object.keys(run.workspaces));
    const outcome = await applyEdits(parsed.edits, run.workspaces, this.#policy(run, step));
    for (const block of parsed.malformed)
      outcome.rejected.push({
        repositoryId: '(unknown)',
        path: block,
        reason: 'names no repository of this run',
      });
    return outcome;
  }

  /** For an agent that edits in place: keep what is in scope, put back what is not. */
  async #collectWorkspaceEdits(run: EngineeringRun, step?: PlanStep) {
    const applied: AgentEdit[] = [];
    const rejected: AttemptRecord['rejectedEdits'] = [];
    const taskPolicy = this.#policy(run);
    const stepPolicy = this.#policy(run, step);
    const known = run.editedFiles;
    for (const [repositoryId, root] of Object.entries(run.workspaces)) {
      const baseline = run.baselines[repositoryId];
      if (!baseline) continue;
      for (const path of await this.#ports.repositories.changedFiles(root, baseline)) {
        // A file an earlier step already changed is judged by the task's scope: the scope of
        // this step applies to what this step adds.
        const policy = (known[repositoryId] ?? []).includes(path) ? taskPolicy : stepPolicy;
        const reason = rejectionOf({ repositoryId, path, content: '' }, policy);
        if (reason) {
          await this.#ports.repositories.restorePath(root, baseline, path);
          rejected.push({ repositoryId, path, reason });
        } else if (!(known[repositoryId] ?? []).includes(path)) {
          applied.push({ repositoryId, path, content: '' });
        }
      }
    }
    return { applied, rejected };
  }

  /** Content, as it is now in the candidate, of the files changed in earlier attempts. */
  async #currentFiles(run: EngineeringRun): Promise<string> {
    const sections: string[] = [];
    let budget = 12_000;
    for (const [repositoryId, files] of Object.entries(run.editedFiles)) {
      const root = run.workspaces[repositoryId];
      if (!root) continue;
      for (const file of files) {
        const content = await readFile(join(root, file), 'utf8').catch(() => undefined);
        if (content === undefined || content.length > budget) continue;
        budget -= content.length;
        sections.push(`### ${repositoryId}/${file}\n${content}`);
      }
    }
    return sections.length ? `## Files you changed, as they are now\n${sections.join('\n\n')}` : '';
  }

  async #record(run: EngineeringRun, report: VerificationReport): Promise<AttemptRecord> {
    const candidates: Record<Id, Digest> = {};
    for (const [repositoryId, root] of Object.entries(run.workspaces)) {
      candidates[repositoryId] =
        report.candidates[repositoryId]?.treeDigest ?? (await this.#ports.repositories.treeDigest(root));
    }
    const { fingerprint, count } = findingsFingerprint(report.results);
    const record: AttemptRecord = {
      attempt: Math.max(1, run.attempt),
      candidates,
      findingsFingerprint: fingerprint,
      blockingFindings: count,
      verificationId: report.id,
      verificationStatus: report.status,
      appliedEdits: run.strategy.mode === 'deterministic' ? 1 : this.#pendingApplied,
      rejectedEdits: this.#pendingRejections,
      ...(run.escalatedTo ? { model: run.escalatedTo } : {}),
    };
    this.#pendingApplied = 0;
    this.#pendingRejections = [];
    return record;
  }

  #observeVerification(run: EngineeringRun, report: VerificationReport): void {
    const failing = report.results.filter(
      (result) => result.mandatory && (result.status === 'failed' || result.status === 'error'),
    );
    const lines = failing.flatMap((result) => [
      `[${result.policyId}] ${result.status}${result.repositoryId ? ` in ${result.repositoryId}` : ''}`,
      ...result.findings.flatMap((finding) => [
        `  - ${finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}: ` : ''}${finding.message}`,
        ...excerpt(finding.actual).map((line) => `      ${line}`),
        ...(finding.suggestedAction ? [`      suggested: ${finding.suggestedAction}`] : []),
      ]),
    ]);
    this.#ports.observe(run.taskId, {
      subject: 'verification',
      status: report.status === 'passed' ? 'passed' : 'failed',
      output:
        report.status === 'passed'
          ? `${report.id}: all required checks passed`
          : `${report.id}: not verified\n${lines.join('\n')}`,
    });
  }

  /** The change of each repository as a patch, kept as an artifact for review and delivery. */
  async #patches(run: EngineeringRun): Promise<Record<Id, Digest>> {
    const refs: Record<Id, Digest> = {};
    for (const [repositoryId, root] of Object.entries(run.workspaces)) {
      const baseline = run.baselines[repositoryId];
      if (!baseline) continue;
      const patch = await this.#ports.repositories.createPatch(root, baseline);
      if (patch.trim().length > 0) refs[repositoryId] = this.#ports.artifacts.put(patch, 'text/x-diff');
    }
    return refs;
  }
}

/**
 * What an agent needs from a check's output to repair: first the lines that name what
 * failed, then the end of the output. The whole output stays in the artifact store.
 */
function excerpt(output: string | undefined): string[] {
  if (!output) return [];
  const lines = output.split('\n');
  const named = failureLines(output).slice(0, 10);
  const tail = lines.slice(-12).filter((line) => !named.includes(line.trim()));
  return [...named, ...tail];
}

/** Deepest directory that contains every given path. */
function commonDirectory(paths: string[]): string {
  if (paths.length === 1 && paths[0]) return paths[0];
  const split = paths.map((path) => path.split('/'));
  const first = split[0] ?? [];
  let length = first.length;
  for (const parts of split) {
    let index = 0;
    while (index < length && parts[index] === first[index]) index += 1;
    length = index;
  }
  return first.slice(0, length).join('/') || '/';
}

export type { RunStatus };
