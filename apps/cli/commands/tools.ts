// Commands for tools outside the model: connections, discovery, calls, Code Mode, the
// journal of external operations, knowledge sources and snippets.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { HdpError, type OperationStatus } from '../../../core/contracts/index.ts';
import { createHarness, type Harness } from '../../../platform/harness-factory/index.ts';
import { serveMcp, serveSession } from '../../mcp-server/index.ts';
import { fields, table } from '../render.ts';
import { type Command, type Context, integer, list, oneOf, required, text } from '../shared.ts';

type Tools = Harness['tools'];

const actor = (context: Context) => {
  const taskId = text(context.values.task);
  return { ...(taskId ? { taskId } : {}), ...(context.values['as-agent'] ? { agentId: 'agent:cli' } : {}) };
};

function jsonOption(context: Context, name: string): unknown {
  const value = text(context.values[name]);
  if (value === undefined) return {};
  try {
    return JSON.parse(
      value.startsWith('@') ? readFileSync(resolve(context.cwd, value.slice(1)), 'utf8') : value,
    );
  } catch (error) {
    throw new HdpError('usage', `--${name} is not valid JSON (${(error as Error).message})`);
  }
}

const ACTOR_OPTIONS = { task: { type: 'string' }, 'as-agent': { type: 'boolean' } } as const;

const renderCall = (result: Awaited<ReturnType<Tools['call']>>) =>
  [
    fields([
      ['tool', result.toolId],
      [
        'status',
        result.ok
          ? result.replayed
            ? 'ok (recorded result; not executed again)'
            : 'ok'
          : `failed: ${result.error}`,
      ],
      ['operation', result.operationId ?? null],
      [
        'result',
        `${result.result.bytes} bytes${result.result.truncated ? `, compacted to ~${result.result.estimatedTokens} tokens` : ''}`,
      ],
      ['artifact', result.result.artifact],
    ]),
    '',
    typeof result.result.view === 'string' ? result.result.view : JSON.stringify(result.result.view, null, 2),
    ...(result.result.truncated
      ? [
          '',
          `left out: ${
            Object.entries(result.result.omitted)
              .map(([path, count]) => `${path} (${count})`)
              .join(', ') || 'unselected fields'
          }`,
        ]
      : []),
  ].join('\n');

const renderRun = (
  result: Awaited<ReturnType<Tools['execute']>> | Awaited<ReturnType<Tools['runSnippet']>>,
) =>
  [
    fields([
      ['status', `${result.status}${result.error ? `: ${result.error}` : ''}`],
      [
        'tool calls',
        `${result.calls}${result.failedCalls.length ? ` (${result.failedCalls.length} failed)` : ''}`,
      ],
      ['isolation', result.isolation],
      ['artifact', result.result?.artifact ?? null],
    ]),
    ...(result.logs.length ? ['', ...result.logs.map((line) => `log: ${line}`)] : []),
    ...(result.result
      ? [
          '',
          typeof result.result.view === 'string'
            ? result.result.view
            : JSON.stringify(result.result.view, null, 2),
        ]
      : []),
  ].join('\n');

const runExit = (result: { status: string }) => (result.status === 'completed' ? 0 : 10);

const renderSnippet = (snippet: ReturnType<Tools['approveSnippet']>) =>
  fields([
    ['snippet', `${snippet.id} v${snippet.version} — ${snippet.status.toUpperCase()}`],
    ['tools', Object.keys(snippet.tools).join(', ')],
    ['effects', snippet.sideEffects],
    [
      'fixtures',
      snippet.evaluation
        ? `${snippet.evaluation.results.filter((r) => r.passed).length} of ${snippet.fixtures.length} passed`
        : `${snippet.fixtures.length}, not evaluated`,
    ],
    ['approved by', snippet.approvedBy ?? null],
    ['invalidated', snippet.invalidatedBecause ?? null],
  ]);

export const toolCommands: Record<string, Command> = {
  connect: {
    usage: 'hdp connect <manifest.yaml | docs-directory>',
    summary:
      'Connect a CLI tool, an OpenAPI connection, an MCP server or a folder of documents. You approve what the manifest says now.',
    run: async (context) =>
      (await context.harness()).tools.add(
        resolve(context.cwd, required(context.args[0], 'the manifest path')),
      ),
    render: ((
      result: Record<string, unknown> & {
        tools?: { added: string[]; unavailable: { id: string; reason: string }[] };
        candidates?: string[];
      },
    ) =>
      [
        'connection' in result
          ? fields([
              ['connection', `${result.connection} (${result.kind})`],
              ['tools registered', result.registered],
              ['permissions it asks for', (result.requestedPermissions as string[]).join(', ') || null],
              [
                'operations not exposed',
                result.candidates ? result.candidates.length - (result.registered as number) : undefined,
              ],
            ])
          : fields([
              ['knowledge source', result.source],
              ['path', result.path],
              ['excerpts', result.chunks],
              ['may go to an external model', result.allowExternalModel ? 'yes' : 'no'],
            ]),
        ...(result.tools?.unavailable.length
          ? ['', ...result.tools.unavailable.map((item) => `cannot be called: ${item.id} — ${item.reason}`)]
          : []),
      ].join('\n')) as Command['render'],
  },
  connections: {
    usage: 'hdp connections',
    summary: 'List connections, who approved each and how many tools it registers.',
    run: async (context) => (await context.harness()).tools.connections(),
    render: ((rows: ReturnType<Tools['connections']>) =>
      table(
        ['connection', 'kind', 'tools', 'approved by', 'approved at'],
        rows.map((row) => [row.id, row.kind, row.tools, row.approvedBy, row.approvedAt]),
      )) as Command['render'],
  },
  disconnect: {
    usage: 'hdp disconnect <connection>',
    summary: 'Remove a connection and its tools. Snippets that used them stop being reusable.',
    run: async (context) =>
      (await context.harness()).tools.disconnect(required(context.args[0], 'the connection id')),
  },
  'tools refresh': {
    usage: 'hdp tools refresh <connection>',
    summary: 'Read again what a connection offers; a changed schema invalidates what depended on it.',
    run: async (context) =>
      (await context.harness()).tools.refresh(required(context.args[0], 'the connection id')),
  },
  'tools search': {
    usage: 'hdp tools search <need> [--limit N] [--task ID --as-agent]',
    summary:
      'Find tools for a need without loading their schemas. With --as-agent: only what the agent of the task may call.',
    options: { limit: { type: 'string' }, ...ACTOR_OPTIONS },
    async run(context) {
      const limit = integer(context.values.limit, 'limit');
      return (await context.harness()).tools.search(context.args.join(' '), {
        ...actor(context),
        ...(limit ? { limit } : {}),
      });
    },
    render: ((result: ReturnType<Tools['search']>) =>
      [
        `${result.matches.length} shown of ${result.registered} registered`,
        '',
        table(
          ['tool', 'effects', 'category', 'you may call', 'description'],
          result.matches.map((match) => [
            match.id,
            match.sideEffects,
            match.category,
            match.authorized ? 'yes' : 'no',
            match.description,
          ]),
        ),
      ].join('\n')) as Command['render'],
  },
  'tools describe': {
    usage: 'hdp tools describe <tool> [--task ID --as-agent]',
    summary: 'Schema, effects and permissions of one tool.',
    options: ACTOR_OPTIONS,
    run: async (context) =>
      (await context.harness()).tools.describe(required(context.args[0], 'the tool id'), actor(context)),
  },
  'tools call': {
    usage:
      "hdp tools call <tool> [--input '{...}' | --input @file.json] [--fields a,b] [--task ID --as-agent]",
    summary:
      'Call one tool. The input is validated before the provider sees it; a large result is compacted and kept whole as an artifact.',
    options: { input: { type: 'string' }, fields: { type: 'string' }, ...ACTOR_OPTIONS },
    async run(context) {
      const fieldList = list(context.values.fields);
      return (await context.harness()).tools.call(
        required(context.args[0], 'the tool id'),
        jsonOption(context, 'input'),
        {
          ...actor(context),
          ...(fieldList.length ? { fields: fieldList } : {}),
        },
      );
    },
    render: renderCall as Command['render'],
    exitCode: ((result: { ok: boolean }) => (result.ok ? 0 : 9)) as Command['exitCode'],
  },
  'tools grant': {
    usage: 'hdp tools grant <TASK> [--tools PATTERN] [--knowledge SOURCE]',
    summary:
      'Let the agent of a task call the tools a pattern names (e.g. crm.*) or read a knowledge source.',
    options: { tools: { type: 'string' }, knowledge: { type: 'string' } },
    async run(context) {
      const tools = text(context.values.tools);
      const knowledge = text(context.values.knowledge);
      return (await context.harness()).tools.grant(required(context.args[0], 'the task id'), {
        ...(tools ? { tools } : {}),
        ...(knowledge ? { knowledge } : {}),
      });
    },
    render: ((result: { taskId: string; granted: string[] }) =>
      `${result.taskId}: ${result.granted.join('; ')}`) as Command['render'],
  },
  'tools artifact': {
    usage: 'hdp tools artifact <digest> [--offset N] [--limit N]',
    summary: 'Read a stored tool result back, a page at a time, if you may call the tool it came from.',
    options: { offset: { type: 'string' }, limit: { type: 'string' }, ...ACTOR_OPTIONS },
    async run(context) {
      const offset = integer(context.values.offset, 'offset');
      const limit = integer(context.values.limit, 'limit');
      return (await context.harness()).tools.readArtifact(required(context.args[0], 'the artifact digest'), {
        ...actor(context),
        ...(offset !== undefined ? { offset } : {}),
        ...(limit ? { limit } : {}),
      });
    },
    render: ((result: ReturnType<Tools['readArtifact']>) => result.text) as Command['render'],
  },
  'code run': {
    usage: 'hdp code run <program.js> --tools a,b [--task ID --as-agent]',
    summary:
      'Run a program that composes tools, isolated. Each call it makes is authorized like a direct call. Exit 0 only if it completed.',
    options: { tools: { type: 'string' }, ...ACTOR_OPTIONS },
    async run(context) {
      const program = readFileSync(
        resolve(context.cwd, required(context.args[0], 'the program file')),
        'utf8',
      );
      const { value: _value, ...result } = await (await context.harness()).tools.execute(program, {
        ...actor(context),
        toolIds: list(context.values.tools),
      });
      return result;
    },
    render: renderRun as Command['render'],
    exitCode: runExit as Command['exitCode'],
  },
  journal: {
    usage: 'hdp journal [--task ID] [--status intended|succeeded|failed|uncertain]',
    summary: 'Operations with an effect outside HDP: what was intended, what happened, what is in doubt.',
    options: { task: { type: 'string' }, status: { type: 'string' } },
    async run(context) {
      const taskId = text(context.values.task);
      const status = oneOf(
        context.values.status,
        ['intended', 'succeeded', 'failed', 'uncertain'] as const,
        'status',
      ) as OperationStatus | undefined;
      return (await context.harness()).tools.operations({
        ...(taskId ? { taskId } : {}),
        ...(status ? { status } : {}),
      });
    },
    render: ((rows: ReturnType<Tools['operations']>) =>
      table(
        ['operation', 'tool', 'status', 'attempts', 'task', 'external ref', 'note'],
        rows.map((row) => [
          row.id,
          row.toolId,
          row.status === 'intended' ? 'in flight or interrupted' : row.status,
          row.attempts,
          row.taskId,
          row.externalRef,
          row.error,
        ]),
      )) as Command['render'],
  },
  'journal resolve': {
    usage: 'hdp journal resolve <OPERATION> --succeeded | --failed [--note TEXT]',
    summary: 'State how an in-doubt operation ended, after checking at the provider. HDP never guesses.',
    options: { succeeded: { type: 'boolean' }, failed: { type: 'boolean' }, note: { type: 'string' } },
    async run(context) {
      if (Boolean(context.values.succeeded) === Boolean(context.values.failed))
        throw new HdpError('usage', 'give exactly one of --succeeded or --failed');
      return (await context.harness()).tools.resolveOperation(
        required(context.args[0], 'the operation id'),
        context.values.succeeded ? 'succeeded' : 'failed',
        text(context.values.note) ?? '',
      );
    },
    render: ((row: { id: string; status: string }) => `${row.id}: ${row.status}`) as Command['render'],
  },
  'knowledge add': {
    usage: 'hdp knowledge add <directory | manifest.yaml>',
    summary:
      'Register documents as reference material. By default they are not sent to a model outside this machine.',
    run: async (context) =>
      (await context.harness()).tools.addKnowledge(
        resolve(context.cwd, required(context.args[0], 'the path')),
      ),
  },
  'knowledge list': {
    usage: 'hdp knowledge list',
    summary: 'Knowledge sources, their classification and when each was indexed.',
    run: async (context) => (await context.harness()).tools.knowledgeSources(),
    render: ((rows: ReturnType<Tools['knowledgeSources']>) =>
      table(
        ['source', 'excerpts', 'classification', 'external model', 'indexed at', 'path'],
        rows.map((row) => [
          row.id,
          row.chunks,
          row.classification,
          row.allowExternalModel ? 'allowed' : 'no',
          row.indexedAt,
          row.path,
        ]),
      )) as Command['render'],
  },
  'knowledge search': {
    usage: 'hdp knowledge search <question> [--limit N] [--for-external-model] [--task ID --as-agent]',
    summary:
      'Excerpts that match a question, with source, lines and digest. Sources closed to external models are withheld when asked for one.',
    options: { limit: { type: 'string' }, 'for-external-model': { type: 'boolean' }, ...ACTOR_OPTIONS },
    async run(context) {
      const limit = integer(context.values.limit, 'limit');
      return (await context.harness()).tools.searchKnowledge(context.args.join(' '), {
        ...actor(context),
        ...(limit ? { limit } : {}),
        ...(context.values['for-external-model'] ? { externalModel: true } : {}),
      });
    },
    render: ((result: ReturnType<Tools['searchKnowledge']>) =>
      [
        ...result.results.map(
          (item) =>
            `## ${item.heading} — ${item.source}:${item.path}:${item.lines} (${item.authority})\n${item.text}`,
        ),
        ...(result.results.length === 0 ? ['(nothing matched)'] : []),
        ...(result.withheld ? [`${result.withheld} excerpt(s) withheld: ${result.withheldBecause}`] : []),
      ].join('\n\n')) as Command['render'],
  },
  'snippets list': {
    usage: 'hdp snippets list',
    summary: 'Reusable programs, their state and what they depend on.',
    run: async (context) => (await context.harness()).tools.listSnippets(),
    render: ((rows: ReturnType<Tools['listSnippets']>) =>
      table(
        ['snippet', 'version', 'status', 'effects', 'tools', 'note'],
        rows.map((row) => [
          row.id,
          row.version,
          row.status,
          row.sideEffects,
          Object.keys(row.tools).join(', '),
          row.invalidatedBecause,
        ]),
      )) as Command['render'],
  },
  'snippets propose': {
    usage: 'hdp snippets propose <snippet.yaml>',
    summary:
      'Propose a program for reuse: id, description, program, tools and fixtures (input and expected result).',
    options: ACTOR_OPTIONS,
    async run(context) {
      const path = resolve(context.cwd, required(context.args[0], 'the snippet file'));
      const raw = parseYaml(readFileSync(path, 'utf8')) as {
        id?: string;
        description?: string;
        program?: string;
        tools?: string[];
        fixtures?: { input: unknown; expect: unknown }[];
      };
      return (await context.harness()).tools.proposeSnippet(
        {
          id: String(raw?.id ?? ''),
          description: String(raw?.description ?? ''),
          program: String(raw?.program ?? ''),
          toolIds: raw?.tools ?? [],
          fixtures: raw?.fixtures ?? [],
        },
        actor(context),
      );
    },
    render: renderSnippet as Command['render'],
  },
  'snippets evaluate': {
    usage: 'hdp snippets evaluate <snippet> [--allow-effects]',
    summary: 'Run the fixtures of a snippet for real and record the result. Exit 0 only if all passed.',
    options: { 'allow-effects': { type: 'boolean' } },
    run: async (context) =>
      (await context.harness()).tools.evaluateSnippet(required(context.args[0], 'the snippet id'), {
        allowEffects: Boolean(context.values['allow-effects']),
      }),
    render: renderSnippet as Command['render'],
    exitCode: ((snippet: { evaluation?: { passed: boolean } }) =>
      snippet.evaluation?.passed ? 0 : 9) as Command['exitCode'],
  },
  'snippets approve': {
    usage: 'hdp snippets approve <snippet>',
    summary: 'Make an evaluated snippet reusable. Only a user can.',
    run: async (context) =>
      (await context.harness()).tools.approveSnippet(required(context.args[0], 'the snippet id')),
    render: renderSnippet as Command['render'],
  },
  'snippets run': {
    usage: "hdp snippets run <snippet> [--input '{...}'] [--task ID --as-agent]",
    summary: 'Reuse an approved snippet. Refused if a tool it depends on changed since it was approved.',
    options: { input: { type: 'string' }, ...ACTOR_OPTIONS },
    run: async (context) =>
      (await context.harness()).tools.runSnippet(
        required(context.args[0], 'the snippet id'),
        jsonOption(context, 'input'),
        actor(context),
      ),
    render: renderRun as Command['render'],
    exitCode: runExit as Command['exitCode'],
  },
  'mcp serve': {
    usage: 'hdp mcp serve [--task ID | --session [--agent ID]]',
    summary:
      'Serve HDP as an MCP server over stdio: to the agent of one task, its catalog of tools; with --session, to the coding agent you work with, the tools to open, verify and delegate tasks.',
    options: { task: { type: 'string' }, session: { type: 'boolean' }, agent: { type: 'string' } },
    async run(context) {
      const streams = { input: process.stdin, output: process.stdout };
      const taskId = text(context.values.task);
      if (context.values.session === true) {
        if (taskId) throw new HdpError('usage', '--session opens its own tasks: it does not take --task');
        await serveSession({
          ...streams,
          agentId: text(context.values.agent) ?? 'agent:session',
          open: () => createHarness({ cwd: context.cwd }),
        });
        return undefined;
      }
      await serveMcp(await context.harness(), { ...(taskId ? { taskId } : {}), ...streams });
      return undefined;
    },
  },
};
