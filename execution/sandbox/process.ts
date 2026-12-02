// Process sandbox: runs a command in its own process group with a minimal environment, an
// isolated HOME and a hard timeout. It keeps host secrets out of the environment and never
// runs inside the user's tree, but it is NOT a security boundary: the code can still read the
// file system and use the network. Evidence records this isolation level.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Sandbox, SandboxRequest, SandboxResult } from '../../core/contracts/index.ts';
import { installGuard } from './install-guard.ts';

/** Variables forwarded from the host. Everything else (tokens, keys, credentials) is dropped. */
const FORWARDED = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SHELL'];
const DEFAULT_MAX_OUTPUT = 2 * 1024 * 1024;

export class ProcessSandbox implements Sandbox {
  readonly isolation = 'process' as const;
  readonly #hostEnv: NodeJS.ProcessEnv;
  readonly #installGuard: boolean;

  constructor(hostEnv: NodeJS.ProcessEnv = process.env, options: { installGuard?: boolean } = {}) {
    this.#hostEnv = hostEnv;
    this.#installGuard = options.installGuard ?? true;
  }

  async available(): Promise<{ ok: boolean; detail: string }> {
    return { ok: true, detail: 'process group with a minimal environment (not a security boundary)' };
  }

  async run(request: SandboxRequest, signal?: AbortSignal): Promise<SandboxResult> {
    const home = await mkdtemp(join(tmpdir(), 'hdp-sandbox-home-'));
    const env: Record<string, string> = { HOME: home, TMPDIR: home, CI: '1' };
    for (const name of FORWARDED) {
      const value = this.#hostEnv[name];
      if (value !== undefined) env[name] = value;
    }
    Object.assign(env, request.env ?? {});
    if (this.#installGuard && env.PATH) Object.assign(env, installGuard(join(home, '.hdp-guard'), env.PATH));
    try {
      return await execute(
        'sh',
        ['-c', request.command],
        { cwd: request.cwd, env },
        request,
        'process',
        signal,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
}

/** Shared process runner: output caps, timeout and kill of the whole process group. */
export function execute(
  executable: string,
  args: string[],
  options: { cwd?: string; env: Record<string, string> },
  request: SandboxRequest,
  isolation: SandboxResult['isolation'],
  signal?: AbortSignal,
  onTimeout?: () => void,
): Promise<SandboxResult> {
  const started = performance.now();
  const maxOutput = request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const finish = (result: Partial<SandboxResult>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      resolve({
        exitCode: null,
        stdout,
        stderr,
        durationMs: performance.now() - started,
        timedOut,
        truncated,
        isolation,
        ...result,
      });
    };
    const child = spawn(executable, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const kill = () => {
      onTimeout?.();
      try {
        // Negative pid: the whole process group, so children of the command die too.
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, request.timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });

    const capture = (current: string, chunk: string): string => {
      if (current.length >= maxOutput) {
        truncated = true;
        return current;
      }
      const next = current + chunk;
      if (next.length > maxOutput) truncated = true;
      return next.slice(0, maxOutput);
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout = capture(stdout, chunk);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = capture(stderr, chunk);
    });
    child.on('error', (error) => finish({ startFailure: error.message }));
    child.on('close', (code) => {
      // 126/127 from the shell: the command exists but cannot run, or does not exist.
      if (!timedOut && (code === 127 || code === 126)) {
        finish({
          exitCode: code,
          startFailure: `command could not be started (exit ${code}): ${stderr.trim().slice(0, 200)}`,
        });
      } else {
        finish({ exitCode: code });
      }
    });
  });
}
