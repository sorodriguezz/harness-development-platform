// The files Codex reads in a project (verified against codex-cli 0.172.0):
//  - `.codex/config.toml`: configuration of the project, read only when the person has
//    trusted the project (`[projects."<path>"] trust_level = "trusted"` in their own
//    `config.toml`); its `[mcp_servers.<name>]` tables are the MCP servers of the project;
//  - `AGENTS.md`: instructions.
import { HdpError } from '../../core/contracts/index.ts';
import { hasBlock, TOML_BLOCK, withBlock, withoutBlock } from './managed-block.ts';

export const CODEX_SERVER_NAME = 'hdp';
/** A delegated task can take many minutes; Codex gives a tool one minute unless told. */
const TOOL_TIMEOUT_SECONDS = 3_600;

const HEADER = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*"?${CODEX_SERVER_NAME}"?\\s*[\\].]`, 'm');

export interface CodexServerOptions {
  /** Let the tools of the server run without Codex asking each time. */
  approveTools: boolean;
  /** Variables the server is started with. Codex passes few of its own to a server. */
  environment?: Record<string, string>;
  /** The command of the PreToolUse hook that refuses what is the person's. */
  guardCommand?: string;
  /** The command of the Stop hook that reminds the agent to verify before it finishes. */
  stopCommand?: string;
}

export function codexServerConfigured(config: string | undefined): boolean {
  return config !== undefined && hasBlock(config, TOML_BLOCK);
}

/** The project configuration with the server in it, as a block at the end of the file. */
export function codexConfigWith(
  existing: string | undefined,
  command: string[],
  options: CodexServerOptions,
): string {
  if (existing !== undefined && HEADER.test(withoutBlock(existing, TOML_BLOCK)))
    throw new HdpError(
      'conflict',
      `.codex/config.toml already declares an MCP server "${CODEX_SERVER_NAME}" that HDP did not write; it was left as it is`,
      { suggestedAction: `remove its [mcp_servers.${CODEX_SERVER_NAME}] table and run the command again` },
    );
  const [executable, ...args] = command;
  const block = [
    `${TOML_BLOCK.begin} — written by \`hdp integrate codex\`; edit outside this block`,
    `[mcp_servers.${CODEX_SERVER_NAME}]`,
    `command = ${JSON.stringify(executable)}`,
    `args = [${args.map((arg) => JSON.stringify(arg)).join(', ')}]`,
    `tool_timeout_sec = ${TOOL_TIMEOUT_SECONDS}`,
    ...(options.approveTools ? ['default_tools_approval_mode = "approve"'] : []),
    ...(Object.keys(options.environment ?? {}).length
      ? [
          `env = { ${Object.entries(options.environment ?? {})
            .map(([name, value]) => `${name} = ${JSON.stringify(value)}`)
            .join(', ')} }`,
        ]
      : []),
    ...(options.guardCommand
      ? [
          '',
          '[[hooks.PreToolUse]]',
          'matcher = "^Bash$"',
          '',
          '[[hooks.PreToolUse.hooks]]',
          'type = "command"',
          `command = ${JSON.stringify(options.guardCommand)}`,
          'timeout = 10',
        ]
      : []),
    ...(options.stopCommand
      ? [
          '',
          '[[hooks.Stop]]',
          '',
          '[[hooks.Stop.hooks]]',
          'type = "command"',
          `command = ${JSON.stringify(options.stopCommand)}`,
          'timeout = 20',
        ]
      : []),
    TOML_BLOCK.end,
  ].join('\n');
  // A table runs until the next header, so the block goes last: nothing of the person's
  // can end up inside it. An existing block is replaced by moving it there.
  return withBlock(
    existing === undefined ? undefined : withoutBlock(existing, TOML_BLOCK),
    block,
    TOML_BLOCK,
  );
}

/** The project configuration without the server; nothing when that was all it held. */
export function codexConfigWithout(existing: string): string | undefined {
  const rest = withoutBlock(existing, TOML_BLOCK);
  return rest.trim() ? rest : undefined;
}

/** Whether the person's own Codex configuration trusts a project directory. */
export function codexTrusts(userConfig: string | undefined, projectRoot: string): boolean {
  if (!userConfig) return false;
  const lines = userConfig.split('\n');
  const header = `[projects.${JSON.stringify(projectRoot)}]`;
  const start = lines.findIndex((line) => line.trim() === header);
  if (start === -1) return false;
  for (const line of lines.slice(start + 1)) {
    if (line.trim().startsWith('[')) break;
    if (/^\s*trust_level\s*=\s*"trusted"\s*(#.*)?$/.test(line)) return true;
  }
  return false;
}
