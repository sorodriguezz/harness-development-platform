// Throwaway workspaces for benchmarks: small real Git repositories under a temporary
// directory, with their own state directory. A benchmark never runs on the user's workspace.
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { stringify } from 'yaml';
import type { Clock } from '../../core/contracts/index.ts';

const run = promisify(execFile);

export interface BenchmarkWorkspaceInput {
  /** Files of each repository, by repository id. */
  repositories: Record<string, Record<string, string>>;
  /** Content of harness.yaml. Absent: no file, every default. */
  harness?: Record<string, unknown>;
  /** Other files of the workspace root. */
  files?: Record<string, string>;
  /** Sections of workspace.yaml besides the repositories. */
  manifest?: Record<string, unknown>;
}

export interface BenchmarkWorkspace {
  root: string;
  stateDir: string;
  env: NodeJS.ProcessEnv;
  repo(id: string): string;
  write(repository: string, file: string, content: string): void;
  dispose(): void;
}

const tempDir = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

async function git(cwd: string, ...args: string[]): Promise<void> {
  await run('git', [
    '-C',
    cwd,
    '-c',
    'user.name=hdp-benchmark',
    '-c',
    'user.email=benchmark@hdp.invalid',
    ...args,
  ]);
}

export async function makeBenchmarkWorkspace(input: BenchmarkWorkspaceInput): Promise<BenchmarkWorkspace> {
  const root = tempDir('hdp-bench-');
  const stateDir = tempDir('hdp-bench-state-');
  const repo = (id: string) => join(root, 'repos', id);
  const put = (base: string, file: string, content: string) => {
    mkdirSync(dirname(join(base, file)), { recursive: true });
    writeFileSync(join(base, file), content);
  };
  const ids = Object.keys(input.repositories);
  for (const id of ids) {
    for (const [file, content] of Object.entries(input.repositories[id] ?? {})) put(repo(id), file, content);
    await git(repo(id), 'init', '-q', '-b', 'main');
    await git(repo(id), 'add', '-A');
    await git(repo(id), 'commit', '-q', '--allow-empty', '-m', `init ${id}`);
  }
  put(
    root,
    'workspace.yaml',
    stringify({
      apiVersion: 'hdp.io/v1',
      kind: 'EngineeringWorkspace',
      metadata: { id: 'benchmark' },
      repositories: ids.map((id) => ({ id, path: `./repos/${id}`, revision: 'main' })),
      ...input.manifest,
    }),
  );
  if (input.harness) put(root, 'harness.yaml', stringify(input.harness));
  for (const [file, content] of Object.entries(input.files ?? {})) put(root, file, content);
  return {
    root,
    stateDir,
    env: { ...process.env, HDP_STATE_DIR: stateDir },
    repo,
    write: (repository, file, content) => put(repo(repository), file, content),
    dispose: () => {
      for (const dir of [root, stateDir]) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A clock that stands still, for fixtures whose dates are relative to one instant. */
export const clockAt = (iso: string): Clock => ({ now: () => new Date(iso) });
