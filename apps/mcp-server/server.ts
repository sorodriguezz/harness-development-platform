// HDP as an MCP server (spec §12.3, incoming integration): an external agent connects over
// stdio and gets the same few tools whatever the size of the catalog. Every call runs as the
// agent of one task, so it can do exactly what a user granted to that task and nothing else.
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { HdpError } from '../../core/contracts/index.ts';
import type { Harness } from '../../platform/harness-factory/index.ts';

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export interface McpServerOptions {
  taskId?: string;
  agentId?: string;
  input: Readable;
  output: Writable;
}

/** Serves until the input ends. */
export function serveMcp(harness: Harness, options: McpServerOptions): Promise<void> {
  const surface = harness.tools.agentSurface({
    agentId: options.agentId ?? 'agent:mcp',
    ...(options.taskId ? { taskId: options.taskId } : {}),
  });
  const send = (message: Record<string, unknown>) =>
    options.output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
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
          },
        });
      } else if (method === 'ping') send({ id, result: {} });
      else if (method === 'tools/list') send({ id, result: { tools: surface.definitions } });
      else if (method === 'tools/call') {
        const name = String(params?.name ?? '');
        try {
          const result = await surface.call(name, (params?.arguments ?? {}) as Record<string, unknown>);
          send({
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result) }],
              structuredContent: result,
              isError: false,
            },
          });
        } catch (error) {
          // A refusal is an answer the agent can read, not a protocol failure.
          const text =
            error instanceof HdpError
              ? `${error.code}: ${error.message}`
              : `internal: ${error instanceof Error ? error.message : error}`;
          send({ id, result: { content: [{ type: 'text', text }], isError: true } });
        }
      } else send({ id, error: { code: -32601, message: `method not found: ${method}` } });
    } catch (error) {
      send({ id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
    }
  };

  return new Promise((resolve) => {
    const lines = createInterface({ input: options.input, crlfDelay: Number.POSITIVE_INFINITY });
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
