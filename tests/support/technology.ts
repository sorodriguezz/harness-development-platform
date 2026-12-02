// Dated technology fixtures for tests. Dates are relative to a fixed "now" of 2026-12-01.
import { FixtureTechnologySource, type TechnologyFixtures } from '../../adapters/registries/index.ts';
import type { Clock, PackageMetadata, VersionMetadata } from '../../core/contracts/index.ts';

export const NOW = '2026-12-01T12:00:00.000Z';

export class FixedClock implements Clock {
  #time: number;
  constructor(iso = NOW) {
    this.#time = Date.parse(iso);
  }
  now(): Date {
    return new Date(this.#time);
  }
  advanceHours(hours: number): void {
    this.#time += hours * 3_600_000;
  }
}

const pkg = (name: string, versions: VersionMetadata[]): PackageMetadata => ({
  ecosystem: 'npm',
  name,
  versions,
  distTags: { latest: versions.filter((v) => !v.version.includes('-')).at(-1)?.version ?? '' },
});

export function technologyFixtures(): TechnologyFixtures {
  return {
    packages: Object.fromEntries(
      [
        pkg('rate-limiter', [
          { version: '2.8.4', publishedAt: '2026-01-10T00:00:00Z', license: 'MIT' },
          { version: '2.8.5', publishedAt: '2026-10-01T00:00:00Z', license: 'MIT' },
          { version: '2.8.6', publishedAt: '2026-11-30T00:00:00Z', license: 'MIT' },
          { version: '3.0.0', publishedAt: '2026-11-01T00:00:00Z', license: 'MIT' },
          { version: '3.1.0-beta.1', publishedAt: '2026-11-20T00:00:00Z', license: 'MIT' },
        ]),
        pkg('old-http', [
          { version: '1.0.0', publishedAt: '2020-01-01T00:00:00Z', deprecated: 'use new-http instead' },
        ]),
        pkg('needs-node-30', [
          { version: '1.0.0', publishedAt: '2026-01-01T00:00:00Z', engines: { node: '>=30' } },
        ]),
        pkg('needs-react-19', [
          { version: '1.0.0', publishedAt: '2026-01-01T00:00:00Z', peerDependencies: { react: '^19.0.0' } },
        ]),
        pkg('wraps-vulnerable', [
          {
            version: '1.0.0',
            publishedAt: '2026-01-01T00:00:00Z',
            dependencies: { 'rate-limiter': '2.8.4' },
          },
        ]),
        pkg('clean-lib', [
          { version: '1.0.0', publishedAt: '2025-01-01T00:00:00Z', license: 'ISC' },
          { version: '1.1.0', publishedAt: '2026-06-01T00:00:00Z', license: 'ISC' },
        ]),
        pkg('react', [{ version: '18.2.0', publishedAt: '2022-06-14T00:00:00Z' }]),
        pkg('@acme/internal', [{ version: '1.0.0', publishedAt: '2026-01-01T00:00:00Z' }]),
      ].map((item) => [item.name, item]),
    ),
    advisories: {
      'rate-limiter@2.8.4': [
        {
          id: 'GHSA-test-0001',
          aliases: ['CVE-2026-0001'],
          summary: 'Limit can be bypassed with a crafted header',
          severity: 'high',
          fixedIn: ['2.8.5'],
          source: 'fixture',
        },
      ],
    },
  };
}

/** A fixture source that behaves like a public one, to test what is never sent to it. */
export class PublicFixtureSource extends FixtureTechnologySource {
  override readonly public = true as unknown as false;
}

/** A project that resolves clean-lib 1.0.0 and react 18.2.0 on Node 22. */
export const PROJECT_FILES: Record<string, string> = {
  '.nvmrc': '22\n',
  'package.json': `${JSON.stringify({ name: 'app', private: true, dependencies: { 'clean-lib': '^1.0.0', react: '^18.2.0' } }, null, 2)}\n`,
  'package-lock.json': `${JSON.stringify(
    {
      name: 'app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', dependencies: { 'clean-lib': '^1.0.0', react: '^18.2.0' } },
        'node_modules/clean-lib': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/clean-lib/-/clean-lib-1.0.0.tgz',
          integrity: 'sha512-aaa',
        },
        'node_modules/react': {
          version: '18.2.0',
          resolved: 'https://registry.npmjs.org/react/-/react-18.2.0.tgz',
          integrity: 'sha512-bbb',
        },
      },
    },
    null,
    2,
  )}\n`,
  '.harness/quality.yaml': 'checks:\n  - id: unit\n    command: test -f package.json\n    provides: [unit]\n',
};

/** Adds or changes a dependency the way a package manager would: manifest and lockfile. */
export function withDependency(
  files: Record<string, string>,
  name: string,
  version: string,
): Record<string, string> {
  const manifest = JSON.parse(files['package.json'] as string);
  const lock = JSON.parse(files['package-lock.json'] as string);
  manifest.dependencies[name] = `^${version}`;
  lock.packages[''].dependencies[name] = `^${version}`;
  lock.packages[`node_modules/${name}`] = {
    version,
    resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
    integrity: `sha512-${name}-${version}`,
  };
  return {
    ...files,
    'package.json': `${JSON.stringify(manifest, null, 2)}\n`,
    'package-lock.json': `${JSON.stringify(lock, null, 2)}\n`,
  };
}
