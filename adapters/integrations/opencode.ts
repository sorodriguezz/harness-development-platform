// The file OpenCode reads in a project (verified against OpenCode 2.4.3): `opencode.json`,
// whose `mcp.servers` holds the MCP servers. The shape is the one `opencode mcp add` writes.
import { HdpError } from '../../core/contracts/index.ts';

export const OPENCODE_SERVER_NAME = 'hdp';
type Json = Record<string, unknown>;

const objectAt = (parent: Json, key: string): Json => {
  const value = parent[key];
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
};
const render = (value: Json): string => `${JSON.stringify(value, null, 2)}\n`;

function parse(content: string | undefined): Json {
  if (content === undefined || !content.trim()) return {};
  try {
    const parsed = JSON.parse(content);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Json;
  } catch (error) {
    throw new HdpError('invalid-config', `opencode.json is not valid JSON: ${(error as Error).message}`, {
      suggestedAction: 'fix or remove opencode.json and run the command again; it was left as it is',
    });
  }
  throw new HdpError('invalid-config', 'opencode.json does not hold a JSON object; it was left as it is');
}

export function opencodeServerConfigured(content: string | undefined): boolean {
  try {
    return OPENCODE_SERVER_NAME in objectAt(objectAt(parse(content), 'mcp'), 'servers');
  } catch {
    return false;
  }
}

export function opencodeConfigWith(
  existing: string | undefined,
  command: string[],
  environment: Record<string, string> = {},
): string {
  const document = parse(existing);
  const mcp = objectAt(document, 'mcp');
  return render({
    ...document,
    mcp: {
      ...mcp,
      servers: {
        ...objectAt(mcp, 'servers'),
        [OPENCODE_SERVER_NAME]: {
          type: 'local',
          command,
          ...(Object.keys(environment).length ? { environment } : {}),
        },
      },
    },
  });
}

/** The configuration without the server; nothing when the server was all it held. */
export function opencodeConfigWithout(existing: string): string | undefined {
  const document = parse(existing);
  const mcp = objectAt(document, 'mcp');
  const { [OPENCODE_SERVER_NAME]: _removed, ...servers } = objectAt(mcp, 'servers');
  const mcpRest = Object.fromEntries(Object.entries(mcp).filter(([key]) => key !== 'servers'));
  const nextMcp = { ...mcpRest, ...(Object.keys(servers).length ? { servers } : {}) };
  const rest = Object.fromEntries(Object.entries(document).filter(([key]) => key !== 'mcp'));
  const result = Object.keys(nextMcp).length ? { ...document, mcp: nextMcp } : rest;
  return Object.keys(result).length ? render(result) : undefined;
}
