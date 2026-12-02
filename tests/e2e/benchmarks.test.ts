// Benchmarks of MVP 12 (spec §22, §23.2): what is measured is tasks solved and what they
// cost, never tokens saved on their own; a single repository stays as cheap with N others
// registered; technology decisions are scored on dated fixtures. None of them calls a model
// other than the scripted one, and none reads the network.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NativeGovernedProvider } from '../../adapters/models/native-governed/index.ts';
import {
  BENCHMARK_REPOSITORY,
  EFFICIENCY_TASKS,
  referenceSolver,
  runEfficiency,
  validateTask,
} from '../../benchmarks/efficiency/index.ts';
import { runScalability } from '../../benchmarks/scalability/index.ts';
import {
  runTechnologyBenchmark,
  TECHNOLOGY_CASES,
  TECHNOLOGY_NOT_COVERED,
} from '../../benchmarks/technology/index.ts';
import { cleanup, runCli, tempDir } from '../support/workspace.ts';

/** A model that knows the reference solution of every task of the suite. */
function solver() {
  const solve = referenceSolver(BENCHMARK_REPOSITORY);
  return new NativeGovernedProvider({
    respond: (request) => solve(`${request.system ?? ''}\n${request.prompt}`),
  });
}

describe('MVP 12 — the efficiency benchmark counts tasks solved, and then what they cost', () => {
  it('has tasks that decide something: each fails before its solution and passes with it', async () => {
    assert.equal(EFFICIENCY_TASKS.length, 6);
    assert.deepEqual([...new Set(EFFICIENCY_TASKS.map((task) => task.group))].sort(), [
      'bugfix',
      'feature',
      'integration',
      'refactoring',
      'security',
      'testing',
    ]);
    for (const task of EFFICIENCY_TASKS) assert.deepEqual(await validateTask(task), [], task.id);
    // A task whose check passes untouched, or that cannot be solved, is reported as such.
    const [first] = EFFICIENCY_TASKS;
    assert.ok(first);
    assert.match(
      (await validateTask({ ...first, solution: {} })).join(' '),
      /fails on the reference solution/,
    );
    assert.match(
      (await validateTask({ ...first, files: { ...first.files, ...first.solution } })).join(' '),
      /passes before anything is done/,
    );
  });

  it('reports every task verified by the engine, with tokens by group and by tier', async () => {
    const report = await runEfficiency({ providers: [solver()] });
    assert.equal(report.tasks, 6);
    assert.equal(report.runs.length, 6);
    assert.deepEqual(
      report.runs.map((run) => [run.task, run.status]),
      EFFICIENCY_TASKS.map((task) => [task.id, 'verified']),
    );
    const [full] = report.variants;
    assert.equal(full?.summary.verified, 6);
    assert.equal(full?.summary.successRate, 1);
    // Six out of six is still six tasks: the interval says how little that proves.
    assert.ok((full?.summary.successInterval[0] ?? 1) < 0.7);
    assert.equal(
      full?.summary.tokens,
      report.runs.reduce((sum, run) => sum + run.tokens, 0),
    );
    assert.equal(full?.byGroup.length, 6);
    assert.ok(full?.byGroup.every((group) => group.verified === group.runs && group.tokens > 0));
    // Tasks that need a plan are of a higher tier and cost one more call.
    const tiers = new Map(report.runs.map((run) => [run.task, run]));
    assert.equal(tiers.get('bugfix-paginate')?.modelCalls, 1);
    assert.equal(tiers.get('security-upload-path')?.modelCalls, 2);
    assert.ok((tiers.get('security-upload-path')?.tier ?? 0) > (tiers.get('bugfix-paginate')?.tier ?? 9));
    assert.match(report.notes.join(' '), /the 300-task benchmark of the specification does not exist/);
    assert.match(report.notes.join(' '), /one run per task/);
  });

  it('gives nothing to a model that spends little and solves nothing', async () => {
    const report = await runEfficiency({ tasks: ['bugfix-paginate', 'feature-slugify'] });
    assert.deepEqual(
      report.runs.map((run) => run.status),
      ['failed', 'failed'],
    );
    const [full] = report.variants;
    assert.equal(full?.summary.verified, 0);
    // Tokens were spent and none bought a solved task.
    assert.ok((full?.summary.tokens ?? 0) > 0);
    assert.equal(full?.summary.tokensPerSuccess, null);
    await assert.rejects(runEfficiency({ tasks: ['no-such-task'] }), /no-such-task/);
  });

  it('compares a variant of the harness with the full one on the same tasks', async () => {
    const report = await runEfficiency({
      providers: [solver()],
      tasks: ['bugfix-paginate', 'feature-slugify', 'testing-clamp'],
      variants: { full: {}, 'without skills': { skills: { maxActive: 0 } } },
    });
    assert.deepEqual(
      report.variants.map((variant) => variant.name),
      ['full', 'without skills'],
    );
    assert.equal(report.runs.length, 6);
    const [full, without] = report.variants;
    assert.equal(full?.comparison, undefined);
    assert.ok(without?.comparison);
    assert.deepEqual(without.comparison.regressions, []);
    assert.equal(without.comparison.baseline.verified, 3);
    assert.equal(without.comparison.candidate.verified, 3);
    assert.equal(without.comparison.tokenDelta?.pairs, 3);
    assert.deepEqual(without.changes, { skills: { maxActive: 0 } });
  });
});

describe('MVP 12 — one repository costs the same with N others registered', () => {
  it('keeps the tokens of a local task and finds every consumer with 1, 10 and 100 repositories', async () => {
    const report = await runScalability({ providers: [solver()], sizes: [1, 10, 100] });
    assert.deepEqual(
      report.points.map((point) => point.registered),
      [1, 10, 100],
    );
    assert.ok(report.points.every((point) => point.status === 'verified'));
    const [one, ten, hundred] = report.points;
    assert.ok(one && ten && hundred);
    // The same task, the same scope, the same input: what else is registered is not read.
    assert.equal(ten.inputTokens, one.inputTokens);
    assert.equal(hundred.inputTokens, one.inputTokens);
    assert.equal(hundred.tokens, one.tokens);
    assert.equal(hundred.modelCalls, one.modelCalls);
    assert.equal(hundred.tier, one.tier);
    assert.equal(hundred.scopeTier, one.scopeTier);
    assert.equal(report.inputGrowth, 1);
    assert.equal(report.stable, true);
    // A contract change reaches every consumer, declared or found, and nothing else.
    assert.equal(report.impactRecall, 1);
    assert.deepEqual(one.impact.expected, []);
    assert.equal(ten.impact.expected.length, 2);
    assert.deepEqual([...hundred.impact.found].sort(), [...hundred.impact.expected].sort());
    assert.equal(hundred.impact.precision, 1);
  });
});

describe('MVP 12 — technology decisions are scored on dated fixtures', () => {
  it('admits no vulnerable or unknown package and blocks without evidence', async () => {
    const report = await runTechnologyBenchmark();
    assert.equal(report.cases.length, TECHNOLOGY_CASES.length);
    assert.deepEqual(
      report.cases.filter((item) => !item.correct).map((item) => item.id),
      [],
    );
    assert.equal(report.metrics.accuracy, 1);
    assert.equal(report.metrics.packageIdentityAccuracy, 1);
    assert.equal(report.metrics.vulnerableAdmissionRate, 0);
    assert.equal(report.metrics.falseSecurityBlockRate, 0);
    assert.equal(report.metrics.admittedWithoutEvidence, 0);
    assert.equal(report.metrics.versionRecommendationAccuracy, 1);
    assert.equal(report.recommendation.actual, report.recommendation.expected);
    // Every refusal says why, and what the benchmark does not cover is listed with it.
    assert.ok(report.cases.every((item) => item.actual === 'admitted' || item.reasons.length > 0));
    assert.deepEqual(report.notCovered, [...TECHNOLOGY_NOT_COVERED]);
    assert.ok(report.notCovered.length > 0);
  });

  it('scores the cases it is asked for, and none when it knows none of them', async () => {
    const report = await runTechnologyBenchmark({ cases: ['vulnerable-version', 'clean-package'] });
    assert.deepEqual(
      report.cases.map((item) => [item.id, item.expected, item.actual]),
      [
        ['vulnerable-version', 'rejected', 'rejected'],
        ['clean-package', 'admitted', 'admitted'],
      ],
    );
    assert.equal(report.metrics.vulnerableAdmissionRate, 0);
    await assert.rejects(
      runTechnologyBenchmark({ cases: ['no-such-case'] }),
      /no case of the technology benchmark/,
    );
  });
});

describe('MVP 12 — the benchmarks from the command line', () => {
  it('run in workspaces of their own, from any directory', async () => {
    const cwd = tempDir('hdp-bench-cwd-');
    const state = tempDir('hdp-bench-state-');
    const env = { ...process.env, HDP_STATE_DIR: state };
    try {
      const technology = await runCli(['eval', 'run', 'technology'], { cwd, env });
      assert.equal(technology.code, 0, technology.stderr);
      assert.match(technology.stdout, /technology/);

      const efficiency = await runCli(
        [
          'eval',
          'run',
          'efficiency',
          '--task',
          'bugfix-paginate',
          '--without',
          'context.mapTokens',
          '--json',
        ],
        { cwd, env },
      );
      assert.equal(efficiency.code, 0, efficiency.stderr);
      const { report } = JSON.parse(efficiency.stdout);
      assert.deepEqual(
        report.variants.map((variant: { name: string }) => variant.name),
        ['full', 'without context.mapTokens'],
      );
      // The default provider solves nothing: said as it is.
      assert.equal(report.variants[0].summary.verified, 0);

      const scalability = await runCli(['eval', 'run', 'scalability', '--sizes', '1,3', '--json'], {
        cwd,
        env,
      });
      // Nothing is verified without a model that solves the task; the shape is still stable.
      assert.equal(scalability.code, 0, scalability.stderr);
      assert.equal(JSON.parse(scalability.stdout).report.stable, true);

      assert.equal((await runCli(['eval', 'run', 'nothing'], { cwd, env })).code, 2);
    } finally {
      cleanup(cwd, state);
    }
  });
});
