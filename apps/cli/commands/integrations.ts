// Commands that let the coding agent a person already uses work with HDP.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HdpError } from '../../../core/contracts/index.ts';
import {
  guardShellCommand,
  INTEGRATION_AGENTS,
  type IntegrationAgent,
  type IntegrationResult,
  type IntegrationStatus,
} from '../../../platform/harness-factory/index.ts';
import { table } from '../render.ts';
import { type Command, type Context, oneOf } from '../shared.ts';

/** How this installation is started: the Node that runs it and its entry point. */
export const HDP_COMMAND = [process.execPath, fileURLToPath(new URL('../main.ts', import.meta.url))];

function renderIntegration(result: IntegrationResult | IntegrationStatus[]): string {
  if (Array.isArray(result))
    return [
      table(
        ['agent', 'integrated', 'server in', 'instructions in', 'notes'],
        result.map((status) => [
          status.agent,
          status.configured ? 'yes' : 'no',
          status.configured ? status.server : '-',
          status.instructions ?? '-',
          status.notes.join('; ') || '-',
        ]),
      ),
      '',
      `integrate one with: hdp integrate ${INTEGRATION_AGENTS.join('|')}`,
    ].join('\n');
  return [
    `${result.agent}: ${result.action} in ${result.root}`,
    '',
    table(
      ['file', 'change'],
      result.files.map((file) => [file.path, file.change]),
    ),
    ...(result.notes.length ? ['', ...result.notes.map((note) => `- ${note}`)] : []),
  ].join('\n');
}

/** The commands that are decisions of the person, as the guard of the shell hook judges them. */
export const personOnlyCommands = (context: Context): string[] =>
  context.commands.filter((name) => !guardShellCommand(`hdp ${name}`).allowed);

export const integrationCommands: Record<string, Command> = {
  integrate: {
    usage: `hdp integrate [${INTEGRATION_AGENTS.join('|')}] [--remove] [--ask]`,
    summary:
      'Let the coding agent you already use work with HDP in this workspace: an MCP server with the tools to open, verify and delegate tasks, and a few lines in its instruction file. Without an agent, show what is integrated.',
    options: { remove: { type: 'boolean' }, ask: { type: 'boolean' }, register: { type: 'boolean' } },
    async run(context) {
      const { integrations } = await context.harness();
      const agent = oneOf<IntegrationAgent>(context.args[0], INTEGRATION_AGENTS, 'agent');
      if (!agent) return integrations.status();
      return context.values.remove === true
        ? integrations.remove(agent)
        : integrations.configure(agent, {
            command: HDP_COMMAND,
            ask: context.values.ask === true,
            register: context.values.register === true,
            personOnly: personOnlyCommands(context),
          });
    },
    render: renderIntegration as Command['render'],
  },
  agy: {
    usage: 'hdp agy "what you want"',
    summary:
      "Run agy once, without a person at the keyboard, with the tools of this project's HDP server allowed for that run only. agy -p cannot ask, and would refuse them.",
    async run(context) {
      const prompt = context.args.join(' ').trim();
      if (!prompt) throw new HdpError('usage', 'say what you want: hdp agy "fix the failing test"');
      const { integrations } = await context.harness();
      const { command, args } = integrations.agyHeadless(prompt);
      const child = spawn(command, args, { cwd: context.cwd, stdio: 'inherit' });
      process.exitCode = await new Promise<number>((resolve) =>
        child.on('close', (code) => resolve(code ?? 1)),
      );
      return undefined;
    },
  },
  'hook guard': {
    usage: 'hdp hook guard   (reads a PreToolUse event of an agent on stdin)',
    summary:
      'Hook of the coding agent: refuses the hdp commands that are decisions of the person. Reads the event of Claude Code on stdin and answers on stdout.',
    async run() {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      let event: {
        tool_name?: string;
        tool_input?: { command?: unknown };
        toolCall?: { name?: string; args?: { CommandLine?: unknown } };
      } = {};
      try {
        event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return undefined; // not an event we know: say nothing, the agent proceeds as it would
      }
      // The event of Antigravity (`toolCall`) or the one of Claude Code and Codex.
      const antigravity = event.toolCall !== undefined;
      const line = antigravity ? event.toolCall?.args?.CommandLine : event.tool_input?.command;
      const isShell = antigravity ? event.toolCall?.name === 'run_command' : event.tool_name === 'Bash';
      if (!isShell || typeof line !== 'string') return undefined;
      const verdict = guardShellCommand(line);
      if (verdict.allowed) return undefined;
      process.stdout.write(
        `${JSON.stringify(
          antigravity
            ? { decision: 'deny', reason: verdict.reason }
            : {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: verdict.reason,
                },
              },
        )}\n`,
      );
      return undefined;
    },
  },
  'hook stop': {
    usage: 'hdp hook stop [--agent ID]   (reads a Stop event of an agent on stdin)',
    summary:
      'Hook of the coding agent: when it is about to finish with a task opened through HDP that has no passing verification of the files as they are, remind it once to call task_verify.',
    options: { agent: { type: 'string' } },
    async run(context) {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      let event: { stop_hook_active?: boolean; hookEventName?: string; continuationActive?: boolean } = {};
      try {
        event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return undefined;
      }
      // Already continuing because of this hook: let it end, so it can never loop.
      if (event.stop_hook_active || event.continuationActive) return undefined;
      let taskId: string | undefined;
      try {
        const harness = await context.harness();
        taskId = await harness.session.unverified(
          typeof context.values.agent === 'string' ? context.values.agent : 'claude-code',
        );
      } catch {
        return undefined; // HDP unavailable: never hold the agent back for that
      }
      if (!taskId) return undefined;
      const reason = `${taskId} was opened through HDP and its change has no passing verification. Call task_verify for ${taskId} and fix what it lists; if you changed nothing, say so.`;
      // Antigravity names its events; Claude Code and Codex do not.
      const answer =
        event.hookEventName === 'Stop' ? { decision: 'continue', reason } : { decision: 'block', reason };
      process.stdout.write(`${JSON.stringify(answer)}\n`);
      return undefined;
    },
  },
};
