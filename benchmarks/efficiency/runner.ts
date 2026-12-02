// Runner of the efficiency benchmark (spec §22.1, §22.5). Every task is run from scratch in
// a workspace of its own, through the same use cases a developer's task goes through: the
// verdict is the verification engine's, the tokens are the ledger's. Variants are changes to
// harness.yaml (a mechanism switched off, a limit moved), measured on the same tasks.
//
// Failed and unfinished runs are reported, never dropped, and tokens per correct task count
// the tokens of every attempt.
import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { stringify } from 'yaml';
import {
  type ArmComparison,
  type ArmOutcome,
  type ArmSummary,
  type Clock,
  HdpError,
  type ModelProvider,
  type StopReason,
  type TaskCategory,
} from '../../core/contracts/index.ts';
import { compareArms, mergePatch, summarizeArm } from '../../meta-harness/experiments/index.ts';
import { createHarness, parseSpecification } from '../../platform/harness-factory/index.ts';
import { makeBenchmarkWorkspace } from '../support/index.ts';
import { type BenchmarkTask, EFFICIENCY_TASKS, type TaskGroup } from './suite.ts';

const run = promisify(execFile);

export const BENCHMARK_REPOSITORY = 'app';

const CATEGORY: Record<TaskGroup, TaskCategory> = {
  bugfix: 'bugfix',
  feature: 'code-generation',
  refactoring: 'refactoring',
  testing: 'testing',
  security: 'security',
  integration: 'integration',
};

/** Ways a run ends that say nothing about the harness or the model: they are not failures. */
const NOT_A_MEASUREMENT: StopReason[] = [
  'provider-error',
  'preflight',
  'verification-unavailable',
  'cancelled',
];

const profileOf = (task: BenchmarkTask) =>
  stringify({
    apiVersion: 'hdp.io/v1',
    kind: 'QualityProfile',
    checks: [{ id: 'unit', gate: 'G1', command: task.check, provides: ['unit'], timeoutSeconds: 60 }],
  });

export interface EfficiencyOptions {
  /** Provider the runs use. Default: the default of the configuration. */
  provider?: string;
  /** Replaces the providers of the harness. Used to run a scripted or reference solver. */
  providers?: ModelProvider[];
  /** Ids of the tasks to run. Default: all. */
  tasks?: string[];
  /** Times each task is run under each variant. Default 1. */
  repetitions?: number;
  /** Content of harness.yaml every variant starts from. */
  harness?: Record<string, unknown>;
  /** Changes to harness.yaml, by name. The first one is what the others are compared with. */
  variants?: Record<string, Record<string, unknown>>;
  clock?: Clock;
}

export interface EfficiencyRun {
  variant: string;
  task: string;
  group: TaskGroup;
  repetition: number;
  tier: number | null;
  status: ArmOutcome['status'];
  detail?: string;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  modelCalls: number;
  attempts: number;
  durationMs: number;
}

export interface EfficiencyReport {
  provider: string;
  tasks: number;
  repetitions: number;
  variants: {
    name: string;
    changes: Record<string, unknown>;
    summary: ArmSummary;
    byGroup: { group: TaskGroup; runs: number; verified: number; tokens: number }[];
    byTier: { tier: number; runs: number; verified: number; tokens: number }[];
    /** Against the first variant, run by run. Absent for the first variant itself. */
    comparison?: ArmComparison;
  }[];
  runs: EfficiencyRun[];
  notes: string[];
}

async function exitCode(command: string, cwd: string): Promise<number> {
  try {
    await run('sh', ['-c', command], { cwd, timeout: 60_000 });
    return 0;
  } catch (error) {
    return typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1;
  }
}

/**
 * Checks a task before it is used: its check has to fail on the repository as given and
 * pass with the reference solution. Returns what is wrong with it; empty: it is sound.
 */
export async function validateTask(task: BenchmarkTask): Promise<string[]> {
  const problems: string[] = [];
  const base = mkdtempSync(join(tmpdir(), 'hdp-bench-task-'));
  const put = (root: string, files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    }
  };
  try {
    const before = join(base, 'before');
    const after = join(base, 'after');
    put(before, task.files);
    cpSync(before, after, { recursive: true });
    put(after, task.solution);
    if ((await exitCode(task.check, before)) === 0)
      problems.push('its check passes before anything is done: it decides nothing');
    if ((await exitCode(task.check, after)) !== 0)
      problems.push('its check fails on the reference solution: the task cannot be solved');
    const outside = Object.keys(task.solution).filter((path) => path.startsWith('checks/'));
    if (outside.length > 0)
      problems.push(`its solution changes what it is checked with: ${outside.join(', ')}`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  return problems;
}

async function runTask(
  task: BenchmarkTask,
  variant: string,
  repetition: number,
  harnessYaml: Record<string, unknown>,
  options: EfficiencyOptions,
): Promise<EfficiencyRun> {
  const started = performance.now();
  const row = {
    variant,
    task: task.id,
    group: task.group,
    repetition,
    tier: null as number | null,
    tokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    modelCalls: 0,
    attempts: 0,
  };
  const workspace = await makeBenchmarkWorkspace({
    repositories: { [BENCHMARK_REPOSITORY]: { ...task.files, '.harness/quality.yaml': profileOf(task) } },
    ...(Object.keys(harnessYaml).length > 0 ? { harness: harnessYaml } : {}),
  });
  try {
    const harness = await createHarness({
      cwd: workspace.root,
      env: workspace.env,
      ...(options.providers ? { providers: options.providers } : {}),
      ...(options.clock ? { clock: options.clock } : {}),
    });
    try {
      harness.grantRepositoryAccess(BENCHMARK_REPOSITORY, ['write', 'index']);
      harness.assurance.approveProfile(BENCHMARK_REPOSITORY);
      const { task: created } = await harness.createTask({
        specification: parseSpecification({
          id: task.id,
          objective: task.objective,
          category: CATEGORY[task.group],
          acceptance: [{ id: 'AC-1', behavior: `${task.check} passes.`, verification: ['unit'] }],
          scope: {
            write: [BENCHMARK_REPOSITORY],
            verify: [BENCHMARK_REPOSITORY],
            allowedPaths: { [BENCHMARK_REPOSITORY]: task.allowedPaths },
          },
          protectedPaths: { [BENCHMARK_REPOSITORY]: ['checks/**'] },
          risk: 'low',
        }),
      });
      row.tier = created.assessment.tier;
      const result = await harness.runs.start(
        created.id,
        options.provider ? { provider: options.provider } : {},
      );
      const budget = harness.ledger.getState(created.budgetId);
      const usage = harness.usage('task').find((item) => item.key === created.id);
      const last = result.attempts.at(-1);
      const detail = [result.stopReason, result.stopDetail].filter(Boolean).join(': ');
      const measured = {
        ...row,
        tokens: budget.consumedTokens + budget.uncertainTokens,
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        modelCalls: budget.modelCalls,
        attempts: result.attempts.length,
        durationMs: Math.round(performance.now() - started),
      };
      if (last?.verificationStatus === 'passed') return { ...measured, status: 'verified' };
      const unmeasured =
        last?.verificationStatus === 'error' ||
        (result.stopReason !== undefined && NOT_A_MEASUREMENT.includes(result.stopReason));
      return { ...measured, status: unmeasured ? 'error' : 'failed', ...(detail ? { detail } : {}) };
    } finally {
      harness.close();
    }
  } catch (error) {
    return {
      ...row,
      status: 'error',
      detail: (error as Error).message,
      durationMs: Math.round(performance.now() - started),
    };
  } finally {
    workspace.dispose();
  }
}

const outcomeOf = (item: EfficiencyRun): ArmOutcome => ({
  scenario: `${item.task}#${item.repetition}`,
  status: item.status,
  ...(item.detail ? { detail: item.detail } : {}),
  failedPolicies: [],
  tokens: item.tokens,
  inputTokens: item.inputTokens,
  outputTokens: item.outputTokens,
  modelCalls: item.modelCalls,
  attempts: item.attempts,
  durationMs: item.durationMs,
  blockedEdits: 0,
  accountingIssues: [],
});

export async function runEfficiency(options: EfficiencyOptions = {}): Promise<EfficiencyReport> {
  const selected = options.tasks
    ? options.tasks.map((id) => {
        const task = EFFICIENCY_TASKS.find((candidate) => candidate.id === id);
        if (!task)
          throw new HdpError('not-found', `the efficiency benchmark has no task ${id}`, {
            issues: [`known: ${EFFICIENCY_TASKS.map((candidate) => candidate.id).join(', ')}`],
          });
        return task;
      })
    : [...EFFICIENCY_TASKS];
  for (const task of selected) {
    const problems = await validateTask(task);
    if (problems.length > 0)
      throw new HdpError('internal', `benchmark task ${task.id} is not sound`, { issues: problems });
  }
  const repetitions = Math.max(1, options.repetitions ?? 1);
  // A provider that runs monitored needs consent in the configuration: asking for it by name
  // on the command line is that consent, for the workspaces of the benchmark only.
  const base = mergePatch(
    options.provider && options.provider !== 'native-governed'
      ? { agents: { default: options.provider, governance: { monitoredConsent: [options.provider] } } }
      : {},
    options.harness ?? {},
  );
  const variants = Object.entries(options.variants ?? { full: {} });
  const runs: EfficiencyRun[] = [];
  for (const [name, changes] of variants) {
    const harnessYaml = mergePatch(base, changes);
    for (const task of selected)
      for (let repetition = 1; repetition <= repetitions; repetition += 1)
        runs.push(await runTask(task, name, repetition, harnessYaml, options));
  }
  const of = (name: string) => runs.filter((item) => item.variant === name);
  const [first] = variants;
  const groupBy = <K extends string | number>(
    items: EfficiencyRun[],
    key: (item: EfficiencyRun) => K | null,
  ) => {
    const groups = new Map<K, EfficiencyRun[]>();
    for (const item of items) {
      const value = key(item);
      if (value !== null) groups.set(value, [...(groups.get(value) ?? []), item]);
    }
    return [...groups].map(([value, members]) => ({
      value,
      runs: members.length,
      verified: members.filter((member) => member.status === 'verified').length,
      tokens: members.reduce((sum, member) => sum + member.tokens, 0),
    }));
  };
  return {
    provider: options.provider ?? 'the default of the configuration',
    tasks: selected.length,
    repetitions,
    variants: variants.map(([name, changes]) => ({
      name,
      changes,
      summary: summarizeArm(of(name).map(outcomeOf)),
      byGroup: groupBy(of(name), (item) => item.group).map(({ value, ...rest }) => ({
        group: value,
        ...rest,
      })),
      byTier: groupBy(of(name), (item) => item.tier)
        .map(({ value, ...rest }) => ({ tier: value, ...rest }))
        .sort((a, b) => a.tier - b.tier),
      ...(first && name !== first[0]
        ? {
            comparison: compareArms(of(first[0]).map(outcomeOf), of(name).map(outcomeOf), {
              seed: `efficiency:${name}`,
            }),
          }
        : {}),
    })),
    runs,
    notes: [
      `${selected.length} task(s) of the seed suite; the 300-task benchmark of the specification does not exist`,
      ...(repetitions === 1
        ? ['one run per task: nothing here says how much a result varies between runs']
        : []),
      'every task runs in a workspace of its own, created and removed by the benchmark',
    ],
  };
}
