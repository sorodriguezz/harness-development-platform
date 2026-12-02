// Extension Host (spec §12.4). Runs a plugin outside the platform's process, one call at a
// time, and treats everything it says as untrusted data. A Node plugin runs under the Node
// permission model: it can read its own directory and nothing else, and it cannot write,
// start processes or open connections. Any other executable runs in the configured sandbox;
// when that sandbox is not a real boundary, a person must have said they trust the plugin.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import type { z } from 'zod';
import {
  type AnalyzedFile,
  type Digest,
  EXTENSION_API_VERSION,
  HdpError,
  type ProcessConfinement,
  type RepositoryAnalyzer,
  type Sandbox,
  type SourceFile,
} from '../../core/contracts/index.ts';
import { satisfies } from '../../technology/index.ts';
import { directoryDigest } from '../packs/index.ts';
import {
  analyzeResultSchema,
  describeResultSchema,
  PLUGIN_PROTOCOL,
  type PluginManifest,
  type PluginRequest,
  pluginManifestSchema,
  pluginResponseSchema,
} from '../plugin-sdk/index.ts';

export interface PluginLimits {
  timeoutMs: number;
  memoryMb: number;
  maxOutputBytes: number;
}

export interface LoadedPlugin {
  manifest: PluginManifest;
  id: string;
  version: string;
  dir: string;
  integrity: Digest;
}

export type PluginIsolation = 'node-permission-process' | 'os-sandbox' | 'container' | 'trusted-process';

/** Reads and validates a plugin directory. Nothing in it is executed. */
export function loadPlugin(dir: string): LoadedPlugin {
  const manifestPath = join(dir, 'plugin.yaml');
  if (!existsSync(manifestPath)) throw new HdpError('not-found', `${dir} has no plugin.yaml`);
  let raw: unknown;
  try {
    raw = parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new HdpError('invalid-config', `cannot parse ${manifestPath}: ${(error as Error).message}`);
  }
  const result = pluginManifestSchema.safeParse(raw);
  if (!result.success) {
    throw new HdpError('invalid-config', `invalid plugin manifest (${manifestPath})`, {
      issues: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    });
  }
  const manifest = result.data;
  if (satisfies(EXTENSION_API_VERSION, manifest.compatibility.extensionApi) !== true) {
    throw new HdpError(
      'governance-rejected',
      `plugin ${manifest.metadata.id} supports extension API ${manifest.compatibility.extensionApi}; this is ${EXTENSION_API_VERSION}`,
    );
  }
  if (manifest.runtime.type === 'node' && !existsSync(join(dir, manifest.runtime.entry)))
    throw new HdpError(
      'invalid-config',
      `plugin ${manifest.metadata.id}: entry ${manifest.runtime.entry} does not exist`,
    );
  return {
    manifest,
    id: manifest.metadata.id,
    version: manifest.metadata.version,
    // The real path: the Node permission model compares the paths a program resolves to, so a
    // directory reached through a symbolic link would otherwise be denied to its own plugin.
    dir: realpathSync(resolve(dir)),
    integrity: directoryDigest(dir),
  };
}

/** Plugin directories directly under `root`. */
export function findPluginDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .sort()
    .map((entry) => join(root, entry))
    .filter((path) => statSync(path).isDirectory() && existsSync(join(path, 'plugin.yaml')));
}

export class ExtensionHost {
  readonly #sandbox: Sandbox;
  readonly #limits: PluginLimits;
  readonly #confinement: ProcessConfinement | undefined;

  constructor(deps: { sandbox: Sandbox; limits: PluginLimits; confinement?: ProcessConfinement }) {
    this.#sandbox = deps.sandbox;
    this.#limits = deps.limits;
    this.#confinement = deps.confinement;
  }

  /** How a plugin would be isolated here, or undefined when it may not run without trust. */
  isolationOf(plugin: LoadedPlugin, trusted: boolean): PluginIsolation | undefined {
    if (plugin.manifest.runtime.type === 'node') return 'node-permission-process';
    // An arbitrary executable runs where the sandbox is a boundary it cannot leave by itself.
    if (this.#sandbox.isolation !== 'process') return this.#sandbox.isolation;
    return trusted ? 'trusted-process' : undefined;
  }

  /** One call. Resolves with the plugin's result, validated; rejects with `provider-error`. */
  async call<T>(
    plugin: LoadedPlugin,
    method: string,
    params: unknown,
    schema: z.ZodType<T>,
    options: { trusted?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> {
    const isolation = this.isolationOf(plugin, options.trusted === true);
    const failure = (message: string) =>
      new HdpError('provider-error', `plugin ${plugin.id}: ${message}`, { plugin: plugin.id, method });
    if (!isolation) {
      throw new HdpError(
        'governance-rejected',
        `plugin ${plugin.id} is an arbitrary executable and the sandbox is not a security boundary; it runs only where the operating system or a container confines it, or after being enabled as trusted`,
      );
    }
    const request: PluginRequest = { protocol: PLUGIN_PROTOCOL, id: randomUUID(), method, params };
    const output =
      plugin.manifest.runtime.type === 'node'
        ? await this.#runNode(plugin, plugin.manifest.runtime.entry, request, options.signal)
        : await this.#runProcess(plugin, plugin.manifest.runtime.command, request, options.signal);
    if (output.problem) throw failure(output.problem);

    let parsed: unknown;
    try {
      parsed = JSON.parse(output.stdout);
    } catch {
      throw failure('its answer is not JSON');
    }
    const response = pluginResponseSchema.safeParse(parsed);
    if (!response.success) throw failure('its answer does not follow the protocol');
    if (response.data.id !== request.id) throw failure('it answered a different request');
    if (response.data.error) throw failure(`it reported: ${response.data.error.message.slice(0, 500)}`);
    const result = schema.safeParse(response.data.result);
    if (!result.success) {
      throw failure(
        `its result is not valid: ${result.error.issues
          .slice(0, 3)
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    return result.data;
  }

  async #runNode(
    plugin: LoadedPlugin,
    entry: string,
    request: PluginRequest,
    signal: AbortSignal | undefined,
  ): Promise<{ stdout: string; problem?: string }> {
    const cwd = await mkdtemp(join(tmpdir(), 'hdp-plugin-'));
    try {
      return await new Promise((done) => {
        const node = {
          executable: process.execPath,
          args: [
            '--permission',
            `--allow-fs-read=${plugin.dir}`,
            `--max-old-space-size=${this.#limits.memoryMb}`,
            '--no-warnings',
            join(plugin.dir, entry),
          ],
        };
        // Where the operating system can confine it too, it does: the permission model of
        // Node is not a boundary against hostile code by itself.
        const { executable, args } =
          this.#confinement?.wrap(node, {
            writable: [cwd],
            readable: [plugin.dir, dirname(dirname(process.execPath))],
          }) ?? node;
        const child = spawn(
          executable,
          args,
          // No environment: there is nothing of the host for the plugin to read.
          { cwd, env: {}, stdio: ['pipe', 'pipe', 'pipe'] },
        );
        let stdout = '';
        let stderr = '';
        let bytes = 0;
        let settled = false;
        const finish = (problem?: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          child.kill('SIGKILL');
          done({ stdout, ...(problem ? { problem } : {}) });
        };
        const onAbort = () => finish('the call was cancelled');
        const timer = setTimeout(
          () => finish(`it did not answer within ${this.#limits.timeoutMs} ms`),
          this.#limits.timeoutMs,
        );
        signal?.addEventListener('abort', onAbort, { once: true });
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
          bytes += Buffer.byteLength(chunk);
          if (bytes > this.#limits.maxOutputBytes)
            finish(`its answer is larger than ${this.#limits.maxOutputBytes} bytes`);
          else stdout += chunk;
        });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
          if (stderr.length < 2_000) stderr += chunk;
        });
        child.on('error', (error) => finish(`it could not be started: ${error.message}`));
        child.on('close', (code) =>
          finish(
            code === 0
              ? undefined
              : `it exited with code ${code}${stderr ? `: ${stderr.trim().slice(0, 500)}` : ''}`,
          ),
        );
        child.stdin.on('error', () => undefined);
        child.stdin.end(JSON.stringify(request));
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  async #runProcess(
    plugin: LoadedPlugin,
    command: string[],
    request: PluginRequest,
    signal: AbortSignal | undefined,
  ): Promise<{ stdout: string; problem?: string }> {
    // The plugin runs on a copy of itself, next to the request. It never sees its installed
    // directory, a repository or the state of the workspace.
    const cwd = await mkdtemp(join(tmpdir(), 'hdp-plugin-'));
    try {
      cpSync(plugin.dir, join(cwd, 'plugin'), { recursive: true });
      await writeFile(join(cwd, 'request.json'), JSON.stringify(request));
      const result = await this.#sandbox.run(
        {
          // Words of the manifest are restricted to a safe alphabet, so this is not quoting-sensitive.
          command: `cd plugin && ${command.join(' ')} < ../request.json`,
          cwd,
          timeoutMs: this.#limits.timeoutMs,
          maxOutputBytes: this.#limits.maxOutputBytes,
        },
        signal,
      );
      if (result.startFailure)
        return { stdout: '', problem: `it could not be started: ${result.startFailure}` };
      if (result.timedOut)
        return { stdout: '', problem: `it did not answer within ${this.#limits.timeoutMs} ms` };
      if (result.truncated)
        return { stdout: '', problem: `its answer is larger than ${this.#limits.maxOutputBytes} bytes` };
      if (result.exitCode !== 0)
        return {
          stdout: '',
          problem: `it exited with code ${result.exitCode}: ${result.stderr.trim().slice(0, 500)}`,
        };
      return { stdout: result.stdout };
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  /** Asks the plugin who it is. It must say what its manifest says. */
  async describe(plugin: LoadedPlugin, options: { trusted?: boolean } = {}): Promise<void> {
    const described = await this.call(
      plugin,
      'describe',
      { extensionApi: EXTENSION_API_VERSION, granted: [] },
      describeResultSchema,
      options,
    );
    const declared = plugin.manifest.provides
      .filter((provided) => provided.mode !== 'disable')
      .map((provided) => `${provided.point}/${provided.id}`)
      .sort();
    const answered = described.provides.map((provided) => `${provided.point}/${provided.id}`).sort();
    if (
      described.id !== plugin.id ||
      described.version !== plugin.version ||
      declared.join() !== answered.join()
    ) {
      throw new HdpError(
        'provider-error',
        `plugin ${plugin.id}: it describes itself as ${described.id}@${described.version} providing [${answered.join(', ')}], but its manifest says ${plugin.id}@${plugin.version} providing [${declared.join(', ')}]`,
      );
    }
  }
}

const MAX_BATCH_BYTES = 1024 * 1024;

/** `repository.analyzer` served by a plugin. Failures are counted by whoever owns `onOutcome`. */
export class PluginAnalyzer implements RepositoryAnalyzer {
  readonly id: string;
  readonly extensions: readonly string[];
  readonly #host: ExtensionHost;
  readonly #plugin: LoadedPlugin;
  readonly #trusted: boolean;
  readonly #onOutcome: (error?: Error) => void;

  constructor(deps: {
    host: ExtensionHost;
    plugin: LoadedPlugin;
    provided: { id: string; extensions: string[] };
    trusted: boolean;
    /** Called after every call. It may throw to refuse further calls. */
    onOutcome?: (error?: Error) => void;
  }) {
    this.id = deps.provided.id;
    this.extensions = deps.provided.extensions;
    this.#host = deps.host;
    this.#plugin = deps.plugin;
    this.#trusted = deps.trusted;
    this.#onOutcome = deps.onOutcome ?? (() => undefined);
  }

  async analyze(files: SourceFile[], signal?: AbortSignal): Promise<AnalyzedFile[]> {
    const batches: SourceFile[][] = [[]];
    let size = 0;
    for (const file of files) {
      const bytes = Buffer.byteLength(file.source);
      if (size + bytes > MAX_BATCH_BYTES && (batches.at(-1) as SourceFile[]).length > 0) {
        batches.push([]);
        size = 0;
      }
      (batches.at(-1) as SourceFile[]).push(file);
      size += bytes;
    }
    const analyzed: AnalyzedFile[] = [];
    for (const batch of batches) {
      if (batch.length === 0) continue;
      try {
        const result = await this.#host.call(
          this.#plugin,
          'repository.analyzer/analyze',
          { analyzer: this.id, files: batch },
          analyzeResultSchema,
          { trusted: this.#trusted, ...(signal ? { signal } : {}) },
        );
        analyzed.push(...result.files);
      } catch (error) {
        this.#onOutcome(error as Error);
        throw error;
      }
      this.#onOutcome();
    }
    return analyzed;
  }
}
