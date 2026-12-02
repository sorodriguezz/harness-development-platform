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

/** What marks a rule of the permission table as HDP's: it names the command of an installation. */
const isGuardRule = (pattern: string, action: unknown): boolean =>
  action === 'deny' && (pattern.startsWith('*hdp ') || pattern.startsWith('*main.ts '));
const OPTIONS = '-*'; // an option, with its value, between hdp and the command: --cwd DIR approve

/** The rules that refuse, to the agent, the commands of `hdp` that are decisions of the person. */
export const guardRules = (commands: string[]): Record<string, 'deny'> =>
  Object.fromEntries(
    commands.flatMap((name) => [
      [`*hdp ${name}*`, 'deny' as const],
      [`*main.ts ${name}*`, 'deny' as const],
      [`*hdp ${OPTIONS} ${name}*`, 'deny' as const],
      [`*main.ts ${OPTIONS} ${name}*`, 'deny' as const],
    ]),
  );

/** Whether the person's permission table is one that rules can be added to. */
export function opencodeCanGuard(existing: string | undefined): boolean {
  const permission = parse(existing).permission;
  if (permission === undefined) return true;
  if (typeof permission !== 'object' || permission === null || Array.isArray(permission)) return false;
  const bash = (permission as Json).bash;
  return bash === undefined || (typeof bash === 'object' && bash !== null && !Array.isArray(bash));
}

export function opencodeConfigWith(
  existing: string | undefined,
  command: string[],
  environment: Record<string, string> = {},
  guard: string[] = [],
): string {
  const document = withoutGuard(parse(existing));
  const mcp = objectAt(document, 'mcp');
  const guarded =
    guard.length && opencodeCanGuard(existing)
      ? {
          permission: {
            ...objectAt(document, 'permission'),
            bash: { ...objectAt(objectAt(document, 'permission'), 'bash'), ...guardRules(guard) },
          },
        }
      : {};
  return render({
    ...document,
    ...guarded,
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

/** The document without the rules HDP added, and without the tables they leave empty. */
function withoutGuard(document: Json): Json {
  const permission = objectAt(document, 'permission');
  const bash = objectAt(permission, 'bash');
  if (!Object.keys(bash).some((key) => isGuardRule(key, bash[key]))) return document;
  const kept = Object.fromEntries(Object.entries(bash).filter(([key, action]) => !isGuardRule(key, action)));
  // Each table keeps its place: only what HDP added goes, and a table it leaves empty with it.
  const nextPermission = Object.fromEntries(
    Object.entries(permission).flatMap(([key, value]) =>
      key !== 'bash' ? [[key, value]] : Object.keys(kept).length ? [[key, kept]] : [],
    ),
  );
  return Object.fromEntries(
    Object.entries(document).flatMap(([key, value]) =>
      key !== 'permission'
        ? [[key, value]]
        : Object.keys(nextPermission).length
          ? [[key, nextPermission]]
          : [],
    ),
  );
}

/** The configuration without the server; nothing when the server was all it held. */
export function opencodeConfigWithout(existing: string): string | undefined {
  const document = withoutGuard(parse(existing));
  const mcp = objectAt(document, 'mcp');
  const { [OPENCODE_SERVER_NAME]: _removed, ...servers } = objectAt(mcp, 'servers');
  const mcpRest = Object.fromEntries(Object.entries(mcp).filter(([key]) => key !== 'servers'));
  const nextMcp = { ...mcpRest, ...(Object.keys(servers).length ? { servers } : {}) };
  const rest = Object.fromEntries(Object.entries(document).filter(([key]) => key !== 'mcp'));
  const result = Object.keys(nextMcp).length ? { ...document, mcp: nextMcp } : rest;
  return Object.keys(result).length ? render(result) : undefined;
}
