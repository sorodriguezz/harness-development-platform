// A system of several repositories that share dependencies, for the technology lifecycle
// tests: four that declare the same vulnerable library, one already past it, one that gets
// it through another package, one without a lockfile, one on an old runtime, one the user
// may not read, and a JVM service.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stringify } from 'yaml';
import { NativeGovernedProvider } from '../../adapters/models/native-governed/index.ts';
import { FixtureTechnologySource, type TechnologyFixtures } from '../../adapters/registries/index.ts';
import type { PackageMetadata, VersionMetadata } from '../../core/contracts/index.ts';
import { createHarness } from '../../platform/harness-factory/index.ts';
import { FixedClock } from './technology.ts';
import { cleanup, git, runCli, tempDir } from './workspace.ts';

const dist = (name: string, version: string) => ({
  integrity: `sha512-${Buffer.from(`${name}@${version}`.padEnd(64, '.').slice(0, 64)).toString('base64')}`,
  tarball: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
});

const pkg = (name: string, versions: VersionMetadata[]): PackageMetadata => ({
  ecosystem: 'npm',
  name,
  versions: versions.map((version) => ({ ...dist(name, version.version), ...version })),
  distTags: { latest: versions.filter((version) => !version.version.includes('-')).at(-1)?.version ?? '' },
});

export const ADVISORY = {
  id: 'GHSA-test-0001',
  ecosystem: 'npm',
  name: 'rate-limiter',
  vulnerable: '<2.8.5',
  fixedIn: ['2.8.5'],
  severity: 'high' as const,
};

/** Dates are relative to the fixed "now" of the tests, 2026-12-01. */
export function lifecycleFixtures(): TechnologyFixtures {
  return {
    packages: Object.fromEntries(
      [
        pkg('rate-limiter', [
          { version: '2.8.4', publishedAt: '2026-01-10T00:00:00Z', license: 'MIT' },
          {
            version: '2.8.5',
            publishedAt: '2026-10-01T00:00:00Z',
            license: 'MIT',
            engines: { node: '>=18' },
          },
          {
            version: '2.8.6',
            publishedAt: '2026-11-30T00:00:00Z',
            license: 'MIT',
            engines: { node: '>=18' },
          },
          {
            version: '2.9.0',
            publishedAt: '2026-09-01T00:00:00Z',
            license: 'MIT',
            engines: { node: '>=18' },
          },
          {
            version: '3.0.0',
            publishedAt: '2026-08-01T00:00:00Z',
            license: 'MIT',
            engines: { node: '>=20' },
          },
        ]),
        pkg('clean-lib', [
          { version: '1.0.0', publishedAt: '2025-01-01T00:00:00Z', license: 'ISC' },
          { version: '1.1.0', publishedAt: '2026-06-01T00:00:00Z', license: 'ISC' },
        ]),
        pkg('old-http', [
          { version: '1.0.0', publishedAt: '2020-01-01T00:00:00Z', deprecated: 'use new-http instead' },
        ]),
        pkg('old-framework', [
          { version: '1.4.0', publishedAt: '2023-01-01T00:00:00Z' },
          { version: '2.1.0', publishedAt: '2026-03-01T00:00:00Z' },
        ]),
        pkg('wraps-limiter', [
          {
            version: '1.0.0',
            publishedAt: '2026-01-01T00:00:00Z',
            dependencies: { 'rate-limiter': '2.8.4' },
          },
        ]),
        pkg('grows-a-dependency', [
          { version: '1.0.0', publishedAt: '2025-01-01T00:00:00Z' },
          { version: '1.0.1', publishedAt: '2026-01-01T00:00:00Z', dependencies: { 'clean-lib': '^1.0.0' } },
        ]),
      ].map((item) => [item.name, item]),
    ),
    advisories: {
      'rate-limiter@2.8.4': [
        {
          id: ADVISORY.id,
          aliases: ['CVE-2026-0001'],
          summary: 'Limit can be bypassed with a crafted header',
          severity: 'high',
          fixedIn: ['2.8.5'],
          source: 'fixture',
        },
      ],
      'rate-limiter@2.9.0': [
        {
          id: 'GHSA-test-0002',
          aliases: [],
          summary: 'Counter overflow under sustained load',
          severity: 'medium',
          fixedIn: ['3.0.0'],
          source: 'fixture',
        },
      ],
    },
  };
}

const LIFECYCLE = {
  apiVersion: 'hdp.io/v1',
  kind: 'LifecycleData',
  products: {
    'runtime:node': [
      { cycle: '16', endOfLife: '2023-09-11' },
      { cycle: '20', activeSupportEnds: '2024-10-22', endOfLife: '2027-04-30' },
      { cycle: '22', activeSupportEnds: '2027-10-21', endOfLife: '2028-04-30' },
    ],
    'npm:old-framework': [
      { cycle: '1', endOfLife: '2025-06-30' },
      { cycle: '2', endOfLife: false },
    ],
  },
};

const PROFILE = (command: string) =>
  `apiVersion: hdp.io/v1\nkind: QualityProfile\nchecks:\n  - id: unit\n    command: ${command}\n    provides: [unit]\n`;

/** Fails once the limiter is at 2.8.5 or later while the code still calls what 2.8.5 removed. */
const GATEWAY_CHECK = `import { readFileSync } from 'node:fs';
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const [major, minor, patch] = lock.packages['node_modules/rate-limiter'].version.split('.').map(Number);
const removed = major > 2 || minor > 8 || patch >= 5;
if (removed && readFileSync('src/limits.ts', 'utf8').includes('createLimiter(')) {
  console.error('createLimiter() was removed in rate-limiter 2.8.5');
  process.exit(1);
}
`;

interface NpmRepository {
  node?: string;
  dependencies: Record<string, string>;
  /** Packages in the lockfile that the manifest does not declare. */
  transitive?: Record<string, string>;
  lockfile?: boolean;
  files?: Record<string, string>;
  check?: string;
}

function npmFiles(name: string, repository: NpmRepository): Record<string, string> {
  const declared = Object.fromEntries(
    Object.entries(repository.dependencies).map(([dependency, version]) => [dependency, `^${version}`]),
  );
  const entry = (dependency: string, version: string) => ({
    version,
    resolved: dist(dependency, version).tarball,
    integrity: dist(dependency, version).integrity,
    ...(dependency === 'wraps-limiter' ? { dependencies: { 'rate-limiter': '2.8.4' } } : {}),
  });
  const lock = {
    name,
    lockfileVersion: 3,
    packages: {
      '': { name, dependencies: declared },
      ...Object.fromEntries(
        Object.entries({ ...repository.dependencies, ...repository.transitive }).map(
          ([dependency, version]) => [`node_modules/${dependency}`, entry(dependency, version)],
        ),
      ),
    },
  };
  return {
    'package.json': `${JSON.stringify({ name, private: true, dependencies: declared }, null, 2)}\n`,
    ...(repository.lockfile === false ? {} : { 'package-lock.json': `${JSON.stringify(lock, null, 2)}\n` }),
    ...(repository.node ? { '.nvmrc': `${repository.node}\n` } : {}),
    '.harness/quality.yaml': PROFILE(repository.check ?? 'test -f package.json'),
    ...repository.files,
  };
}

const NPM: Record<string, NpmRepository> = {
  orders: { node: '22', dependencies: { 'rate-limiter': '2.8.4', 'clean-lib': '1.0.0' } },
  billing: { node: '22', dependencies: { 'rate-limiter': '2.8.4', 'old-http': '1.0.0' } },
  gateway: {
    node: '22',
    dependencies: { 'rate-limiter': '2.8.4' },
    check: 'node scripts/check.mjs',
    files: {
      'scripts/check.mjs': GATEWAY_CHECK,
      'src/limits.ts':
        "import { createLimiter } from 'rate-limiter';\n\nexport const limiter = createLimiter({ perMinute: 60 });\n",
    },
  },
  reports: { node: '22', dependencies: { 'rate-limiter': '2.8.5' } },
  legacy: { node: '16', dependencies: { 'rate-limiter': '2.8.4', 'old-framework': '1.4.0' } },
  tooling: {
    node: '22',
    dependencies: { 'wraps-limiter': '1.0.0' },
    transitive: { 'rate-limiter': '2.8.4' },
  },
  unlocked: { node: '22', dependencies: { 'rate-limiter': '2.8.0' }, lockfile: false },
  private: { node: '22', dependencies: { 'rate-limiter': '2.8.4' } },
};

const POM = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>ledger</artifactId>
  <version>1.0.0</version>
  <properties>
    <maven.compiler.release>21</maven.compiler.release>
  </properties>
  <dependencies>
    <dependency>
      <groupId>com.fasterxml.jackson.core</groupId>
      <artifactId>jackson-databind</artifactId>
      <version>2.17.2</version>
    </dependency>
  </dependencies>
</project>
`;

export const RECIPE = {
  apiVersion: 'hdp.io/v1',
  kind: 'Recipe',
  metadata: {
    id: 'rate-limiter-create',
    version: '1.0.0',
    description: 'rate-limiter 2.8.5 replaced createLimiter() with limiter.create().',
  },
  appliesTo: { ecosystem: 'npm', package: 'rate-limiter', from: '<2.8.5', to: '>=2.8.5' },
  steps: [
    {
      replace: {
        files: ['src/**/*.ts'],
        pattern: "import \\{ createLimiter \\} from 'rate-limiter';",
        with: "import { limiter as rateLimiter } from 'rate-limiter';",
      },
    },
    {
      replace: {
        files: ['src/**/*.ts'],
        pattern: 'createLimiter(',
        with: 'rateLimiter.create(',
        literal: true,
      },
    },
  ],
};

export interface LifecycleOptions {
  mode?: 'online' | 'offline';
  /** Repositories that take a change first. */
  canary?: string[];
  cohortSize?: number;
  technology?: Record<string, unknown>;
  /** Files of the workspace itself, relative to its root. */
  files?: Record<string, string>;
}

export async function makeLifecycleWorkspace(options: LifecycleOptions = {}) {
  const root = tempDir('hdp-lifecycle-');
  const stateDir = tempDir('hdp-state-');
  const repo = (id: string) => join(root, 'repos', id);
  const write = (repository: string, file: string, content: string) => {
    mkdirSync(dirname(join(repo(repository), file)), { recursive: true });
    writeFileSync(join(repo(repository), file), content);
  };
  const repositories: Record<string, Record<string, string>> = {
    ...Object.fromEntries(Object.entries(NPM).map(([id, repository]) => [id, npmFiles(id, repository)])),
    ledger: { 'pom.xml': POM, '.harness/quality.yaml': PROFILE('test -f pom.xml') },
  };
  for (const [id, files] of Object.entries(repositories)) {
    for (const [file, content] of Object.entries(files)) write(id, file, content);
    await git(repo(id), 'init', '-q', '-b', 'main');
    await git(repo(id), 'add', '-A');
    await git(repo(id), 'commit', '-q', '-m', `init ${id}`);
  }
  const fixtures = lifecycleFixtures();
  const workspaceFile = (file: string, content: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  workspaceFile(
    'workspace.yaml',
    stringify({
      apiVersion: 'hdp.io/v1',
      kind: 'EngineeringWorkspace',
      metadata: { id: 'commerce' },
      repositories: Object.keys(repositories).map((id) => ({ id, path: `./repos/${id}`, revision: 'main' })),
      components: Object.keys(repositories).map((id) => ({
        id: `${id}-service`,
        repository: id,
        kind: 'service',
      })),
      systems: [{ id: 'commerce', components: Object.keys(repositories).map((id) => `${id}-service`) }],
    }),
  );
  workspaceFile(
    'harness.yaml',
    stringify({
      technology: {
        mode: options.mode ?? 'online',
        // For the CLI, which builds its own sources: the same data, read from a file.
        registry: { kind: 'fixture', fixturesDir: 'fixtures' },
        advisories: { kind: 'fixture', fixturesDir: 'fixtures' },
        batch: { canary: options.canary ?? ['orders'], cohortSize: options.cohortSize ?? 5 },
        ...options.technology,
      },
    }),
  );
  workspaceFile('fixtures/technology-fixtures.json', JSON.stringify(fixtures));
  workspaceFile('.harness/lifecycle.yaml', stringify(LIFECYCLE));
  for (const [file, content] of Object.entries(options.files ?? {})) workspaceFile(file, content);

  const source = new FixtureTechnologySource(fixtures);
  const clock = new FixedClock();
  const provider = new NativeGovernedProvider();
  const env = { ...process.env, HDP_STATE_DIR: stateDir };
  const open = () =>
    createHarness({
      cwd: root,
      env,
      clock,
      providers: [provider],
      technologySources: { registry: source, advisories: source },
    });
  let harness = await open();
  for (const id of Object.keys(repositories).filter((id) => id !== 'private')) {
    harness.grantRepositoryAccess(id, ['write', 'index']);
    harness.assurance.approveProfile(id);
  }
  const head = async (repository: string) => (await git(repo(repository), 'rev-parse', 'HEAD')).trim();
  return {
    root,
    stateDir,
    env,
    get harness() {
      return harness;
    },
    reopen: async () => {
      harness.close();
      harness = await open();
      return harness;
    },
    source,
    fixtures,
    clock,
    provider,
    repo,
    write,
    workspaceFile,
    read: (repository: string, file: string) => readFileSync(join(repo(repository), file), 'utf8'),
    head,
    status: async (repository: string) => (await git(repo(repository), 'status', '--porcelain')).trim(),
    branches: async (repository: string) =>
      (await git(repo(repository), 'branch', '--format=%(refname:short)')).trim().split('\n'),
    commit: async (repository: string, message = 'change') => {
      await git(repo(repository), 'add', '-A');
      await git(repo(repository), 'commit', '-q', '-m', message);
    },
    /** Runs the CLI on this workspace. The harness here must be closed first. */
    hdp: (args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
      runCli(args, { cwd: root, env: { ...env, ...extraEnv } }),
    close: () => harness.close(),
    dispose: () => {
      try {
        harness.close();
      } catch {
        // already closed
      }
      cleanup(root, stateDir);
    },
  };
}

export type LifecycleWorkspace = Awaited<ReturnType<typeof makeLifecycleWorkspace>>;
