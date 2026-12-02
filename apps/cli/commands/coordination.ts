// Commands for changes across repositories: the dependency DAG of a task, integration
// checks, system change sets (prepare, verify, approve, publish, reconcile, abandon), the
// compatibility matrix and the blackboard.
import type { SystemChangeSet } from '../../../core/contracts/index.ts';
import type { Harness } from '../../../platform/harness-factory/index.ts';
import { fields, table } from '../render.ts';
import { type Command, oneOf, required, text } from '../shared.ts';

type Coordination = Harness['coordination'];

/** 0 when the change set stands; 10 when it needs a person or cannot proceed. */
const changeSetExitCode = (changeSet: SystemChangeSet): number =>
  ['blocked', 'partially_applied', 'failed', 'reconciling'].includes(changeSet.status) ? 10 : 0;

function renderChangeSet(changeSet: SystemChangeSet): string {
  return [
    fields([
      ['change set', `${changeSet.id} — ${changeSet.status.toUpperCase()}`],
      ['task', `${changeSet.taskId} (run ${changeSet.runId})`],
      ['title', changeSet.title],
      [
        'delivery',
        `${changeSet.delivery.strategy}${changeSet.delivery.phase ? ` / ${changeSet.delivery.phase}` : ''}; never merged or deployed by HDP`,
      ],
      ['evidence', changeSet.evidenceId ?? null],
      ['approved by', changeSet.approval?.decidedBy ?? null],
      ['reason', changeSet.blockedReason ?? null],
      ['next', changeSet.nextAction ?? null],
    ]),
    '',
    table(
      ['repository', 'branch', 'target', 'commit', 'depends on', 'push', 'change request'],
      changeSet.changes.map((change) => {
        const state = (kind: string) =>
          changeSet.operations.find((item) => item.repositoryId === change.repositoryId && item.kind === kind)
            ?.status;
        return [
          change.repositoryId,
          change.branch,
          change.targetBranch,
          change.commitOid.slice(0, 12),
          change.dependsOn.join(', ') || '-',
          state('branch.push'),
          `${state('change.create')}${change.changeRef ? ` (${change.changeRef})` : ''}`,
        ];
      }),
    ),
    ...(Object.keys(changeSet.baselines).length > 0
      ? [
          '',
          `evaluated with, unchanged: ${Object.entries(changeSet.baselines)
            .map(([id, entry]) => `${id}@${entry.commitOid.slice(0, 12)}`)
            .join(', ')}`,
        ]
      : []),
  ].join('\n');
}

const renderVerification = (result: Awaited<ReturnType<Coordination['verify']>>) =>
  [
    renderChangeSet(result.changeSet),
    ...(result.evidence
      ? [
          '',
          `system evidence ${result.evidence.id}: ${result.evidence.status.toUpperCase()} — composition ${result.evidence.compositionDigest.slice(0, 19)}`,
          table(
            ['check', 'level', 'status', 'detail'],
            result.evidence.checks.map((check) => [
              check.id,
              check.level,
              check.status,
              check.detail.split('\n')[0],
            ]),
          ),
          ...(result.evidence.uncertainties.length > 0
            ? ['', 'not established:', ...result.evidence.uncertainties.map((item) => `- ${item}`)]
            : []),
        ]
      : []),
  ].join('\n');

export const coordinationCommands: Record<string, Command> = {
  'task dag': {
    usage: 'hdp task dag <TASK>',
    summary:
      'Show the dependency DAG of a task across repositories, derived from the system graph (no model).',
    run: async (context) =>
      (await context.harness()).coordination.dag(required(context.args[0], 'the task id')),
    render: ((result: ReturnType<Coordination['dag']>) =>
      [
        table(
          ['node', 'kind', 'repositories', 'depends on', 'why'],
          result.dag.nodes.map((node) => [
            node.id,
            node.kind,
            node.repositories.join(', ') || '-',
            node.dependencies.join(', ') || '-',
            node.reason,
          ]),
        ),
        '',
        `order: ${result.order.join(' → ') || '(none: the graph has a cycle)'}`,
        ...(result.problems.length > 0
          ? ['', 'problems:', ...result.problems.map((problem) => `- ${problem.message}`)]
          : []),
        ...(result.dag.unknowns.length > 0
          ? ['', 'unknown:', ...result.dag.unknowns.map((item) => `- ${item}`)]
          : []),
      ].join('\n')) as Command['render'],
  },
  'integration show': {
    usage: 'hdp integration show',
    summary: 'Show the integration checks of the workspace manifest and whether they are approved.',
    run: async (context) => (await context.harness()).coordination.integrationChecks(),
    render: ((result: ReturnType<Coordination['integrationChecks']>) =>
      [
        result.checks.length === 0
          ? 'no integration checks declared (workspace.yaml: integration.checks)'
          : table(
              ['check', 'repositories', 'command'],
              result.checks.map((check) => [check.id, check.repositories.join(', '), check.command]),
            ),
        '',
        `approved: ${result.approved ? `yes, by ${result.approvedBy}` : 'no — hdp integration approve'}`,
      ].join('\n')) as Command['render'],
  },
  'integration approve': {
    usage: 'hdp integration approve',
    summary: 'Approve the integration checks as they are now. Changed commands are not run until approved.',
    run: async (context) => (await context.harness()).coordination.approveIntegration(),
    render: ((result: ReturnType<Coordination['integrationChecks']>) =>
      `approved ${result.checks.length} integration check(s): ${result.checks.map((check) => check.id).join(', ')}`) as Command['render'],
  },
  'changeset prepare': {
    usage:
      'hdp changeset prepare <RUN> [--strategy coordinated-change|expand-migrate-contract] [--phase expand|migrate|contract]',
    summary:
      'Turn the verified result of a run into a change set: one commit per repository in HDP’s own copies. Nothing is published.',
    options: { strategy: { type: 'string' }, phase: { type: 'string' } },
    async run(context) {
      const strategy = oneOf(
        context.values.strategy,
        ['coordinated-change', 'expand-migrate-contract'] as const,
        'strategy',
      );
      const phase = oneOf(context.values.phase, ['expand', 'migrate', 'contract'] as const, 'phase');
      return (await context.harness()).coordination.prepare(required(context.args[0], 'the run id'), {
        ...(strategy ? { strategy } : {}),
        ...(phase ? { phase } : {}),
      });
    },
    render: renderChangeSet as Command['render'],
  },
  'changeset verify': {
    usage: 'hdp changeset verify <CHANGE>',
    summary:
      'Verify the change set as a system: repositories, contracts against consumers, and integration in the exact composition.',
    run: async (context) =>
      (await context.harness()).coordination.verify(required(context.args[0], 'the change set id')),
    render: renderVerification as Command['render'],
    exitCode: ((result: Awaited<ReturnType<Coordination['verify']>>) =>
      changeSetExitCode(result.changeSet)) as Command['exitCode'],
  },
  'changeset evidence': {
    usage: 'hdp changeset evidence <CHANGE>',
    summary: 'Show the system evidence of a change set and whether it still describes what exists.',
    run: async (context) =>
      (await context.harness()).coordination.evidenceStatus(required(context.args[0], 'the change set id')),
    render: ((result: Awaited<ReturnType<Coordination['evidenceStatus']>>) =>
      [
        fields([
          ['change set', result.changeSetId],
          ['evidence', result.evidence ? `${result.evidence.id} ${result.evidence.status}` : null],
          ['current', result.current ? 'yes' : 'NO'],
          ['composition', result.evidence?.compositionDigest ?? null],
          [
            'budget',
            result.evidence
              ? `${result.evidence.ledger.consumedTokens} consumed, ${result.evidence.ledger.uncertainTokens} uncertain, of ${result.evidence.ledger.limitTokens}`
              : null,
          ],
        ]),
        ...(result.staleReasons.length > 0
          ? ['', ...result.staleReasons.map((reason) => `- ${reason}`)]
          : []),
        ...(result.evidence
          ? [
              '',
              table(
                ['repository', 'role', 'commit', 'content'],
                Object.entries(result.evidence.composition).map(([id, entry]) => [
                  id,
                  entry.role,
                  entry.commitOid,
                  entry.treeDigest.slice(0, 19),
                ]),
              ),
            ]
          : []),
      ].join('\n')) as Command['render'],
    exitCode: ((result: Awaited<ReturnType<Coordination['evidenceStatus']>>) =>
      result.current ? 0 : 10) as Command['exitCode'],
  },
  'changeset matrix': {
    usage: 'hdp changeset matrix <CHANGE>',
    summary: 'Show the compatibility matrix of a change set: consumers against contract versions.',
    run: async (context) =>
      (await context.harness()).coordination.compatibility(required(context.args[0], 'the change set id')),
    render: ((result: ReturnType<Coordination['compatibility']>) =>
      result.cells.length === 0
        ? 'no contract is involved in this change set'
        : [
            table(
              ['consumer', ...result.table.versions],
              result.table.consumers.map((consumer, index) => [
                consumer,
                ...(result.table.rows[index] ?? []),
              ]),
            ),
            '',
            ...result.cells.map(
              (cell) =>
                `${cell.consumer} (${cell.consumerRef.slice(0, 40)}) × ${cell.contractId}@${cell.contractVersion}: ${cell.status} — ${cell.reasons.join('; ')}`,
            ),
            ...result.contracts.flatMap((contract) =>
              contract.changes.map((change) => `${contract.id}: [${change.class}] ${change.message}`),
            ),
          ].join('\n')) as Command['render'],
  },
  'changeset approve': {
    usage: 'hdp changeset approve <CHANGE> [--acknowledge-unknown-consumers]',
    summary: 'Approve the verified composition of a change set. Bound to that exact composition.',
    options: { 'acknowledge-unknown-consumers': { type: 'boolean' } },
    run: async (context) =>
      (await context.harness()).coordination.approve(required(context.args[0], 'the change set id'), {
        ...(context.values['acknowledge-unknown-consumers'] ? { acknowledgeUnknownConsumers: true } : {}),
      }),
    render: renderChangeSet as Command['render'],
  },
  'changeset publish': {
    usage: 'hdp changeset publish <CHANGE>',
    summary:
      'Publish a branch and a change request per repository, in dependency order. Stops at the first failure; never merges.',
    run: async (context) =>
      (await context.harness()).coordination.publish(required(context.args[0], 'the change set id')),
    render: renderChangeSet as Command['render'],
    exitCode: changeSetExitCode as Command['exitCode'],
  },
  'changeset reconcile': {
    usage: 'hdp changeset reconcile <CHANGE>',
    summary:
      'Find out what happened to operations with an unknown outcome by asking the repository and the host. Creates nothing.',
    run: async (context) =>
      (await context.harness()).coordination.reconcile(required(context.args[0], 'the change set id')),
    render: renderChangeSet as Command['render'],
    exitCode: changeSetExitCode as Command['exitCode'],
  },
  'changeset abandon': {
    usage: 'hdp changeset abandon <CHANGE>',
    summary: 'Give up on a change set: close its change requests and delete the branches HDP pushed.',
    run: async (context) =>
      (await context.harness()).coordination.abandon(required(context.args[0], 'the change set id')),
    render: renderChangeSet as Command['render'],
  },
  'changeset show': {
    usage: 'hdp changeset show <CHANGE>',
    summary: 'Show a change set with the state of each of its operations.',
    run: async (context) =>
      (await context.harness()).coordination.get(required(context.args[0], 'the change set id')),
    render: renderChangeSet as Command['render'],
  },
  'changeset list': {
    usage: 'hdp changeset list',
    summary: 'List the change sets of the workspace.',
    run: async (context) => (await context.harness()).coordination.list(),
    render: ((items: SystemChangeSet[]) =>
      table(
        ['change set', 'task', 'status', 'repositories', 'next'],
        items.map((item) => [
          item.id,
          item.taskId,
          item.status,
          item.changes.map((change) => change.repositoryId).join(', '),
          item.nextAction,
        ]),
      )) as Command['render'],
  },
  'changeset requests': {
    usage: 'hdp changeset requests',
    summary: 'List the change requests in the change host (local records unless another host is configured).',
    run: async (context) => (await context.harness()).coordination.changeRequests(),
    render: ((items: Awaited<ReturnType<Coordination['changeRequests']>>) =>
      table(
        ['request', 'repository', 'branch', 'target', 'head', 'state'],
        items.map((item) => [
          item.ref,
          item.repositoryId,
          item.sourceBranch,
          item.targetBranch,
          item.headOid.slice(0, 12),
          item.state,
        ]),
      )) as Command['render'],
  },
  blackboard: {
    usage: 'hdp blackboard <CHANGE> [--prefix KEY/]',
    summary: 'Show the shared coordination state of a change set: each key with its owner and version.',
    options: { prefix: { type: 'string' } },
    async run(context) {
      const scope = required(context.args[0], 'the change set id');
      const harness = await context.harness();
      harness.coordination.get(scope);
      return harness.coordination.blackboard(scope, text(context.values.prefix) ?? '');
    },
    render: ((entries: ReturnType<Coordination['blackboard']>) =>
      entries.length === 0
        ? 'the blackboard is empty'
        : table(
            ['key', 'owner', 'version', 'value'],
            entries.map((entry) => [
              entry.key,
              entry.owner,
              entry.version,
              JSON.stringify(entry.value).slice(0, 100),
            ]),
          )) as Command['render'],
  },
};
