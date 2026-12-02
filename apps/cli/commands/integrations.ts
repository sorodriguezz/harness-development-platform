// Commands that let the coding agent a person already uses work with HDP.
import { fileURLToPath } from 'node:url';
import {
  INTEGRATION_AGENTS,
  type IntegrationAgent,
  type IntegrationResult,
  type IntegrationStatus,
} from '../../../platform/harness-factory/index.ts';
import { table } from '../render.ts';
import { type Command, oneOf } from '../shared.ts';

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

export const integrationCommands: Record<string, Command> = {
  integrate: {
    usage: `hdp integrate [${INTEGRATION_AGENTS.join('|')}] [--remove] [--ask]`,
    summary:
      'Let the coding agent you already use work with HDP in this workspace: an MCP server with the tools to open, verify and delegate tasks, and a few lines in its instruction file. Without an agent, show what is integrated.',
    options: { remove: { type: 'boolean' }, ask: { type: 'boolean' } },
    async run(context) {
      const { integrations } = await context.harness();
      const agent = oneOf<IntegrationAgent>(context.args[0], INTEGRATION_AGENTS, 'agent');
      if (!agent) return integrations.status();
      return context.values.remove === true
        ? integrations.remove(agent)
        : integrations.configure(agent, { command: HDP_COMMAND, ask: context.values.ask === true });
    },
    render: renderIntegration as Command['render'],
  },
};
