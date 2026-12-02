// `hdp` command line. A thin surface: it parses arguments, calls the use-case layer and
// renders the result. No rule lives here.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs, promisify } from 'node:util';
import { BASELINE_SCENARIOS, runBaseline } from '../../benchmarks/baseline/index.ts';
import {
  type EventType,
  EXIT_CODES,
  HdpError,
  PHASES,
  type Phase,
  type Risk,
  TASK_CATEGORIES,
  type TaskCategory,
} from '../../core/contracts/index.ts';
import { loadSpecification } from '../../engineering/specifications/index.ts';
import {
  type CreateTaskInput,
  createHarness,
  type Harness,
  INTEGRATION_AGENTS,
  type IntegrationAgent,
  type RepositoryAccess,
  type SetupResult,
} from '../../platform/harness-factory/index.ts';
import { initWorkspace } from '../../systems/workspace/index.ts';
import { assuranceCommands } from './commands/assurance.ts';
import { chatCommands } from './commands/chat.ts';
import { contextCommands } from './commands/context.ts';
import { coordinationCommands } from './commands/coordination.ts';
import { extensionCommands } from './commands/extensions.ts';
import { HDP_COMMAND, integrationCommands, personOnlyCommands } from './commands/integrations.ts';
import { learningCommands } from './commands/learning.ts';
import { lifecycleCommands } from './commands/lifecycle.ts';
import {
  BENCHMARKS,
  type BenchmarkResult,
  benchmarkExitCode,
  metaCommands,
  renderBenchmark,
  runBenchmark,
} from './commands/meta.ts';
import { runCommands } from './commands/runs.ts';
import { systemsCommands } from './commands/systems.ts';
import { technologyCommands } from './commands/technology.ts';
import { toolCommands } from './commands/tools.ts';
import { fields, formatNumber, table } from './render.ts';
import {
  type Command,
  type Context,
  integer,
  list,
  type OptionSpec,
  oneOf,
  required,
  type Values,
} from './shared.ts';

const TASK_OPTIONS: OptionSpec = {
  read: { type: 'string' },
  write: { type: 'string' },
  verify: { type: 'string' },
  repo: { type: 'string' },
  system: { type: 'string' },
  category: { type: 'string' },
  deterministic: { type: 'boolean' },
  repetitive: { type: 'boolean' },
  risk: { type: 'string' },
  'max-tokens': { type: 'string' },
  spec: { type: 'string' },
};

function taskInput(context: Context): CreateTaskInput {
  const { values } = context;
  const repo = list(values.repo);
  const input: CreateTaskInput = {
    ...(context.args.length ? { objective: context.args.join(' ').trim() } : {}),
    read: [...list(values.read), ...repo],
    write: [...list(values.write), ...repo],
    verify: [...list(values.verify), ...repo],
  };
  const systems = list(values.system);
  if (systems.length) input.systemIds = systems;
  const category = oneOf<TaskCategory>(values.category, TASK_CATEGORIES, 'category');
  if (category) input.category = category;
  const risk = oneOf<Risk>(values.risk, ['low', 'medium', 'high', 'critical'], 'risk');
  if (risk) input.risk = risk;
  if (values.deterministic) input.deterministic = true;
  if (values.repetitive) input.repetitive = true;
  const maxTokens = integer(values['max-tokens'], 'max-tokens');
  if (maxTokens !== undefined) input.maxTokens = maxTokens;
  if (typeof values.spec === 'string')
    input.specification = loadSpecification(resolve(context.cwd, values.spec));
  return input;
}

type Assessment = ReturnType<Harness['classify']>;

function renderAssessment(assessment: Assessment): string {
  return fields([
    ['category', assessment.category],
    ['complexity', `T${assessment.tier}`],
    ['repository scope', `R${assessment.repositoryScopeTier}`],
    ['risk', assessment.risk],
    ['confidence', `${assessment.confidence} (${assessment.classificationSource})`],
    ['scope.read', assessment.scope.read],
    ['scope.write', assessment.scope.write],
    ['scope.verify', assessment.scope.verify],
    ['required verification', assessment.requiredVerification],
    ['unknown dependencies', assessment.unknownDependencies],
    ['estimated tokens', assessment.estimatedTotalTokens],
  ]);
}

type Budget = ReturnType<Harness['budget']>;

function renderBudget(budget: Budget): string {
  return fields([
    ['budget', `${budget.id} (${budget.status}${budget.blockedReason ? `: ${budget.blockedReason}` : ''})`],
    ['authorized tokens', budget.maxTokens],
    ['ceiling', budget.ceilingTokens],
    ['consumed (confirmed)', budget.consumedTokens],
    ['uncertain (retained)', budget.uncertainTokens],
    ['reserved (in flight)', budget.reservedTokens],
    ['available', budget.availableTokens],
    [
      `available before ${budget.finalizationReservePercent}% finalization reserve`,
      budget.availableBeforeFinalizationTokens,
    ],
    [
      'model calls',
      budget.maxModelCalls === undefined
        ? budget.modelCalls
        : `${budget.modelCalls} / ${budget.maxModelCalls}`,
    ],
  ]);
}

type Usage = ReturnType<Harness['usage']>;

function renderUsage(label: string) {
  return (rows: Usage) =>
    table(
      [label, 'confirmed', 'uncertain', 'reserved', 'input', 'cached input', 'output', 'model calls'],
      rows.map((row) => [
        row.key,
        row.confirmedTokens,
        row.uncertainTokens,
        row.reservedTokens,
        row.inputTokens,
        row.cachedInputTokens,
        row.outputTokens,
        row.modelCalls,
      ]),
    );
}

const run = promisify(execFile);

async function version(command: string, args: string[]): Promise<string | undefined> {
  try {
    return (await run(command, args, { timeout: 10_000 })).stdout.trim().split('\n')[0];
  } catch {
    return undefined;
  }
}

async function doctor(context: Context) {
  const harness = await context.harness();
  const sqlite = new DatabaseSync(':memory:');
  const sqliteVersion = (sqlite.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v;
  sqlite.close();
  const [git, claude, codex, opencode, agy] = await Promise.all([
    version('git', ['--version']),
    version('claude', ['--version']),
    version('codex', ['--version']),
    version('opencode', ['--version']),
    version('agy', ['--version']),
  ]);
  const workspace = harness.inspectWorkspace();
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const sandbox = await harness.sandboxStatus();
  const supported = process.platform === 'darwin' || process.platform === 'linux';
  return {
    checks: [
      {
        name: 'platform',
        ok: supported,
        detail: supported
          ? `${process.platform} ${process.arch}`
          : `${process.platform} is not supported: HDP runs on macOS and Linux (on Windows, inside WSL)`,
      },
      { name: 'node', ok: nodeMajor >= 26, detail: process.versions.node },
      {
        name: 'sandbox',
        ok: sandbox.available,
        detail: `${sandbox.isolation} (execution.sandbox.mode: ${sandbox.configured}): ${sandbox.detail}${
          sandbox.boundary
            ? ''
            : '. Checks can read what this user can; `os` (macOS) or `container` confine them'
        }`,
      },
      { name: 'sqlite', ok: true, detail: sqliteVersion },
      { name: 'git', ok: git !== undefined, detail: git ?? 'not found' },
      {
        name: 'claude cli',
        ok: claude !== undefined,
        detail: claude ?? 'not found (only needed for the claude-code providers)',
      },
      {
        name: 'codex cli',
        ok: codex !== undefined,
        detail: codex ?? 'not found (only needed for the codex providers)',
      },
      {
        name: 'opencode cli',
        ok: opencode !== undefined,
        detail: opencode ?? 'not found (only needed for the opencode providers)',
      },
      {
        name: 'agy cli (Antigravity)',
        ok: agy !== undefined,
        detail: agy ?? 'not found (only needed for the agy providers)',
      },
    ],
    workspace: { id: workspace.id, mode: workspace.mode, root: workspace.root, stateDir: workspace.stateDir },
    enforcement: workspace.config.enforcement,
    defaultProvider: workspace.config.defaultProvider,
    providers: harness.gateway.providerIds().map((id) => {
      const { governance, capabilities, status } = harness.gateway.describeProvider(id);
      return {
        id,
        admitted: governance.admitted,
        mode: governance.admitted ? governance.mode : null,
        reason: governance.reason,
        missingForStrict: governance.missing,
        fixedOverheadTokens: capabilities.fixedOverheadTokens,
        location: capabilities.location,
        ...(status ? { ready: status.ready, status: status.detail } : {}),
      };
    }),
    notImplementedConfigSections: workspace.config.notImplemented,
    recoveredReservations: harness.recoveredReservations,
  };
}

const CORE_COMMANDS: Record<string, Command> = {
  init: {
    usage:
      'hdp init [--access none|read|write] [--agent claude-code|codex|opencode] [--model provider/model]',
    summary:
      'Resolve the workspace of the current directory; inside a lone repository, infer it without a manifest. With --agent, also leave it ready for that CLI: harness.yaml, a proposed quality profile and the integration.',
    options: {
      access: { type: 'string' },
      agent: { type: 'string' },
      model: { type: 'string' },
      register: { type: 'boolean' },
    },
    async run(context) {
      const harness = await context.harness();
      const agent = oneOf<IntegrationAgent>(context.values.agent, INTEGRATION_AGENTS, 'agent');
      const access =
        oneOf<RepositoryAccess>(context.values.access, ['none', 'read', 'write'], 'access') ??
        (agent ? 'write' : 'read');
      if (harness.workspace.mode === 'single') {
        for (const repository of harness.inspectWorkspace().repositories)
          harness.grantRepositoryAccess(repository.id, access);
      }
      if (!agent) return harness.inspectWorkspace();
      return {
        workspace: harness.inspectWorkspace(),
        setup: harness.integrations.setup(agent, {
          command: HDP_COMMAND,
          personOnly: personOnlyCommands(context),
          register: context.values.register === true,
          ...(typeof context.values.model === 'string' ? { model: context.values.model } : {}),
        }),
      };
    },
    render: ((
      result:
        | ReturnType<Harness['inspectWorkspace']>
        | { workspace: ReturnType<Harness['inspectWorkspace']>; setup: SetupResult },
    ) =>
      'setup' in result
        ? [
            renderWorkspace(result.workspace),
            '',
            `harness.yaml: ${result.setup.config.change}`,
            ...result.setup.integration.files.map((file) => `${file.path}: ${file.change}`),
            '',
            'Next:',
            ...result.setup.next.map((step, index) => `  ${index + 1}. ${step}`),
          ].join('\n')
        : renderWorkspace(result)) as Command['render'],
  },
  doctor: {
    usage: 'hdp doctor',
    summary: 'Check the runtime, tools and the governance mode each provider is admitted in.',
    run: doctor,
    render: ((result: Awaited<ReturnType<typeof doctor>>) =>
      [
        table(
          ['check', 'ok', 'detail'],
          result.checks.map((check) => [check.name, check.ok ? 'yes' : 'NO', check.detail]),
        ),
        '',
        fields([
          ['workspace', `${result.workspace.id} (${result.workspace.mode})`],
          ['state', result.workspace.stateDir],
          ['enforcement', result.enforcement],
          ['default provider', result.defaultProvider],
        ]),
        '',
        table(
          ['provider', 'admitted', 'mode', 'model runs', 'missing for strict', 'reason'],
          result.providers.map((provider) => [
            provider.id,
            provider.admitted ? 'yes' : 'NO',
            provider.mode,
            provider.location === 'local' ? 'here' : 'outside this machine',
            provider.missingForStrict.join(', ') || '-',
            'status' in provider ? `${provider.reason}; ${provider.status}` : provider.reason,
          ]),
        ),
        ...(result.notImplementedConfigSections.length
          ? [
              '',
              `harness.yaml sections not implemented yet: ${result.notImplementedConfigSections.join(', ')}`,
            ]
          : []),
        ...(result.recoveredReservations.length
          ? ['', `recovered ${result.recoveredReservations.length} interrupted reservation(s) as uncertain`]
          : []),
      ].join('\n')) as Command['render'],
  },
  'workspace init': {
    usage: 'hdp workspace init [--id ID]',
    summary: 'Create workspace.yaml in the current directory.',
    options: { id: { type: 'string' } },
    run: (context) => ({
      manifest: initWorkspace(
        context.cwd,
        typeof context.values.id === 'string' ? context.values.id : undefined,
      ),
    }),
    render: ((result: { manifest: string }) => `created ${result.manifest}`) as Command['render'],
  },
  'workspace inspect': {
    usage: 'hdp workspace inspect',
    summary: 'Show the workspace, its repositories and the access granted to you.',
    async run(context) {
      const harness = await context.harness();
      return { ...harness.inspectWorkspace(), lock: await harness.systems.lockStatus() };
    },
    render: renderWorkspace as Command['render'],
  },
  'workspace snapshot': {
    usage: 'hdp workspace snapshot [--repo a,b] [--task TASK] [--kind baseline|candidate]',
    summary: 'Freeze the exact commit and uncommitted content of the readable repositories.',
    options: { repo: { type: 'string' }, task: { type: 'string' }, kind: { type: 'string' } },
    async run(context) {
      const repositoryIds = list(context.values.repo);
      const taskId = typeof context.values.task === 'string' ? context.values.task : undefined;
      const kind = oneOf(context.values.kind, ['baseline', 'candidate'] as const, 'kind');
      return (await context.harness()).createSnapshot({
        ...(repositoryIds.length ? { repositoryIds } : {}),
        ...(taskId ? { taskId } : {}),
        ...(kind ? { kind } : {}),
      });
    },
    render: ((result: Awaited<ReturnType<Harness['createSnapshot']>>) =>
      [
        fields([
          ['snapshot', result.snapshot.id],
          ['hash', result.snapshot.snapshotHash],
        ]),
        '',
        table(
          ['repository', 'commit', 'role', 'uncommitted content'],
          Object.entries(result.snapshot.repositories).map(([id, entry]) => [
            id,
            entry.commitOid,
            entry.role,
            entry.overlayDigest ?? 'clean',
          ]),
        ),
        ...(result.skipped.length
          ? ['', 'not included:', ...result.skipped.map((item) => `  ${item.repositoryId}: ${item.reason}`)]
          : []),
      ].join('\n')) as Command['render'],
  },
  'repo add': {
    usage: 'hdp repo add <path> [--id ID] [--access none|read,write,index]',
    summary: 'Register a local repository. Read access is granted unless --access says otherwise.',
    options: { id: { type: 'string' }, access: { type: 'string' } },
    async run(context) {
      const access = accessList(context.values.access, ['none', 'read', 'write', 'index', 'materialize']);
      return (await context.harness()).addRepository({
        path: resolve(context.cwd, required(context.args[0], 'the repository path')),
        ...(typeof context.values.id === 'string' ? { id: context.values.id } : {}),
        ...(access.length ? { access } : {}),
      });
    },
    render: ((result: { id: string; identity: string }) =>
      `registered ${result.id} (${result.identity})`) as Command['render'],
  },
  'repo grant': {
    usage: 'hdp repo grant <repository> --access read,write,index,materialize,publish',
    summary:
      'Grant yourself permissions on a registered repository. Each one is separate; write includes read.',
    options: { access: { type: 'string' } },
    async run(context) {
      const harness = await context.harness();
      const id = required(context.args[0], 'the repository id');
      const access = accessList(context.values.access, ['read', 'write', 'index', 'materialize', 'publish']);
      if (access.length === 0) throw new HdpError('usage', 'missing --access');
      harness.grantRepositoryAccess(id, access);
      return harness.inspectWorkspace().repositories.find((repository) => repository.id === id);
    },
    render: ((result: { id: string; access: string[] }) =>
      `${result.id}: ${result.access.join(', ')}`) as Command['render'],
  },
  'repo revoke': {
    usage: 'hdp repo revoke <repository> --access read,write,index,materialize,publish',
    summary:
      'Take back permissions on a repository. Taking read back takes write with it; the grants stay on record as revoked.',
    options: { access: { type: 'string' } },
    async run(context) {
      const harness = await context.harness();
      const id = required(context.args[0], 'the repository id');
      const access = accessList(context.values.access, ['read', 'write', 'index', 'materialize', 'publish']);
      if (access.length === 0) throw new HdpError('usage', 'missing --access');
      const revoked = harness.revokeRepositoryAccess(id, access);
      const repository = harness.inspectWorkspace().repositories.find((item) => item.id === id);
      return { id, revoked: revoked.map((grant) => grant.action).sort(), access: repository?.access ?? [] };
    },
    render: ((result: { id: string; revoked: string[]; access: string[] }) =>
      [
        result.revoked.length
          ? `${result.id}: revoked ${result.revoked.join(', ')}`
          : `${result.id}: nothing to revoke`,
        `still granted: ${result.access.join(', ') || '(nothing)'}`,
      ].join('\n')) as Command['render'],
  },
  'grant list': {
    usage: 'hdp grant list [--all]',
    summary: 'Grants in force in this workspace. --all includes the ones that were revoked.',
    options: { all: { type: 'boolean' } },
    run: async (context) => (await context.harness()).grants({ all: context.values.all === true }),
    render: ((grants: ReturnType<Harness['grants']>) =>
      table(
        ['id', 'principal', 'action', 'resource', 'granted by', 'created', 'revoked'],
        grants.map((grant) => [
          grant.id,
          `${grant.principalKind}:${grant.principalId}`,
          grant.action,
          grant.resource,
          grant.grantedBy,
          grant.createdAt,
          grant.revokedAt ?? '',
        ]),
      )) as Command['render'],
  },
  'grant revoke': {
    usage: 'hdp grant revoke <GRANT-ID>',
    summary: 'Take back one grant by its id (see `hdp grant list`). It stays on record as revoked.',
    run: async (context) => (await context.harness()).revokeGrant(required(context.args[0], 'the grant id')),
    render: ((grant: ReturnType<Harness['revokeGrant']>) =>
      `revoked ${grant.action} on ${grant.resource} for ${grant.principalKind}:${grant.principalId}`) as Command['render'],
  },
  'repo discover': {
    usage: 'hdp repo discover [directory]',
    summary: 'List Git repositories under a directory. Nothing is registered and no access is granted.',
    run: async (context) =>
      (await context.harness()).discoverRepositories(resolve(context.cwd, context.args[0] ?? '.')),
    render: ((result: { path: string; registeredAs?: string }[]) =>
      table(
        ['path', 'registered as'],
        result.map((item) => [
          relative(process.cwd(), item.path) || '.',
          item.registeredAs ?? '(not registered)',
        ]),
      )) as Command['render'],
  },
  'task classify': {
    usage: 'hdp task classify <objective> [--repo a | --read a --write b --verify c] [--deterministic] ...',
    summary: 'Classify a task with rules only: zero inferences, nothing stored.',
    options: TASK_OPTIONS,
    run: async (context) => (await context.harness()).classify(taskInput(context)),
    render: renderAssessment as Command['render'],
  },
  'task create': {
    usage: 'hdp task create <objective> [--repo a | --read a --write b --verify c] [--max-tokens N] ...',
    summary: 'Create a task: approve its scope, classify it and allocate its budget.',
    options: TASK_OPTIONS,
    run: async (context) => (await context.harness()).createTask(taskInput(context)),
    render: ((result: Awaited<ReturnType<Harness['createTask']>>) =>
      [
        `created ${result.task.id}`,
        '',
        renderAssessment(result.task.assessment),
        '',
        renderBudget(result.budget),
        ...result.notes.map((note) => `\nnote: ${note}`),
      ].join('\n')) as Command['render'],
  },
  'task show': {
    usage: 'hdp task show <TASK>',
    summary: 'Show a task contract and its assessment.',
    run: async (context) => (await context.harness()).getTask(required(context.args[0], 'the task id')),
    render: ((task: ReturnType<Harness['getTask']>) =>
      [
        fields([
          ['task', `${task.id} (${task.status})`],
          ['objective', task.contract.objective],
        ]),
        '',
        renderAssessment(task.assessment),
      ].join('\n')) as Command['render'],
  },
  'task list': {
    usage: 'hdp task list',
    summary: 'List tasks of this workspace.',
    run: async (context) => (await context.harness()).listTasks(),
    render: ((tasks: ReturnType<Harness['listTasks']>) =>
      table(
        ['task', 'status', 'T', 'R', 'risk', 'objective'],
        tasks.map((task) => [
          task.id,
          task.status,
          `T${task.assessment.tier}`,
          `R${task.assessment.repositoryScopeTier}`,
          task.assessment.risk,
          task.contract.objective.slice(0, 60),
        ]),
      )) as Command['render'],
  },
  'task estimate': {
    usage: 'hdp task estimate <TASK>',
    summary: 'Show the token estimate and limits of a task.',
    run: async (context) => (await context.harness()).estimateTask(required(context.args[0], 'the task id')),
  },
  'task cancel': {
    usage: 'hdp task cancel <TASK>',
    summary: 'Cancel a task: no further inference is admitted for it.',
    run: async (context) => (await context.harness()).cancelTask(required(context.args[0], 'the task id')),
    render: ((task: { id: string; status: string }) => `${task.id}: ${task.status}`) as Command['render'],
  },
  infer: {
    usage:
      'hdp infer --task TASK (--prompt TEXT | --prompt-file FILE) [--system TEXT] [--phase P] [--max-output-tokens N] [--provider ID] [--model M] [--repo ID] [--context]',
    summary: 'Run one governed inference for a task: reserve, call, settle.',
    options: {
      task: { type: 'string' },
      prompt: { type: 'string' },
      'prompt-file': { type: 'string' },
      system: { type: 'string' },
      phase: { type: 'string' },
      'max-output-tokens': { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
      repo: { type: 'string' },
      context: { type: 'boolean' },
    },
    async run(context) {
      const { values } = context;
      const prompt =
        typeof values.prompt === 'string'
          ? values.prompt
          : typeof values['prompt-file'] === 'string'
            ? readFileSync(resolve(context.cwd, values['prompt-file']), 'utf8')
            : undefined;
      const phase = oneOf<Phase>(values.phase, PHASES, 'phase');
      const maxOutputTokens = integer(values['max-output-tokens'], 'max-output-tokens');
      const taskId = required(typeof values.task === 'string' ? values.task : undefined, '--task');
      const harness = await context.harness();
      const controller = new AbortController();
      process.once('SIGINT', () => controller.abort());
      const result = await harness.infer(
        {
          taskId,
          prompt: required(prompt, '--prompt or --prompt-file'),
          ...(typeof values.system === 'string' ? { system: values.system } : {}),
          ...(phase ? { phase } : {}),
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
          ...(typeof values.provider === 'string' ? { provider: values.provider } : {}),
          ...(typeof values.model === 'string' ? { model: values.model } : {}),
          ...(typeof values.repo === 'string' ? { repositoryId: values.repo } : {}),
          ...(values.context === true ? { context: true } : {}),
        },
        controller.signal,
      );
      return { ...result, budget: harness.budget(taskId) };
    },
    render: ((result: Awaited<ReturnType<Harness['infer']>> & { budget: Budget }) =>
      [
        result.text,
        '',
        fields([
          ['provider', `${result.provider} / ${result.model} (${result.mode})`],
          [
            'tokens',
            `${formatNumber(result.usage.tokens.totalTokens)} total = ${formatNumber(result.usage.tokens.totalInputTokens)} input + ${formatNumber(result.usage.tokens.outputTokens)} output (${result.usage.tokens.precision})`,
          ],
          ['cached input', result.usage.tokens.cacheReadTokens + result.usage.tokens.cacheWriteTokens],
          ['model calls', result.usage.modelCalls],
          ['overrun', result.overrun ? 'YES: real usage exceeded the reservation' : 'no'],
          ['budget available', result.budget.availableTokens],
        ]),
      ].join('\n')) as Command['render'],
  },
  'budget show': {
    usage: 'hdp budget show <TASK>',
    summary: 'Show the budget of a task: confirmed, uncertain, reserved and available tokens.',
    run: async (context) => (await context.harness()).budget(required(context.args[0], 'the task id')),
    render: renderBudget as Command['render'],
  },
  'budget explain': {
    usage: 'hdp budget explain <TASK>',
    summary: 'Explain where a task budget comes from and how it was spent, by phase.',
    async run(context) {
      const harness = await context.harness();
      const taskId = required(context.args[0], 'the task id');
      return {
        estimate: harness.estimateTask(taskId),
        budget: harness.budget(taskId),
        byPhase: harness.usage('phase', taskId),
      };
    },
    render: ((result: { estimate: ReturnType<Harness['estimateTask']>; budget: Budget; byPhase: Usage }) =>
      [
        fields([
          [
            'classification',
            `${result.estimate.tier} / ${result.estimate.repositoryScopeTier} / risk ${result.estimate.risk}`,
          ],
          ['tier ceiling', result.estimate.tierCeilingTokens],
          ['basis', result.estimate.basis],
        ]),
        '',
        renderBudget(result.budget),
        '',
        renderUsage('phase')(result.byPhase),
      ].join('\n')) as Command['render'],
  },
  'budget history': {
    usage: 'hdp budget history <TASK>',
    summary: 'List every reservation of a task and how it ended.',
    run: async (context) => (await context.harness()).budgetHistory(required(context.args[0], 'the task id')),
    render: ((rows: ReturnType<Harness['budgetHistory']>) =>
      table(
        [
          'created',
          'phase',
          'provider',
          'mode',
          'status',
          'reserved',
          'charged',
          'calls',
          'precision',
          'note',
        ],
        rows.map((row) => [
          row.createdAt,
          row.phase,
          row.provider,
          row.mode,
          row.status,
          row.reservedTokens,
          row.chargedTokens,
          row.modelCalls,
          row.precision,
          row.uncertainReason,
        ]),
      )) as Command['render'],
  },
  'budget expand': {
    usage: 'hdp budget expand <TASK> --tokens N --reason TEXT [--authorize-beyond-ceiling]',
    summary: 'Raise the authorized limit of a task. Beyond its ceiling it needs the explicit flag.',
    options: {
      tokens: { type: 'string' },
      reason: { type: 'string' },
      'authorize-beyond-ceiling': { type: 'boolean' },
    },
    async run(context) {
      const tokens = integer(context.values.tokens, 'tokens');
      if (tokens === undefined) throw new HdpError('usage', 'missing --tokens');
      return (await context.harness()).expandBudget(required(context.args[0], 'the task id'), tokens, {
        reason: required(
          typeof context.values.reason === 'string' ? context.values.reason : undefined,
          '--reason',
        ),
        authorizeBeyondCeiling: context.values['authorize-beyond-ceiling'] === true,
      });
    },
    render: renderBudget as Command['render'],
  },
  'budget unblock': {
    usage: 'hdp budget unblock <TASK> --reason TEXT',
    summary:
      'Open a budget that an incident blocked, once a person has looked at it. A budget over its limit is raised first (`hdp budget expand`).',
    options: { reason: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).unblockBudget(
        required(context.args[0], 'the task id'),
        required(typeof context.values.reason === 'string' ? context.values.reason : undefined, '--reason'),
      ),
    render: renderBudget as Command['render'],
  },
  'tokens by-repository': {
    usage: 'hdp tokens by-repository',
    summary: 'Token usage grouped by the repository each inference was attributed to.',
    run: async (context) => (await context.harness()).usage('repository'),
    render: renderUsage('repository') as Command['render'],
  },
  'tokens by-task': {
    usage: 'hdp tokens by-task',
    summary: 'Token usage grouped by task.',
    run: async (context) => (await context.harness()).usage('task'),
    render: renderUsage('task') as Command['render'],
  },
  'tokens by-phase': {
    usage: 'hdp tokens by-phase [--task TASK]',
    summary: 'Token usage grouped by phase (harness tax attribution).',
    options: { task: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).usage(
        'phase',
        typeof context.values.task === 'string' ? context.values.task : undefined,
      ),
    render: renderUsage('phase') as Command['render'],
  },
  audit: {
    usage: 'hdp audit [--task TASK] [--type a,b] [--limit N]',
    summary: 'Show the append-only journal of decisions, reservations and inferences.',
    options: { task: { type: 'string' }, type: { type: 'string' }, limit: { type: 'string' } },
    async run(context) {
      const types = list(context.values.type) as EventType[];
      const limit = integer(context.values.limit, 'limit');
      return (await context.harness()).audit({
        ...(typeof context.values.task === 'string' ? { taskId: context.values.task } : {}),
        ...(types.length ? { types } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    },
    render: ((events: ReturnType<Harness['audit']>) =>
      table(
        ['seq', 'time', 'type', 'principal', 'task', 'detail'],
        events.map((event) => [
          event.sequence,
          event.occurredAt,
          event.type,
          event.principalId,
          event.taskId,
          JSON.stringify(event.payload),
        ]),
      )) as Command['render'],
  },
  'eval run': {
    usage: `hdp eval run baseline|${BENCHMARKS.join('|')} [--provider ID] [--model M] [--task a,b] [--repetitions N] [--without setting,...] [--sizes 1,5,10]`,
    summary: `Measure: ${BASELINE_SCENARIOS.length} fixed scenarios through the gateway (baseline), tasks solved and what they cost (efficiency), the same task with 1 to 100 repositories (scalability), dependency decisions on dated fixtures (technology).`,
    options: {
      provider: { type: 'string' },
      model: { type: 'string' },
      task: { type: 'string' },
      repetitions: { type: 'string' },
      without: { type: 'string' },
      sizes: { type: 'string' },
    },
    async run(context) {
      // The benchmarks build workspaces of their own; only the baseline measures this one.
      if (context.args[0] !== 'baseline') return runBenchmark(context.args[0], context);
      return runBaseline(await context.harness(), {
        ...(typeof context.values.provider === 'string' ? { provider: context.values.provider } : {}),
        ...(typeof context.values.model === 'string' ? { model: context.values.model } : {}),
      });
    },
    exitCode: ((result: Awaited<ReturnType<typeof runBaseline>> | BenchmarkResult) =>
      'benchmark' in result ? benchmarkExitCode(result) : 0) as Command['exitCode'],
    render: ((report: Awaited<ReturnType<typeof runBaseline>> | BenchmarkResult) =>
      'benchmark' in report
        ? renderBenchmark(report)
        : [
            fields([
              ['provider', report.provider],
              ['registered repositories', report.registeredRepositories],
              ['charged tokens', report.totals.chargedTokens],
              ['failed scenarios', report.totals.failed],
            ]),
            '',
            table(
              [
                'scenario',
                'status',
                'mode',
                'estimated input',
                'input',
                'cached',
                'output',
                'total',
                'calls',
                'precision',
                'overrun',
              ],
              report.scenarios.map((scenario) => [
                scenario.id,
                scenario.status,
                scenario.mode,
                scenario.estimatedInputTokens,
                scenario.totalInputTokens,
                scenario.cachedInputTokens,
                scenario.outputTokens,
                scenario.totalTokens,
                scenario.modelCalls,
                scenario.precision,
                scenario.overrun === undefined ? '-' : scenario.overrun ? 'YES' : 'no',
              ]),
            ),
            ...report.scenarios
              .filter((scenario) => scenario.error)
              .map((scenario) => `\n${scenario.id} failed: ${scenario.error}`),
            '',
            ...report.notes.map((note) => `note: ${note}`),
            ...(report.path ? [`report: ${report.path}`] : []),
          ].join('\n')) as Command['render'],
  },
};

const COMMANDS: Record<string, Command> = {
  ...CORE_COMMANDS,
  ...assuranceCommands,
  ...systemsCommands,
  ...technologyCommands,
  ...contextCommands,
  ...runCommands,
  ...toolCommands,
  ...coordinationCommands,
  ...extensionCommands,
  ...lifecycleCommands,
  ...learningCommands,
  ...metaCommands,
  ...integrationCommands,
  ...chatCommands,
};

function accessList(
  value: string | boolean | undefined,
  allowed: readonly RepositoryAccess[],
): RepositoryAccess[] {
  const items = list(value);
  for (const item of items) {
    if (!allowed.includes(item as RepositoryAccess)) {
      throw new HdpError('usage', `--access accepts: ${allowed.join(', ')}`);
    }
  }
  return items as RepositoryAccess[];
}

type Workspace = ReturnType<Harness['inspectWorkspace']> & { lock?: { locked: boolean; drift: string[] } };

function renderWorkspace(workspace: Workspace): string {
  return [
    fields([
      ['workspace', `${workspace.id} (${workspace.mode})`],
      ['root', workspace.root],
      ['manifest', workspace.manifestPath],
      ['state', workspace.stateDir],
      ['systems', workspace.systems],
      ['enforcement', workspace.config.enforcement],
      ['default provider', workspace.config.defaultProvider],
    ]),
    '',
    table(
      ['repository', 'path', 'on disk', 'your access', 'systems'],
      workspace.repositories.map((repository) => [
        repository.id,
        repository.path,
        repository.materialized ? 'yes' : 'no',
        repository.access.join(', ') || 'none',
        repository.systems.join(', '),
      ]),
    ),
    ...(workspace.lock?.locked
      ? [
          '',
          workspace.lock.drift.length ? 'workspace.lock is out of date:' : 'workspace.lock is in sync',
          ...workspace.lock.drift.map((item) => `  - ${item}`),
        ]
      : []),
  ].join('\n');
}

function help(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length));
  return [
    'hdp — Harness Development Platform',
    '',
    'Usage: hdp <command> [options]   Global options: --json, --cwd DIR, --help',
    '',
    ...Object.entries(COMMANDS).map(([name, command]) => `  ${name.padEnd(width)}  ${command.summary}`),
  ].join('\n');
}

function findCommand(words: string[]): { name: string; command: Command; rest: string[] } | undefined {
  for (const length of [2, 1]) {
    const name = words.slice(0, length).join(' ');
    const command = COMMANDS[name];
    if (command && words.length >= length) return { name, command, rest: words.slice(length) };
  }
  return undefined;
}

export async function main(argv: string[]): Promise<number> {
  const json = argv.includes('--json');
  let harness: Harness | undefined;
  try {
    // Command words are the leading positionals; skip the value of a global `--cwd DIR`.
    const cwdIndex = argv.indexOf('--cwd');
    const words = argv.filter(
      (arg, index) => !arg.startsWith('-') && (cwdIndex < 0 || index !== cwdIndex + 1),
    );
    const found = findCommand(words);
    if (!found || argv.includes('--help') || argv.includes('-h')) {
      console.log(found ? `${found.command.usage}\n\n${found.command.summary}` : help());
      return found || argv.length === 0 || argv.includes('--help') || argv.includes('-h')
        ? 0
        : EXIT_CODES.usage;
    }
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: argv,
        options: { ...found.command.options, json: { type: 'boolean' }, cwd: { type: 'string' } },
        allowPositionals: true,
        strict: true,
      });
    } catch (error) {
      throw new HdpError('usage', `${(error as Error).message}\nusage: ${found.command.usage}`);
    }
    const values = parsed.values as Values;
    const cwd = resolve(typeof values.cwd === 'string' ? values.cwd : process.cwd());
    const commandWords = found.name.split(' ').length;
    const context: Context = {
      cwd,
      args: parsed.positionals.slice(commandWords),
      values,
      commands: Object.keys(COMMANDS),
      harness: async () => {
        harness ??= await createHarness({ cwd, tolerant: found.command.diagnostic === true });
        return harness;
      },
    };
    const result = await found.command.run(context);
    // A command that owns the output stream (a server) returns nothing to print.
    if (result === undefined) return 0;
    if (json) console.log(JSON.stringify(result, null, 2));
    else
      console.log(
        found.command.render
          ? (found.command.render as (value: unknown) => string)(result)
          : JSON.stringify(result, null, 2),
      );
    return found.command.exitCode?.(result as never) ?? 0;
  } catch (error) {
    const hdpError =
      error instanceof HdpError
        ? error
        : new HdpError('internal', error instanceof Error ? (error.stack ?? error.message) : String(error));
    if (json)
      console.log(
        JSON.stringify(
          { error: { code: hdpError.code, message: hdpError.message, details: hdpError.details } },
          null,
          2,
        ),
      );
    else {
      console.error(`error[${hdpError.code}]: ${hdpError.message}`);
      const issues = hdpError.details.issues;
      if (Array.isArray(issues)) for (const issue of issues) console.error(`  - ${issue}`);
    }
    return EXIT_CODES[hdpError.code];
  } finally {
    harness?.close();
  }
}
