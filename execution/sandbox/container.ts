// Container sandbox (spec §9.3): no network, read-only root file system, no capabilities, an
// unprivileged user, resource limits and only the candidate copy mounted. The image must
// already exist locally: HDP never pulls an image on its own.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';
import type { Sandbox, SandboxRequest, SandboxResult } from '../../core/contracts/index.ts';
import { execute } from './process.ts';

const run = promisify(execFile);

export interface ContainerSandboxOptions {
  image: string;
  /** Container runtime executable. Default: `docker`. */
  runtime?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
}

export class ContainerSandbox implements Sandbox {
  readonly isolation = 'container' as const;
  readonly #options: Required<ContainerSandboxOptions>;

  constructor(options: ContainerSandboxOptions) {
    this.#options = { runtime: 'docker', memory: '1g', cpus: '2', pidsLimit: 256, ...options };
  }

  async available(): Promise<{ ok: boolean; detail: string }> {
    const { runtime, image } = this.#options;
    try {
      await run(runtime, ['version', '--format', '{{.Server.Version}}'], { timeout: 10_000 });
    } catch {
      return { ok: false, detail: `${runtime} daemon is not reachable` };
    }
    try {
      await run(runtime, ['image', 'inspect', image, '--format', '{{.Id}}'], { timeout: 10_000 });
    } catch {
      return { ok: false, detail: `image ${image} is not present locally (HDP does not pull images)` };
    }
    return { ok: true, detail: `${runtime} container from ${image}, network disabled` };
  }

  async run(request: SandboxRequest, signal?: AbortSignal): Promise<SandboxResult> {
    const { runtime, image, memory, cpus, pidsLimit } = this.#options;
    const availability = await this.available();
    if (!availability.ok) {
      return {
        exitCode: null,
        stdout: '',
        stderr: '',
        durationMs: 0,
        timedOut: false,
        truncated: false,
        isolation: 'container',
        startFailure: availability.detail,
      };
    }
    const name = `hdp-sandbox-${randomUUID()}`;
    const { uid, gid } = userInfo();
    const env = { HOME: '/tmp', TMPDIR: '/tmp', CI: '1', ...(request.env ?? {}) };
    const args = [
      'run',
      '--rm',
      '--name',
      name,
      '--network',
      'none',
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--pids-limit',
      String(pidsLimit),
      '--memory',
      memory,
      '--cpus',
      cpus,
      '--user',
      `${uid}:${gid}`,
      '--tmpfs',
      '/tmp:exec',
      '--volume',
      `${request.cwd}:/workspace`,
      '--workdir',
      '/workspace',
      ...Object.entries(env).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
      image,
      'sh',
      '-c',
      request.command,
    ];
    // Killing the client does not stop the container: ask the runtime to kill it by name.
    const killContainer = () => {
      execFile(runtime, ['kill', name], () => {});
    };
    return execute(runtime, args, { env: hostEnvironment() }, request, 'container', signal, killContainer);
  }
}

/** The runtime client itself only needs to find its binary and its socket configuration. */
function hostEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG']) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}
