// Commands for the Context OS: what an inference would receive, where its tokens go, the
// working set of a task and the artifacts offloaded from it.
import type { Harness } from '../../../platform/harness-factory/index.ts';
import { fields, table } from '../render.ts';
import { type Command, integer, required, text } from '../shared.ts';

type Context = Harness['context'];

export const contextCommands: Record<string, Command> = {
  'context inspect': {
    usage: 'hdp context inspect <TASK> [--query TEXT] [--max-tokens N]',
    summary: 'Show the context the next inference of a task would receive, item by item.',
    options: { query: { type: 'string' }, 'max-tokens': { type: 'string' } },
    async run(context) {
      const query = text(context.values.query);
      const tokenBudget = integer(context.values['max-tokens'], 'max-tokens');
      return (await context.harness()).context.inspect(required(context.args[0], 'the task id'), {
        ...(query ? { query } : {}),
        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
      });
    },
    render: ((result: Awaited<ReturnType<Context['inspect']>>) =>
      [
        fields([
          ['task', result.taskId],
          ['context version', result.contextVersion],
          ['stable prefix', result.prefixHash],
          [
            'tokens',
            `${result.profile.estimatedTokens} of ${result.profile.tokenBudget} (protected ${result.profile.protectedTokens})`,
          ],
          [
            'repositories',
            `${result.repositories.filter((r) => r.included).length} in context of ${result.registeredRepositories} registered`,
          ],
          ['did not fit', `${result.profile.droppedItems} item(s), ${result.profile.droppedTokens} tokens`],
          ['recoverable outside the model', `${result.workingSet.savedTokens} tokens offloaded or masked`],
        ]),
        '',
        table(
          ['item', 'kind', 'repository', 'tokens', 'protected', 'relevance'],
          result.items.map((item) => [
            item.id,
            item.kind,
            item.repositoryId,
            item.tokens,
            item.protected ? 'yes' : 'no',
            item.relevance,
          ]),
        ),
        ...result.repositories
          .filter((r) => !r.included)
          .map((r) => `\nnot included: ${r.repositoryId} (${r.role}) — ${r.reason}`),
      ].join('\n')) as Command['render'],
  },
  'context profile': {
    usage: 'hdp context profile <TASK>',
    summary: 'Where the context tokens of a task go, by kind and by repository, against sending everything.',
    async run(context) {
      const harness = await context.harness();
      const taskId = required(context.args[0], 'the task id');
      return {
        ...(await harness.context.inspect(taskId)),
        comparison: await harness.context.compare(taskId),
      };
    },
    render: ((
      result: Awaited<ReturnType<Context['inspect']>> & {
        comparison: Awaited<ReturnType<Context['compare']>>;
      },
    ) =>
      [
        table(
          ['kind', 'items', 'tokens'],
          result.profile.byKind.map((row) => [row.kind, row.items, row.tokens]),
        ),
        '',
        table(
          ['repository', 'items', 'tokens'],
          result.profile.byRepository.map((row) => [row.repositoryId, row.items, row.tokens]),
        ),
        '',
        fields([
          [
            'everything readable',
            `${result.comparison.naive.tokens} tokens from ${result.comparison.naive.repositories} repositories`,
          ],
          [
            'assembled context',
            `${result.comparison.selective.tokens} tokens from ${result.comparison.selective.repositories} repositories`,
          ],
          ['measured reduction', `${result.comparison.measuredReductionPercent}%`],
          [
            'repeated since last assembly',
            `${result.delta.repeatedTokens} tokens (prefix ${result.delta.prefixStable ? 'stable' : 'changed'})`,
          ],
        ]),
        '',
        result.comparison.note,
      ].join('\n')) as Command['render'],
  },
  'context compact': {
    usage: 'hdp context compact <TASK>',
    summary:
      'Collapse resolved history in the working set of a task. Open problems and the contract are untouched.',
    run: async (context) =>
      (await context.harness()).context.compact(required(context.args[0], 'the task id')),
    render: ((result: ReturnType<Context['compact']>) =>
      `working set: ${result.before} → ${result.after} tokens (${result.removed} superseded observation(s) removed; originals kept as artifacts)`) as Command['render'],
  },
  'artifact show': {
    usage: 'hdp artifact show <sha256:digest>',
    summary: 'Print an offloaded artifact in full, if you may read the repository it came from.',
    run: async (context) => ({
      content: (await context.harness()).context.rehydrate(required(context.args[0], 'the artifact digest')),
    }),
    render: ((result: { content: string }) => result.content) as Command['render'],
  },
  'repo map': {
    usage: 'hdp repo map <repository> [--max-tokens N] [--query TEXT]',
    summary: 'Overview of a repository under a token budget: files and what each declares.',
    options: { 'max-tokens': { type: 'string' }, query: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).context.map(
        required(context.args[0], 'the repository id'),
        integer(context.values['max-tokens'], 'max-tokens') ?? 1_000,
        text(context.values.query) ?? '',
      ),
    render: ((result: Awaited<ReturnType<Context['map']>>) =>
      `${result.map}\n\n${result.symbols} symbols in ${result.files} files; map uses ~${result.tokens} tokens`) as Command['render'],
  },
  'repo symbol': {
    usage: 'hdp repo symbol <name>',
    summary: 'Find where a symbol is declared across the repositories already indexed.',
    run: async (context) =>
      (await context.harness()).context.findSymbol(required(context.args[0], 'the symbol name')),
    render: ((symbols: ReturnType<Context['findSymbol']>) =>
      table(
        ['symbol', 'kind', 'repository', 'location', 'signature'],
        symbols.map((symbol) => [
          symbol.name,
          symbol.kind,
          symbol.repositoryId,
          `${symbol.file}:${symbol.line}`,
          symbol.signature.slice(0, 70),
        ]),
      )) as Command['render'],
  },
};
