// Commands for specifications, quality profiles, verification, evidence, features and skills.
import { resolve } from 'node:path';
import { EXIT_CODES, type VerificationReport } from '../../../core/contracts/index.ts';
import { loadSpecification } from '../../../engineering/specifications/index.ts';
import type { Harness } from '../../../platform/harness-factory/index.ts';
import { fields, table } from '../render.ts';
import { type Command, required, text } from '../shared.ts';

type Assurance = Harness['assurance'];
type Approved = Awaited<ReturnType<Assurance['approveOracle']>>;

function renderSpecification(approved: Approved): string {
  const { specification } = approved;
  return [
    fields([
      ['task', approved.taskId],
      ['reference', specification.id ?? null],
      ['version', `v${approved.version} approved by ${approved.approvedBy} at ${approved.approvedAt}`],
      ['objective', specification.objective],
      ['risk', specification.risk ?? null],
      ['requirements', specification.requirements],
      ['scope.write', specification.scope.write],
      ['scope.verify', specification.scope.verify],
    ]),
    ...(specification.invariants.length
      ? ['', 'invariants:', ...specification.invariants.map((item) => `  - ${item}`)]
      : []),
    '',
    table(
      ['criterion', 'mandatory', 'verification', 'behaviour'],
      specification.acceptance.map((criterion) => [
        criterion.id,
        criterion.mandatory ? 'yes' : 'no',
        criterion.verification.join(', '),
        criterion.behavior,
      ]),
    ),
    '',
    table(
      ['repository', 'baseline commit', 'protected files'],
      Object.keys(approved.baselines)
        .sort()
        .map((id) => [id, approved.baselines[id], Object.keys(approved.oracles[id]?.files ?? {}).length]),
    ),
  ].join('\n');
}

function renderReport(report: VerificationReport): string {
  const lines = [
    fields([
      ['verification', `${report.id} — ${report.status.toUpperCase()}`],
      ['task', `${report.taskId} (risk ${report.risk}, specification v${report.specificationVersion})`],
      ['policy', report.policyVersion],
    ]),
    '',
    table(
      ['repository', 'base commit', 'evaluated content'],
      Object.entries(report.candidates).map(([id, candidate]) => [
        id,
        candidate.baseCommitOid.slice(0, 12),
        candidate.treeDigest,
      ]),
    ),
    '',
    table(
      ['check', 'gate', 'repository', 'status', 'mandatory', 'isolation', 'note'],
      report.results.map((result) => [
        result.policyId,
        result.gate,
        result.repositoryId,
        result.status,
        result.mandatory ? 'yes' : 'no',
        result.isolation,
        result.applicabilityReason ??
          (result.metrics
            ? Object.entries(result.metrics)
                .map(([key, value]) => `${key}=${value}`)
                .join(' ')
            : null),
      ]),
    ),
  ];
  const findings = report.results.flatMap((result) => result.findings);
  if (findings.length) {
    lines.push('', 'findings:');
    for (const finding of findings) {
      const where = finding.file ? ` ${finding.file}${finding.line ? `:${finding.line}` : ''}` : '';
      lines.push(`  [${finding.policyId}]${where} ${finding.message}`);
      if (finding.actual)
        for (const line of finding.actual.split('\n').slice(-8)) lines.push(`      ${line}`);
      if (finding.suggestedAction) lines.push(`      → ${finding.suggestedAction}`);
    }
  }
  if (report.criteria.length) {
    lines.push(
      '',
      table(
        ['criterion', 'status', 'missing verification'],
        report.criteria.map((criterion) => [
          criterion.id,
          criterion.status,
          criterion.missing.join(', ') || null,
        ]),
      ),
    );
  }
  return lines.join('\n');
}

const verificationExitCode = (report: VerificationReport): number =>
  report.status === 'passed'
    ? 0
    : EXIT_CODES[report.status === 'failed' ? 'verification-failed' : 'verification-error'];

export const assuranceCommands: Record<string, Command> = {
  'spec show': {
    usage: 'hdp spec show <TASK>',
    summary: 'Show the approved specification of a task: criteria, baselines and protected files.',
    run: async (context) =>
      (await context.harness()).assurance.specification(required(context.args[0], 'the task id')),
    render: renderSpecification as Command['render'],
  },
  'spec update': {
    usage: 'hdp spec update <TASK> --spec FILE',
    summary: 'Replace the specification of a task. It is a new version: earlier evidence stops applying.',
    options: { spec: { type: 'string' } },
    async run(context) {
      const file = required(text(context.values.spec), '--spec');
      return (await context.harness()).assurance.updateSpecification(
        required(context.args[0], 'the task id'),
        loadSpecification(resolve(context.cwd, file)),
      );
    },
    render: renderSpecification as Command['render'],
  },
  'spec approve': {
    usage: 'hdp spec approve <TASK>',
    summary: 'Approve the protected acceptance files as they are now (new specification version).',
    run: async (context) =>
      (await context.harness()).assurance.approveOracle(required(context.args[0], 'the task id')),
    render: renderSpecification as Command['render'],
  },
  'quality init': {
    usage: 'hdp quality init <repository> [--write]',
    summary: 'Propose a quality profile from the repository scripts. Printed unless --write is given.',
    options: { write: { type: 'boolean' } },
    run: async (context) =>
      (await context.harness()).assurance.proposeProfile(
        required(context.args[0], 'the repository id'),
        context.values.write === true,
      ),
    render: ((result: ReturnType<Assurance['proposeProfile']>) =>
      result.written
        ? `wrote ${result.path}\nreview it, then: hdp quality approve ${result.repositoryId}`
        : `${result.yaml}\n# proposal only; save it as ${result.path} (or pass --write) and approve it`) as Command['render'],
  },
  'quality approve': {
    usage: 'hdp quality approve <repository>',
    summary: 'Approve the quality profile of a repository as it is now. Verification runs the approved copy.',
    run: async (context) =>
      (await context.harness()).assurance.approveProfile(required(context.args[0], 'the repository id')),
    render: ((result: ReturnType<Assurance['approveProfile']>) =>
      [
        `approved ${result.repositoryId} ${result.digest}`,
        '',
        table(
          ['check', 'gate', 'kind', 'severity', 'required from', 'provides'],
          result.profile.checks.map((check) => [
            check.id,
            check.gate,
            check.kind,
            check.severity,
            check.requiredFrom,
            check.provides.join(', '),
          ]),
        ),
      ].join('\n')) as Command['render'],
  },
  verify: {
    usage: 'hdp verify <TASK>',
    summary: 'Verify the current candidate of a task with the approved checks. Exit 0 only when verified.',
    run: async (context) =>
      (await context.harness()).assurance.verify(required(context.args[0], 'the task id')),
    render: renderReport as Command['render'],
    exitCode: verificationExitCode as Command['exitCode'],
  },
  evidence: {
    usage: 'hdp evidence <TASK>',
    summary: 'Show the latest evidence of a task and whether it still describes the current content.',
    run: async (context) =>
      (await context.harness()).assurance.evidence(required(context.args[0], 'the task id')),
    render: ((view: Awaited<ReturnType<Assurance['evidence']>>) =>
      [
        view.current ? 'CURRENT: this evidence describes the content that exists now.' : 'NOT CURRENT:',
        ...view.staleReasons.map((reason) => `  - ${reason}`),
        ...(view.report ? ['', renderReport(view.report)] : []),
      ].join('\n')) as Command['render'],
  },
  features: {
    usage: 'hdp features',
    summary: 'Feature list derived from evidence: what is verified, pending, failed or blocked.',
    run: async (context) => (await context.harness()).assurance.features(),
    render: ((features: Awaited<ReturnType<Assurance['features']>>) =>
      table(
        ['task', 'ref', 'status', 'criteria verified', 'evidence', 'objective'],
        features.map((feature) => [
          feature.taskId,
          feature.ref,
          feature.status,
          `${feature.criteria.filter((criterion) => criterion.status === 'verified').length}/${feature.criteria.length}`,
          feature.evidence ? `${feature.evidence.id}${feature.evidence.current ? '' : ' (stale)'}` : null,
          feature.objective.slice(0, 60),
        ]),
      )) as Command['render'],
  },
  'skills list': {
    usage: 'hdp skills list [--task TASK]',
    summary: 'List available skills and, for a task, which would be activated and at what token cost.',
    options: { task: { type: 'string' } },
    run: async (context) => (await context.harness()).assurance.skills(text(context.values.task)),
    render: ((result: ReturnType<Assurance['skills']>) =>
      [
        table(
          ['skill', 'version', 'discovery tokens', 'activation tokens', 'loadable', 'description'],
          result.available.map((skill) => [
            skill.id,
            skill.version,
            skill.discoveryTokens,
            skill.activationTokens,
            skill.blocked ? `no (${skill.blocked.slice(0, 50)})` : 'yes',
            skill.description.slice(0, 70),
          ]),
        ),
        ...('task' in result && result.task
          ? [
              '',
              fields([
                ['task', `${result.task.taskId} (${result.task.category}, T${result.task.tier})`],
                ['active', result.task.active],
                ['activation tokens', result.task.activationTokens],
                ['deferred', result.task.deferred],
                ['not applicable', result.task.excluded.map((item) => `${item.id} (${item.reason})`)],
              ]),
            ]
          : []),
        ...result.problems.flatMap((problem) => [
          '',
          `invalid skill ${problem.path}:`,
          ...problem.problems.map((item) => `  - ${item}`),
        ]),
      ].join('\n')) as Command['render'],
  },
  'policies list': {
    usage: 'hdp policies list',
    summary: 'Show the protected policies in force: constitution, policy version and approved profiles.',
    run: async (context) => (await context.harness()).assurance.policies(),
    render: ((result: ReturnType<Assurance['policies']>) =>
      [
        fields([
          ['policy version', result.policyVersion],
          ['constitution', `v${result.constitution.version} ${result.constitution.digest}`],
        ]),
        '',
        table(
          ['repository', 'profile', 'approved by', 'in sync with file', 'checks'],
          result.profiles.map((profile) => [
            profile.repositoryId,
            profile.approved?.profile ?? '(none approved)',
            profile.approved?.approvedBy ?? null,
            profile.approved ? (profile.inSync ? 'yes' : 'NO') : null,
            profile.checks.map((check) => check.id).join(', ') || null,
          ]),
        ),
      ].join('\n')) as Command['render'],
  },
  'agents-md': {
    usage: 'hdp agents-md <repository>',
    summary: 'Print a concise AGENTS.md for a repository, derived from its approved profile.',
    run: async (context) => ({
      markdown: (await context.harness()).assurance.agentsMd(required(context.args[0], 'the repository id')),
    }),
    render: ((result: { markdown: string }) => result.markdown) as Command['render'],
  },
};
