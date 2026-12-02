// Code Mode (spec §10.5, ADR-009): a program composes tool calls outside the model. The
// program is untrusted. It runs in a separate process that has nothing — no environment, no
// file system, no network, no credentials — and every tool it uses is a request the parent
// authorizes through the same gateway as a direct call. Node's `vm` is not the boundary.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { ProcessConfinement } from '../../core/contracts/index.ts';

export interface CodeModeLimits {
  timeoutMs: number;
  maxCalls: number;
  maxConcurrency: number;
  maxProgramBytes: number;
  /** Largest tool result handed to the program, and largest result the program may return. */
  maxOutputBytes: number;
  memoryMb: number;
}

export interface CodeModeCall {
  toolId: string;
  ok: boolean;
  error?: string;
}

export type CodeModeStatus = 'completed' | 'failed' | 'timeout' | 'limit' | 'crashed' | 'rejected';

export interface CodeModeResult {
  status: CodeModeStatus;
  value?: unknown;
  error?: string;
  /** Every tool call the program made, in the order it was requested. */
  calls: CodeModeCall[];
  logs: string[];
  durationMs: number;
  /** What actually isolated the program, stated as it is. */
  isolation: 'node-permission-process';
  /** Set when the operating system confined the process as well. */
  confinedBy?: 'os-sandbox';
}

export interface CodeModeRequest {
  program: string;
  toolIds: string[];
  limits: CodeModeLimits;
  /** Executes one tool call on behalf of the program; rejects when it is not allowed. */
  call(toolId: string, input: unknown): Promise<unknown>;
  signal?: AbortSignal;
  /**
   * Confinement by the operating system, where there is one. The permission model of Node is
   * defense in depth, not a boundary against hostile code; with this the process has no
   * network and no file to read whatever it manages inside the runtime.
   */
  confinement?: ProcessConfinement;
}

const RUNNER = fileURLToPath(new URL('./runner.ts', import.meta.url));
const MAX_LINE_BYTES = 16 * 1024 * 1024;

export async function runProgram(request: CodeModeRequest): Promise<CodeModeResult> {
  const { limits } = request;
  const started = Date.now();
  const calls: CodeModeCall[] = [];
  const finish = (status: CodeModeStatus, extra: Partial<CodeModeResult> = {}): CodeModeResult => ({
    status,
    calls,
    logs: [],
    durationMs: Date.now() - started,
    isolation: 'node-permission-process',
    ...(request.confinement ? { confinedBy: request.confinement.kind } : {}),
    ...extra,
  });
  if (Buffer.byteLength(request.program) > limits.maxProgramBytes) {
    return finish('rejected', { error: `the program is larger than ${limits.maxProgramBytes} bytes` });
  }

  const cwd = await mkdtemp(join(tmpdir(), 'hdp-code-'));
  const node = {
    executable: process.execPath,
    args: [
      '--permission',
      `--allow-fs-read=${RUNNER}`,
      '--disallow-code-generation-from-strings',
      `--max-old-space-size=${limits.memoryMb}`,
      '--no-warnings',
      RUNNER,
    ],
  };
  const { executable, args } =
    request.confinement?.wrap(node, {
      writable: [cwd],
      // The runtime itself and this one file: nothing else of the installation.
      readable: [RUNNER, dirname(dirname(process.execPath))],
    }) ?? node;
  const child = spawn(
    executable,
    args,
    // No environment at all: there is nothing of the host to read.
    { cwd, env: {}, stdio: ['pipe', 'pipe', 'pipe'] },
  );

  try {
    return await new Promise<CodeModeResult>((resolve) => {
      let settled = false;
      let stopped = false;
      let active = 0;
      const queue: (() => void)[] = [];
      const inFlight = new Set<Promise<void>>();
      let stderr = '';

      const end = (result: CodeModeResult) => {
        if (settled) return;
        settled = true;
        stopped = true;
        clearTimeout(timer);
        request.signal?.removeEventListener('abort', onAbort);
        child.kill('SIGKILL');
        // Calls already at a provider are allowed to finish, so the journal knows how each
        // one ended. No new call starts.
        void Promise.allSettled([...inFlight]).then(() =>
          resolve({ ...result, durationMs: Date.now() - started }),
        );
      };
      const timer = setTimeout(
        () => end(finish('timeout', { error: `the program ran longer than ${limits.timeoutMs} ms` })),
        limits.timeoutMs,
      );
      const onAbort = () => end(finish('failed', { error: 'cancelled' }));
      request.signal?.addEventListener('abort', onAbort, { once: true });

      const reply = (id: number, ok: boolean, payload: unknown) => {
        if (stopped || !child.stdin.writable) return;
        child.stdin.write(
          `${JSON.stringify(ok ? { type: 'result', id, ok, value: payload } : { type: 'result', id, ok, error: payload })}\n`,
        );
      };

      const runCall = (id: number, toolId: string, input: unknown) => {
        const record: CodeModeCall = { toolId, ok: false };
        calls.push(record);
        const execute = () => {
          if (stopped) return;
          active += 1;
          const work = request
            .call(toolId, input)
            .then(
              (value) => {
                const text = JSON.stringify(value ?? null);
                if (Buffer.byteLength(text) > limits.maxOutputBytes) {
                  record.error = `the result is larger than ${limits.maxOutputBytes} bytes; ask for less (fields, a page)`;
                  reply(id, false, record.error);
                } else {
                  record.ok = true;
                  reply(id, true, value ?? null);
                }
              },
              (error) => {
                record.error = error instanceof Error ? error.message : String(error);
                reply(id, false, record.error);
              },
            )
            .finally(() => {
              active -= 1;
              inFlight.delete(work);
              queue.shift()?.();
            });
          inFlight.add(work);
        };
        if (active < limits.maxConcurrency) execute();
        else queue.push(execute);
      };

      createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY }).on('line', (line) => {
        if (settled) return;
        if (line.length > MAX_LINE_BYTES)
          return end(finish('limit', { error: 'the program produced more output than allowed' }));
        let message: {
          type?: string;
          id?: number;
          tool?: string;
          input?: unknown;
          ok?: boolean;
          value?: unknown;
          error?: string;
          logs?: string[];
        };
        try {
          message = JSON.parse(line);
        } catch {
          return end(finish('crashed', { error: 'the program runner produced an unreadable message' }));
        }
        if (message.type === 'call' && typeof message.id === 'number' && typeof message.tool === 'string') {
          if (calls.length >= limits.maxCalls)
            return end(
              finish('limit', { error: `the program made more than ${limits.maxCalls} tool calls` }),
            );
          runCall(message.id, message.tool, message.input);
        } else if (message.type === 'done') {
          const logs = Array.isArray(message.logs) ? message.logs.map(String) : [];
          if (!message.ok) return end(finish('failed', { error: String(message.error), logs }));
          if (Buffer.byteLength(JSON.stringify(message.value ?? null)) > limits.maxOutputBytes) {
            return end(
              finish('limit', {
                error: `the program returned more than ${limits.maxOutputBytes} bytes`,
                logs,
              }),
            );
          }
          end(finish('completed', { value: message.value ?? null, logs }));
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 4000) stderr += chunk.toString('utf8');
      });
      child.on('error', (error) =>
        end(finish('crashed', { error: `the isolated process could not start: ${error.message}` })),
      );
      child.on('exit', (code, signal) => {
        const reason = /heap out of memory|Allocation failed/.test(stderr)
          ? `the program used more than ${limits.memoryMb} MB of memory`
          : `the isolated process ended unexpectedly (${signal ?? `exit ${code}`})`;
        end(finish('crashed', { error: reason }));
      });
      child.stdin.on('error', () => {});
      child.stdin.write(
        `${JSON.stringify({ type: 'start', program: request.program, toolIds: request.toolIds, syncTimeoutMs: limits.timeoutMs + 1_000 })}\n`,
      );
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
