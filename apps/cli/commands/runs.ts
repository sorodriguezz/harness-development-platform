// Commands for runs: the engineering loop, its recovery, approval and delivery.
import { type EngineeringRun, HdpError } from '../../../core/contracts/index.ts';
import { type Harness, PROFILES, type Profile } from '../../../platform/harness-factory/index.ts';
import { fields, table } from '../render.ts';
import { type Command, integer, list, oneOf, required, text } from '../shared.ts';

type Runs = Harness['runs'];

/** 0 when the run reached a verified result; otherwise the kind of stop. */
const runExitCode = (run: EngineeringRun): number =>
  run.status === 'completed' || run.status === 'awaiting_approval' ? 0 : run.status === 'cancelled' ? 7 : 10;

export function renderRun(run: EngineeringRun): string {
  const last = run.attempts.at(-1);
  return [
    fields([
      ['run', `${run.id} — ${run.status.toUpperCase()}${run.stopReason ? ` (${run.stopReason})` : ''}`],
      ['task', run.taskId],
      ['strategy', `${run.strategy.mode}: ${run.strategy.reason}`],
      ['provider', `${run.provider}${run.escalatedTo ? `, escalated to ${run.escalatedTo}` : ''}`],
      ['attempts', run.attempts.length],
      [
        'last verification',
        last
          ? `${last.verificationId} ${last.verificationStatus} (${last.blockingFindings} blocking finding(s))`
          : null,
      ],
      ['detail', run.stopDetail ?? null],
      ['next', run.nextAction ?? null],
    ]),
    ...(run.attempts.length
      ? [
          '',
          table(
            ['attempt', 'verification', 'findings', 'edits applied', 'edits rejected'],
            run.attempts.map((attempt) => [
              attempt.attempt,
              attempt.verificationStatus,
              attempt.blockingFindings,
              attempt.appliedEdits,
              attempt.rejectedEdits.map((edit) => `${edit.path}: ${edit.reason}`).join('; ') || null,
            ]),
          ),
        ]
      : []),
  ].join('\n');
}

export const runCommands: Record<string, Command> = {
  run: {
    usage:
      'hdp run <TASK> [--provider ID]  |  hdp run "what you want" [--repo a,b] [--profile balanced|thorough|critical] [--max-tokens N]',
    summary:
      'Run a task: implement in an isolated copy, verify, repair from evidence, stop when verified or blocked. Given words instead of a task id, open the task first and run it.',
    options: {
      provider: { type: 'string' },
      repo: { type: 'string' },
      profile: { type: 'string' },
      'max-tokens': { type: 'string' },
    },
    async run(context) {
      const provider = text(context.values.provider);
      const controller = new AbortController();
      process.once('SIGINT', () => controller.abort());
      const harness = await context.harness();
      const [first] = context.args;
      if (first && /^TASK-\d+$/.test(first) && context.args.length === 1)
        return harness.runs.start(first, provider ? { provider } : {}, controller.signal);
      if (provider) throw new HdpError('usage', '--provider applies to a task id; words use agents.runs');
      const profile = oneOf<Profile>(context.values.profile, PROFILES, 'profile');
      const maxTokens = integer(context.values['max-tokens'], 'max-tokens');
      const result = await harness.managed.run(
        required(context.args.join(' ').trim() || undefined, 'what you want done, or a task id'),
        {
          repositories: list(context.values.repo),
          ...(profile ? { profile } : {}),
          ...(maxTokens === undefined ? {} : { maxTokens }),
        },
        controller.signal,
      );
      return result.run;
    },
    render: renderRun as Command['render'],
    exitCode: runExitCode as Command['exitCode'],
  },
  resume: {
    usage: 'hdp resume <RUN>',
    summary: 'Continue a run from its saved state, e.g. after an interruption or after raising its budget.',
    async run(context) {
      const controller = new AbortController();
      process.once('SIGINT', () => controller.abort());
      return (await context.harness()).runs.resume(
        required(context.args[0], 'the run id'),
        controller.signal,
      );
    },
    render: renderRun as Command['render'],
    exitCode: runExitCode as Command['exitCode'],
  },
  cancel: {
    usage: 'hdp cancel <RUN>',
    summary: 'Cancel a run. Usage already consumed stays accounted.',
    run: async (context) => (await context.harness()).runs.cancel(required(context.args[0], 'the run id')),
    render: renderRun as Command['render'],
  },
  'run show': {
    usage: 'hdp run show <RUN>',
    summary: 'Handoff of a run: state, what is verified and pending, budget and the next action.',
    run: async (context) => (await context.harness()).runs.handoff(required(context.args[0], 'the run id')),
    render: ((handoff: ReturnType<Runs['handoff']>) =>
      [
        `# Handoff: ${handoff.task} / ${handoff.run}`,
        `- State: ${handoff.state}${handoff.reason ? ` — ${handoff.reason}` : ''}${handoff.detail ? `: ${handoff.detail}` : ''}`,
        `- Strategy: ${handoff.strategy}`,
        `- Attempts: ${handoff.attempts}${handoff.escalatedTo ? ` (escalated to ${handoff.escalatedTo})` : ''}`,
        `- Verified: ${handoff.verified.join(', ') || 'none'}; evidence ${handoff.lastVerification ?? 'none'}`,
        `- Pending: ${handoff.pending.join(', ') || 'none'}; ${handoff.openFindings} blocking finding(s)`,
        `- Budget: ${handoff.budget.consumed} consumed, ${handoff.budget.uncertain} uncertain, ${handoff.budget.available} available (${handoff.budget.status})`,
        ...(handoff.plan
          ? [`- Plan: ${handoff.plan.map((step) => `${step.id} [${step.status}]`).join(', ')}`]
          : []),
        `- Next action: ${handoff.nextAction ?? 'none'}`,
      ].join('\n')) as Command['render'],
  },
  'run patch': {
    usage: 'hdp run patch <RUN>',
    summary: 'Print the change a completed run produced, as a patch per repository.',
    run: async (context) => (await context.harness()).runs.patches(required(context.args[0], 'the run id')),
    render: ((patches: Record<string, string>) =>
      Object.entries(patches)
        .map(([repository, patch]) => `# ${repository}\n${patch}`)
        .join('\n') || '(no changes)') as Command['render'],
  },
  'runs list': {
    usage: 'hdp runs list',
    summary: 'List the runs of this workspace.',
    run: async (context) => (await context.harness()).runs.list(),
    render: ((runs: EngineeringRun[]) =>
      table(
        ['run', 'task', 'status', 'reason', 'attempts', 'provider'],
        runs.map((run) => [
          run.id,
          run.taskId,
          run.status,
          run.stopReason,
          run.attempts.length,
          run.provider,
        ]),
      )) as Command['render'],
  },
  approve: {
    usage: 'hdp approve <RUN>',
    summary: 'Approve the verified result of a run. Bound to the exact content that was verified.',
    run: async (context) => (await context.harness()).runs.approve(required(context.args[0], 'the run id')),
    render: renderRun as Command['render'],
  },
  apply: {
    usage: 'hdp apply <RUN>',
    summary:
      'Apply the verified change of a completed run to your working tree (no commit) and verify it there.',
    run: async (context) => (await context.harness()).runs.apply(required(context.args[0], 'the run id')),
    render: ((result: Awaited<ReturnType<Runs['apply']>>) =>
      `applied to: ${result.applied.join(', ') || '(nothing to apply)'}\nverification of your working tree: ${result.verification.id} ${result.verification.status}`) as Command['render'],
  },
};
