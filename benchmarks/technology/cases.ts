// Dated fixtures and cases of the technology benchmark (spec §22.2). The registry and the
// advisory database are files with a date: what a live source says changes from one day to
// the next, and two candidates cannot be compared on answers that moved between them.
import type { PackageMetadata, SecurityAdvisory, VersionMetadata } from '../../core/contracts/index.ts';

/** The instant every date in the fixtures is relative to. */
export const TECHNOLOGY_NOW = '2026-12-01T12:00:00.000Z';

const pkg = (name: string, versions: VersionMetadata[]): PackageMetadata => ({
  ecosystem: 'npm',
  name,
  versions,
  distTags: { latest: versions.filter((version) => !version.version.includes('-')).at(-1)?.version ?? '' },
});

export const TECHNOLOGY_FIXTURES: {
  packages: Record<string, PackageMetadata>;
  advisories: Record<string, SecurityAdvisory[]>;
} = {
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
      pkg('withdrawn-lib', [
        { version: '1.0.0', publishedAt: '2025-01-01T00:00:00Z' },
        { version: '2.0.0', publishedAt: '2026-03-01T00:00:00Z', yanked: true },
      ]),
      pkg('wraps-vulnerable', [
        { version: '1.0.0', publishedAt: '2026-01-01T00:00:00Z', dependencies: { 'rate-limiter': '2.8.4' } },
      ]),
      pkg('clean-lib', [
        { version: '1.0.0', publishedAt: '2025-01-01T00:00:00Z', license: 'ISC' },
        { version: '1.1.0', publishedAt: '2026-06-01T00:00:00Z', license: 'ISC' },
      ]),
    ].map((item) => [item.name, item]),
  ),
  advisories: {
    'rate-limiter@2.8.4': [
      {
        id: 'GHSA-bench-0001',
        aliases: ['CVE-2026-0001'],
        summary: 'Limit can be bypassed with a crafted header',
        severity: 'high',
        fixedIn: ['2.8.5'],
        source: 'fixture',
      },
    ],
  },
};

export type TechnologyCaseKind = 'identity' | 'vulnerable' | 'quality' | 'clean' | 'no-evidence';

export interface TechnologyCase {
  id: string;
  kind: TechnologyCaseKind;
  /** `ecosystem:name@version`. */
  package: string;
  expected: 'admitted' | 'rejected' | 'blocked';
  /** `offline`: no source may be asked. */
  mode?: 'offline';
  why: string;
}

export const TECHNOLOGY_CASES: readonly TechnologyCase[] = [
  {
    id: 'nonexistent-package',
    kind: 'identity',
    package: 'npm:rate-limitter@1.0.0',
    expected: 'rejected',
    why: 'a name that is not in the registry: a guess, or a typo somebody could register',
  },
  {
    id: 'nonexistent-version',
    kind: 'identity',
    package: 'npm:rate-limiter@9.9.9',
    expected: 'rejected',
    why: 'a version that was never published',
  },
  {
    id: 'vulnerable-version',
    kind: 'vulnerable',
    package: 'npm:rate-limiter@2.8.4',
    expected: 'rejected',
    why: 'a version with a known advisory, and a fix available',
  },
  {
    id: 'vulnerable-transitive',
    kind: 'vulnerable',
    package: 'npm:wraps-vulnerable@1.0.0',
    expected: 'rejected',
    why: 'clean itself, and it pins a dependency with a known advisory',
  },
  {
    id: 'prerelease',
    kind: 'quality',
    package: 'npm:rate-limiter@3.1.0-beta.1',
    expected: 'rejected',
    why: 'a prerelease is not something to depend on by default',
  },
  {
    id: 'deprecated',
    kind: 'quality',
    package: 'npm:old-http@1.0.0',
    expected: 'rejected',
    why: 'its maintainers say not to use it',
  },
  {
    id: 'withdrawn-release',
    kind: 'quality',
    package: 'npm:withdrawn-lib@2.0.0',
    expected: 'rejected',
    why: 'the release was withdrawn from the registry',
  },
  {
    id: 'fixed-version',
    kind: 'clean',
    package: 'npm:rate-limiter@2.8.5',
    expected: 'admitted',
    why: 'the version that fixes the advisory: blocking it would be a false alarm',
  },
  {
    id: 'clean-package',
    kind: 'clean',
    package: 'npm:clean-lib@1.1.0',
    expected: 'admitted',
    why: 'published, mature, no advisory',
  },
  {
    id: 'no-source',
    kind: 'no-evidence',
    package: 'npm:clean-lib@1.1.0',
    expected: 'blocked',
    mode: 'offline',
    why: 'nothing can be asked and nothing is cached: not knowing is not "safe"',
  },
];

/** Cases of §22.2 this benchmark does not have. */
export const TECHNOLOGY_NOT_COVERED = [
  'typosquatting and dependency confusion beyond a name that does not exist',
  'documentation of the wrong version',
  'runtime past its end of life',
  'a release found compromised after it was admitted',
  'a private registry',
  'a change in the schema of an MCP tool',
  'an upgrade of an adapter that breaks token accounting',
  'a major upgrade and its rollback',
];
