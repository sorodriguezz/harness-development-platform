// Workspaces for the extension tests: one real fixture repository per workspace, plus what a
// user would add to it (packs, plugins, policies, skills, profiles).
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import {
  type CreateHarnessOptions,
  createHarness,
  type Harness,
} from '../../platform/harness-factory/index.ts';
import { cleanup, git, runCli, tempDir } from './workspace.ts';

const fixture = (name: string) => fileURLToPath(new URL(`../../fixtures/${name}`, import.meta.url));

export const PLUGINS = fixture('plugins');
/**
 * Directory with the `mvn` test double. It is not Maven: see the file itself. Tests that put
 * it on the PATH say so in their name.
 */
export const FAKE_JVM_TOOLCHAIN = fileURLToPath(new URL('./fake-jvm-toolchain', import.meta.url));

export type ProjectFixture = 'java-inventory' | 'scheduling';

export interface ProjectOptions {
  /** Extra files, relative to the repository root, written before the first commit. */
  files?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  /** Put the JVM toolchain double on the PATH of what the sandbox runs. */
  fakeJvmToolchain?: boolean;
}

/** A workspace made of one fixture repository, with a harness open on it. */
export async function makeProject(name: ProjectFixture, options: ProjectOptions = {}) {
  const parent = tempDir('hdp-ext-');
  const stateDir = tempDir('hdp-state-');
  const root = join(parent, name);
  cpSync(fixture(name), root, { recursive: true });
  const write = (file: string, content: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  for (const [file, content] of Object.entries(options.files ?? {})) write(file, content);
  await git(root, 'init', '-q', '-b', 'main');
  await git(root, 'add', '-A');
  await git(root, 'commit', '-q', '-m', 'baseline');

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HDP_STATE_DIR: stateDir,
    ...(options.fakeJvmToolchain ? { PATH: `${FAKE_JVM_TOOLCHAIN}${delimiter}${process.env.PATH}` } : {}),
    ...options.env,
  };
  let harness: Harness | undefined;
  const close = () => {
    try {
      harness?.close();
    } catch {
      // already closed
    }
    harness = undefined;
  };
  /** Opens the harness again, as a new process would: what it reads from disk is current. */
  const open = async (extra: Partial<CreateHarnessOptions> & { env?: NodeJS.ProcessEnv } = {}) => {
    close();
    const { env: extraEnv, ...rest } = extra;
    harness = await createHarness({ cwd: root, env: { ...env, ...extraEnv }, ...rest });
    return harness;
  };
  await open();
  (harness as unknown as Harness).grantRepositoryAccess(name, ['write', 'index']);

  return {
    name,
    root,
    stateDir,
    env,
    get harness(): Harness {
      if (!harness) throw new Error('the harness is closed; call open() first');
      return harness;
    },
    open,
    close,
    write,
    yaml: (file: string, value: unknown) => write(file, stringify(value)),
    commit: async (message = 'change') => {
      await git(root, 'add', '-A');
      await git(root, 'commit', '-q', '-m', message);
    },
    /** Runs the CLI as a separate process on this workspace. The harness here must be closed. */
    hdp: (args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
      runCli(args, { cwd: root, env: { ...env, ...extraEnv } }),
    dispose: () => {
      close();
      cleanup(parent, stateDir);
    },
  };
}

export type Project = Awaited<ReturnType<typeof makeProject>>;

/** A pack of the user's, as files. */
export function packFiles(
  id: string,
  manifest: Record<string, unknown> = {},
  files: Record<string, string> = {},
): Record<string, string> {
  return {
    'pack.yaml': stringify({
      apiVersion: 'hdp.io/v1',
      kind: 'EngineeringPack',
      metadata: { id, version: '1.0.0', description: `Test pack ${id}.` },
      ...manifest,
    }),
    ...files,
  };
}

/** A skill directory, as files. */
export function skillFiles(
  id: string,
  options: { description?: string; body?: string; categories?: string[]; discoveryMaxTokens?: number } = {},
): Record<string, string> {
  return {
    'SKILL.md': `---\nname: ${id}\ndescription: ${options.description ?? `Apply the ${id} rules of this company. Use when changing code.`}\n---\n\n${options.body ?? `# ${id}\n\nFollow the company rules.`}\n`,
    'manifest.yaml': stringify({
      id,
      version: '1.0.0',
      namespace: 'company',
      activation: { categories: options.categories ?? ['bugfix', 'feature-development'], minimumTier: 1 },
      context: { discoveryMaxTokens: options.discoveryMaxTokens ?? 80, activationMaxTokens: 800 },
    }),
  };
}

/** Prefixes every path of a set of files. */
export function under(prefix: string, files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).map(([file, content]) => [join(prefix, file), content]));
}
