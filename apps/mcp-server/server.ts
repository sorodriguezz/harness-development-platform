// HDP as an MCP server (spec §12.3, incoming integration), over stdio. It serves one of two
// surfaces, each a handful of tools whatever the size of what is behind them:
//  - the catalog of one task: an external agent gets exactly the tools a user granted to it;
//  - the session of a coding agent the user works with: open, verify and delegate tasks.
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { HdpError } from '../../core/contracts/index.ts';
import { type Harness, SESSION_INSTRUCTIONS, SESSION_TOOLS } from '../../platform/harness-factory/index.ts';

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

/** What a server offers: the definitions the client lists and the calls it answers. */
export interface McpSurface {
  definitions: readonly unknown[];
  /** Told to the client once, on connection. */
  instructions?: string;
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
}

export interface McpStreams {
  input: Readable;
  output: Writable;
}

export interface McpServerOptions extends McpStreams {
  taskId?: string;
  agentId?: string;
}

/** The catalog of tools, as the agent of one task. Serves until the input ends. */
export function serveMcp(harness: Harness, options: McpServerOptions): Promise<void> {
  return serveSurface(
    harness.tools.agentSurface({
      agentId: options.agentId ?? 'agent:mcp',
      ...(options.taskId ? { taskId: options.taskId } : {}),
    }),
    options,
  );
}

export interface McpSessionOptions extends McpStreams {
  /** The coding agent on the other side, as the integration named it. */
  agentId: string;
  /** Opens the harness of the workspace. It is opened for each call and closed after it. */
  open(): Promise<Harness>;
}

/**
 * The engineering session of a coding agent. The server lives as long as the agent's own
 * session, which can be hours: each call opens the harness as it is configured then, so a
 * profile a person approved or a setting they changed meanwhile is in force on the next call.
 */
export function serveSession(options: McpSessionOptions): Promise<void> {
  return serveSurface(
    {
      definitions: SESSION_TOOLS,
      instructions: SESSION_INSTRUCTIONS,
      async call(name, args) {
        const harness = await options.open();
        try {
          return await harness.session.call({ agentId: options.agentId }, name, args);
        } finally {
          harness.close();
        }
      },
    },
    options,
  );
}

function refusal(error: unknown): string {
  if (!(error instanceof HdpError)) return `internal: ${error instanceof Error ? error.message : error}`;
  const { suggestedAction, issues } = error.details;
  return [
    `${error.code}: ${error.message}`,
    ...(Array.isArray(issues) ? issues.map((issue) => `- ${issue}`) : []),
    ...(typeof suggestedAction === 'string' ? [suggestedAction] : []),
  ].join('\n');
}

export function serveSurface(surface: McpSurface, streams: McpStreams): Promise<void> {
  const send = (message: Record<string, unknown>) =>
    streams.output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const pending = new Set<Promise<void>>();

  const handle = async (message: { id?: unknown; method?: string; params?: Record<string, unknown> }) => {
    const { id, method, params } = message;
    if (id === undefined) return; // notifications need no answer
    try {
      if (method === 'initialize') {
        const asked = String(params?.protocolVersion ?? '');
        send({
          id,
          result: {
            protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'hdp', version: '0.1.0' },
            ...(surface.instructions ? { instructions: surface.instructions } : {}),
          },
        });
      } else if (method === 'ping') send({ id, result: {} });
      else if (method === 'tools/list') send({ id, result: { tools: surface.definitions } });
      else if (method === 'tools/call') {
        const name = String(params?.name ?? '');
        try {
          const result = await surface.call(name, (params?.arguments ?? {}) as Record<string, unknown>);
          // Text is sent as it is; anything else also as structured content.
          send({
            id,
            result:
              typeof result === 'string'
                ? { content: [{ type: 'text', text: result }], isError: false }
                : {
                    content: [{ type: 'text', text: JSON.stringify(result) }],
                    structuredContent: result,
                    isError: false,
                  },
          });
        } catch (error) {
          // A refusal is an answer the agent can read, not a protocol failure.
          send({ id, result: { content: [{ type: 'text', text: refusal(error) }], isError: true } });
        }
      } else send({ id, error: { code: -32601, message: `method not found: ${method}` } });
    } catch (error) {
      send({ id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
    }
  };

  return new Promise((resolve) => {
    const lines = createInterface({ input: streams.input, crlfDelay: Number.POSITIVE_INFINITY });
    lines.on('line', (line) => {
      if (!line.trim()) return;
      let message: { id?: unknown; method?: string; params?: Record<string, unknown> };
      try {
        message = JSON.parse(line);
      } catch {
        send({ id: null, error: { code: -32700, message: 'parse error' } });
        return;
      }
      const work = handle(message).finally(() => pending.delete(work));
      pending.add(work);
    });
    lines.on('close', () => {
      void Promise.allSettled([...pending]).then(() => resolve());
    });
  });
}
