// Commands of the continuous technology lifecycle: system SBOM, shared dependency graph,
// advisory impact, lifecycle and supply chain reports, exceptions, update proposals and
// batch changes with a canary.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { type BatchChange, HdpError } from '../../../core/contracts/index.ts';
import {
  type AdvisoryStatement,
  type Harness,
  parseAdvisoryStatement,
  parsePackageSpec,
} from '../../../platform/harness-factory/index.ts';
import { fields, table } from '../render.ts';
import { type Command, type Context, list, required, text } from '../shared.ts';

type Lifecycle = Harness['lifecycle'];
type Result<K extends keyof Lifecycle> = Lifecycle[K] extends (...args: never[]) => infer R
  ? Awaited<R>
  : never;

/** An advisory from a YAML file, or from `--id --package --vulnerable` on the command line. */
function advisoryFrom(context: Context, file: string | undefined): AdvisoryStatement | undefined {
  if (file) return parseAdvisoryStatement(parse(readFileSync(resolve(context.cwd, file), 'utf8')), file);
  const id = text(context.values.id);
  if (!id) return undefined;
  const spec = parsePackageSpec(required(text(context.values.package), '--package'));
  return parseAdvisoryStatement({
    id,
    ecosystem: spec.ecosystem,
    name: spec.name,
    vulnerable: required(text(context.values.vulnerable), '--vulnerable'),
    fixedIn: list(context.values['fixed-in']),
  });
}

const batchView = (batch: BatchChange) =>
  [
    fields([
      ['batch', batch.id],
      ['change', batch.title],
      ['status', batch.status.toUpperCase()],
      ['blocked by', batch.blockedReason ?? null],
      ['recipe', batch.subject.recipeId ?? null],
    ]),
    '',
    table(
      ['cohort', 'repository', 'status', 'task', 'detail', 'next'],
      batch.items.map((item) => [
        item.cohort,
        item.repositoryId,
        item.status,
        item.taskId ?? null,
        item.detail ?? null,
        item.followUp ?? null,
      ]),
    ),
    ...(batch.excluded.length > 0
      ? [
          '',
          'not part of the batch:',
          ...batch.excluded.map((item) => `  ${item.repositoryId}: ${item.reason}`),
        ]
      : []),
  ].join('\n');

const ADVISORY_OPTIONS = {
  id: { type: 'string' },
  package: { type: 'string' },
  vulnerable: { type: 'string' },
  'fixed-in': { type: 'string' },
} as const;

export const lifecycleCommands: Record<string, Command> = {
  'sbom generate': {
    usage: 'hdp sbom generate [--repo ID] [--output FILE] [--reproducible]',
    summary: 'CycloneDX inventory of one repository or of the system, stating what it does not cover.',
    options: { repo: { type: 'string' }, output: { type: 'string' }, reproducible: { type: 'boolean' } },
    run: async (context) => {
      const document = await (await context.harness()).lifecycle.sbom({
        ...(text(context.values.repo) ? { repositoryId: text(context.values.repo) as string } : {}),
        reproducible: context.values.reproducible === true,
      });
      const output = text(context.values.output);
      if (!output) return document;
      const path = resolve(context.cwd, output);
      writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`);
      return {
        written: path,
        serialNumber: document.serialNumber,
        components: document.components.length,
        completeness: document.metadata.properties.find((property) => property.name === 'hdp:completeness')
          ?.value,
        notCovered: document.metadata.properties
          .filter((property) => property.name === 'hdp:not-covered')
          .map((property) => property.value),
      };
    },
    render: ((result: Record<string, unknown>) =>
      'written' in result
        ? fields([
            ['written', result.written as string],
            ['serial number', result.serialNumber as string],
            ['components', result.components as number],
            ['completeness', result.completeness as string],
            ['not covered', result.notCovered as string[]],
          ])
        : JSON.stringify(result, null, 2)) as Command['render'],
  },
  'deps graph': {
    usage: 'hdp deps graph [package]',
    summary: 'Which repositories resolve which packages, where versions differ, and internal consumers.',
    run: async (context) =>
      (await context.harness()).lifecycle.graph(
        context.args[0] ? parsePackageSpec(context.args[0]) : undefined,
      ),
    render: ((result: Result<'graph'>) =>
      'uses' in result
        ? [
            `${result.package}: ${result.versions.join(', ') || 'version unknown'}`,
            '',
            table(
              ['repository', 'version', 'declared', 'relationship', 'scope'],
              result.uses.map((use) => [use.repository, use.version, use.range, use.relationship, use.scope]),
            ),
            ...result.notCovered.map((item) => `not covered: ${item.repositoryId} (${item.reason})`),
          ].join('\n')
        : [
            fields([
              ['repositories', result.repositories],
              ['packages', result.packages],
              ['distinct versions', result.distinctVersions],
              ['not covered', result.notCovered.map((item) => `${item.repositoryId} (${item.reason})`)],
            ]),
            '',
            'resolved at more than one version:',
            table(
              ['package', 'versions', 'repositories'],
              result.skew.map((item) => [
                item.package,
                item.versions.join(', '),
                item.repositories.join(', '),
              ]),
            ),
            '',
            'consumed inside the system:',
            table(
              ['package', 'published by', 'consumed by', 'declared'],
              result.internal.map((edge) => [
                edge.name,
                edge.provider,
                edge.consumer,
                edge.range ?? edge.version ?? null,
              ]),
            ),
          ].join('\n')) as Command['render'],
  },
  'deps approve': {
    usage: 'hdp deps approve <package@version> --advisory ID[,ID] --reason TEXT --expires YYYY-MM-DD',
    summary: 'Accept named advisories on one exact version until a date. It expires on its own.',
    options: { advisory: { type: 'string' }, reason: { type: 'string' }, expires: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).lifecycle.approveException({
        package: parsePackageSpec(required(context.args[0], 'the package and version')),
        advisories: list(context.values.advisory),
        reason: required(text(context.values.reason), '--reason'),
        expiresAt: required(text(context.values.expires), '--expires'),
      }),
    render: ((result: Result<'approveException'>) =>
      fields([
        ['exception', result.id],
        ['package', result.purl],
        ['accepts', result.advisories],
        ['until', result.expiresAt],
        ['approved by', result.approvedBy],
      ])) as Command['render'],
  },
  'deps exceptions': {
    usage: 'hdp deps exceptions',
    summary: 'Exceptions approved in this workspace, and which are still in force.',
    run: async (context) => (await context.harness()).lifecycle.exceptions(),
    render: ((result: Result<'exceptions'>) =>
      table(
        ['id', 'state', 'package', 'accepts', 'until', 'reason'],
        result.map((item) => [
          item.id,
          item.state,
          item.purl,
          item.advisories.join(', '),
          item.expiresAt.slice(0, 10),
          item.reason,
        ]),
      )) as Command['render'],
  },
  'deps revoke': {
    usage: 'hdp deps revoke <EXC-ID>',
    summary: 'End an exception now. Admissions that stood on it stop being valid.',
    run: async (context) =>
      (await context.harness()).lifecycle.revokeException(required(context.args[0], 'the exception')),
    render: ((result: Result<'revokeException'>) =>
      `${result.id} revoked (${result.purl})`) as Command['render'],
  },
  'security impact': {
    usage: 'hdp security impact [advisory.yaml] [--id ID --package NAME --vulnerable RANGE]',
    summary: 'Which known repositories an advisory affects, from the dependency graph. No source, no model.',
    options: ADVISORY_OPTIONS,
    run: async (context) => {
      const advisory = advisoryFrom(context, context.args[0]);
      if (!advisory) required(undefined, 'an advisory file, or --id --package --vulnerable');
      return (await context.harness()).lifecycle.impact(advisory as AdvisoryStatement);
    },
    render: ((result: Result<'impact'>) =>
      [
        fields([
          [
            'advisory',
            `${result.advisory.id} — ${result.advisory.ecosystem}:${result.advisory.name} ${result.advisory.vulnerable}`,
          ],
          ['affected repositories', result.affectedRepositories],
          ['examined', result.repositoriesExamined.length],
          ['not covered', result.notCovered.map((item) => `${item.repositoryId} (${item.reason})`)],
          ['source queries / model calls', `${result.sourceQueries} / ${result.modelCalls}`],
        ]),
        '',
        table(
          ['repository', 'verdict', 'version', 'declared', 'relationship', 'scope'],
          [
            ...result.affected.map((use) => ['affected', use] as const),
            ...result.unknown.map((use) => ['unknown', use] as const),
            ...result.notAffected.map((use) => ['not affected', use] as const),
          ].map(([verdict, use]) => [
            use.repository,
            verdict,
            use.version,
            use.range,
            use.relationship,
            use.scope,
          ]),
        ),
      ].join('\n')) as Command['render'],
    exitCode: ((result: Result<'impact'>) =>
      result.affected.length > 0 ? 9 : result.unknown.length > 0 ? 10 : 0) as Command['exitCode'],
  },
  'security system': {
    usage: 'hdp security system',
    summary: 'Known vulnerabilities of the whole system: each distinct package version is asked about once.',
    run: async (context) => (await context.harness()).lifecycle.scanSystem(),
    render: ((result: Result<'scanSystem'>) =>
      [
        fields([
          ['mode', result.mode],
          ['repositories', result.repositories],
          ['distinct package versions', result.distinctVersions],
          ['source queries / model calls', `${result.sourceQueries} / ${result.modelCalls}`],
          [
            'affected / clear / unknown / stale',
            `${result.counts.affected} / ${result.counts['no-known-vulnerabilities']} / ${result.counts.unknown} / ${result.counts.stale}`,
          ],
          ['statement', result.statement],
        ]),
        '',
        table(
          ['advisory', 'severity', 'packages', 'repositories', 'fixed in'],
          result.advisories.map((item) => [
            item.id,
            item.severity,
            item.packages.join(', '),
            item.repositories.join(', '),
            item.fixedIn.join(', '),
          ]),
        ),
        ...result.unknownReasons.map((reason) => `no evidence — ${reason}`),
      ].join('\n')) as Command['render'],
    exitCode: ((result: Result<'scanSystem'>) =>
      result.counts.affected > 0
        ? 9
        : result.counts.unknown + result.counts.stale > 0
          ? 10
          : 0) as Command['exitCode'],
  },
  'lifecycle report': {
    usage: 'hdp lifecycle report [--within 30d]',
    summary:
      'Support status of runtimes and direct dependencies: end of life, deprecated, withdrawn, unknown. --within lists what stops holding in that many days: support that ends and exceptions that expire.',
    options: { within: { type: 'string' } },
    run: async (context) => {
      const within = text(context.values.within);
      const days = within === undefined ? undefined : /^(\d+)d?$/.exec(within.trim())?.[1];
      if (within !== undefined && days === undefined)
        throw new HdpError('usage', '--within takes a number of days, e.g. 30d');
      return (await context.harness()).lifecycle.lifecycleReport(
        days === undefined ? {} : { withinDays: Number(days) },
      );
    },
    render: ((result: Result<'lifecycleReport'>) =>
      [
        `as of ${result.asOf.slice(0, 10)} · mode: ${result.mode}`,
        '',
        table(
          ['repository', 'runtime', 'version', 'status', 'days left', 'detail'],
          result.runtimes.map((item) => [
            item.repository,
            item.runtime,
            item.version,
            item.status,
            item.daysLeft,
            item.detail,
          ]),
        ),
        '',
        table(
          ['package', 'version', 'state', 'repositories', 'detail'],
          result.packages.map((item) => [
            item.package,
            item.version,
            item.states.join(', '),
            item.repositories.join(', '),
            item.detail,
          ]),
        ),
        `direct dependencies without any evidence: ${result.withoutEvidence}`,
        ...(result.expiring
          ? [
              '',
              `stops holding within ${result.expiring.withinDays} day(s):`,
              ...[
                ...result.expiring.runtimes.map(
                  (item) =>
                    `  ${item.repository}: ${item.runtime} ${item.version} reaches end of life in ${item.daysLeft} day(s)`,
                ),
                ...result.expiring.packages.map(
                  (item) =>
                    `  ${item.package}@${item.version} reaches end of life in ${item.daysLeft} day(s) (${item.repositories.join(', ')})`,
                ),
                ...result.expiring.exceptions.map(
                  (item) =>
                    `  exception ${item.id} for ${item.purl} expires in ${item.daysLeft} day(s): ${item.advisories.join(', ')}`,
                ),
              ],
              ...(result.expiring.runtimes.length +
                result.expiring.packages.length +
                result.expiring.exceptions.length ===
              0
                ? ['  nothing']
                : []),
            ]
          : []),
      ].join('\n')) as Command['render'],
  },
  'provenance verify': {
    usage: 'hdp provenance verify [--repo ID]',
    summary: 'What lockfiles say about origin, integrity and install scripts; and what was not verified.',
    options: { repo: { type: 'string' } },
    run: async (context) => (await context.harness()).lifecycle.supplyChain(text(context.values.repo)),
    render: ((result: Result<'supplyChain'>) =>
      [
        table(
          ['repository', 'packages', 'violations', 'notices'],
          result.repositories.map((item) => [
            item.repository,
            item.packages,
            item.violations.length,
            item.notices.length,
          ]),
        ),
        ...result.repositories.flatMap((item) => [
          ...item.violations.map((finding) => `VIOLATION ${item.repository}: ${finding.message}`),
          ...item.notices.map((finding) => `notice ${item.repository}: ${finding.message}`),
        ]),
        '',
        `verified: ${result.scope.verified.join('; ')}`,
        `NOT verified: ${result.scope.notVerified.join('; ')}`,
      ].join('\n')) as Command['render'],
    exitCode: ((result: Result<'supplyChain'>) =>
      result.repositories.some((item) => item.violations.length > 0) ? 9 : 0) as Command['exitCode'],
  },
  'upgrade discover': {
    usage: 'hdp upgrade discover',
    summary: 'What the system should move, to which version and why. No model; one query per distinct fact.',
    run: async (context) => (await context.harness()).lifecycle.discoverUpgrades(),
    render: ((result: Result<'discoverUpgrades'>) =>
      [
        `mode: ${result.mode} · source queries: ${result.sourceQueries} · model calls: ${result.modelCalls}`,
        '',
        table(
          ['package', 'installed', 'why', 'target', 'change', 'tier', 'repositories', 'note'],
          result.findings.map((finding) => [
            `${finding.ecosystem}:${finding.name}`,
            finding.installed.join(', '),
            finding.reasons
              .map((reason) => `${reason.reason}${reason.detail ? ` (${reason.detail})` : ''}`)
              .join('; '),
            finding.target ?? null,
            finding.kind ?? null,
            finding.tierHint ?? null,
            finding.repositories.join(', '),
            finding.blocked ??
              (finding.migrationAvailable ? `migration to ${finding.migrationAvailable} available` : null),
          ]),
        ),
        `packages nothing could be said about: ${result.withoutEvidence}`,
      ].join('\n')) as Command['render'],
  },
  'upgrade plan': {
    usage:
      'hdp upgrade plan <package[@version]> [--advisory FILE | --id ID --vulnerable RANGE] [--canary a,b] [--recipe ID]',
    summary:
      'Plan the update of one package across the repositories that declare it, in cohorts. Changes nothing.',
    options: {
      ...ADVISORY_OPTIONS,
      advisory: { type: 'string' },
      canary: { type: 'string' },
      recipe: { type: 'string' },
    },
    run: async (context) => {
      const spec = parsePackageSpec(required(context.args[0], 'the package'));
      const advisory = advisoryFrom(
        {
          ...context,
          values: {
            ...context.values,
            package: text(context.values.package) ?? `${spec.ecosystem}:${spec.name}`,
          },
        },
        text(context.values.advisory),
      );
      return (await context.harness()).lifecycle.planUpgrade({
        package: spec,
        ...(advisory ? { advisory } : {}),
        ...(list(context.values.canary).length > 0 ? { canary: list(context.values.canary) } : {}),
        ...(text(context.values.recipe) ? { recipeId: text(context.values.recipe) as string } : {}),
      });
    },
    render: ((result: Result<'planUpgrade'>) =>
      [batchView(result), '', `next: hdp upgrade apply ${result.id}   (the canary goes first)`].join(
        '\n',
      )) as Command['render'],
  },
  'upgrade apply': {
    usage: 'hdp upgrade apply <BATCH-ID>',
    summary: 'Apply and verify the next cohort in isolated copies. A canary that fails stops the batch.',
    run: async (context) =>
      (await context.harness()).lifecycle.applyNext(required(context.args[0], 'the batch')),
    render: ((result: Result<'applyNext'>) =>
      [result.cohort ? `cohort ${result.cohort}:` : 'nothing pending', batchView(result.batch)].join(
        '\n',
      )) as Command['render'],
    exitCode: ((result: Result<'applyNext'>) =>
      result.batch.status === 'blocked' ? 9 : 0) as Command['exitCode'],
  },
  'upgrade verify': {
    usage: 'hdp upgrade verify <BATCH-ID>',
    summary: 'Whether the evidence of a batch still holds: branches not moved, target still admitted.',
    run: async (context) =>
      (await context.harness()).lifecycle.verifyBatch(required(context.args[0], 'the batch')),
    render: ((result: Result<'verifyBatch'>) =>
      [
        result.current ? 'CURRENT' : 'NOT CURRENT',
        ...result.stale.map((item) => `  ${item.repository}: ${item.reason}`),
        batchView(result.batch),
      ].join('\n')) as Command['render'],
    exitCode: ((result: Result<'verifyBatch'>) => (result.current ? 0 : 8)) as Command['exitCode'],
  },
  'upgrade retry': {
    usage: 'hdp upgrade retry <BATCH-ID> --repo ID',
    summary: 'Put a repository that failed or went stale back in the queue of its cohort.',
    options: { repo: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).lifecycle.retry(
        required(context.args[0], 'the batch'),
        required(text(context.values.repo), '--repo'),
      ),
    render: batchView as Command['render'],
  },
  'upgrade skip': {
    usage: 'hdp upgrade skip <BATCH-ID> --repo ID --reason TEXT',
    summary: 'Leave a repository out of a batch, with a reason. A canary cannot be skipped.',
    options: { repo: { type: 'string' }, reason: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).lifecycle.skip(
        required(context.args[0], 'the batch'),
        required(text(context.values.repo), '--repo'),
        required(text(context.values.reason), '--reason'),
      ),
    render: batchView as Command['render'],
  },
  'upgrade abandon': {
    usage: 'hdp upgrade abandon <BATCH-ID>',
    summary: 'Give up a batch. Nothing it prepared was ever in a repository.',
    run: async (context) =>
      (await context.harness()).lifecycle.abandon(required(context.args[0], 'the batch')),
    render: batchView as Command['render'],
  },
  'upgrade patch': {
    usage: 'hdp upgrade patch <BATCH-ID> [--repo ID]',
    summary: 'The verified patch of each repository of a batch.',
    options: { repo: { type: 'string' } },
    run: async (context) => {
      const patches = (await context.harness()).lifecycle.patches(required(context.args[0], 'the batch'));
      const repo = text(context.values.repo);
      return repo ? { [repo]: patches[repo] ?? '' } : patches;
    },
    render: ((result: Record<string, string>) =>
      Object.entries(result)
        .map(([repository, patch]) => `# ${repository}\n${patch}`)
        .join('\n')) as Command['render'],
  },
  'upgrade deliver': {
    usage: 'hdp upgrade deliver <BATCH-ID> [--repo ID]',
    summary: 'Put the verified changes in the working trees. Never commits, pushes, merges or deploys.',
    options: { repo: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).lifecycle.deliver(
        required(context.args[0], 'the batch'),
        text(context.values.repo),
      ),
    render: ((result: Result<'deliver'>) =>
      [
        `delivered to the working tree of: ${result.delivered.join(', ') || 'nothing'}`,
        `left to a person: ${result.notDone.join(', ')}`,
        batchView(result.batch),
      ].join('\n')) as Command['render'],
  },
  'upgrade list': {
    usage: 'hdp upgrade list',
    summary: 'Batches of this workspace.',
    run: async (context) => (await context.harness()).lifecycle.batches(),
    render: ((result: BatchChange[]) =>
      table(
        ['batch', 'status', 'change', 'repositories', 'blocked by'],
        result.map((batch) => [
          batch.id,
          batch.status,
          batch.title,
          batch.items.length,
          batch.blockedReason ?? null,
        ]),
      )) as Command['render'],
  },
  'upgrade show': {
    usage: 'hdp upgrade show <BATCH-ID>',
    summary: 'A batch: its cohorts, what passed, what did not and why.',
    run: async (context) => (await context.harness()).lifecycle.batch(required(context.args[0], 'the batch')),
    render: batchView as Command['render'],
  },
};
