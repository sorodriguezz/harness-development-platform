// Scalability benchmark (spec §22.3): the same localized task, with the same data, model and
// criteria, in workspaces that register 1, 5, 10, 25, 50 and 100 repositories. What a task
// costs must not grow with how many repositories exist; what it costs to discover them is
// measured apart. And the saving must not come from ignoring repositories that matter: the
// consumers of a contract the task's repository provides have to be found at every size.
import { type Clock, HdpError, type ModelProvider } from '../../core/contracts/index.ts';
import { createHarness, parseSpecification } from '../../platform/harness-factory/index.ts';
import { BENCHMARK_REPOSITORY, EFFICIENCY_TASKS } from '../efficiency/index.ts';
import { makeBenchmarkWorkspace } from '../support/index.ts';

export const SCALABILITY_SIZES = [1, 5, 10, 25, 50, 100] as const;

const OPENAPI = `openapi: 3.0.3
info:
  title: Orders
  version: 1.0.0
paths:
  /orders:
    get: { responses: { '200': { description: ok } } }
  /orders/{id}:
    get: { responses: { '200': { description: ok } } }
`;

const name = (index: number) => `svc-${String(index).padStart(3, '0')}`;

export interface ScalabilityOptions {
  sizes?: readonly number[];
  provider?: string;
  providers?: ModelProvider[];
  clock?: Clock;
}

export interface ScalabilityPoint {
  registered: number;
  /** Opening the workspace and discovering its system: paid once, not per task. */
  openMs: number;
  discoverMs: number;
  /** The task itself. */
  status: 'verified' | 'failed' | 'error';
  detail?: string;
  tier: number | null;
  scopeTier: number | null;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  modelCalls: number;
  runMs: number;
  /** Consumers of the contract the task's repository provides: expected, and found. */
  impact: { expected: string[]; found: string[]; recall: number; precision: number };
}

export interface ScalabilityReport {
  provider: string;
  task: string;
  points: ScalabilityPoint[];
  /** Input tokens of the task at the largest size over the smallest. 1: it did not grow. */
  inputGrowth: number | null;
  /** The task cost the same tokens and model calls at every size. */
  stable: boolean;
  /** Every expected consumer was found at every size. */
  impactRecall: number;
  notes: string[];
}

async function measure(registered: number, options: ScalabilityOptions): Promise<ScalabilityPoint> {
  const [task] = EFFICIENCY_TASKS;
  if (!task) throw new HdpError('internal', 'the efficiency suite is empty');
  const others = Array.from({ length: registered - 1 }, (_, index) => name(index + 1));
  // The first two of the others use the contract: one says so, the other only calls it.
  const declared = others.slice(0, 1);
  const calling = others.slice(1, 2);
  const expected = [...declared, ...calling];
  const workspace = await makeBenchmarkWorkspace({
    repositories: {
      [BENCHMARK_REPOSITORY]: {
        ...task.files,
        'openapi/orders.yaml': OPENAPI,
        '.harness/quality.yaml': `apiVersion: hdp.io/v1\nkind: QualityProfile\nchecks:\n  - { id: unit, gate: G1, command: ${JSON.stringify(task.check)}, provides: [unit], timeoutSeconds: 60 }\n`,
      },
      ...Object.fromEntries(
        others.map((id) => [
          id,
          {
            'package.json': `${JSON.stringify({ name: `@bench/${id}`, private: true })}\n`,
            'src/index.js':
              declared.includes(id) || calling.includes(id)
                ? "export const orders = () => fetch('/orders');\n"
                : `export const id = '${id}';\n`,
          },
        ]),
      ),
    },
    manifest: {
      components: [
        { id: 'orders-service', repository: BENCHMARK_REPOSITORY, kind: 'service' },
        ...others.map((id) => ({ id: `${id}-app`, repository: id, kind: 'service' })),
      ],
      systems: [{ id: 'shop', components: ['orders-service', ...others.map((id) => `${id}-app`)] }],
      contracts: [
        {
          id: 'orders-api',
          type: 'openapi',
          provider: 'orders-service',
          source: 'openapi/orders.yaml',
          consumers: declared.map((id) => `${id}-app`),
        },
      ],
    },
  });
  try {
    let started = performance.now();
    const harness = await createHarness({
      cwd: workspace.root,
      env: workspace.env,
      ...(options.providers ? { providers: options.providers } : {}),
      ...(options.clock ? { clock: options.clock } : {}),
    });
    const openMs = Math.round(performance.now() - started);
    try {
      for (const id of [BENCHMARK_REPOSITORY, ...others])
        harness.grantRepositoryAccess(id, ['write', 'index']);
      started = performance.now();
      await harness.systems.discover();
      const discoverMs = Math.round(performance.now() - started);

      harness.assurance.approveProfile(BENCHMARK_REPOSITORY);
      const { task: created } = await harness.createTask({
        specification: parseSpecification({
          id: task.id,
          objective: task.objective,
          category: 'bugfix',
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
      started = performance.now();
      let status: ScalabilityPoint['status'] = 'error';
      let detail: string | undefined;
      try {
        const run = await harness.runs.start(
          created.id,
          options.provider ? { provider: options.provider } : {},
        );
        status = run.attempts.at(-1)?.verificationStatus === 'passed' ? 'verified' : 'failed';
        detail = [run.stopReason, run.stopDetail].filter(Boolean).join(': ') || undefined;
      } catch (error) {
        detail = (error as Error).message;
      }
      const runMs = Math.round(performance.now() - started);
      const budget = harness.ledger.getState(created.budgetId);
      const usage = harness.usage('task').find((item) => item.key === created.id);

      // A change to the contract: who has to know about it, whatever else is registered.
      const { task: change } = await harness.createTask({
        objective: 'Change the orders contract',
        write: [BENCHMARK_REPOSITORY],
      });
      workspace.write(
        BENCHMARK_REPOSITORY,
        'openapi/orders.yaml',
        OPENAPI.replace('version: 1.0.0', 'version: 1.1.0'),
      );
      const impact = await harness.systems.impact(change.id);
      const found = [...new Set(impact.consumers.map((consumer) => consumer.repositoryId))].sort();
      const hits = found.filter((id) => expected.includes(id)).length;
      return {
        registered: harness.inspectWorkspace().repositories.length,
        openMs,
        discoverMs,
        status,
        ...(detail && status !== 'verified' ? { detail } : {}),
        tier: created.assessment.tier,
        scopeTier: created.assessment.repositoryScopeTier,
        tokens: budget.consumedTokens + budget.uncertainTokens,
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        modelCalls: budget.modelCalls,
        runMs,
        impact: {
          expected: [...expected].sort(),
          found,
          recall: expected.length === 0 ? 1 : hits / expected.length,
          precision: found.length === 0 ? 1 : hits / found.length,
        },
      };
    } finally {
      harness.close();
    }
  } finally {
    workspace.dispose();
  }
}

export async function runScalability(options: ScalabilityOptions = {}): Promise<ScalabilityReport> {
  const sizes = [...(options.sizes ?? SCALABILITY_SIZES)].sort((a, b) => a - b);
  if (sizes.some((size) => !Number.isInteger(size) || size < 1))
    throw new HdpError('usage', 'sizes are whole numbers of repositories, from 1');
  const points: ScalabilityPoint[] = [];
  for (const size of sizes) points.push(await measure(size, options));
  const first = points[0];
  const last = points.at(-1);
  const same = (pick: (point: ScalabilityPoint) => number | string) => new Set(points.map(pick)).size <= 1;
  return {
    provider: options.provider ?? 'the default of the configuration',
    task: EFFICIENCY_TASKS[0]?.id ?? '',
    points,
    inputGrowth:
      first && last && first.inputTokens > 0
        ? Math.round((last.inputTokens / first.inputTokens) * 1000) / 1000
        : null,
    stable:
      same((point) => point.tokens) && same((point) => point.modelCalls) && same((point) => point.status),
    impactRecall: Math.min(1, ...points.map((point) => point.impact.recall)),
    notes: [
      'opening and discovery are paid once per workspace; the task columns are what each task costs',
      'times depend on this machine and are not compared between runs',
    ],
  };
}
