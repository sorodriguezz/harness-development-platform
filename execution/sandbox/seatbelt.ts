// OS sandbox (spec §9.3) on macOS: the kernel confines the command through `sandbox-exec`.
// No network, writes only inside the candidate copy and a disposable home, and the user's
// home and temporary files are not readable — except the toolchain the command is run with
// and what the caller says it needs. Unlike the process sandbox, this is a boundary the
// command cannot leave by itself; unlike the container, it needs no daemon and no image.
//
// What it is not: `sandbox-exec` is an interface Apple marks as deprecated and keeps shipping
// (browsers and build tools rely on it). It hides the home of the user, not the rest of the
// disk, and it does not limit memory or processor time.
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import type {
  ConfinedCommand,
  ConfinementPolicy,
  ProcessConfinement,
  Sandbox,
  SandboxRequest,
  SandboxResult,
} from '../../core/contracts/index.ts';
import { installGuard } from './install-guard.ts';
import { execute } from './process.ts';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const FORWARDED = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SHELL'];

/** Services of the system a build or a test run needs to look up. The keychain is not one. */
const MACH_SERVICES = [
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.DirectoryService.libinfo_v1',
  'com.apple.system.DirectoryService.membership_v1',
  'com.apple.system.notification_center',
  'com.apple.system.logger',
  'com.apple.logd',
  'com.apple.diagnosticd',
  'com.apple.bsd.dirhelper',
  'com.apple.FSEvents',
  'com.apple.CoreServices.coreservicesd',
  'com.apple.cfprefsd.daemon',
  'com.apple.cfprefsd.agent',
];

/** The path as the kernel sees it: links resolved as far as the path exists. */
function real(path: string): string {
  let current = resolve(path);
  const rest: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return resolve(path);
    rest.unshift(basename(current));
    current = parent;
  }
  return join(realpathSync(current), ...rest);
}

const quoted = (path: string) => `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
const subpaths = (paths: string[]) => paths.map((path) => `(subpath ${quoted(path)})`).join(' ');

/**
 * The package manifests a runtime looks for above a path it runs code from. A runtime that
 * is refused one stops instead of going on as if there were none, so the ones on the way up
 * from what is allowed are readable: their names, not the directories they are in.
 */
function manifestsAbove(paths: string[]): string[] {
  const manifests = new Set<string>();
  for (const path of paths)
    for (let dir = dirname(path); ; dir = dirname(dir)) {
      manifests.add(join(dir, 'package.json'));
      if (dirname(dir) === dir) break;
    }
  return [...manifests].sort();
}

/** The profile `sandbox-exec` is given: everything is denied, then what the command needs. */
export function seatbeltProfile(policy: ConfinementPolicy): string {
  const writable = [...new Set(policy.writable.map(real))];
  const readable = [...new Set([...policy.readable.map(real), ...writable])];
  // What is hidden: the home of the user and the temporary files of every program.
  const hidden = [...new Set([real(homedir()), real(tmpdir()), '/private/tmp'])];
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process-fork)',
    '(allow process-exec*)',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow file-ioctl)',
    '(allow pseudo-tty)',
    '(allow ipc-posix-shm*)',
    '(allow ipc-posix-sem*)',
    `(allow mach-lookup ${MACH_SERVICES.map((name) => `(global-name "${name}")`).join(' ')})`,
    '(allow file-read*)',
    `(deny file-read* ${subpaths(hidden)})`,
    ...(readable.length > 0
      ? [
          `(allow file-read* ${subpaths(readable)})`,
          `(allow file-read* ${manifestsAbove(readable)
            .map((path) => `(literal ${quoted(path)})`)
            .join(' ')})`,
        ]
      : []),
    // Walking to a path that is allowed needs the names on the way to it, not their content.
    '(allow file-read-metadata)',
    `(allow file-write* ${subpaths(writable)} (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/[0-9]+$") (regex #"^/dev/ttys[0-9]+$"))`,
    ...(policy.allowLoopback
      ? [
          '(allow network-bind (local ip "localhost:*"))',
          '(allow network-inbound (local ip "localhost:*"))',
          '(allow network-outbound (remote ip "localhost:*"))',
          '(allow system-socket)',
        ]
      : []),
  ];
  return `${lines.join('\n')}\n`;
}

let probe: Promise<{ ok: boolean; detail: string }> | undefined;

/** Whether this machine can confine a process this way. Asked once per process. */
export function seatbeltAvailable(): Promise<{ ok: boolean; detail: string }> {
  probe ??= new Promise((done) => {
    if (process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC)) {
      done({ ok: false, detail: 'the OS sandbox is implemented for macOS only (sandbox-exec)' });
      return;
    }
    execFile(
      SANDBOX_EXEC,
      ['-p', '(version 1)(allow default)', '/usr/bin/true'],
      { timeout: 10_000 },
      (error) =>
        done(
          error
            ? {
                ok: false,
                detail: `sandbox-exec cannot confine a process here: ${error.message.split('\n')[0]}`,
              }
            : {
                ok: true,
                detail:
                  'macOS sandbox: no network, writes only in the copy, the home of the user is not readable',
              },
        ),
    );
  });
  return probe;
}

/**
 * What a toolchain installed under the home of the user needs to be read: each directory of
 * the PATH and, for a `bin`, the `lib` and `libexec` installed next to it. Never the parent
 * itself: the parent of `~/bin` is the home, and of `~/.local/bin` everything kept there.
 */
export function toolchainRoots(path: string | undefined): string[] {
  const roots: string[] = [];
  for (const entry of (path ?? '').split(delimiter)) {
    if (!entry || !isAbsolute(entry)) continue;
    roots.push(entry);
    if (basename(entry) === 'bin') roots.push(join(dirname(entry), 'lib'), join(dirname(entry), 'libexec'));
  }
  return roots;
}

/** Confines any command the same way the sandbox confines a check. */
export class SeatbeltConfinement implements ProcessConfinement {
  readonly kind = 'os-sandbox' as const;

  wrap(command: ConfinedCommand, policy: ConfinementPolicy): ConfinedCommand {
    return {
      executable: SANDBOX_EXEC,
      args: ['-p', seatbeltProfile(policy), command.executable, ...command.args],
    };
  }
}

export interface SeatbeltSandboxOptions {
  installGuard?: boolean;
  /** Lets the command open and reach ports of this machine. Off: a test cannot reach a local service. */
  allowLoopback?: boolean;
  /** More places the command may read, e.g. the cache of a build tool. */
  readable?: string[];
}

export class SeatbeltSandbox implements Sandbox {
  readonly isolation = 'os-sandbox' as const;
  readonly #hostEnv: NodeJS.ProcessEnv;
  readonly #options: Required<SeatbeltSandboxOptions>;
  readonly #confinement = new SeatbeltConfinement();

  constructor(hostEnv: NodeJS.ProcessEnv = process.env, options: SeatbeltSandboxOptions = {}) {
    this.#hostEnv = hostEnv;
    this.#options = { installGuard: true, allowLoopback: false, readable: [], ...options };
  }

  available(): Promise<{ ok: boolean; detail: string }> {
    return seatbeltAvailable();
  }

  async run(request: SandboxRequest, signal?: AbortSignal): Promise<SandboxResult> {
    const availability = await this.available();
    if (!availability.ok) {
      return {
        exitCode: null,
        stdout: '',
        stderr: '',
        durationMs: 0,
        timedOut: false,
        truncated: false,
        isolation: 'os-sandbox',
        startFailure: availability.detail,
      };
    }
    const home = await mkdtemp(join(tmpdir(), 'hdp-sandbox-home-'));
    const env: Record<string, string> = { HOME: home, TMPDIR: home, CI: '1' };
    for (const name of FORWARDED) {
      const value = this.#hostEnv[name];
      if (value !== undefined) env[name] = value;
    }
    Object.assign(env, request.env ?? {});
    const toolchain = toolchainRoots(env.PATH);
    if (this.#options.installGuard && env.PATH)
      Object.assign(env, installGuard(join(home, '.hdp-guard'), env.PATH));
    const { executable, args } = this.#confinement.wrap(
      { executable: '/bin/sh', args: ['-c', request.command] },
      {
        writable: [request.cwd, home],
        readable: [
          ...toolchain,
          ...this.#options.readable,
          ...(request.readable ?? []),
          // A path an approved profile names in the environment is one the command is meant to use.
          ...Object.values(request.env ?? {}).filter((value) => isAbsolute(value) && existsSync(value)),
        ],
        allowLoopback: this.#options.allowLoopback,
      },
    );
    try {
      return await execute(executable, args, { cwd: request.cwd, env }, request, 'os-sandbox', signal);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
}
