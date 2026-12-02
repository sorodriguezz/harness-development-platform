// The files Antigravity's CLI (`agy`, verified against 1.5.22) reads in a project:
// `.agents/hooks.json`, whose named hooks run commands before a tool and when the agent stops.
// Its MCP servers live in the person's own configuration, not in the project, and are managed
// with `agy mcp add|remove|list` (see the use case): this module only writes the project file.
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { HdpError } from '../../core/contracts/index.ts';

export const AGY_HOOK_NAME = 'hdp';
type Json = Record<string, unknown>;

const render = (value: Json): string => `${JSON.stringify(value, null, 2)}\n`;

function parse(content: string | undefined): Json {
  if (content === undefined || !content.trim()) return {};
  try {
    const parsed = JSON.parse(content);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Json;
  } catch (error) {
    throw new HdpError(
      'invalid-config',
      `.agents/hooks.json is not valid JSON: ${(error as Error).message}`,
      {
        suggestedAction: 'fix or remove .agents/hooks.json and run the command again; it was left as it is',
      },
    );
  }
  throw new HdpError(
    'invalid-config',
    '.agents/hooks.json does not hold a JSON object; it was left as it is',
  );
}

export interface AgyHooks {
  guardCommand: string;
  stopCommand: string;
}

export function agyHooksConfigured(content: string | undefined): boolean {
  try {
    return AGY_HOOK_NAME in parse(content);
  } catch {
    return false;
  }
}

/** The hooks with the one of HDP added next to the ones the person has, or replaced. */
export function agyHooksWith(existing: string | undefined, hooks: AgyHooks): string {
  return render({
    ...parse(existing),
    [AGY_HOOK_NAME]: {
      PreToolUse: [
        {
          matcher: 'run_command',
          hooks: [{ type: 'command', command: hooks.guardCommand, timeout: 10 }],
        },
      ],
      Stop: [{ type: 'command', command: hooks.stopCommand, timeout: 20 }],
    },
  });
}

/** The hooks without the one of HDP; nothing when it was all the file held. */
export function agyHooksWithout(existing: string): string | undefined {
  const { [AGY_HOOK_NAME]: _removed, ...rest } = parse(existing);
  return Object.keys(rest).length ? render(rest) : undefined;
}

/** The name the server has in the person's configuration: it is shared by every project. */
export const agyServerName = (root: string): string =>
  `hdp-${basename(root)
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .slice(0, 24)}-${createHash('sha256').update(root).digest('hex').slice(0, 6)}`;

/** The server names a person's `mcp_config.json` holds. Unreadable: none. */
export function agyServersIn(content: string | undefined): string[] {
  if (!content) return [];
  try {
    const servers = (JSON.parse(content) as { mcpServers?: unknown }).mcpServers;
    return typeof servers === 'object' && servers !== null ? Object.keys(servers) : [];
  } catch {
    return [];
  }
}
