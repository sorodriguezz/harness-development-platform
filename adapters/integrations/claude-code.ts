// The files Claude Code reads in a project (verified against Claude Code 2.1.334):
//  - `.mcp.json`: the MCP servers of the project, under `mcpServers`;
//  - `.claude/settings.local.json`: settings of this person in this project, where
//    `enabledMcpjsonServers` accepts a server of `.mcp.json` and `permissions.allow` lets
//    its tools run without asking each time;
//  - `CLAUDE.md`: instructions, which may import another file with a line `@AGENTS.md`.
import { HdpError } from '../../core/contracts/index.ts';

export const CLAUDE_SERVER_NAME = 'hdp';
/** Permission rule that covers every tool of the server. */
export const CLAUDE_TOOLS_RULE = `mcp__${CLAUDE_SERVER_NAME}`;

type Json = Record<string, unknown>;

function parseObject(content: string | undefined, file: string): Json {
  if (content === undefined || !content.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new HdpError('invalid-config', `${file} is not valid JSON: ${(error as Error).message}`, {
      suggestedAction: `fix or remove ${file} and run the command again; it was left as it is`,
    });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new HdpError('invalid-config', `${file} does not hold a JSON object; it was left as it is`);
  return parsed as Json;
}

const objectAt = (parent: Json, key: string): Json => {
  const value = parent[key];
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
};
const listAt = (parent: Json, key: string): unknown[] => {
  const value = parent[key];
  return Array.isArray(value) ? value : [];
};
const render = (value: Json): string => `${JSON.stringify(value, null, 2)}\n`;

/** Whether `.mcp.json` names the server. */
export function claudeServerConfigured(mcpJson: string | undefined): boolean {
  try {
    return CLAUDE_SERVER_NAME in objectAt(parseObject(mcpJson, '.mcp.json'), 'mcpServers');
  } catch {
    return false;
  }
}

/** `.mcp.json` with the server in it, keeping every other server and key. */
export function claudeMcpJsonWith(
  existing: string | undefined,
  command: string[],
  environment: Record<string, string> = {},
): string {
  const document = parseObject(existing, '.mcp.json');
  const [executable, ...args] = command;
  return render({
    ...document,
    mcpServers: {
      ...objectAt(document, 'mcpServers'),
      [CLAUDE_SERVER_NAME]: {
        type: 'stdio',
        command: executable,
        args,
        ...(Object.keys(environment).length ? { env: environment } : {}),
      },
    },
  });
}

/** `.mcp.json` without the server; nothing when the server was all it held. */
export function claudeMcpJsonWithout(existing: string): string | undefined {
  const document = parseObject(existing, '.mcp.json');
  const { [CLAUDE_SERVER_NAME]: _removed, ...servers } = objectAt(document, 'mcpServers');
  const others = Object.keys(document).filter((key) => key !== 'mcpServers');
  if (Object.keys(servers).length === 0 && others.length === 0) return undefined;
  // Keys stay where the person had them.
  return render({ ...document, mcpServers: servers });
}

export interface ClaudeSettingsOptions {
  /** Accept the server and let its tools run without asking. */
  allowTools: boolean;
  /** The command of the PreToolUse hook that refuses what is the person's. */
  guardCommand: string;
  /** The command of the Stop hook that reminds the agent to verify before it finishes. */
  stopCommand: string;
}

/** Marks the hook entries this integration wrote, so they can be told from the person's. */
const HOOK_MARKS = [' hook guard', ' hook stop'];
const isOurs = (entry: unknown): boolean =>
  typeof entry === 'object' &&
  entry !== null &&
  listAt(entry as Json, 'hooks').some(
    (hook) =>
      typeof (hook as Json)?.command === 'string' &&
      HOOK_MARKS.some((mark) => String((hook as Json).command).includes(mark)),
  );

/** The person's settings with the server accepted, its tools allowed and the guard hook in. */
export function claudeSettingsWith(existing: string | undefined, options: ClaudeSettingsOptions): string {
  const document = parseObject(existing, '.claude/settings.local.json');
  const permissions = objectAt(document, 'permissions');
  const hooks = objectAt(document, 'hooks');
  const ours = {
    matcher: 'Bash',
    hooks: [{ type: 'command', command: options.guardCommand, timeout: 10 }],
  };
  return render({
    ...document,
    ...(options.allowTools
      ? {
          permissions: {
            ...permissions,
            allow: [...new Set([...listAt(permissions, 'allow'), CLAUDE_TOOLS_RULE])],
          },
          enabledMcpjsonServers: [
            ...new Set([...listAt(document, 'enabledMcpjsonServers'), CLAUDE_SERVER_NAME]),
          ],
        }
      : {}),
    hooks: {
      ...hooks,
      PreToolUse: [...listAt(hooks, 'PreToolUse').filter((entry) => !isOurs(entry)), ours],
      Stop: [
        ...listAt(hooks, 'Stop').filter((entry) => !isOurs(entry)),
        { hooks: [{ type: 'command', command: options.stopCommand, timeout: 20 }] },
      ],
    },
  });
}

/** The person's settings without what the integration added; nothing when that was all. */
export function claudeSettingsWithout(existing: string): string | undefined {
  const document = parseObject(existing, '.claude/settings.local.json');
  const result: Json = {};
  // Keys stay where the person had them; one that ends up empty goes.
  for (const [key, value] of Object.entries(document)) {
    if (key === 'enabledMcpjsonServers') {
      const enabled = listAt(document, key).filter((name) => name !== CLAUDE_SERVER_NAME);
      if (enabled.length) result[key] = enabled;
    } else if (key === 'hooks') {
      const hooks: Json = {};
      for (const [event, entries] of Object.entries(objectAt(document, key))) {
        const kept = Array.isArray(entries) ? entries.filter((entry) => !isOurs(entry)) : entries;
        if (!Array.isArray(kept) || kept.length) hooks[event] = kept;
      }
      if (Object.keys(hooks).length) result[key] = hooks;
    } else if (key === 'permissions') {
      const permissions: Json = {};
      for (const [name, rules] of Object.entries(objectAt(document, key))) {
        if (name !== 'allow') permissions[name] = rules;
        else {
          const allow = listAt(objectAt(document, key), name).filter((rule) => rule !== CLAUDE_TOOLS_RULE);
          if (allow.length) permissions[name] = allow;
        }
      }
      if (Object.keys(permissions).length) result[key] = permissions;
    } else result[key] = value;
  }
  return Object.keys(result).length ? render(result) : undefined;
}

/** Whether a CLAUDE.md takes its instructions from AGENTS.md. */
export function importsAgentsMd(claudeMd: string | undefined): boolean {
  return (claudeMd ?? '').split('\n').some((line) => line.trim() === '@AGENTS.md');
}
