// CLI adapter (spec §12.3): a command of the user becomes a tool without turning it into a
// server. No shell: the executable is resolved once, when the user approves the connection,
// and arguments are passed as an array, so nothing in an input can become syntax.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, readFileSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import type {
  JsonSchema,
  ToolDefinition,
  ToolInvocation,
  ToolOutcome,
  ToolProvider,
} from '../../core/contracts/index.ts';

export const cliToolManifestSchema = z.looseObject({
  kind: z.literal('Tool'),
  metadata: z.looseObject({ id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/) }),
  description: z.string().default(''),
  category: z.enum(['read', 'write', 'analysis', 'execution', 'verification']).default('execution'),
  provider: z.looseObject({
    type: z.literal('cli'),
    executable: z.string().min(1),
    arguments: z.array(z.string()).default([]),
    /** Filled when the connection is approved: the exact binary that was reviewed. */
    resolved: z.looseObject({ path: z.string(), digest: z.string() }).optional(),
  }),
  inputSchema: z.record(z.string(), z.unknown()).default({ type: 'object', additionalProperties: false }),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  execution: z
    .looseObject({
      shell: z.literal(false, { error: 'a CLI tool never runs through a shell' }).default(false),
      timeoutMs: z.number().int().positive().default(15_000),
      maxOutputBytes: z.number().int().positive().default(65_536),
      /** Names of host environment variables the command needs. Nothing else is passed. */
      passEnv: z.array(z.string()).default([]),
      cwd: z.string().optional(),
    })
    .prefault({}),
  permissions: z.looseObject({ requested: z.array(z.string()).default([]) }).prefault({}),
  sideEffects: z.enum(['none', 'workspace', 'external']).default('external'),
  idempotent: z.boolean().default(false),
  context: z.looseObject({ maxInlineTokens: z.number().int().positive().default(1_500) }).prefault({}),
});
export type CliToolManifest = z.infer<typeof cliToolManifestSchema>;

const digestFile = (path: string) =>
  `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;

/** Absolute path and content digest of an executable, searched in PATH when it is a name. */
export function resolveExecutable(
  executable: string,
  searchPath = process.env.PATH ?? '',
): { path: string; digest: string } {
  const candidates = isAbsolute(executable)
    ? [executable]
    : searchPath
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, executable));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return { path: candidate, digest: digestFile(candidate) };
    } catch {
      // next candidate
    }
  }
  throw new Error(`executable "${executable}" was not found${isAbsolute(executable) ? '' : ' in PATH'}`);
}

const PLACEHOLDER = /\{\{\s*input\.([a-zA-Z0-9_]+)\s*\}\}/g;

/**
 * Builds the argument vector. A value never becomes an option: an argument that is entirely
 * a placeholder is rejected if its value starts with `-`.
 */
export function buildArguments(templates: string[], input: Record<string, unknown>): string[] {
  const args: string[] = [];
  for (const template of templates) {
    const whole = template.match(/^\{\{\s*input\.([a-zA-Z0-9_]+)\s*\}\}$/);
    if (whole) {
      const value = input[whole[1] as string];
      if (value === undefined || value === null) continue;
      for (const item of Array.isArray(value) ? value : [value]) {
        const text = typeof item === 'object' ? JSON.stringify(item) : String(item);
        if (text.startsWith('-'))
          throw new Error(`the value of "${whole[1]}" starts with "-" and would be read as an option`);
        args.push(text);
      }
      continue;
    }
    args.push(
      template.replace(PLACEHOLDER, (_match, name: string) => {
        const value = input[name];
        return value === undefined || value === null
          ? ''
          : typeof value === 'object'
            ? JSON.stringify(value)
            : String(value);
      }),
    );
  }
  return args;
}

export class CliToolProvider implements ToolProvider {
  readonly kind = 'cli' as const;
  readonly connectionId: string;
  readonly #manifest: CliToolManifest;
  readonly #cwd: string;
  readonly #hostEnv: NodeJS.ProcessEnv;

  constructor(options: { manifest: CliToolManifest; cwd: string; env?: NodeJS.ProcessEnv }) {
    this.#manifest = options.manifest;
    this.connectionId = options.manifest.metadata.id;
    this.#cwd = options.manifest.execution.cwd ?? options.cwd;
    this.#hostEnv = options.env ?? process.env;
  }

  async list(): Promise<ToolDefinition[]> {
    const manifest = this.#manifest;
    return [
      {
        id: manifest.metadata.id,
        connectionId: this.connectionId,
        name: manifest.provider.executable,
        description: manifest.description,
        category: manifest.category,
        inputSchema: manifest.inputSchema as JsonSchema,
        ...(manifest.outputSchema ? { outputSchema: manifest.outputSchema as JsonSchema } : {}),
        requestedPermissions: manifest.permissions.requested,
        timeoutMs: manifest.execution.timeoutMs,
        sideEffects: manifest.sideEffects,
        idempotent: manifest.idempotent || manifest.sideEffects === 'none',
        maxInlineTokens: manifest.context.maxInlineTokens,
      },
    ];
  }

  call(invocation: ToolInvocation, signal: AbortSignal): Promise<ToolOutcome> {
    const { provider, execution } = this.#manifest;
    const resolved = provider.resolved;
    if (!resolved)
      return Promise.resolve({
        ok: false,
        output: null,
        error: 'the executable was never resolved; approve the connection again',
      });
    let args: string[];
    try {
      // The binary that runs is the one that was approved, byte for byte.
      if (digestFile(resolved.path) !== resolved.digest) {
        return Promise.resolve({
          ok: false,
          output: null,
          error: `${resolved.path} changed since the connection was approved; review it and connect again`,
        });
      }
      args = buildArguments(provider.arguments, invocation.input);
    } catch (error) {
      return Promise.resolve({
        ok: false,
        output: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const env: Record<string, string> = { PATH: this.#hostEnv.PATH ?? '' };
    for (const name of execution.passEnv) {
      const value = this.#hostEnv[name];
      if (value !== undefined) env[name] = value;
    }
    return new Promise((resolve) => {
      execFile(
        resolved.path,
        args,
        {
          cwd: this.#cwd,
          env,
          timeout: execution.timeoutMs,
          maxBuffer: execution.maxOutputBytes,
          signal,
          windowsHide: true,
          shell: false,
        },
        (error, stdout, stderr) => {
          const effectful = this.#manifest.sideEffects !== 'none';
          if (error) {
            const failure = error as NodeJS.ErrnoException & { killed?: boolean; code?: string | number };
            const exitCode = typeof failure.code === 'number' ? failure.code : null;
            const reason =
              failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
                ? `the output is larger than ${execution.maxOutputBytes} bytes`
                : failure.killed || failure.name === 'AbortError'
                  ? `timed out or was cancelled after ${execution.timeoutMs} ms`
                  : `exited with code ${exitCode ?? failure.code}: ${(stderr || failure.message).trim().slice(-500)}`;
            // A command that was killed may have done part of its work.
            resolve({
              ok: false,
              output: stdout || null,
              error: reason,
              exitCode,
              uncertain: effectful && exitCode === null,
            });
            return;
          }
          const text = stdout.trim();
          let output: unknown = text;
          if (text.startsWith('{') || text.startsWith('[')) {
            try {
              output = JSON.parse(text);
            } catch {
              // kept as text
            }
          }
          resolve({ ok: true, output, exitCode: 0 });
        },
      );
    });
  }
}
