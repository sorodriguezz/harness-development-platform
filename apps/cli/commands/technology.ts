// Commands for the technology inventory, version selection, dependency admission, security
// scan and documentation grounding.
import type { AdmissionDecision } from '../../../core/contracts/index.ts';
import { type Harness, parsePackageSpec } from '../../../platform/harness-factory/index.ts';
import { fields, table } from '../render.ts';
import { type Command, list, required, text } from '../shared.ts';

type Technology = Harness['technology'];

const ADMISSION_EXIT: Record<AdmissionDecision['status'], number> = { admitted: 0, rejected: 9, blocked: 10 };

export const technologyCommands: Record<string, Command> = {
  'tech inventory': {
    usage: 'hdp tech inventory [--repo ID]',
    summary: 'What each repository actually resolves (from lockfiles) and how complete that knowledge is.',
    options: { repo: { type: 'string' } },
    run: async (context) => (await context.harness()).technology.inventory(text(context.values.repo)),
    render: ((items: ReturnType<Technology['inventory']>) =>
      table(
        ['repository', 'coverage', 'declared', 'direct', 'transitive', 'read from', 'not readable yet'],
        items.map((item) =>
          item.available
            ? [
                item.repositoryId,
                item.coverage,
                item.declared.length,
                item.direct,
                item.transitive,
                item.sources.join(', '),
                item.unsupported.join(', '),
              ]
            : [item.repositoryId, 'not on disk', null, null, null, null, null],
        ),
      )) as Command['render'],
  },
  'tech recommend': {
    usage: 'hdp tech recommend <package[@range]> [--repo ID]',
    summary: 'The version selection policy would choose now, and why other versions are not eligible.',
    options: { repo: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).technology.recommend(
        parsePackageSpec(required(context.args[0], 'the package')),
        text(context.values.repo),
      ),
    render: ((result: Awaited<ReturnType<Technology['recommend']>>) =>
      [
        fields([
          ['package', result.package],
          ['installed', result.installed ?? null],
          ['recommended', result.recommended ?? 'none'],
          ['latest in registry', result.latest ?? null],
          ['migration available', result.migrationAvailable ?? null],
          ['note', result.note ?? null],
        ]),
        '',
        table(
          ['version', 'eligible', 'published', 'why not'],
          result.candidates.map((candidate) => [
            candidate.version,
            candidate.eligible ? 'yes' : 'no',
            candidate.publishedAt?.slice(0, 10),
            candidate.reasons.join('; '),
          ]),
        ),
      ].join('\n')) as Command['render'],
  },
  'deps evaluate': {
    usage: 'hdp deps evaluate <package[@version]> [--repo ID]',
    summary:
      'Evaluate a dependency for admission and record the decision. Exit 0 admitted, 9 rejected, 10 blocked.',
    options: { repo: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).technology.evaluateDependency(
        parsePackageSpec(required(context.args[0], 'the package')),
        text(context.values.repo),
      ),
    render: ((decision: AdmissionDecision) =>
      [
        fields([
          ['package', decision.purl],
          ['decision', decision.status.toUpperCase()],
          ['registry', `${decision.evidence.registry} (${decision.evidence.registryStatus})`],
          [
            'security',
            `${decision.evidence.securityStatus} according to ${decision.evidence.advisorySource}`,
          ],
          ['security evidence from', decision.evidence.advisoriesRetrievedAt ?? null],
          ['dependencies examined', decision.evidence.transitiveCoverage],
          ['license', decision.evidence.license ?? null],
        ]),
        ...(decision.reasons.length ? ['', ...decision.reasons.map((reason) => `  - ${reason}`)] : []),
        ...(decision.status === 'admitted'
          ? ['', 'Admitted on the evidence available now. This is not a guarantee of safety.']
          : []),
      ].join('\n')) as Command['render'],
    exitCode: ((decision: AdmissionDecision) => ADMISSION_EXIT[decision.status]) as Command['exitCode'],
  },
  'security scan': {
    usage: 'hdp security scan [--repo ID]',
    summary:
      'Known vulnerabilities of what repositories resolve, from current evidence. Never reports "safe".',
    options: { repo: { type: 'string' } },
    run: async (context) => (await context.harness()).technology.scan(text(context.values.repo)),
    render: ((result: Awaited<ReturnType<Technology['scan']>>) =>
      [
        `mode: ${result.mode} · source queries: ${result.sourceQueries}`,
        '',
        table(
          ['repository', 'packages', 'affected', 'no known vulnerabilities', 'unknown', 'stale', 'statement'],
          result.repositories.map((report) => [
            report.repositoryId,
            report.packages,
            report.counts.affected,
            report.counts['no-known-vulnerabilities'],
            report.counts.unknown,
            report.counts.stale,
            report.statement,
          ]),
        ),
        ...result.repositories.flatMap((report) => [
          ...report.affected.flatMap((item) => [
            '',
            `${report.repositoryId}: ${item.purl} (${item.relationship})`,
            ...item.advisories.map(
              (advisory) =>
                `  ${advisory.id} ${advisory.severity}${advisory.fixedIn.length ? ` — fixed in ${advisory.fixedIn.join(', ')}` : ''} — ${advisory.summary}`,
            ),
          ]),
          ...report.unknownReasons.map((reason) => `${report.repositoryId}: no evidence — ${reason}`),
        ]),
      ].join('\n')) as Command['render'],
  },
  'docs resolve': {
    usage: 'hdp docs resolve <package[@version]> --repo ID [--symbol a,b] [--allow-nearest]',
    summary: 'Documentation and API evidence for a package, tied to an exact version.',
    options: { repo: { type: 'string' }, symbol: { type: 'string' }, 'allow-nearest': { type: 'boolean' } },
    run: async (context) =>
      (await context.harness()).technology.documentation(
        parsePackageSpec(required(context.args[0], 'the package')),
        required(text(context.values.repo), '--repo'),
        list(context.values.symbol),
        context.values['allow-nearest'] !== true,
      ),
    render: ((result: Awaited<ReturnType<Technology['documentation']>>) =>
      result.status === 'unknown'
        ? [
            `UNKNOWN: ${result.reason}`,
            ...(result.nearest ? [`nearest available: ${result.nearest.version} (not exact)`] : []),
          ].join('\n')
        : [
            fields([
              ['technology', `${result.evidence.technology}@${result.evidence.version}`],
              ['exact version', result.evidence.exact ? 'yes' : 'NO'],
              ['source', `${result.evidence.source}: ${result.evidence.sourceRef}`],
              ['symbols found', result.evidence.symbolsFound],
            ]),
            ...result.findings.map((finding) => `  ${finding}`),
          ].join('\n')) as Command['render'],
  },
};
