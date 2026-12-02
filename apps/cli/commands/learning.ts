// Commands of the learning pipeline: what may be learned from, experiences, datasets,
// candidates of skills and their evaluation, promotion and rollback, memory, and the
// knowledge dependency graph. None of them runs as part of a task.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  HdpError,
  type MemoryRecord,
  type SkillEvaluation,
  type SkillVersionRecord,
  type SplitComparison,
} from '../../../core/contracts/index.ts';
import type { Harness } from '../../../platform/harness-factory/index.ts';
import { fields, table } from '../render.ts';
import { type Command, integer, list, oneOf, required, text } from '../shared.ts';

type Learning = Harness['learning'];
type Result<K extends keyof Learning> = Learning[K] extends (...args: never[]) => infer R
  ? Awaited<R>
  : never;

const CATEGORIES = ['fact', 'decision', 'procedure', 'hypothesis'] as const;
const STATUSES = ['candidate', 'verified', 'deprecated', 'invalidated', 'quarantined'] as const;

const versionView = (record: SkillVersionRecord) =>
  fields([
    ['version', `${record.id} — ${record.skillId}@${record.version}`],
    ['status', record.status.toUpperCase()],
    ['reason', record.statusReason ?? null],
    ['origin', record.optimizer ? `${record.origin} (${record.optimizer})` : record.origin],
    ['derived from', record.parentId ?? null],
    ['learned from', record.learnedFrom],
    ['evaluation', record.evaluationId ?? null],
    ['digest', record.digest],
  ]);

const memoryView = (record: MemoryRecord) =>
  fields([
    ['record', record.id],
    ['namespace', `${record.scope}:${record.namespaceId}`],
    ['category', record.category],
    ['status', record.status.toUpperCase()],
    ['reason', record.statusReason ?? null],
    ['classification', record.classification],
    ['summary', record.summary],
    ['sources', record.sourceRefs],
    ['depends on', record.dependsOn],
    ['expires', record.expiresAt ?? null],
  ]);

const splitRow = (name: string, split: SplitComparison) => [
  name,
  split.baseline.scenarios,
  // Evaluations written before scenarios were repeated count one replay per scenario.
  `${split.baseline.verified}/${split.baseline.replays ?? split.baseline.scenarios}`,
  `${split.candidate.verified}/${split.candidate.replays ?? split.candidate.scenarios}`,
  split.candidate.scenarios ? split.candidate.successInterval.join('–') : null,
  split.baseline.tokens,
  split.candidate.tokens,
  split.regressions.length,
  split.baseline.errors + split.candidate.errors,
];

const evaluationView = (evaluation: SkillEvaluation) =>
  [
    fields([
      ['evaluation', evaluation.id],
      ['candidate', `${evaluation.candidateId} of ${evaluation.skillId}`],
      ['decision', evaluation.decision.toUpperCase()],
      ['why', evaluation.reasons],
      ['model', evaluation.model ? `${evaluation.provider}/${evaluation.model}` : evaluation.provider],
      ['tokens spent', evaluation.tokens],
      [
        'not replayed',
        `${evaluation.dataset.train.length} training scenario(s): the candidate was written from them`,
      ],
    ]),
    '',
    table(
      [
        'split',
        'scenarios',
        'installed verified',
        'candidate verified',
        'candidate 95% interval',
        'installed tokens',
        'candidate tokens',
        'regressions',
        'not measured',
      ],
      [splitRow('validation', evaluation.validation), splitRow('holdout', evaluation.holdout)],
    ),
    ...(evaluation.outcomes.some((item) => item.outcome.status !== 'verified')
      ? [
          '',
          'not verified:',
          ...evaluation.outcomes
            .filter((item) => item.outcome.status !== 'verified')
            .map(
              (item) =>
                `  ${item.split}/${item.variant} ${item.outcome.taskId ?? '-'}: ${item.outcome.status}${
                  item.outcome.failedPolicies.length ? ` [${item.outcome.failedPolicies.join(', ')}]` : ''
                }${item.outcome.detail ? ` — ${item.outcome.detail}` : ''}`,
            ),
        ]
      : []),
    ...(evaluation.decision === 'eligible' ? ['', `next: hdp skill promote ${evaluation.candidateId}`] : []),
  ].join('\n');

export const learningCommands: Record<string, Command> = {
  'learning allow': {
    usage: 'hdp learning allow <repository> [--share repository|system]',
    summary:
      'Let what happens in a repository be learned from. By default what is learned stays in that repository.',
    options: { share: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).learning.allow(
        required(context.args[0], 'the repository'),
        oneOf(context.values.share, ['repository', 'system'] as const, 'share') ?? 'repository',
      ),
    render: ((result: Result<'allow'>) =>
      `learning allowed in ${result.repositoryId}; what is learned ${
        result.share === 'system' ? 'may be used across its system' : 'stays in the repository'
      }`) as Command['render'],
  },
  'learning revoke': {
    usage: 'hdp learning revoke <repository>',
    summary: 'Withdraw the permission. Experiences collected there stop being used.',
    run: async (context) =>
      (await context.harness()).learning.revoke(required(context.args[0], 'the repository')),
    render: ((result: Result<'revoke'>) =>
      result.revoked
        ? `learning is no longer allowed in ${result.repositoryId}`
        : `learning was not allowed in ${result.repositoryId}`) as Command['render'],
  },
  'learning status': {
    usage: 'hdp learning status',
    summary: 'Where learning is allowed, what was collected, the budget of the pipeline and open candidates.',
    run: async (context) => (await context.harness()).learning.status(),
    render: ((result: Result<'status'>) =>
      [
        fields([
          ['optimizer', result.optimizer],
          [
            'budget',
            `${result.budget.consumedTokens.toLocaleString('en-US')} of ${result.budget.maxTokens.toLocaleString('en-US')} tokens spent`,
          ],
          ['experiences', result.experiences.total],
          ['by status', result.experiences.byStatus],
          ['by namespace', result.experiences.byNamespace],
          ['candidates', result.candidates.map((item) => `${item.id} (${item.skill}, ${item.status})`)],
          ['skills not loadable', result.notLoadable.map((item) => `${item.skill} (${item.reason})`)],
        ]),
        '',
        table(
          ['repository', 'what is learned', 'allowed by', 'since'],
          result.permissions.map((item) => [
            item.repositoryId,
            item.share === 'system' ? 'shared with its system' : 'stays in the repository',
            item.grantedBy,
            item.grantedAt,
          ]),
        ),
      ].join('\n')) as Command['render'],
  },
  'learning collect': {
    usage: 'hdp learning collect',
    summary: 'Turn finished runs into experiences, where learning is allowed. No model is called.',
    run: async (context) => (await context.harness()).learning.collect(),
    render: ((result: Result<'collect'>) =>
      [
        `${result.collected.length} experience(s) collected, ${result.skipped.length} run(s) left out`,
        ...(result.collected.length
          ? [
              '',
              table(
                ['record', 'run', 'namespace', 'outcome', 'status'],
                result.collected.map((item) => [
                  item.memoryId,
                  item.runId,
                  item.namespace,
                  item.outcome,
                  item.status,
                ]),
              ),
            ]
          : []),
        ...result.skipped.map((item) => `left out ${item.runId}: ${item.reason}`),
      ].join('\n')) as Command['render'],
  },
  'learning experiences': {
    usage: 'hdp learning experiences [--namespace scope:id]',
    summary: 'Experiences on record: what each run was, how it ended and what that is attributed to.',
    options: { namespace: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).learning.experiences(
        text(context.values.namespace) ? { namespace: text(context.values.namespace) as string } : {},
      ),
    render: ((rows: Result<'experiences'>) =>
      table(
        ['record', 'namespace', 'status', 'run', 'outcome', 'attributed to', 'skills', 'tokens'],
        rows.map((row) => [
          row.memoryId,
          row.namespace,
          row.status,
          row.runId,
          row.outcome,
          row.cause,
          row.skills.join(', ') || null,
          row.tokens,
        ]),
      )) as Command['render'],
  },
  'learning dataset': {
    usage: 'hdp learning dataset <skill>',
    summary:
      'How the experiences a skill may learn from split into training, validation and holdout scenarios.',
    run: async (context) =>
      (await context.harness()).learning.dataset(required(context.args[0], 'the skill')),
    render: ((result: Result<'dataset'>) =>
      [
        fields([
          ['skill', result.skill],
          ['dataset', result.digest],
          ['experiences used', result.authorized],
          ['train', `${result.train.length} scenario(s)`],
          ['validation', `${result.validation.length} scenario(s)`],
          ['holdout', `${result.holdout.length} scenario(s)`],
        ]),
        ...result.excluded.map((item) => `not used ${item.memoryId}: ${item.reason}`),
      ].join('\n')) as Command['render'],
  },

  'skill optimize': {
    usage: 'hdp skill optimize <skill>',
    summary:
      'Ask the optimizer for a better text of a skill from its training scenarios. The result is a candidate, not installed.',
    run: async (context) =>
      (await context.harness()).learning.optimize(required(context.args[0], 'the skill')),
    render: ((result: Result<'optimize'>) =>
      [
        versionView(result.candidate),
        fields([
          ['rationale', result.rationale],
          ['written from', `${result.dataset.train} training scenario(s)`],
          ['kept apart', `${result.dataset.validation} validation, ${result.dataset.holdout} holdout`],
          ['tokens spent', result.tokens],
          ['next', result.next],
        ]),
      ].join('\n')) as Command['render'],
  },
  'skill versions': {
    usage: 'hdp skill versions [skill]',
    summary: 'Versions of skills on record: installed, candidates, replaced, withdrawn.',
    run: async (context) => (await context.harness()).learning.versions(context.args[0]),
    render: ((rows: Result<'versions'>) =>
      table(
        ['id', 'skill', 'version', 'status', 'installed', 'origin', 'evaluation', 'reason'],
        rows.map((row) => [
          row.id,
          row.skillId,
          row.version,
          row.status,
          row.installed ? 'yes' : null,
          row.origin,
          row.evaluationId ?? null,
          row.statusReason?.slice(0, 70) ?? null,
        ]),
      )) as Command['render'],
  },
  'skill show': {
    usage: 'hdp skill show <VERSION>',
    summary: 'The text of a version of a skill and, if it was evaluated, how it compared.',
    run: async (context) =>
      (await context.harness()).learning.show(required(context.args[0], 'the version id')),
    render: ((result: Result<'show'>) =>
      [
        versionView(result),
        '',
        result.body,
        ...(result.evaluation ? ['', evaluationView(result.evaluation)] : []),
      ].join('\n')) as Command['render'],
  },
  'skill evaluate': {
    usage: 'hdp skill evaluate <CANDIDATE> [--provider ID]',
    summary:
      'Replay the scenarios kept apart for a candidate with it and with the installed version, and compare.',
    options: { provider: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).learning.evaluate(
        required(context.args[0], 'the candidate id'),
        text(context.values.provider) ? { provider: text(context.values.provider) as string } : {},
      ),
    render: evaluationView as Command['render'],
    exitCode: ((result: SkillEvaluation) =>
      result.decision === 'eligible' ? 0 : result.decision === 'rejected' ? 9 : 10) as Command['exitCode'],
  },
  'skill promote': {
    usage: 'hdp skill promote <CANDIDATE>',
    summary: 'Install a candidate that an evaluation found eligible. The version it replaces is kept.',
    run: async (context) =>
      (await context.harness()).learning.promote(required(context.args[0], 'the candidate id')),
    render: ((result: Result<'promote'>) =>
      [
        `${result.skill} is now version ${result.version.version} (${result.version.id})`,
        fields([
          ['replaces', `${result.previous.id} (version ${result.previous.version}), kept for rollback`],
          ['evaluation', result.evaluation],
          ['harness.lock', result.lockRebuilt ? 'rebuilt' : 'not present'],
        ]),
      ].join('\n')) as Command['render'],
  },
  'skill rollback': {
    usage: 'hdp skill rollback <skill> --reason TEXT',
    summary: 'Go back to the version the last promotion replaced, recording why.',
    options: { reason: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).learning.rollback(
        required(context.args[0], 'the skill'),
        required(text(context.values.reason), '--reason'),
      ),
    render: ((result: Result<'rollback'>) =>
      [
        `${result.skill} is back at version ${result.version.version} (${result.version.id})`,
        fields([
          ['withdrawn', `${result.withdrawn.id} (version ${result.withdrawn.version})`],
          ['reason', result.withdrawn.statusReason ?? null],
          ['harness.lock', result.lockRebuilt ? 'rebuilt' : 'not present'],
        ]),
      ].join('\n')) as Command['render'],
  },
  'skill quarantine': {
    usage: 'hdp skill quarantine <skill> --reason TEXT',
    summary: 'Take an installed skill out of use: no task loads it until it is reinstated.',
    options: { reason: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).learning.setStatus(
        required(context.args[0], 'the skill'),
        'quarantined',
        required(text(context.values.reason), '--reason'),
      ),
    render: versionView as Command['render'],
  },
  'skill reinstate': {
    usage: 'hdp skill reinstate <skill> --reason TEXT',
    summary: 'Put a stale or quarantined skill back in use, as a decision of yours that is recorded.',
    options: { reason: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).learning.setStatus(
        required(context.args[0], 'the skill'),
        'active',
        required(text(context.values.reason), '--reason'),
      ),
    render: versionView as Command['render'],
  },
  'skill history': {
    usage: 'hdp skill history <skill>',
    summary: 'Everything on record about a skill: versions, evaluations, promotions and rollbacks.',
    run: async (context) =>
      (await context.harness()).learning.history(required(context.args[0], 'the skill')),
    render: ((result: Result<'history'>) =>
      [
        table(
          ['id', 'version', 'status', 'installed', 'origin', 'evaluation', 'reason'],
          result.versions.map((row) => [
            row.id,
            row.version,
            row.status,
            row.installed ? 'yes' : null,
            row.origin,
            row.evaluationId ?? null,
            row.statusReason?.slice(0, 70) ?? null,
          ]),
        ),
        '',
        table(
          ['evaluation', 'candidate', 'decision', 'holdout (installed → candidate)', 'tokens'],
          result.evaluations.map((item) => [
            item.id,
            item.candidateId,
            item.decision,
            `${item.holdout.baseline.verified}/${item.holdout.baseline.replays ?? item.holdout.baseline.scenarios} → ${item.holdout.candidate.verified}/${item.holdout.candidate.replays ?? item.holdout.candidate.scenarios}`,
            item.tokens,
          ]),
        ),
        '',
        ...result.events.map((event) => `${event.at}  ${event.type}  by ${event.by}`),
      ].join('\n')) as Command['render'],
  },

  'memory add': {
    usage:
      'hdp memory add --namespace scope:id --category fact|decision|procedure|hypothesis --summary TEXT (--content TEXT | --file FILE) [--source REF,…] [--classification C] [--expires DATE] [--depends-on FACT,…] [--supersedes ID]',
    summary:
      'Keep a record in a namespace, as a candidate. Something that looks like a credential is removed.',
    options: {
      namespace: { type: 'string' },
      category: { type: 'string' },
      summary: { type: 'string' },
      content: { type: 'string' },
      file: { type: 'string' },
      source: { type: 'string' },
      classification: { type: 'string' },
      expires: { type: 'string' },
      'depends-on': { type: 'string' },
      supersedes: { type: 'string' },
    },
    async run(context) {
      const { values } = context;
      const file = text(values.file);
      const content = file ? readFileSync(resolve(context.cwd, file), 'utf8') : text(values.content);
      if (!content) throw new HdpError('usage', 'give --content TEXT or --file FILE');
      return (await context.harness()).learning.remember({
        namespace: required(text(values.namespace), '--namespace'),
        category: required(
          oneOf(values.category, CATEGORIES, 'category'),
          '--category',
        ) as (typeof CATEGORIES)[number],
        summary: required(text(values.summary), '--summary'),
        content,
        sources: list(values.source),
        dependsOn: list(values['depends-on']),
        ...(text(values.classification) ? { classification: text(values.classification) as string } : {}),
        ...(text(values.expires) ? { expiresAt: text(values.expires) as string } : {}),
        ...(text(values.supersedes) ? { supersedes: text(values.supersedes) as string } : {}),
      });
    },
    render: memoryView as Command['render'],
  },
  'memory list': {
    usage: 'hdp memory list [--namespace scope:id] [--category C] [--status S]',
    summary: 'Records in memory with their namespace, status and where they come from.',
    options: { namespace: { type: 'string' }, category: { type: 'string' }, status: { type: 'string' } },
    async run(context) {
      const category = oneOf(context.values.category, [...CATEGORIES, 'experience'] as const, 'category');
      const status = oneOf(context.values.status, STATUSES, 'status');
      return (await context.harness()).learning.memories({
        ...(text(context.values.namespace) ? { namespace: text(context.values.namespace) as string } : {}),
        ...(category ? { category } : {}),
        ...(status ? { status } : {}),
      });
    },
    render: ((rows: Result<'memories'>) =>
      table(
        ['record', 'namespace', 'category', 'status', 'classification', 'sources', 'summary'],
        rows.map((row) => [
          row.id,
          `${row.scope}:${row.namespaceId}`,
          row.category,
          row.expired ? `${row.status} (expired)` : row.status,
          row.classification,
          row.sourceRefs.length,
          row.summary.slice(0, 60),
        ]),
      )) as Command['render'],
  },
  'memory verify': {
    usage: 'hdp memory verify <ID> [--evidence REF,…]',
    summary: 'Mark a candidate record as verified. It needs a source; a hypothesis needs new evidence.',
    options: { evidence: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).learning.verifyMemory(
        required(context.args[0], 'the record id'),
        list(context.values.evidence),
      ),
    render: memoryView as Command['render'],
  },
  'memory invalidate': {
    usage: 'hdp memory invalidate <ID> --reason TEXT',
    summary: 'Mark a record as no longer true. It stays on record and is not used.',
    options: { reason: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).learning.invalidateMemory(
        required(context.args[0], 'the record id'),
        required(text(context.values.reason), '--reason'),
      ),
    render: memoryView as Command['render'],
  },
  'memory promote': {
    usage: 'hdp memory promote <ID> --to scope:id',
    summary: 'Copy a verified record to a scope that reaches further, if its classification allows it.',
    options: { to: { type: 'string' } },
    run: async (context) =>
      (await context.harness()).learning.promoteMemory(
        required(context.args[0], 'the record id'),
        required(text(context.values.to), '--to'),
      ),
    render: memoryView as Command['render'],
  },
  'memory search': {
    usage: 'hdp memory search <question> (--task ID | --namespace scope:id[,…]) [--limit N]',
    summary: 'Verified memory about a question, only from the namespaces of a task or the ones named.',
    options: { task: { type: 'string' }, namespace: { type: 'string' }, limit: { type: 'string' } },
    async run(context) {
      const limit = integer(context.values.limit, 'limit');
      return (await context.harness()).learning.searchMemory(context.args.join(' '), {
        ...(text(context.values.task) ? { taskId: text(context.values.task) as string } : {}),
        namespaces: list(context.values.namespace),
        ...(limit ? { limit } : {}),
      });
    },
    render: ((result: Result<'searchMemory'>) =>
      [
        `searched: ${result.namespaces.join(', ')}`,
        ...(result.results.length === 0 ? ['(nothing verified matches)'] : []),
        ...result.results.map(
          (item) =>
            `\n## ${item.id} — ${item.namespace} (${item.category})\n${item.summary}\n${item.content}\nsources: ${item.sources.join(', ') || '-'}`,
        ),
      ].join('\n')) as Command['render'],
  },

  'knowledge refresh': {
    usage: 'hdp knowledge refresh',
    summary:
      'Compare the facts skills and memory stand on with the last refresh; mark only what no longer holds.',
    run: async (context) => (await context.harness()).learning.refreshKnowledge(),
    render: ((result: Result<'refreshKnowledge'>) =>
      [
        result.baseline
          ? `${result.facts} fact(s) observed for the first time: this is the baseline`
          : `${result.facts} fact(s) observed, ${result.changes.length} changed, ${result.untouched} artifact(s) untouched`,
        ...result.changes.map(
          (change) => `changed ${change.fact}: ${change.before} → ${change.after ?? 'gone'}`,
        ),
        ...result.impacts.map(
          (impact) =>
            `${impact.effect === 'invalidate' ? (impact.kind === 'skill' ? 'stale' : 'invalidated') : 'to revalidate'} ${impact.kind} ${impact.id}: ${impact.reason}`,
        ),
        ...result.unobserved.map((fact) => `not observed: ${fact}`),
      ].join('\n')) as Command['render'],
  },
  'knowledge graph': {
    usage: 'hdp knowledge graph',
    summary: 'Which skills and memory records stand on which facts, and what was last observed.',
    run: async (context) => (await context.harness()).learning.knowledgeGraph(),
    render: ((result: Result<'knowledgeGraph'>) =>
      table(
        ['artifact', 'status', 'fact', 'holds for', 'last observed'],
        result.artifacts.flatMap((artifact) =>
          artifact.dependsOn.map((dependency) => [
            `${artifact.kind} ${artifact.id}`,
            artifact.status,
            dependency.fact,
            dependency.range ?? 'as it was',
            dependency.observed,
          ]),
        ),
      )) as Command['render'],
  },
};
