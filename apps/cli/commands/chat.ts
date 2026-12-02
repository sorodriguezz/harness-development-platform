// `hdp chat`: managed mode as a conversation. Each line is a request: HDP opens a task, runs
// it with the agent configured for runs and says what was verified and what it cost. The
// result waits for you: /apply puts it in your working tree. Decisions are typed by the
// person, here, and nothing runs them on their behalf.
import { createInterface } from 'node:readline';
import { type EngineeringRun, HdpError } from '../../../core/contracts/index.ts';
import { type Harness, PROFILES, type Profile } from '../../../platform/harness-factory/index.ts';
import type { Command } from '../shared.ts';
import { oneOf, text } from '../shared.ts';

const HELP = [
  'Write what you want done. HDP opens a task, runs it in an isolated copy and verifies it.',
  '  /patch [RUN]     show the change of a run          /apply [RUN]    put it in your working tree',
  '  /approve [RUN]   approve a run that waits for you  /budget         tokens of the last task',
  `  /profile [${PROFILES.join('|')}]   how much care new tasks get      /exit`,
].join('\n');

/** What a run reached, in a few lines, with what the person can do next. */
export function summarizeRun(harness: Harness, run: EngineeringRun): string {
  const handoff = harness.runs.handoff(run.id);
  const files = Object.entries(run.editedFiles).flatMap(([repository, paths]) =>
    paths.map((path) => `${repository}/${path}`),
  );
  const verified = run.status === 'completed' && run.stopReason === 'verified';
  const next =
    run.status === 'awaiting_approval'
      ? `/approve ${run.id} to approve it, then /apply ${run.id}`
      : verified
        ? `/patch ${run.id} to see it, /apply ${run.id} to put it in your working tree`
        : (handoff.nextAction ?? `nothing was verified; /patch ${run.id} shows what was tried`);
  return [
    `${run.id}: ${verified ? 'VERIFIED' : run.status.toUpperCase()}${run.stopReason && !verified ? ` (${run.stopReason})` : ''} · ${handoff.attempts} attempt(s) · ${run.provider}`,
    ...(files.length ? [`  changed: ${files.join(', ')}`] : []),
    `  tokens: ${handoff.budget.consumed} used, ${handoff.budget.available} left of the task`,
    ...(handoff.detail ? [`  ${handoff.detail.split('\n')[0]}`] : []),
    `  next: ${next}`,
  ].join('\n');
}

export const chatCommands: Record<string, Command> = {
  chat: {
    usage: `hdp chat [--repo a,b] [--profile ${PROFILES.join('|')}]`,
    summary:
      'Ask HDP in words, one request per line: it opens the task, runs it with the agent configured for runs, verifies it and waits for you to apply the result.',
    options: { repo: { type: 'string' }, profile: { type: 'string' } },
    async run(context) {
      const harness = await context.harness();
      const repositories = (text(context.values.repo) ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      let profile = oneOf<Profile>(context.values.profile, PROFILES, 'profile') ?? 'balanced';
      let last: { run: string; task: string } | undefined;
      const out = (line: string) => process.stdout.write(`${line}\n`);
      const interactive = process.stdin.isTTY === true;
      const lines = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
      if (interactive) out(`hdp chat · ${harness.workspace.id} · /help for what you can ask`);
      const prompt = () => {
        if (interactive) process.stdout.write('hdp> ');
      };
      prompt();
      let controller: AbortController | undefined;
      process.on('SIGINT', () => (controller ? controller.abort() : lines.close()));

      const target = (word: string | undefined): string => {
        const id = word ?? last?.run;
        if (!id) throw new HdpError('usage', 'there is no run yet: ask for something first');
        return id;
      };
      const command = async (line: string): Promise<boolean> => {
        const [name = '', argument] = line.slice(1).trim().split(/\s+/);
        switch (name) {
          case 'exit':
          case 'quit':
            return false;
          case 'help':
            out(HELP);
            return true;
          case 'profile': {
            if (argument) profile = oneOf<Profile>(argument, PROFILES, 'profile') ?? profile;
            out(`profile: ${profile}`);
            return true;
          }
          case 'patch': {
            const patches = harness.runs.patches(target(argument));
            out(
              Object.entries(patches)
                .map(([repository, patch]) => `# ${repository}\n${patch}`)
                .join('\n') || '(no changes)',
            );
            return true;
          }
          case 'approve': {
            const run = await harness.runs.approve(target(argument));
            out(summarizeRun(harness, run));
            return true;
          }
          case 'apply': {
            const result = await harness.runs.apply(target(argument));
            out(
              `applied to: ${result.applied.join(', ') || '(nothing to apply)'}\nverification of your working tree: ${result.verification.id} ${result.verification.status}`,
            );
            return true;
          }
          case 'budget': {
            if (!last) throw new HdpError('usage', 'there is no task yet: ask for something first');
            const budget = harness.budget(last.task);
            out(
              `${last.task}: ${budget.consumedTokens} used of ${budget.maxTokens} (${budget.status}), ${budget.modelCalls} model call(s)`,
            );
            return true;
          }
          default:
            out(`unknown command /${name}; /help lists them`);
            return true;
        }
      };

      for await (const raw of lines) {
        const line = raw.trim();
        if (line) {
          try {
            if (line.startsWith('/')) {
              if (!(await command(line))) break;
            } else {
              controller = new AbortController();
              const { task, notes, run } = await harness.managed.run(
                line,
                { repositories, profile },
                controller.signal,
              );
              controller = undefined;
              last = { run: run.id, task: task.id };
              out(
                `${task.id}: ${task.assessment.category}, T${task.assessment.tier}, ${task.assessment.risk} risk`,
              );
              for (const note of notes) out(`  note: ${note}`);
              out(summarizeRun(harness, run));
            }
          } catch (error) {
            controller = undefined;
            out(
              `error[${error instanceof HdpError ? error.code : 'internal'}]: ${error instanceof Error ? error.message : error}`,
            );
          }
        }
        prompt();
      }
      return undefined;
    },
  },
};
