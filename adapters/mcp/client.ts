// MCP client over stdio (spec §10.2 MCP Manager): JSON-RPC 2.0, one message per line. It
// negotiates the protocol version, lists tools page by page and notices when the server
// says its tools changed. What a server says about its own tools is data, not authority.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import type {
  JsonSchema,
  SideEffects,
  ToolDefinition,
  ToolInvocation,
  ToolOutcome,
  ToolProvider,
} from '../../core/contracts/index.ts';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export const mcpManifestSchema = z.looseObject({
  kind: z.literal('Connection'),
  metadata: z.looseObject({ id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/) }),
  provider: z.looseObject({
    type: z.literal('mcp'),
    /** Executable and arguments of a stdio server. No shell. */
    command: z.array(z.string()).min(1),
    /** Names of host environment variables the server needs. Nothing else is passed. */
    passEnv: z.array(z.string()).default([]),
    cwd: z.string().optional(),
  }),
  tools: z
    .looseObject({
      allow: z.array(z.string()).default([]),
      deny: z.array(z.string()).default([]),
      /**
       * Effects the user vouches for, by tool name or prefix pattern. A server's own hints
       * are not trusted: without an entry here a tool is treated as having external effects.
       */
      effects: z.record(z.string(), z.enum(['none', 'workspace', 'external'])).default({}),
      /** Tool with effects → read-only tool that finds its earlier operation by idempotency key. */
      reconcile: z.record(z.string(), z.string()).default({}),
    })
    .prefault({}),
  execution: z
    .looseObject({
      timeoutMs: z.number().int().positive().default(30_000),
      startupTimeoutMs: z.number().int().positive().default(10_000),
    })
    .prefault({}),
  permissions: z.looseObject({ requested: z.array(z.string()).default([]) }).prefault({}),
  context: z.looseObject({ maxInlineTokens: z.number().int().positive().default(1_500) }).prefault({}),
});
export type McpManifest = z.infer<typeof mcpManifestSchema>;

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class McpClient {
  readonly #command: string[];
  readonly #env: Record<string, string>;
  readonly #cwd: string | undefined;
  readonly #startupTimeoutMs: number;
  #child: ChildProcessWithoutNullStreams | undefined;
  #pending = new Map<number, Pending>();
  #nextId = 1;
  #ready: Promise<void> | undefined;
  #stderr = '';
  /** Set when the server announced that its tool list changed since it was last read. */
  toolsChanged = false;
  protocolVersion: string | undefined;
  serverInfo: { name?: string; version?: string } = {};

  constructor(options: {
    command: string[];
    env?: Record<string, string>;
    cwd?: string;
    startupTimeoutMs?: number;
  }) {
    this.#command = options.command;
    this.#env = options.env ?? {};
    this.#cwd = options.cwd;
    this.#startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
  }

  get connected(): boolean {
    return this.#child !== undefined;
  }

  /** Starts the server and completes the handshake. Safe to call more than once. */
  connect(): Promise<void> {
    this.#ready ??= this.#start().catch((error) => {
      this.#ready = undefined;
      void this.close();
      throw error;
    });
    return this.#ready;
  }

  async #start(): Promise<void> {
    const [executable, ...args] = this.#command as [string, ...string[]];
    const child = spawn(executable, args, {
      env: this.#env,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(this.#cwd ? { cwd: this.#cwd } : {}),
      shell: false,
    });
    this.#child = child;
    const failAll = (error: Error) => {
      for (const pending of this.#pending.values()) pending.reject(error);
      this.#pending.clear();
    };
    child.on('error', (error) => failAll(new Error(`the MCP server could not start: ${error.message}`)));
    child.on('exit', (code, signal) => {
      this.#child = undefined;
      this.#ready = undefined;
      failAll(
        new Error(
          `the MCP server ended (${signal ?? `exit ${code}`})${this.#stderr ? `: ${this.#stderr.trim().slice(-300)}` : ''}`,
        ),
      );
    });
    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk: Buffer) => {
      if (this.#stderr.length < 4_000) this.#stderr += chunk.toString('utf8');
    });
    createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY }).on('line', (line) =>
      this.#receive(line),
    );

    const result = (await this.request(
      'initialize',
      {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0],
        capabilities: {},
        clientInfo: { name: 'hdp', version: '0.1.0' },
      },
      AbortSignal.timeout(this.#startupTimeoutMs),
      true,
    )) as { protocolVersion?: string; serverInfo?: { name?: string; version?: string } };
    if (!result.protocolVersion || !SUPPORTED_PROTOCOL_VERSIONS.includes(result.protocolVersion)) {
      throw new Error(
        `the MCP server speaks protocol ${result.protocolVersion ?? '(unknown)'}; supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}`,
      );
    }
    this.protocolVersion = result.protocolVersion;
    this.serverInfo = result.serverInfo ?? {};
    this.#send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  #send(message: Record<string, unknown>): void {
    this.#child?.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #receive(line: string): void {
    if (!line.trim()) return;
    let message: {
      id?: unknown;
      method?: string;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    try {
      message = JSON.parse(line);
    } catch {
      return; // not protocol: a server that logs to stdout
    }
    if (message.method === 'notifications/tools/list_changed') this.toolsChanged = true;
    else if (message.method === 'ping' && message.id !== undefined)
      this.#send({ jsonrpc: '2.0', id: message.id, result: {} });
    else if (message.method && message.id !== undefined) {
      // A server-to-client request (sampling, roots, elicitation): HDP offers none of them.
      this.#send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: 'not supported by this client' },
      });
    } else if (typeof message.id === 'number') {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error)
        pending.reject(
          new Error(`MCP error ${message.error.code ?? ''}: ${message.error.message ?? 'unknown'}`.trim()),
        );
      else pending.resolve(message.result);
    }
  }

  async request(method: string, params: unknown, signal?: AbortSignal, handshake = false): Promise<unknown> {
    if (!handshake) await this.connect();
    if (!this.#child) throw new Error('the MCP server is not running');
    const id = this.#nextId;
    this.#nextId += 1;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.#pending.delete(id);
        this.#send({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: id, reason: 'timeout or cancellation' },
        });
        reject(new Error(`${method} timed out or was cancelled`));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      });
      this.#send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  /** Every tool of the server, following its pagination. */
  async listTools(signal?: AbortSignal): Promise<McpTool[]> {
    await this.connect();
    this.toolsChanged = false;
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 1_000; page += 1) {
      const result = (await this.request('tools/list', cursor ? { cursor } : {}, signal)) as {
        tools?: McpTool[];
        nextCursor?: string;
      };
      tools.push(...(result.tools ?? []));
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    meta?: Record<string, unknown>,
  ) {
    return (await this.request(
      'tools/call',
      { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
      signal,
    )) as {
      content?: { type: string; text?: string }[];
      structuredContent?: unknown;
      isError?: boolean;
    };
  }

  async close(): Promise<void> {
    const child = this.#child;
    if (!child) return;
    this.#child = undefined;
    this.#ready = undefined;
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => child.kill('SIGKILL'), 2_000);
      child.once('exit', () => {
        clearTimeout(force);
        resolve();
      });
      child.stdin.end();
      child.kill('SIGTERM');
    });
  }
}

const matches = (pattern: string, value: string) =>
  pattern.endsWith('*') ? value.startsWith(pattern.slice(0, -1)) : pattern === value;

export class McpToolProvider implements ToolProvider {
  readonly kind = 'mcp' as const;
  readonly connectionId: string;
  readonly #manifest: McpManifest;
  readonly #client: McpClient;

  constructor(options: { manifest: McpManifest; cwd: string; env?: NodeJS.ProcessEnv }) {
    this.#manifest = options.manifest;
    this.connectionId = options.manifest.metadata.id;
    const hostEnv = options.env ?? process.env;
    const env: Record<string, string> = { PATH: hostEnv.PATH ?? '' };
    for (const name of options.manifest.provider.passEnv) {
      const value = hostEnv[name];
      if (value !== undefined) env[name] = value;
    }
    this.#client = new McpClient({
      command: options.manifest.provider.command,
      env,
      cwd: options.manifest.provider.cwd ?? options.cwd,
      startupTimeoutMs: options.manifest.execution.startupTimeoutMs,
    });
  }

  /** The server announced a change of its tools since they were last listed. */
  changed(): boolean {
    return this.#client.toolsChanged;
  }

  get client(): McpClient {
    return this.#client;
  }

  async list(signal?: AbortSignal): Promise<ToolDefinition[]> {
    const { tools, execution, permissions, context } = this.#manifest;
    const offered = await this.#client.listTools(signal);
    return offered
      .filter(
        (tool) =>
          typeof tool.name === 'string' &&
          tools.allow.some((pattern) => matches(pattern, tool.name)) &&
          !tools.deny.some((pattern) => matches(pattern, tool.name)),
      )
      .map((tool) => {
        const declared = Object.entries(tools.effects).find(([pattern]) => matches(pattern, tool.name))?.[1];
        const sideEffects: SideEffects = declared ?? 'external';
        const inputSchema =
          typeof tool.inputSchema === 'object' && tool.inputSchema !== null
            ? (tool.inputSchema as JsonSchema)
            : { type: 'object' };
        return {
          id: `${this.connectionId}.${tool.name}`,
          connectionId: this.connectionId,
          name: tool.name,
          description: typeof tool.description === 'string' ? tool.description : '',
          category: sideEffects === 'none' ? ('read' as const) : ('execution' as const),
          inputSchema,
          ...(typeof tool.outputSchema === 'object' && tool.outputSchema !== null
            ? { outputSchema: tool.outputSchema as JsonSchema }
            : {}),
          requestedPermissions: permissions.requested,
          timeoutMs: execution.timeoutMs,
          sideEffects,
          idempotent: sideEffects === 'none',
          maxInlineTokens: context.maxInlineTokens,
          ...(tools.reconcile[tool.name]
            ? { reconcileWith: `${this.connectionId}.${tools.reconcile[tool.name]}` }
            : {}),
        };
      });
  }

  async call(invocation: ToolInvocation, signal: AbortSignal): Promise<ToolOutcome> {
    const effectful = invocation.tool.sideEffects !== 'none';
    try {
      await this.#client.connect();
    } catch (error) {
      // The server never ran: nothing happened.
      return { ok: false, output: null, error: error instanceof Error ? error.message : String(error) };
    }
    try {
      const result = await this.#client.callTool(
        invocation.tool.name,
        invocation.input,
        signal,
        invocation.idempotencyKey ? { 'hdp/idempotencyKey': invocation.idempotencyKey } : undefined,
      );
      const text = (result.content ?? [])
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n');
      let output: unknown = result.structuredContent;
      if (output === undefined) {
        output = text;
        if (text.startsWith('{') || text.startsWith('[')) {
          try {
            output = JSON.parse(text);
          } catch {
            // kept as text
          }
        }
      }
      if (result.isError)
        return { ok: false, output, error: text.slice(0, 500) || 'the tool reported an error' };
      const id = (output as { id?: unknown } | null)?.id;
      return {
        ok: true,
        output,
        ...(id !== undefined && id !== null && typeof output === 'object' ? { externalRef: String(id) } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A protocol error is an answer; silence (timeout, server gone) is not.
      return {
        ok: false,
        output: null,
        error: message,
        uncertain: effectful && !message.startsWith('MCP error'),
      };
    }
  }

  close(): Promise<void> {
    return this.#client.close();
  }
}
