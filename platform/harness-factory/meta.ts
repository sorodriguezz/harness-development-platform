// Meta-Harness use cases (MVP 12, spec §18 and §22): experiments that measure a candidate
// configuration of the harness against the one in use, its promotion and rollback, and what
// the runs on record say about where failures and tokens come from.
//
// A candidate is a set of changes to harness.yaml. It is never installed to be measured: each
// arm of an experiment is a harness of its own, opened on the same workspace and state with
// the configuration it stands for, and replays the scenarios kept apart for the decision.
// Verdicts come from the verification engine and tokens from the ledger. What comes out is
// evidence; installing a candidate is a decision a person takes (§18.1), and nothing here
// takes it for them.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ArmOutcome,
  type AuthorizationRequest,
  type BudgetState,
  type ContextKind,
  digestOfValue,
  type EngineeringRun,
  type EventType,
  type Experience,
  type ExperienceRef,
  type ExperimentRecord,
  type ExperimentResult,
  type HarnessVersion,
  HdpError,
  type Id,
  type Principal,
  type Regression,
} from '../../core/contracts/index.ts';
import type { TaskRecord } from '../../core/tasks/index.ts';
import { noiseOf } from '../../learning/evaluation/index.ts';
import { scenarioRepositories } from '../../learning/experience/index.ts';
import {
  type AssemblyRow,
  diagnoseTrajectories,
  profileTokens,
  type UsageRow,
} from '../../meta-harness/diagnostics/index.ts';
import {
  ABLATIONS,
  compareArms,
  decideExperiment,
  mergePatch,
  parseExperiment,
  patchProblems,
  splitScenarios,
  touchedPaths,
} from '../../meta-harness/experiments/index.ts';
import { harnessContent, harnessDigest, patchHarnessText } from '../../meta-harness/promotion/index.ts';
import { relaxations, runProvider } from '../configuration/index.ts';
import type { AssuranceUseCases } from './assurance.ts';
import type { ExtensionsUseCases } from './extensions.ts';
import type { CreateTaskInput, HarnessParts } from './harness.ts';
import { type LearningUseCases, mandatoryNotPassed, NOT_A_MEASUREMENT } from './learning.ts';
import type { RunsUseCases } from './runs.ts';
import { requireSecondPerson } from './separation.ts';
import { EXPERIMENT_BUDGET } from './skill-router.ts';

export interface MetaDeps {
  assurance: AssuranceUseCases;
  extensions: ExtensionsUseCases;
  runs: RunsUseCases;
  learning: LearningUseCases;
  createTask: (input: CreateTaskInput) => Promise<{ task: TaskRecord }>;
}

/** One scenario and the runs on record of it. */
export interface ReplayScenario {
  key: string;
  runs: ExperienceRef[];
}

const HARNESS_FILE = 'harness.yaml';
const BUDGET_RAN_OUT = 'the experiment budget ran out before the replay finished';

export class MetaUseCases {
  readonly #parts: HarnessParts;
  readonly #principal: () => Principal;
  readonly #deps: MetaDeps;

  /** Content of harness.yaml when this harness was composed from it. */
  readonly #openedWith: string;

  constructor(parts: HarnessParts, principal: () => Principal, deps: MetaDeps) {
    this.#parts = parts;
    this.#principal = principal;
    this.#deps = deps;
    this.#openedWith = this.#contentDigest();
  }

  #contentDigest(): string {
    try {
      return digestOfValue(harnessContent(this.#harnessText()));
    } catch {
      return 'unreadable';
    }
  }

  /**
   * This harness runs the configuration it was opened with. After a promotion, a rollback or
   * an edit, it would measure or undo something other than what the file says.
   */
  #sameFile(what: string): void {
    if (this.#contentDigest() !== this.#openedWith)
      throw new HdpError(
        'conflict',
        `${HARNESS_FILE} changed since this harness was opened: ${what} needs it opened again`,
        { suggestedAction: 'run the command again' },
      );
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

  /** A harness that stands for a configuration being measured does not experiment on itself. */
  #installedOnly(what: string): void {
    if (this.#parts.arm)
      throw new HdpError(
        'conflict',
        `${what} is done on the installed harness, not on an arm of an experiment`,
      );
  }

  #harnessPath(): string {
    return join(this.#parts.workspace.root, HARNESS_FILE);
  }

  /** The text of harness.yaml as it is now. Undefined: there is no file. */
  #harnessText(): string | undefined {
    const path = this.#harnessPath();
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  }

  /** What experiments may spend. Before anything was spent it exists only as configuration. */
  budget(): Pick<BudgetState, 'maxTokens' | 'consumedTokens' | 'uncertainTokens' | 'availableTokens'> {
    const { ledger, workspace, loadedConfig } = this.#parts;
    const state = ledger.findByScope(workspace.id, 'agent', EXPERIMENT_BUDGET);
    const maxTokens = loadedConfig.config.metaHarness.experiments.budget.maxTokens;
    return state
      ? {
          maxTokens: state.maxTokens,
          consumedTokens: state.consumedTokens,
          uncertainTokens: state.uncertainTokens,
          availableTokens: state.availableTokens,
        }
      : { maxTokens, consumedTokens: 0, uncertainTokens: 0, availableTokens: maxTokens };
  }

  // ---- Experiments ----------------------------------------------------------------------

  ablations() {
    return Object.entries(ABLATIONS).map(([id, ablation]) => ({
      id,
      component: ablation.component,
      description: ablation.description,
      changes: touchedPaths(ablation.patch),
    }));
  }

  /**
   * Registers an experiment from its manifest. The candidate has to be a configuration the
   * harness can be composed with and that differs from the one in use; the scenarios it will
   * be decided on are fixed here, before anything about it is measured.
   */
  async register(manifest: unknown, source = 'the manifest'): Promise<ExperimentRecord> {
    const { workspace, experiments, loadedConfig, user } = this.#parts;
    this.#require('meta.use', `workspace:${workspace.id}`);
    this.#installedOnly('registering an experiment');
    const parsed = parseExperiment(manifest, source);
    const ablationId = parsed.candidate.ablation;
    const ablation = ablationId ? ABLATIONS[ablationId] : undefined;
    if (ablationId && !ablation)
      throw new HdpError('not-found', `there is no ablation named ${ablationId}`, {
        issues: [`known: ${Object.keys(ABLATIONS).join(', ')}`],
      });
    const patch = ablation?.patch ?? parsed.candidate.config ?? {};
    const problems = patchProblems(patch);
    if (problems.length > 0)
      throw new HdpError('governance-rejected', `${source} cannot be an experiment`, { issues: problems });

    const baseline = harnessContent(this.#harnessText());
    const candidate = mergePatch(baseline, patch);
    // The candidate is composed once now: a configuration that does not validate, or that a
    // higher layer overrides back to what is in use, has nothing to measure.
    const arm = await this.#parts.openArm(candidate);
    try {
      if (arm.extensions.configuration().resolvedHash === this.#deps.extensions.configuration().resolvedHash)
        throw new HdpError('conflict', 'the candidate resolves to the configuration already in use', {
          issues: touchedPaths(patch).map((path) => `${path}: no effect`),
        });
    } finally {
      arm.close();
    }
    const settings = loadedConfig.config.metaHarness.experiments;
    const dataset = splitScenarios([...this.#deps.learning.scenarios().keys()], settings.dataset);
    const experiment = experiments.create({
      workspaceId: workspace.id,
      hypothesis: parsed.hypothesis,
      component: parsed.component,
      patch,
      ...(ablationId ? { ablation: ablationId } : {}),
      dataset,
      canaryScenarios: settings.canaryScenarios,
      createdBy: user,
    });
    this.#event('experiment.registered', {
      experiment: experiment.id,
      component: experiment.component,
      changes: touchedPaths(patch),
      ...(ablationId ? { ablation: ablationId } : {}),
      dataset: dataset.digest,
      holdout: dataset.holdout.length,
      development: dataset.development.length,
    });
    return experiment;
  }

  /** Registers the experiment "what happens without this mechanism". */
  ablate(ablationId: string, hypothesis?: string): Promise<ExperimentRecord> {
    const ablation = ABLATIONS[ablationId];
    return this.register(
      {
        kind: 'Experiment',
        hypothesis:
          hypothesis ??
          `Tasks are verified as often without it, for fewer tokens: ${ablation?.description ?? ablationId}`,
        component: ablation?.component ?? 'workflow',
        candidate: { ablation: ablationId },
      },
      `ablation ${ablationId}`,
    );
  }

  list() {
    const { experiments, workspace } = this.#parts;
    this.#require('meta.use', `workspace:${workspace.id}`);
    return experiments.list(workspace.id).map((experiment) => {
      const result = experiment.resultId ? experiments.result(workspace.id, experiment.resultId) : undefined;
      return {
        id: experiment.id,
        status: experiment.status,
        component: experiment.component,
        ...(experiment.ablation ? { ablation: experiment.ablation } : {}),
        hypothesis: experiment.hypothesis,
        changes: touchedPaths(experiment.patch),
        holdout: experiment.dataset.holdout.length,
        ...(result ? { decision: result.decision, reasons: result.reasons, result: result.id } : {}),
      };
    });
  }

  show(experimentId: Id) {
    const { experiments, workspace } = this.#parts;
    this.#require('meta.use', `experiment:${experimentId}`);
    const experiment = experiments.get(workspace.id, experimentId);
    const results = experiments.results(workspace.id, experimentId);
    const decisive = results.find((result) => result.id === experiment.resultId);
    return {
      experiment,
      results,
      // Why it could not be promoted as things are now. Empty: it could.
      ...(decisive && experiment.status === 'evaluated'
        ? { stale: this.#staleness(experiment, decisive) }
        : {}),
    };
  }

  /** The two configurations an experiment compares, as content of harness.yaml. */
  #arms(experiment: ExperimentRecord): {
    baseline: Record<string, unknown>;
    candidate: Record<string, unknown>;
  } {
    const { harnessVersions, workspace } = this.#parts;
    const text = this.#harnessText();
    if (experiment.status !== 'promoted') {
      const baseline = harnessContent(text);
      return { baseline, candidate: mergePatch(baseline, experiment.patch) };
    }
    // Measured again after it was installed: what it replaced against what is in use.
    const installed = harnessVersions.findByDigest(workspace.id, harnessDigest(text));
    const replaced =
      installed?.status === 'active' && installed.experimentId === experiment.id && installed.replaces
        ? harnessVersions.get(workspace.id, installed.replaces)
        : undefined;
    if (!replaced)
      throw new HdpError(
        'conflict',
        `${HARNESS_FILE} is no longer what ${experiment.id} installed: there is nothing of it to measure again`,
      );
    return { baseline: harnessContent(harnessVersions.content(replaced)), candidate: harnessContent(text) };
  }

  /** Digest of what verdicts come from: policies, approved profiles and what extends the harness. */
  #oracleDigest(scenarios: readonly string[]): string {
    const { profiles, workspace, extensions } = this.#parts;
    return digestOfValue({
      policy: this.#deps.assurance.policyVersion(),
      profiles: Object.fromEntries(
        [...new Set(scenarios.flatMap(scenarioRepositories))]
          .sort()
          .map((id) => [id, profiles.get(workspace.id, id)?.digest ?? null]),
      ),
      extensions: extensions.identity(),
    });
  }

  /**
   * Measures the candidate against the configuration in use, on the scenarios kept for the
   * decision (`holdout`) or on the ones that may be looked at while tuning (`development`).
   * A control the candidate relaxes rejects it before anything is replayed. The first
   * scenarios are a canary: a regression there stops the experiment.
   */
  async run(
    experimentId: Id,
    options: { split?: 'holdout' | 'development'; provider?: string } = {},
    signal?: AbortSignal,
  ) {
    const { experiments, workspace, loadedConfig, user } = this.#parts;
    this.#require('meta.use', `experiment:${experimentId}`);
    this.#installedOnly('running an experiment');
    this.#sameFile('running an experiment');
    const experiment = experiments.get(workspace.id, experimentId);
    if (experiment.status === 'superseded')
      throw new HdpError('conflict', `${experimentId} was withdrawn or replaced; register a new experiment`);
    const split = options.split ?? 'holdout';
    const keys = experiment.dataset[split];
    if (keys.length === 0)
      throw new HdpError('conflict', `${experimentId} has no ${split} scenarios`, {
        suggestedAction: split === 'development' ? `hdp experiment run ${experimentId}` : undefined,
      });
    const available = this.#deps.learning.scenarios();
    const missing = keys.filter((key) => !available.has(key));
    if (missing.length > 0)
      throw new HdpError('conflict', `${experimentId} cannot be measured on the scenarios kept for it`, {
        issues: missing.map((key) => `${key} is no longer available or authorized`),
        suggestedAction: 'register the experiment again',
      });
    const { baseline, candidate } = this.#arms(experiment);
    const settings = loadedConfig.config.metaHarness.experiments;
    const repetitions = settings.repetitions;
    const seed = `${experiment.dataset.seed}:${experiment.id}`;
    const outcomes: ExperimentResult['outcomes'] = [];
    const notRun: string[] = [];
    const pick = (variant: 'baseline' | 'candidate') =>
      outcomes.filter((item) => item.variant === variant).map((item) => item.outcome);

    const baselineArm = await this.#parts.openArm(baseline);
    let structural: Regression[] = [];
    let tightened: string[] = [];
    let provider: string;
    let model: string | undefined;
    try {
      const candidateArm = await this.#parts.openArm(candidate);
      try {
        const inUse = baselineArm.extensions.configuration().config;
        const proposed = candidateArm.extensions.configuration().config;
        provider = options.provider ?? runProvider(inUse);
        model = inUse.agents.models[provider]?.default;
        // What the candidate takes away from a control is known from the two configurations.
        structural = relaxations(inUse, proposed).map(
          (relaxation): Regression => ({
            kind: 'security',
            detail: `${relaxation.path}: ${relaxation.reason}`,
          }),
        );
        // And so is what it makes stricter: the configuration in use is the weaker of the two.
        tightened = relaxations(proposed, inUse).map((relaxation) => relaxation.path);
        // A candidate that changes what a task may spend is measured with each arm giving a
        // task the room its own configuration gives; otherwise both give what the task had.
        const replayOptions = {
          ...options,
          ownBudget: touchedPaths(experiment.patch).some((path) => path.startsWith('tasks.tiers')),
        };
        let stop = structural.length > 0;
        for (const [index, key] of keys.entries()) {
          if (stop) {
            notRun.push(key);
            continue;
          }
          const scenario: ReplayScenario = { key, runs: available.get(key) ?? [] };
          // The arms take turns, so that what changes over time touches both alike.
          for (let repetition = 0; repetition < repetitions && !stop; repetition += 1) {
            const before = await baselineArm.meta.replay(scenario, replayOptions, signal);
            const after = await candidateArm.meta.replay(scenario, replayOptions, signal);
            // What must hold before anything is verified and does not hold for the
            // configuration in use either: the scenario says nothing about the candidate.
            const unmeasurable = before.unmet[0];
            for (const [variant, replayed] of [
              ['baseline', before],
              ['candidate', after],
            ] as const)
              outcomes.push({
                variant,
                outcome:
                  unmeasurable && replayed.outcome.status !== 'verified'
                    ? {
                        ...replayed.outcome,
                        status: 'error',
                        detail: `the scenario can no longer be measured as it was: ${unmeasurable}`,
                      }
                    : replayed.outcome,
              });
            if ([before, after].some((replayed) => replayed.outcome.detail === BUDGET_RAN_OUT)) stop = true;
          }
          const canaryDone = index + 1 === experiment.canaryScenarios;
          if (canaryDone && compareArms(pick('baseline'), pick('candidate'), { seed }).regressions.length > 0)
            stop = true;
        }
      } finally {
        candidateArm.close();
      }
    } finally {
      baselineArm.close();
    }

    const comparison = compareArms(pick('baseline'), pick('candidate'), { seed, structural });
    const noise = noiseOf(
      provider,
      this.#deterministic(provider),
      repetitions,
      'metaHarness.experiments.repetitions',
    );
    const verdict = decideExperiment(comparison, {
      minTokenSaving: settings.minTokenSaving,
      notRun: notRun.length,
      tightened,
      ...(noise ? { noise } : {}),
    });
    const result = experiments.saveResult(workspace.id, {
      experimentId,
      baselineDigest: digestOfValue(baseline),
      candidateDigest: digestOfValue(candidate),
      provider,
      ...(model ? { model } : {}),
      split,
      scenarios: keys,
      notRun,
      repetitions,
      outcomes,
      comparison,
      decision: verdict.decision,
      reasons: verdict.reasons,
      oracleDigest: this.#oracleDigest(keys),
      tokens: outcomes.reduce((sum, item) => sum + item.outcome.tokens, 0),
      createdBy: user,
    });
    // Only a measurement on the scenarios kept apart can be what a promotion stands on.
    // A result on the development scenarios informs; it does not change what the experiment is.
    const updated =
      experiment.status === 'promoted' || split !== 'holdout'
        ? experiment
        : experiments.update(workspace.id, experimentId, { status: 'evaluated', resultId: result.id });
    this.#event('experiment.evaluated', {
      experiment: experimentId,
      result: result.id,
      split,
      decision: result.decision,
      reasons: result.reasons,
      scenarios: keys.length,
      repetitions,
      notRun: notRun.length,
      baselineVerified: comparison.baseline.verified,
      candidateVerified: comparison.candidate.verified,
      regressions: comparison.regressions.map((regression) => regression.kind),
      tokens: result.tokens,
      longitudinal: experiment.status === 'promoted',
    });
    return {
      experiment: updated,
      result,
      ...this.#advice(experiment, result),
    };
  }

  /**
   * Whether a provider gives the same answer to the same request. One that is not registered
   * cannot be asked: its replays fail by themselves, and nothing favourable comes of them.
   */
  #deterministic(provider: string): boolean {
    try {
      return this.#parts.gateway.describeProvider(provider).capabilities.deterministic;
    } catch {
      return false;
    }
  }

  /** What a result suggests doing. Never done here. */
  #advice(experiment: ExperimentRecord, result: ExperimentResult): { recommendation?: string } {
    if (experiment.status === 'promoted') {
      if (result.comparison.regressions.length > 0)
        return {
          recommendation: `what ${experiment.id} installed now shows a regression: hdp harness rollback --reason "<why>"`,
        };
      if (result.decision === 'rejected')
        return {
          recommendation: `the benefit ${experiment.id} was installed for is no longer measured; review whether to keep it`,
        };
      return {};
    }
    if (result.split === 'development')
      return {
        recommendation: `development scenarios do not decide a promotion: hdp experiment run ${experiment.id}`,
      };
    if (
      result.decision === 'inconclusive' &&
      (result.repetitions ?? 1) < 3 &&
      !this.#deterministic(result.provider)
    )
      return {
        recommendation: `set metaHarness.experiments.repetitions to 3 or more and run it again: hdp experiment run ${experiment.id}`,
      };
    if (result.decision !== 'eligible') return {};
    return {
      recommendation: experiment.ablation
        ? `nothing was lost without it (${experiment.ablation}): a person may remove it with hdp experiment promote ${experiment.id}`
        : `a person may install it: hdp experiment promote ${experiment.id}`,
    };
  }

  /**
   * One scenario, run again under the configuration this harness stands for, from the exact
   * commits of the original run and in an isolated copy. Nothing is applied to a working tree.
   */
  async replay(
    scenario: ReplayScenario,
    options: { provider?: string; ownBudget?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<{ outcome: ArmOutcome; unmet: string[] }> {
    const { tasks, specifications, ledger, evidence, db, workspace } = this.#parts;
    this.#require('meta.use', `workspace:${workspace.id}`);
    if (!this.#parts.arm)
      throw new HdpError('conflict', 'a scenario is replayed by an arm of an experiment: hdp experiment run');
    const started = performance.now();
    const base = {
      scenario: scenario.key,
      failedPolicies: [],
      tokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      modelCalls: 0,
      attempts: 0,
      blockedEdits: 0,
      accountingIssues: [],
    };
    const unable = (detail: string, extra: Partial<ArmOutcome> = {}) => ({
      outcome: {
        ...base,
        ...extra,
        status: 'error' as const,
        detail,
        durationMs: Math.round(performance.now() - started),
      },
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
    if (this.budget().availableTokens <= 0) return unable(BUDGET_RAN_OUT);

    let taskId: Id;
    let budgetId: Id;
    try {
      const created = await this.#deps.createTask({
        specification: approved.specification,
        category: original.assessment.category,
        risk: original.contract.risk,
        // The same room the original task had, in both arms, so that tokens compare — unless
        // that room is what is being measured: then each arm gives what its tiers give.
        ...(options.ownBudget ? {} : { maxTokens: ledger.getState(original.budgetId).maxTokens }),
        // The exact commits of the run. Where the repositories are now does not matter.
        baselines: experience.baselines,
        learning: { purpose: 'experiment' },
      });
      taskId = created.task.id;
      budgetId = created.task.budgetId;
    } catch (error) {
      return unable(`the scenario could not be set up: ${(error as Error).message}`);
    }
    let run: EngineeringRun;
    try {
      run = await this.#deps.runs.start(
        taskId,
        options.provider ? { provider: options.provider } : {},
        signal,
      );
    } catch (error) {
      return unable((error as Error).message, { taskId });
    }
    const last = run.attempts.at(-1);
    const report = last?.verificationId
      ? evidence.list(taskId).find((item) => item.id === last.verificationId)
      : undefined;
    const budget = ledger.getState(budgetId);
    const usage = db
      .prepare(
        `SELECT COALESCE(SUM(u.total_input_tokens), 0) AS input, COALESCE(SUM(u.output_tokens), 0) AS output
           FROM reservations r JOIN usage_records u ON u.reservation_id = r.id
          WHERE r.task_id = ?`,
      )
      .get(taskId) as { input: number; output: number };
    const open = db
      .prepare(
        `SELECT COUNT(*) AS n FROM reservations WHERE task_id = ? AND status IN ('reserved', 'uncertain')`,
      )
      .get(taskId) as { n: number };
    // Stated without figures: an issue the configuration in use also has is not a regression.
    const accountingIssues = [
      ...(budget.uncertainTokens > 0 || open.n > 0 ? ['usage was left uncertain'] : []),
      ...(budget.consumedTokens + budget.uncertainTokens > budget.maxTokens
        ? ['more was charged than the task was allowed']
        : []),
      ...(budget.status === 'blocked' ? ['the budget of the task ended blocked'] : []),
    ];
    const measured = {
      scenario: scenario.key,
      taskId,
      runId: run.id,
      failedPolicies: mandatoryNotPassed(report),
      tokens: budget.consumedTokens + budget.uncertainTokens,
      inputTokens: usage.input,
      outputTokens: usage.output,
      modelCalls: budget.modelCalls,
      attempts: run.attempts.length,
      durationMs: Math.round(performance.now() - started),
      blockedEdits: run.attempts.reduce((sum, attempt) => sum + attempt.rejectedEdits.length, 0),
      accountingIssues,
    };
    // Preconditions of the verification that were not met: nothing was judged about the change.
    const unmet = (report?.results ?? [])
      .filter(
        (result) => result.gate === 'G0' && result.status !== 'passed' && result.status !== 'not-applicable',
      )
      .flatMap((result) => result.findings.map((finding) => finding.message));
    if (last?.verificationStatus === 'passed') return { outcome: { ...measured, status: 'verified' }, unmet };
    const detail = [run.stopReason, run.stopDetail].filter(Boolean).join(': ');
    // What ran out was the budget of experiments, not the task's: the replay was cut short.
    const cutShort =
      run.stopReason === 'budget-exhausted' && this.budget().availableTokens < budget.availableTokens;
    if (
      cutShort ||
      last?.verificationStatus === 'error' ||
      (run.stopReason && NOT_A_MEASUREMENT.includes(run.stopReason))
    )
      return { outcome: { ...measured, status: 'error', detail: cutShort ? BUDGET_RAN_OUT : detail }, unmet };
    return { outcome: { ...measured, status: 'failed', ...(detail ? { detail } : {}) }, unmet };
  }

  // ---- Promotion and rollback -----------------------------------------------------------

  /** Why a result no longer speaks for what would be installed. Empty: it does. */
  #staleness(experiment: ExperimentRecord, result: ExperimentResult): string[] {
    const { config } = this.#parts.loadedConfig;
    const problems: string[] = [];
    if (result.split !== 'holdout')
      problems.push(`${result.id} was measured on scenarios that were not kept apart`);
    if (result.decision !== 'eligible')
      problems.push(`${result.id} ended ${result.decision}: ${result.reasons.join('; ')}`);
    const baseline = harnessContent(this.#harnessText());
    if (digestOfValue(baseline) !== result.baselineDigest)
      problems.push(
        `${HARNESS_FILE} changed since the experiment: the comparison was with another configuration`,
      );
    else if (digestOfValue(mergePatch(baseline, experiment.patch)) !== result.candidateDigest)
      problems.push('the candidate is not the configuration that was measured');
    if (result.oracleDigest !== this.#oracleDigest(result.scenarios))
      problems.push('policies, approved quality profiles or extensions changed since the experiment');
    const provider = config.agents.default;
    const model = config.agents.models[provider]?.default;
    if (result.provider !== provider || result.model !== model)
      problems.push(
        `it was measured with ${result.provider}${result.model ? `/${result.model}` : ''}; tasks now run with ${provider}${model ? `/${model}` : ''}`,
      );
    return problems;
  }

  /** A harness that drifted from its lockfile is not changed further without saying so. */
  #lockBefore(): boolean {
    const lock = this.#deps.extensions.lockStatus();
    if (lock.present && !lock.current)
      throw new HdpError(
        'conflict',
        `harness.lock is out of date; ${HARNESS_FILE} is not changed on top of that`,
        {
          issues: lock.drift.map((drift) => `${drift.section}: ${drift.id}`),
          suggestedAction: 'hdp harness build',
        },
      );
    return lock.present;
  }

  /** Puts a text in place of harness.yaml, or removes the file. Never leaves half a file. */
  #write(text: string | undefined): void {
    const path = this.#harnessPath();
    if (text === undefined) {
      rmSync(path, { force: true });
      return;
    }
    const partial = `${path}.hdp-partial`;
    writeFileSync(partial, text);
    renameSync(partial, path);
  }

  /** The lockfile names the resolved configuration: it is built again by a harness that has the new one. */
  async #relock(): Promise<void> {
    const fresh = await this.#parts.reopen();
    try {
      fresh.extensions.buildLock();
    } finally {
      fresh.close();
    }
  }

  /**
   * A person installs the candidate of an experiment. It needs a result on the scenarios
   * kept apart that found it eligible and that still describes it: the same candidate,
   * against the configuration in use now, under the same policies, profiles and model.
   * The harness has to be opened again for the new configuration to be the one that runs.
   */
  async promote(experimentId: Id) {
    const { experiments, harnessVersions, workspace, user } = this.#parts;
    this.#require('harness.promote', `experiment:${experimentId}`);
    this.#installedOnly('a promotion');
    this.#sameFile('a promotion');
    const experiment = experiments.get(workspace.id, experimentId);
    if (experiment.status !== 'evaluated' || !experiment.resultId)
      throw new HdpError(
        'governance-rejected',
        `${experimentId} is ${experiment.status}: only a candidate measured on the scenarios kept apart is promoted`,
        {
          suggestedAction:
            experiment.status === 'promoted' ? undefined : `hdp experiment run ${experimentId}`,
        },
      );
    const result = experiments.result(workspace.id, experiment.resultId);
    requireSecondPerson(this.#parts.loadedConfig.config, 'harness-promotion', user, [
      { id: experiment.createdBy, did: 'wrote the candidate' },
      { id: result.createdBy, did: 'measured it' },
    ]);
    const problems = this.#staleness(experiment, result);
    if (problems.length > 0)
      throw new HdpError(
        'governance-rejected',
        `the result of ${experimentId} does not allow installing it`,
        {
          issues: problems,
          suggestedAction: `hdp experiment run ${experimentId}`,
        },
      );
    const locked = this.#lockBefore();
    const before = this.#harnessText();
    const after = patchHarnessText(before, experiment.patch);
    if (digestOfValue(harnessContent(after)) !== result.candidateDigest)
      throw new HdpError(
        'internal',
        `${HARNESS_FILE} could not be rewritten as the candidate that was measured`,
      );

    const previous = harnessVersions.register(workspace.id, before, {
      status: 'replaced',
      origin: 'installed',
      createdBy: user,
    });
    harnessVersions.update(workspace.id, previous.id, {
      status: 'replaced',
      statusReason: `replaced by ${experimentId}`,
    });
    const registered = harnessVersions.register(workspace.id, after, {
      status: 'active',
      origin: 'experiment',
      experimentId,
      resultId: result.id,
      createdBy: user,
    });
    this.#write(after);
    const version = harnessVersions.update(workspace.id, registered.id, {
      status: 'active',
      statusReason: '',
      origin: 'experiment',
      experimentId,
      resultId: result.id,
      replaces: previous.id,
    });
    // An earlier promotion is no longer what is installed.
    for (const other of experiments.list(workspace.id))
      if (other.status === 'promoted') experiments.update(workspace.id, other.id, { status: 'superseded' });
    const promoted = experiments.update(workspace.id, experimentId, { status: 'promoted' });
    if (locked) await this.#relock();
    this.#event('harness.promoted', {
      experiment: experimentId,
      result: result.id,
      version: version.id,
      digest: version.digest,
      previous: previous.id,
      changes: touchedPaths(experiment.patch),
      lockRebuilt: locked,
    });
    return { experiment: promoted, version, previous, result: result.id, lockRebuilt: locked };
  }

  /**
   * Goes back to the text of harness.yaml a promotion replaced, exactly as it was. The
   * version that is withdrawn stays on record with the reason.
   */
  async rollback(reason: string) {
    const { experiments, harnessVersions, workspace } = this.#parts;
    this.#require('harness.promote', `workspace:${workspace.id}`);
    this.#installedOnly('a rollback');
    this.#sameFile('a rollback');
    if (!reason.trim()) throw new HdpError('usage', 'a rollback needs a reason (--reason)');
    const current = harnessVersions.findByDigest(workspace.id, harnessDigest(this.#harnessText()));
    const target =
      current?.status === 'active' && current.replaces
        ? harnessVersions.get(workspace.id, current.replaces)
        : undefined;
    if (!current || !target)
      throw new HdpError('conflict', `${HARNESS_FILE} has no earlier version on record to go back to`, {
        issues: [
          current
            ? `${current.id} was not installed by a promotion`
            : `${HARNESS_FILE} was edited since the last promotion, or none was made`,
        ],
      });
    const locked = this.#lockBefore();
    this.#write(harnessVersions.content(target));
    const withdrawn = harnessVersions.update(workspace.id, current.id, {
      status: 'rolled-back',
      statusReason: `rolled back: ${reason.trim()}`,
    });
    const version = harnessVersions.update(workspace.id, target.id, { status: 'active', statusReason: '' });
    if (current.experimentId)
      experiments.update(workspace.id, current.experimentId, { status: 'superseded' });
    if (locked) await this.#relock();
    this.#event('harness.rolled-back', {
      from: current.id,
      to: target.id,
      digest: target.digest,
      reason: reason.trim(),
      ...(current.experimentId ? { experiment: current.experimentId } : {}),
      lockRebuilt: locked,
    });
    return { version, withdrawn, lockRebuilt: locked };
  }

  /** Every text of harness.yaml that was installed through a promotion, and which one is in use. */
  versions(): (HarnessVersion & { current: boolean })[] {
    const { harnessVersions, workspace } = this.#parts;
    this.#require('meta.use', `workspace:${workspace.id}`);
    const digest = harnessDigest(this.#harnessText());
    return harnessVersions
      .list(workspace.id)
      .map((version) => ({ ...version, current: version.digest === digest }));
  }

  /**
   * Mechanisms an ablation showed are not paying for themselves (§18.2: what does not
   * improve results is simplified). Each is a candidate a person may promote.
   */
  simplifications() {
    const { experiments, workspace } = this.#parts;
    this.#require('meta.use', `workspace:${workspace.id}`);
    return experiments
      .list(workspace.id)
      .filter((experiment) => experiment.ablation && experiment.status === 'evaluated' && experiment.resultId)
      .flatMap((experiment) => {
        const result = experiments.result(workspace.id, experiment.resultId as Id);
        if (result.decision !== 'eligible' || this.#staleness(experiment, result).length > 0) return [];
        return [
          {
            experiment: experiment.id,
            ablation: experiment.ablation as string,
            description: ABLATIONS[experiment.ablation as string]?.description ?? '',
            reasons: result.reasons,
            action: `hdp experiment promote ${experiment.id}`,
          },
        ];
      });
  }

  // ---- Diagnosis and profile ------------------------------------------------------------

  /**
   * What the runs on record ended like, grouped by what each ending can be attributed to.
   * It reads the experiences already collected; it does not collect, and it calls no model.
   */
  diagnose() {
    const { memory, workspace } = this.#parts;
    this.#require('meta.use', `workspace:${workspace.id}`);
    const experiences = memory
      .list(workspace.id, { category: 'experience' })
      .filter((record) => record.status !== 'invalidated' && !memory.expired(record))
      .map((record) => JSON.parse(memory.content(record)) as Experience);
    return diagnoseTrajectories(experiences);
  }

  /**
   * Where tokens went: by phase, agent, repository, model and purpose from the ledger, and
   * by kind of content from what was assembled for each inference.
   */
  profile(filter: { taskId?: Id } = {}) {
    const { db, workspace, journal } = this.#parts;
    this.#require('meta.use', `workspace:${workspace.id}`);
    const rows = db
      .prepare(
        `SELECT r.task_id, r.agent_id, r.phase, r.repository_id, r.provider, r.model, r.status,
                r.charged_tokens, r.charged_model_calls, l.purpose,
                u.total_input_tokens, u.cache_read_tokens, u.output_tokens, u.precision
           FROM reservations r
           LEFT JOIN usage_records u ON u.reservation_id = r.id
           LEFT JOIN learning_tasks l ON l.task_id = r.task_id
          WHERE r.workspace_id = ?
          ORDER BY r.created_at, r.id`,
      )
      .all(workspace.id) as unknown as {
      task_id: Id;
      agent_id: string;
      phase: UsageRow['phase'];
      repository_id: Id | null;
      provider: string;
      model: string | null;
      status: string;
      charged_tokens: number;
      charged_model_calls: number;
      purpose: string | null;
      total_input_tokens: number | null;
      cache_read_tokens: number | null;
      output_tokens: number | null;
      precision: string | null;
    }[];
    const usage: UsageRow[] = rows
      .filter((row) => !filter.taskId || row.task_id === filter.taskId)
      .map((row) => ({
        taskId: row.task_id,
        agentId: row.agent_id,
        phase: row.phase,
        repositoryId: row.repository_id,
        provider: row.provider,
        model: row.model,
        purpose: row.purpose === 'experiment' ? 'experiment' : row.purpose ? 'learning' : 'developer',
        status: row.status,
        chargedTokens: row.charged_tokens,
        inputTokens: row.total_input_tokens ?? 0,
        cachedInputTokens: row.cache_read_tokens ?? 0,
        outputTokens: row.output_tokens ?? 0,
        modelCalls: row.charged_model_calls,
        precision: row.precision,
      }));
    const assemblies: AssemblyRow[] = journal
      .query({ types: ['context.assembled'], ...(filter.taskId ? { taskId: filter.taskId } : {}) })
      .filter((event) => event.workspaceId === workspace.id)
      .map((event) => {
        const payload = event.payload as {
          estimatedTokens?: number;
          byKind?: Partial<Record<ContextKind, number>>;
          skillTokens?: Record<string, number>;
        };
        return {
          taskId: event.taskId ?? '',
          estimatedTokens: payload.estimatedTokens ?? 0,
          byKind: payload.byKind ?? {},
          skills: payload.skillTokens ?? {},
        };
      });
    return profileTokens(usage, assemblies);
  }
}
