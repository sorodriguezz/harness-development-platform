// Commands for the system graph, contracts, impact analysis, lock and materialization.
import { resolve } from 'node:path';
import type { Harness } from '../../../platform/harness-factory/index.ts';
import { fields, table } from '../render.ts';
import { type Command, list, required } from '../shared.ts';

type Systems = Harness['systems'];
type Coverage = ReturnType<Systems['graph']>['coverage'];

function renderCoverage(coverage: Coverage): string[] {
  return [
    `coverage: ${coverage.level} (${coverage.indexed.length} indexed, ${coverage.skipped.length} not indexed)`,
    ...coverage.skipped.map((item) => `  not indexed: ${item.repositoryId} — ${item.reason}`),
  ];
}

export const systemsCommands: Record<string, Command> = {
  'system discover': {
    usage: 'hdp system discover',
    summary:
      'Refresh the system graph from the manifest and the repositories you may index. No model is used.',
    run: async (context) => (await context.harness()).systems.discover(),
    render: ((report: Awaited<ReturnType<Systems['discover']>>) =>
      [
        fields([
          ['reindexed', report.reindexed],
          ['unchanged', report.unchanged],
          ['relationships', report.relationships],
          ['contracts changed', report.contractsChanged.map((change) => change.contractId)],
        ]),
        '',
        ...renderCoverage(report.coverage),
      ].join('\n')) as Command['render'],
  },
  'system graph': {
    usage: 'hdp system graph',
    summary: 'Show relationships between components, their status and the evidence behind each.',
    run: async (context) => (await context.harness()).systems.graph(),
    render: ((graph: ReturnType<Systems['graph']>) =>
      [
        table(
          ['from', 'relationship', 'to', 'contract', 'status', 'evidence'],
          graph.relationships.map((relationship) => [
            relationship.sourceComponent,
            relationship.type,
            relationship.targetComponent,
            relationship.contractId,
            relationship.status,
            relationship.evidence.map((item) => `${item.kind}:${item.sourceRef}`).join('  '),
          ]),
        ),
        '',
        ...renderCoverage(graph.coverage),
        `graph: ${graph.hash}`,
      ].join('\n')) as Command['render'],
  },
  'system components': {
    usage: 'hdp system components',
    summary: 'List components, the repository each lives in and the systems it belongs to.',
    run: async (context) => (await context.harness()).systems.graph().components,
    render: ((components: ReturnType<Systems['graph']>['components']) =>
      table(
        ['component', 'kind', 'repository', 'path', 'package', 'systems'],
        components.map((component) => [
          component.id,
          component.kind,
          component.repositoryId,
          component.path,
          component.packageName,
          component.systems.join(', '),
        ]),
      )) as Command['render'],
  },
  'system impact': {
    usage: 'hdp system impact <TASK>',
    summary:
      'What the changes of a task affect: repositories to read, modify and verify, and what is unknown.',
    run: async (context) =>
      (await context.harness()).systems.impact(required(context.args[0], 'the task id')),
    render: ((report: Awaited<ReturnType<Systems['impact']>>) =>
      [
        fields([
          ['task', report.taskId],
          ['changed repositories', report.changedRepositories],
          ['affected components', report.affectedComponents],
          [
            'affected contracts',
            report.affectedContracts.map((contract) => `${contract.contractId}@${contract.version}`),
          ],
          ['read', report.repositories.read],
          ['write', report.repositories.write],
          ['verify', report.repositories.verify],
        ]),
        ...(report.consumers.length
          ? [
              '',
              table(
                ['contract', 'consumer', 'repository', 'status', 'known from'],
                report.consumers.map((consumer) => [
                  consumer.contractId,
                  consumer.componentId,
                  consumer.repositoryId,
                  consumer.status,
                  consumer.evidence.join(', '),
                ]),
              ),
            ]
          : []),
        ...(report.outsideScope.write.length || report.outsideScope.verify.length
          ? [
              '',
              'outside the declared scope of the task (the scope is not widened automatically):',
              ...(report.outsideScope.write.length
                ? [`  modified: ${report.outsideScope.write.join(', ')}`]
                : []),
              ...(report.outsideScope.verify.length
                ? [`  to verify: ${report.outsideScope.verify.join(', ')}`]
                : []),
            ]
          : []),
        ...(report.unknownDependencies.length
          ? ['', 'unknown:', ...report.unknownDependencies.map((item) => `  - ${item}`)]
          : []),
        '',
        ...renderCoverage(report.coverage),
      ].join('\n')) as Command['render'],
  },
  'contracts list': {
    usage: 'hdp contracts list',
    summary: 'List registered contracts with provider, version and known consumers.',
    run: async (context) => (await context.harness()).systems.contracts(),
    render: ((contracts: ReturnType<Systems['contracts']>) =>
      table(
        ['contract', 'type', 'version', 'provider', 'repository', 'policy', 'known consumers'],
        contracts.map((contract) => [
          contract.id,
          contract.type,
          contract.version,
          contract.provider.componentId,
          contract.provider.repositoryId,
          contract.compatibilityPolicy,
          contract.consumers.join(', '),
        ]),
      )) as Command['render'],
  },
  'contracts consumers': {
    usage: 'hdp contracts consumers <contract>',
    summary: 'Known consumers of a contract, how each is known, and the coverage of that knowledge.',
    run: async (context) =>
      (await context.harness()).systems.consumers(required(context.args[0], 'the contract id')),
    render: ((result: ReturnType<Systems['consumers']>) =>
      [
        fields([
          ['contract', `${result.contract.id}@${result.contract.version} (${result.contract.type})`],
          ['provider', `${result.contract.provider.componentId} in ${result.contract.provider.repositoryId}`],
          ['content', result.contract.contentHash],
          ['consumers outside this workspace', result.externalConsumers],
        ]),
        '',
        table(
          ['consumer', 'repository', 'status', 'evidence'],
          result.consumers.map((consumer) => [
            consumer.componentId,
            consumer.repositoryId,
            consumer.status,
            consumer.evidence.map((item) => `${item.kind}:${item.sourceRef}`).join('  '),
          ]),
        ),
        '',
        ...renderCoverage(result.coverage),
      ].join('\n')) as Command['render'],
  },
  'workspace lock': {
    usage: 'hdp workspace lock',
    summary: 'Write workspace.lock with the commit each repository reference resolves to now.',
    run: async (context) => (await context.harness()).systems.lock(),
    render: ((result: Awaited<ReturnType<Systems['lock']>>) =>
      [
        `wrote ${result.path}`,
        '',
        table(
          ['repository', 'revision', 'commit'],
          Object.entries(result.lock.repositories).map(([id, entry]) => [
            id,
            entry.revision,
            entry.commitOid ?? 'not materialized',
          ]),
        ),
      ].join('\n')) as Command['render'],
  },
  'workspace restore': {
    usage: 'hdp workspace restore <SNAPSHOT> <directory>',
    summary: 'Reproduce the exact composition of a snapshot in a new directory.',
    async run(context) {
      const destination = resolve(context.cwd, required(context.args[1], 'the destination directory'));
      return (await context.harness()).systems.restoreSnapshot(
        required(context.args[0], 'the snapshot id'),
        destination,
      );
    },
    render: ((result: Awaited<ReturnType<Systems['restoreSnapshot']>>) =>
      [
        table(
          ['repository', 'commit', 'restored to'],
          result.restored.map((item) => [item.repositoryId, item.commitOid, item.path]),
        ),
        ...result.notRestored.map((item) => `not restored: ${item.repositoryId} — ${item.reason}`),
      ].join('\n')) as Command['render'],
  },
  'repo materialize': {
    usage: 'hdp repo materialize <repository> [--paths a,b]',
    summary: 'Obtain the content of a registered repository on demand, optionally only some directories.',
    options: { paths: { type: 'string' } },
    async run(context) {
      const paths = list(context.values.paths);
      return (await context.harness()).systems.materialize(
        required(context.args[0], 'the repository id'),
        paths.length ? { paths } : {},
      );
    },
    render: ((result: Awaited<ReturnType<Systems['materialize']>>) =>
      `materialized ${result.repositoryId} at ${result.commitOid ?? '(no commit)'} in ${result.path}${
        result.sparsePaths.length ? ` (only ${result.sparsePaths.join(', ')})` : ''
      }`) as Command['render'],
  },
};
