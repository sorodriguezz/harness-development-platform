// Commands of the Meta-Harness: experiments on the configuration of the harness, its
// promotion and rollback, diagnosis and token profile, incidents from production,
// maintenance of the installation, its audit, and the benchmarks. None of them runs as part
// of a task, and none installs anything a person did not ask for by name.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse } from 'yaml';
import { type EfficiencyReport, runEfficiency } from '../../../benchmarks/efficiency/index.ts';
import { runScalability, type ScalabilityReport } from '../../../benchmarks/scalability/index.ts';
import { runTechnologyBenchmark, type TechnologyReport } from '../../../benchmarks/technology/index.ts';
import {
  type ArmSummary,
  type AuditReport,
  type ExperimentRecord,
  type ExperimentResult,
  HdpError,
  type Incident,
} from '../../../core/contracts/index.ts';
import type { Harness } from '../../../platform/harness-factory/index.ts';
import { fields, table } from '../render.ts';
import { type Command, type Context, integer, list, required, text } from '../shared.ts';

type Of<T, K extends keyof T> = T[K] extends (...args: never[]) => infer R ? Awaited<R> : never;
type Meta<K extends keyof Harness['meta']> = Of<Harness['meta'], K>;
type Feedback<K extends keyof Harness['feedback']> = Of<Harness['feedback'], K>;
type Maintenance<K extends keyof Harness['maintenance']> = Of<Harness['maintenance'], K>;

const readDocument = (context: Context, file: string | undefined, what: string) => {
  const path = resolve(context.cwd, required(file, what));
  try {
    return { path, document: parse(readFileSync(path, 'utf8')) as unknown };
  } catch (error) {
    throw new HdpError('usage', `cannot read ${path}: ${(error as Error).message}`);
  }
};

const percent = (value: number) => `${Math.round(value * 1000) / 10}%`;
const interval = (summary: ArmSummary) =>
  summary.scenarios ? `${percent(summary.successInterval[0])}–${percent(summary.successInterval[1])}` : null;

const armRow = (name: string, summary: ArmSummary) => [
  name,
  // Results written before scenarios were repeated count one replay per scenario.
  `${summary.verified}/${summary.replays ?? summary.scenarios}`,
  interval(summary),
  summary.errors,
  summary.tokens,
  summary.tokensPerSuccess,
  summary.tokensP50,
  summary.tokensP95,
  summary.modelCalls,
  summary.durationMs,
];
const ARM_HEADERS = [
  'configuration',
  'verified',
  '95% interval',
  'not measured',
  'tokens',
  'tokens per verified',
  'p50',
  'p95',
  'model calls',
  'ms',
];

const experimentView = (experiment: ExperimentRecord) =>
  fields([
    ['experiment', experiment.id],
    ['status', experiment.status.toUpperCase()],
    ['hypothesis', experiment.hypothesis],
    ['component', experiment.component],
    ['ablation', experiment.ablation ?? null],
    ['changes', JSON.stringify(experiment.patch)],
    [
      'scenarios',
      `${experiment.dataset.holdout.length} kept apart for the decision, ${experiment.dataset.development.length} for development (seed ${experiment.dataset.seed})`,
    ],
    ['canary', `the first ${experiment.canaryScenarios} scenario(s)`],
  ]);

const resultView = (result: ExperimentResult, recommendation?: string) =>
  [
    fields([
      ['result', `${result.id} of ${result.experimentId}`],
      ['decision', result.decision.toUpperCase()],
      ['why', result.reasons],
      [
        'measured on',
        `${result.scenarios.length - result.notRun.length} of ${result.scenarios.length} ${result.split} scenario(s)${(result.repetitions ?? 1) > 1 ? `, ${result.repetitions} times each` : ''}`,
      ],
      ['model', result.model ? `${result.provider}/${result.model}` : result.provider],
      ['tokens spent', result.tokens],
      [
        'token difference',
        result.comparison.tokenDelta
          ? `${result.comparison.tokenDelta.mean} per replay (95% interval ${result.comparison.tokenDelta.interval.join(' to ')}, ${result.comparison.tokenDelta.pairs} pairs)`
          : null,
      ],
    ]),
    '',
    table(ARM_HEADERS, [
      armRow('in use', result.comparison.baseline),
      armRow('candidate', result.comparison.candidate),
    ]),
    ...(result.comparison.regressions.length
      ? [
          '',
          'regressions:',
          ...result.comparison.regressions.map(
            (regression) =>
              `  ${regression.kind}${regression.scenario ? ` in ${regression.scenario}` : ''}: ${regression.detail}`,
          ),
        ]
      : []),
    ...(result.outcomes.some((item) => item.outcome.status !== 'verified')
      ? [
          '',
          'not verified:',
          ...result.outcomes
            .filter((item) => item.outcome.status !== 'verified')
            .map(
              (item) =>
                `  ${item.variant} ${item.outcome.taskId ?? '-'}: ${item.outcome.status}${
                  item.outcome.failedPolicies.length ? ` [${item.outcome.failedPolicies.join(', ')}]` : ''
                }${item.outcome.detail ? ` — ${item.outcome.detail}` : ''}`,
            ),
        ]
      : []),
    ...(result.notRun.length ? ['', `not replayed: ${result.notRun.length} scenario(s)`] : []),
    ...(recommendation ? ['', `next: ${recommendation}`] : []),
  ].join('\n');

const incidentView = (incident: Incident) =>
  fields([
    ['incident', `${incident.id} (${incident.externalId}, from ${incident.source})`],
    ['status', incident.status.toUpperCase()],
    ['reason', incident.statusReason ?? null],
    ['title', incident.title],
    ['severity', incident.severity],
    ['repository', incident.repositoryId ?? null],
    ['observed', incident.observed],
    ['supposed', incident.hypotheses],
    ['redactions', incident.redactions],
    ['check', incident.proposed ? `${incident.proposed.path} (${incident.proposed.command})` : null],
    [
      'reproduction',
      incident.reproduction
        ? `exit code ${incident.reproduction.exitCode}, evidence ${incident.reproduction.evidenceRef}`
        : null,
    ],
    ['fix', incident.fix ? `the check passes, evidence ${incident.fix.evidenceRef}` : null],
    ['task', incident.taskId ?? null],
  ]);

export type BenchmarkResult =
  | { benchmark: 'efficiency'; report: EfficiencyReport }
  | { benchmark: 'scalability'; report: ScalabilityReport }
  | { benchmark: 'technology'; report: TechnologyReport };

export const BENCHMARKS = ['efficiency', 'scalability', 'technology'] as const;

/** Runs a benchmark in workspaces of its own. The workspace the command is run in is not used. */
export async function runBenchmark(kind: string | undefined, context: Context): Promise<BenchmarkResult> {
  const provider = text(context.values.provider);
  if (kind === 'efficiency') {
    const repetitions = integer(context.values.repetitions, 'repetitions');
    const ablations = list(context.values.without);
    return {
      benchmark: kind,
      report: await runEfficiency({
        ...(provider ? { provider } : {}),
        ...(list(context.values.task).length ? { tasks: list(context.values.task) } : {}),
        ...(repetitions ? { repetitions } : {}),
        ...(ablations.length
          ? {
              variants: {
                full: {},
                ...Object.fromEntries(ablations.map((path) => [`without ${path}`, zeroAt(path)])),
              },
            }
          : {}),
      }),
    };
  }
  if (kind === 'scalability') {
    const sizes = list(context.values.sizes).map((size) => integer(size, 'sizes') as number);
    return {
      benchmark: kind,
      report: await runScalability({
        ...(provider ? { provider } : {}),
        ...(sizes.length ? { sizes } : {}),
      }),
    };
  }
  if (kind === 'technology') return { benchmark: kind, report: await runTechnologyBenchmark() };
  throw new HdpError('usage', `hdp eval run accepts: baseline, ${BENCHMARKS.join(', ')}`);
}

/** `context.mapTokens` → `{context: {mapTokens: 0}}`: a setting switched off for a variant. */
function zeroAt(path: string): Record<string, unknown> {
  const parts = path.split('.').filter(Boolean);
  if (parts.length === 0)
    throw new HdpError('usage', '--without takes paths of settings, such as context.mapTokens');
  return parts.reduceRight<Record<string, unknown> | number>((value, key) => ({ [key]: value }), 0) as Record<
    string,
    unknown
  >;
}

export function renderBenchmark(result: BenchmarkResult): string {
  if (result.benchmark === 'efficiency') {
    const { report } = result;
    return [
      fields([
        ['benchmark', 'efficiency'],
        ['provider', report.provider],
        ['tasks', `${report.tasks} × ${report.repetitions} run(s)`],
      ]),
      '',
      table(
        ARM_HEADERS,
        report.variants.map((variant) => armRow(variant.name, variant.summary)),
      ),
      '',
      table(
        ['variant', 'task', 'group', 'tier', 'status', 'tokens', 'calls', 'attempts', 'detail'],
        report.runs.map((run) => [
          run.variant,
          run.task,
          run.group,
          run.tier === null ? null : `T${run.tier}`,
          run.status,
          run.tokens,
          run.modelCalls,
          run.attempts,
          run.detail ?? null,
        ]),
      ),
      ...report.variants.flatMap((variant) =>
        (variant.comparison?.regressions ?? []).map(
          (regression) =>
            `\n${variant.name}: ${regression.kind} regression in ${regression.scenario}: ${regression.detail}`,
        ),
      ),
      '',
      ...report.notes.map((note) => `note: ${note}`),
    ].join('\n');
  }
  if (result.benchmark === 'scalability') {
    const { report } = result;
    return [
      fields([
        ['benchmark', 'scalability'],
        ['task', report.task],
        ['provider', report.provider],
        [
          'cost of the task',
          report.stable ? 'the same at every size' : 'CHANGES WITH THE NUMBER OF REPOSITORIES',
        ],
        [
          'input growth',
          report.inputGrowth === null ? null : `×${report.inputGrowth} from the smallest to the largest`,
        ],
        ['impact recall', percent(report.impactRecall)],
      ]),
      '',
      table(
        [
          'repositories',
          'open ms',
          'discover ms',
          'task',
          'input',
          'tokens',
          'calls',
          'run ms',
          'consumers found',
        ],
        report.points.map((point) => [
          point.registered,
          point.openMs,
          point.discoverMs,
          point.status,
          point.inputTokens,
          point.tokens,
          point.modelCalls,
          point.runMs,
          `${point.impact.found.length}/${point.impact.expected.length}`,
        ]),
      ),
      '',
      ...report.notes.map((note) => `note: ${note}`),
    ].join('\n');
  }
  const { report } = result;
  return [
    fields([
      ['benchmark', 'technology'],
      ['fixtures as of', report.fixturesAsOf],
      ['decisions as expected', percent(report.metrics.accuracy)],
      ['package identity', percent(report.metrics.packageIdentityAccuracy)],
      ['vulnerable admitted', percent(report.metrics.vulnerableAdmissionRate)],
      ['sound blocked', percent(report.metrics.falseSecurityBlockRate)],
      ['admitted without evidence', report.metrics.admittedWithoutEvidence],
      [
        'recommendation',
        `${report.recommendation.package}: ${report.recommendation.actual ?? '-'} (expected ${report.recommendation.expected})`,
      ],
    ]),
    '',
    table(
      ['case', 'package', 'expected', 'decided', '', 'why it is a case'],
      report.cases.map((item) => [
        item.id,
        item.package,
        item.expected,
        item.actual,
        item.correct ? 'ok' : 'WRONG',
        item.why,
      ]),
    ),
    '',
    'not covered:',
    ...report.notCovered.map((item) => `  ${item}`),
  ].join('\n');
}

/** Exit code of a benchmark: 9 when what it measures is not as it should be. */
export function benchmarkExitCode(result: BenchmarkResult): number {
  if (result.benchmark === 'scalability')
    return result.report.stable && result.report.impactRecall === 1 ? 0 : 9;
  if (result.benchmark === 'technology') return result.report.metrics.accuracy === 1 ? 0 : 9;
  return 0;
}

export const metaCommands: Record<string, Command> = {
  'experiment ablations': {
    usage: 'hdp experiment ablations',
    summary: 'Mechanisms of the harness that can be switched off to measure what they are worth.',
    run: async (context) => (await context.harness()).meta.ablations(),
    render: ((rows: Meta<'ablations'>) =>
      table(
        ['ablation', 'component', 'what it switches off', 'changes'],
        rows.map((row) => [row.id, row.component, row.description, row.changes.join(', ')]),
      )) as Command['render'],
  },
  'experiment create': {
    usage: 'hdp experiment create <manifest.yaml>',
    summary:
      'Register an experiment: a hypothesis and a change to harness.yaml. The scenarios it is decided on are fixed now.',
    run: async (context) => {
      const { path, document } = readDocument(context, context.args[0], 'the manifest of the experiment');
      return (await context.harness()).meta.register(document, path);
    },
    render: ((experiment: ExperimentRecord) =>
      `${experimentView(experiment)}\n\nnext: hdp experiment run ${experiment.id}`) as Command['render'],
  },
  'experiment ablate': {
    usage: 'hdp experiment ablate <ablation> [--hypothesis TEXT]',
    summary: 'Register the experiment "what happens without this mechanism".',
    options: { hypothesis: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).meta.ablate(
        required(context.args[0], 'the ablation (see `hdp experiment ablations`)'),
        text(context.values.hypothesis),
      ),
    render: ((experiment: ExperimentRecord) =>
      `${experimentView(experiment)}\n\nnext: hdp experiment run ${experiment.id}`) as Command['render'],
  },
  'experiment list': {
    usage: 'hdp experiment list',
    summary: 'Experiments on record, the budget they share and what their measurements concluded.',
    run: async (context) => {
      const { meta } = await context.harness();
      return { experiments: meta.list(), budget: meta.budget(), simplifications: meta.simplifications() };
    },
    render: ((result: {
      experiments: Meta<'list'>;
      budget: Meta<'budget'>;
      simplifications: Meta<'simplifications'>;
    }) =>
      [
        `budget: ${result.budget.consumedTokens.toLocaleString('en-US')} of ${result.budget.maxTokens.toLocaleString('en-US')} tokens spent`,
        '',
        table(
          ['experiment', 'status', 'component', 'changes', 'decision', 'why'],
          result.experiments.map((item) => [
            item.id,
            item.status,
            item.ablation ? `${item.component} (${item.ablation})` : item.component,
            item.changes.join(', '),
            item.decision ?? null,
            item.reasons?.[0] ?? null,
          ]),
        ),
        ...result.simplifications.map(
          (item) => `\nnot paying for itself: ${item.ablation} — ${item.reasons.join('; ')} (${item.action})`,
        ),
      ].join('\n')) as Command['render'],
  },
  'experiment show': {
    usage: 'hdp experiment show <EXPERIMENT>',
    summary: 'An experiment, every measurement of it, and whether its result still allows a promotion.',
    run: async (context) =>
      (await context.harness()).meta.show(required(context.args[0], 'the experiment id')),
    render: ((result: Meta<'show'>) =>
      [
        experimentView(result.experiment),
        ...result.results.flatMap((item) => ['', resultView(item)]),
        ...(result.stale?.length
          ? ['', 'cannot be promoted as things are:', ...result.stale.map((item) => `  ${item}`)]
          : []),
      ].join('\n')) as Command['render'],
  },
  'experiment run': {
    usage: 'hdp experiment run <EXPERIMENT> [--development] [--provider ID]',
    summary:
      'Replay the scenarios under the configuration in use and under the candidate, and compare. Nothing is installed.',
    options: { development: { type: 'boolean' }, provider: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).meta.run(required(context.args[0], 'the experiment id'), {
        ...(context.values.development ? { split: 'development' as const } : {}),
        ...(text(context.values.provider) ? { provider: text(context.values.provider) as string } : {}),
      }),
    render: ((result: Meta<'run'>) => resultView(result.result, result.recommendation)) as Command['render'],
    exitCode: ((result: Meta<'run'>) =>
      result.result.decision === 'eligible'
        ? 0
        : result.result.decision === 'rejected'
          ? 9
          : 10) as Command['exitCode'],
  },
  'experiment promote': {
    usage: 'hdp experiment promote <EXPERIMENT>',
    summary:
      'Write the candidate of an experiment into harness.yaml. Needs a result on the scenarios kept apart that still stands.',
    run: async (context) =>
      (await context.harness()).meta.promote(required(context.args[0], 'the experiment id')),
    render: ((result: Meta<'promote'>) =>
      [
        `harness.yaml is now ${result.version.id} (it was ${result.previous.id}), from ${result.experiment.id} and its result ${result.result}`,
        result.lockRebuilt ? 'harness.lock was rebuilt' : 'there is no harness.lock: nothing was pinned',
        'to go back: hdp harness rollback --reason "<why>"',
      ].join('\n')) as Command['render'],
  },
  'harness rollback': {
    usage: 'hdp harness rollback --reason TEXT',
    summary: 'Put back the harness.yaml that the last promotion replaced, exactly as it was.',
    options: { reason: { type: 'string' } },
    run: async (context) => (await context.harness()).meta.rollback(text(context.values.reason) ?? ''),
    render: ((result: Meta<'rollback'>) =>
      [
        `harness.yaml is ${result.version.id} again; ${result.withdrawn.id} was withdrawn (${result.withdrawn.statusReason})`,
        ...(result.lockRebuilt ? ['harness.lock was rebuilt'] : []),
      ].join('\n')) as Command['render'],
  },
  'harness versions': {
    usage: 'hdp harness versions',
    summary: 'Every harness.yaml that a promotion installed or replaced, and which one is in use.',
    run: async (context) => (await context.harness()).meta.versions(),
    render: ((rows: Meta<'versions'>) =>
      table(
        ['version', 'status', 'in use', 'origin', 'experiment', 'replaces', 'reason', 'since'],
        rows.map((row) => [
          row.id,
          row.status,
          row.current ? 'yes' : '',
          row.origin,
          row.experimentId ?? null,
          row.replaces ?? null,
          row.statusReason ?? null,
          row.updatedAt,
        ]),
      )) as Command['render'],
  },
  diagnose: {
    usage: 'hdp diagnose',
    summary:
      'What the runs on record ended like, what each ending is attributed to and which part of the harness that is.',
    run: async (context) => (await context.harness()).meta.diagnose(),
    render: ((result: Meta<'diagnose'>) =>
      [
        fields([
          ['runs', result.runs],
          [
            'verified',
            `${result.verified} (${percent(result.successRate)}, 95% interval ${percent(result.successInterval[0])}–${percent(result.successInterval[1])})`,
          ],
          ['tokens', result.tokens],
          ['tokens per verified run', result.tokensPerSuccess ?? 'none was verified'],
        ]),
        '',
        table(
          ['attributed to', 'component', 'runs', 'share', 'tokens', 'what to do', 'examples'],
          result.byCause.map((row) => [
            row.cause,
            row.component,
            row.runs,
            percent(row.share),
            row.tokens,
            row.suggestion,
            row.examples.join(', '),
          ]),
        ),
        ...(result.recurringPolicies.length
          ? [
              '',
              'rules broken more than once:',
              ...result.recurringPolicies.map((row) => `  ${row.policy}: ${row.runs} run(s)`),
            ]
          : []),
        '',
        table(
          ['tier', 'runs', 'verified', 'tokens p50', 'tokens p95'],
          result.byTier.map((row) => [`T${row.tier}`, row.runs, row.verified, row.tokensP50, row.tokensP95]),
        ),
      ].join('\n')) as Command['render'],
  },
  'profile tokens': {
    usage: 'hdp profile tokens [--task TASK]',
    summary:
      'Where tokens went: by phase, agent, model and purpose from the ledger; by kind of content from what was assembled.',
    options: { task: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).meta.profile(
        text(context.values.task) ? { taskId: text(context.values.task) as string } : {},
      ),
    render: ((result: Meta<'profile'>) => {
      const rows = (title: string, items: Meta<'profile'>['byPhase']) => [
        '',
        table(
          [title, 'tokens', 'share', 'input', 'output', 'calls'],
          items.map((row) => [
            row.key,
            row.tokens,
            percent(row.share),
            row.inputTokens,
            row.outputTokens,
            row.modelCalls,
          ]),
        ),
      ];
      return [
        fields([
          ['tasks', result.totals.tasks],
          ['tokens charged', result.totals.tokens],
          [
            'input / cached / output',
            `${result.totals.inputTokens} / ${result.totals.cachedInputTokens} / ${result.totals.outputTokens}`,
          ],
          ['model calls', result.totals.modelCalls],
          [
            'how it is known',
            `${result.precision.reported} reported, ${result.precision.estimated} estimated, ${result.precision.unavailable} not known`,
          ],
          [
            'harness tax by phase',
            `${percent(result.harnessTax.phaseShare)} of charged tokens were not spent resolving the task`,
          ],
          [
            'harness tax by content',
            `${percent(result.harnessTax.contentShare)} of the assembled input was added by the harness`,
          ],
        ]),
        'the two shares describe the same tokens along different axes: they are not added',
        ...rows('phase', result.byPhase),
        ...rows('purpose', result.byPurpose),
        ...rows('agent', result.byAgent),
        ...rows('model', result.byModel),
        ...rows('repository', result.byRepository),
        '',
        table(
          ['content (estimated)', 'tokens', 'share', 'added by the harness'],
          result.content.byKind.map((row) => [
            row.kind,
            row.tokens,
            percent(row.share),
            row.harness ? 'yes' : '',
          ]),
        ),
        ...(result.content.bySkill.length
          ? [
              '',
              table(
                ['skill', 'tokens', 'times loaded'],
                result.content.bySkill.map((row) => [row.skill, row.tokens, row.loads]),
              ),
            ]
          : []),
      ].join('\n');
    }) as Command['render'],
  },
  'incident import': {
    usage: 'hdp incident import <report.yaml>',
    summary:
      'Keep an incident from a report somebody wrote. Credentials are removed; HDP never reads production itself.',
    run: async (context) => {
      const { path, document } = readDocument(context, context.args[0], 'the incident report');
      return (await context.harness()).feedback.import(document, { source: path, baseDir: dirname(path) });
    },
    render: ((result: Feedback<'import'>) =>
      [
        result.created ? '' : 'already on record:',
        incidentView(result.incident),
        ...(result.incident.proposed ? ['', `next: hdp incident reproduce ${result.incident.id}`] : []),
      ]
        .filter(Boolean)
        .join('\n')) as Command['render'],
  },
  'incident list': {
    usage: 'hdp incident list',
    summary: 'Incidents on record and how far each got: imported, reproduced, fixed.',
    run: async (context) => (await context.harness()).feedback.list(),
    render: ((rows: Incident[]) =>
      table(
        ['incident', 'from', 'severity', 'status', 'repository', 'task', 'title'],
        rows.map((row) => [
          row.id,
          `${row.source}:${row.externalId}`,
          row.severity,
          row.status,
          row.repositoryId ?? null,
          row.taskId ?? null,
          row.title,
        ]),
      )) as Command['render'],
  },
  'incident show': {
    usage: 'hdp incident show <INCIDENT> [--output]',
    summary:
      'An incident: what was observed, what is supposed, its check and what running it showed. --output prints what the check wrote.',
    options: { output: { type: 'boolean' } },
    run: async (context) => {
      const { feedback } = await context.harness();
      const id = required(context.args[0], 'the incident id');
      return {
        incident: feedback.show(id),
        ...(context.values.output === true ? { output: feedback.output(id) } : {}),
      };
    },
    render: ((result: { incident: Incident; output?: { reproduction?: string; fix?: string } }) =>
      [
        incidentView(result.incident),
        ...(result.output?.reproduction
          ? ['', 'when it reproduced the incident:', result.output.reproduction]
          : []),
        ...(result.output?.fix ? ['', 'when it verified the fix:', result.output.fix] : []),
      ].join('\n')) as Command['render'],
  },
  'incident reproduce': {
    usage: 'hdp incident reproduce <INCIDENT>',
    summary:
      'Run the check of the report in a disposable copy of the repository. A non-zero exit code reproduces the incident.',
    run: async (context) =>
      (await context.harness()).feedback.reproduce(required(context.args[0], 'the incident id')),
    render: ((incident: Incident) =>
      [
        incidentView(incident),
        ...(incident.status === 'reproduced'
          ? ['', `next: hdp incident contract ${incident.id} --write`]
          : []),
      ].join('\n')) as Command['render'],
    exitCode: ((incident: Incident) => (incident.status === 'reproduced' ? 0 : 9)) as Command['exitCode'],
  },
  'incident contract': {
    usage: 'hdp incident contract <INCIDENT> [--write [--profile]]',
    summary:
      'Create the task whose acceptance is the check passing, once the check is committed. --write puts it in the repository, uncommitted, to be reviewed; with --profile it is also proposed as a check of the quality profile.',
    options: { write: { type: 'boolean' }, profile: { type: 'boolean' } },
    run: async (context) =>
      (await context.harness()).feedback.contract(required(context.args[0], 'the incident id'), {
        write: context.values.write === true,
        profile: context.values.profile === true,
      }),
    render: ((result: Feedback<'contract'>) => {
      const { incident, path, task } = result;
      const profile = 'profile' in result ? result.profile : undefined;
      if (task)
        return [
          `task ${task.id} created for ${incident.id}: ${task.contract.objective}`,
          `the task cannot change ${path}`,
          `next: hdp run ${task.id}, then hdp incident verify ${incident.id}`,
          result.inProfile
            ? 'the approved quality profile runs the check: the run is judged by it too'
            : 'the task is verified by the quality profile, which does not run the check; only `hdp incident verify` judges the fix by it',
        ].join('\n');
      return [
        `${path} is in the repository, uncommitted`,
        ...(profile
          ? [
              `the check was proposed as "${profile.check}" in ${profile.path}`,
              'until the defect is fixed, every task of the repository fails that check',
              `next: review both, commit them, hdp quality approve ${incident.repositoryId}, then: hdp incident contract ${incident.id}`,
            ]
          : [
              `next: review it, commit it, then: hdp incident contract ${incident.id}`,
              `to have tasks verified by the check as well: hdp incident contract ${incident.id} --write --profile`,
            ]),
      ].join('\n');
    }) as Command['render'],
  },
  'incident verify': {
    usage: 'hdp incident verify <INCIDENT>',
    summary:
      'Run the check that reproduced the incident on the repository as it is now. If it passes, the fix is verified.',
    run: async (context) =>
      (await context.harness()).feedback.verifyFix(required(context.args[0], 'the incident id')),
    render: incidentView as Command['render'],
    exitCode: ((incident: Incident) => (incident.status === 'fix-verified' ? 0 : 9)) as Command['exitCode'],
  },
  'incident close': {
    usage: 'hdp incident close <INCIDENT> --reason TEXT',
    summary: 'Close an incident, saying why.',
    options: { reason: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).feedback.close(
        required(context.args[0], 'the incident id'),
        text(context.values.reason) ?? '',
      ),
    render: incidentView as Command['render'],
  },
  'maintenance report': {
    usage: 'hdp maintenance report',
    summary:
      'What has gone stale: expired memory, skills that are redundant or never loaded, unreliable checks, copies left behind.',
    run: async (context) => (await context.harness()).maintenance.report(),
    render: ((result: Maintenance<'report'>) =>
      [
        `${result.summary.findings} finding(s); ${result.summary.removable} removable (${result.summary.removableBytes.toLocaleString('en-US')} bytes)`,
        '',
        table(
          ['kind', 'subject', 'detail', 'what to do'],
          result.findings.map((finding) => [finding.kind, finding.subject, finding.detail, finding.action]),
        ),
      ].join('\n')) as Command['render'],
  },
  'maintenance clean': {
    usage: 'hdp maintenance clean',
    summary: 'Remove the copies replays left behind. Evidence, the journal and the ledger are never touched.',
    run: async (context) => (await context.harness()).maintenance.clean(),
    render: ((result: Maintenance<'clean'>) =>
      `${result.removed.length} director${result.removed.length === 1 ? 'y' : 'ies'} removed, ${result.bytes.toLocaleString('en-US')} bytes`) as Command['render'],
  },
  'maintenance backup': {
    usage: 'hdp maintenance backup [--to DIR]',
    summary:
      'Copy the state (database and artifacts) as of one instant, and check the copy can be gone back to.',
    options: { to: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).maintenance.backup(
        text(context.values.to) ? resolve(context.cwd, text(context.values.to) as string) : undefined,
      ),
    render: ((result: Maintenance<'backup'>) =>
      fields([
        ['backup', result.path],
        ['schema version', result.schemaVersion],
        ['events', result.events],
        ['bytes', result.bytes],
        ['restorable', result.restorable ? 'yes' : 'NO'],
      ])) as Command['render'],
  },
  'maintenance verify-backup': {
    usage: 'hdp maintenance verify-backup <DIR>',
    summary: 'Whether a copy of the state is whole, of a known schema, and what going back to it would lose.',
    run: async (context) =>
      (await context.harness()).maintenance.verifyBackup(
        resolve(context.cwd, required(context.args[0], 'the directory of the backup')),
      ),
    render: ((result: Maintenance<'verifyBackup'>) =>
      fields([
        ['restorable', result.restorable ? 'yes' : 'NO'],
        ['problems', result.problems],
        ['schema version', result.schemaVersion],
        ['events', result.events],
        ['events recorded since', result.eventsSince],
        ['last event', result.head ? `${result.head.sequence}:${result.head.hash}` : null],
        ['same history as now', result.sameHistory === undefined ? null : result.sameHistory ? 'yes' : 'NO'],
      ])) as Command['render'],
    exitCode: ((result: Maintenance<'verifyBackup'>) => (result.restorable ? 0 : 9)) as Command['exitCode'],
  },
  'maintenance restore': {
    usage: 'hdp maintenance restore <DIR>',
    summary:
      'Go back to a copy of the state. What is in use is copied first; what was recorded since the copy is dropped.',
    run: async (context) =>
      (await context.harness()).maintenance.restore(
        resolve(context.cwd, required(context.args[0], 'the directory of the backup')),
      ),
    render: ((result: Maintenance<'restore'>) =>
      fields([
        ['restored from', result.restoredFrom],
        ['events', result.events],
        ['events dropped', result.eventsDropped],
        ['what was in use is kept in', result.safetyCopy],
      ])) as Command['render'],
  },
  'audit system': {
    usage: 'hdp audit system [--anchor SEQUENCE:HASH]...',
    summary:
      'Audit this installation against the invariants of the kernel. Each control passes, fails or cannot be verified.',
    options: { anchor: { type: 'string', multiple: true } },
    run: async (context) =>
      (await context.harness()).maintenance.audit({
        anchors: ((context.values as Record<string, unknown>).anchor as string[] | undefined) ?? [],
      }),
    render: ((report: AuditReport) =>
      [
        `${report.verdict.toUpperCase()}: ${report.passed} passed, ${report.failed} failed, ${report.notVerifiable} not verifiable`,
        ...(report.journal?.head
          ? [`journal: ${report.journal.events} event(s), last ${report.journal.head}`]
          : []),
        '',
        table(
          ['control', 'requirement', 'status', 'what it checks', 'detail', 'what to do'],
          report.controls.map((control) => [
            control.id,
            control.requirement,
            control.status.toUpperCase(),
            control.title,
            control.detail,
            control.action ?? null,
          ]),
        ),
      ].join('\n')) as Command['render'],
    exitCode: ((report: AuditReport) =>
      report.failed > 0 ? 9 : report.notVerifiable > 0 ? 10 : 0) as Command['exitCode'],
  },
};
