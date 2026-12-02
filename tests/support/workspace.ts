// Test fixtures: throwaway workspaces with tiny real Git repositories, and a CLI runner.
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { stringify } from 'yaml';
import { seatbeltAvailable } from '../../execution/sandbox/index.ts';

const run = promisify(execFile);

/**
 * What `execution.sandbox.mode: auto` resolves to on the machine running the suite: the
 * sandbox of the operating system where there is one, a clean process otherwise. A test whose
 * outcome depends on the isolation in use says so with this, or pins the mode.
 */
export const DEFAULT_ISOLATION = (await seatbeltAvailable()).ok
  ? ('os-sandbox' as const)
  : ('process' as const);

/** A `harness.yaml` that runs checks as a clean process: for what that mode refuses or reports. */
export const PROCESS_SANDBOX = 'execution:\n  sandbox:\n    mode: process\n';

export const CLI = fileURLToPath(new URL('../../apps/cli/main.ts', import.meta.url));

export function tempDir(prefix = 'hdp-test-'): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export function cleanup(...dirs: string[]): void {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', [
    '-C',
    cwd,
    '-c',
    'user.name=hdp-test',
    '-c',
    'user.email=test@hdp.invalid',
    ...args,
  ]);
  return stdout.trim();
}

/** Creates a repository with one commit whose content is unique to `name`. */
export async function makeRepository(parent: string, name: string): Promise<string> {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true });
  await git(path, 'init', '-q', '-b', 'main');
  writeFileSync(join(path, 'README.md'), `# ${name}\n`);
  await git(path, 'add', 'README.md');
  await git(path, 'commit', '-q', '-m', `init ${name}`);
  return path;
}

export interface TestWorkspace {
  root: string;
  stateDir: string;
  env: NodeJS.ProcessEnv;
  repositories: string[];
  dispose(): void;
}

/** A manifest workspace with `count` repositories named repo-001, repo-002, ... */
export async function makeWorkspace(
  count: number,
  extra: Record<string, unknown> = {},
): Promise<TestWorkspace> {
  const root = tempDir('hdp-ws-');
  const stateDir = tempDir('hdp-state-');
  const names = Array.from({ length: count }, (_, index) => `repo-${String(index + 1).padStart(3, '0')}`);
  for (let start = 0; start < names.length; start += 16) {
    await Promise.all(
      names.slice(start, start + 16).map((name) => makeRepository(join(root, 'repos'), name)),
    );
  }
  writeFileSync(
    join(root, 'workspace.yaml'),
    stringify({
      apiVersion: 'hdp.io/v1',
      kind: 'EngineeringWorkspace',
      metadata: { id: `ws-${count}` },
      repositories: names.map((name) => ({ id: name, path: `./repos/${name}`, revision: 'main' })),
      ...extra,
    }),
  );
  return {
    root,
    stateDir,
    env: { ...process.env, HDP_STATE_DIR: stateDir },
    repositories: names,
    dispose: () => cleanup(root, stateDir),
  };
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Parsed stdout when the command ran with --json. */
  // biome-ignore lint/suspicious/noExplicitAny: tests assert on arbitrary JSON shapes
  json: any;
}

export function runCli(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { cwd: options.cwd, env: options.env, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') return reject(error);
        let json: unknown;
        try {
          json = JSON.parse(stdout);
        } catch {
          json = undefined;
        }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr, json });
      },
    );
  });
}

/** Starts the CLI without waiting, so a test can kill it mid-flight. */
export function spawnCli(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  return spawn(process.execPath, [CLI, ...args], { cwd: options.cwd, env: options.env, stdio: 'ignore' });
}
