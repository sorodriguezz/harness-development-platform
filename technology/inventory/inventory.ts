// Technology Inventory (spec §15.2): what a directory declares and what it actually resolved.
// It knows no ecosystem: each one is read by a `technology.provider`. It states its own
// coverage: manifests nobody can read are listed, never ignored silently.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  type DeclaredDependency,
  type DependencyChange,
  type Digest,
  digestOfValue,
  type EcosystemInventory,
  type TechnologyIdentity,
  type TechnologyProvider,
} from '../../core/contracts/index.ts';

/** Manifests of ecosystems that are recognised but have no reader unless a provider claims them. */
const KNOWN_MANIFESTS: Record<string, string> = {
  'pom.xml': 'maven',
  'build.gradle': 'gradle',
  'build.gradle.kts': 'gradle',
  'requirements.txt': 'pypi',
  'pyproject.toml': 'pypi',
  'Cargo.toml': 'cargo',
  'go.mod': 'go',
  'yarn.lock': 'npm (yarn lockfile)',
};

export interface RepositoryInventory {
  /** One entry per provider that found its ecosystem in the directory. */
  ecosystems: EcosystemInventory[];
  packages: TechnologyIdentity[];
  /** Dependencies as declared in manifests, with the range as written. */
  declared: DeclaredDependency[];
  runtime: Record<string, string>;
  /** Files the inventory was read from. */
  sources: string[];
  /**
   * `resolved`: every ecosystem found has exact versions from a lockfile. `declared-only`:
   * at least one has only ranges. `none`: nothing was found.
   */
  coverage: 'resolved' | 'declared-only' | 'none';
  /** Manifests present that no provider reads, and manifests a provider could not parse. */
  unsupported: string[];
  digest: Digest;
}

/** Package URL. A scope (`@scope/name`) or a group (`group:artifact`) becomes the namespace. */
export function purlOf(ecosystem: string, name: string, version: string): string {
  const separator = name.startsWith('@') ? '/' : name.includes(':') ? ':' : undefined;
  if (!separator) return `pkg:${ecosystem}/${name}@${version}`;
  const [namespace, bare] = name.split(separator, 2);
  return `pkg:${ecosystem}/${encodeURIComponent(namespace ?? '')}/${bare}@${version}`;
}

/** Files whose change means dependencies may have changed, for the given providers. */
export function dependencyManifests(providers: readonly TechnologyProvider[]): Set<string> {
  return new Set([
    ...providers.flatMap((provider) => [...provider.manifests]),
    ...Object.keys(KNOWN_MANIFESTS),
  ]);
}

export function readInventory(dir: string, providers: readonly TechnologyProvider[]): RepositoryInventory {
  const ecosystems = providers.flatMap((provider) => {
    const inventory = provider.read(dir);
    return inventory ? [inventory] : [];
  });
  const claimed = new Set(providers.flatMap((provider) => [...provider.manifests]));
  const unsupported = [
    ...Object.entries(KNOWN_MANIFESTS)
      .filter(([file]) => !claimed.has(file) && existsSync(join(dir, file)))
      .map(([file, ecosystem]) => `${file} (${ecosystem})`),
    ...ecosystems.flatMap((inventory) =>
      (inventory.problems ?? []).map(
        (problem) => `${inventory.sources[0]} (${inventory.ecosystem}: ${problem})`,
      ),
    ),
  ];
  const packages = ecosystems
    .flatMap((inventory) => inventory.packages)
    .sort((a, b) => a.purl.localeCompare(b.purl));
  const declared = ecosystems.flatMap((inventory) => inventory.declared);
  return {
    ecosystems,
    packages,
    declared,
    runtime: Object.assign({}, ...ecosystems.map((inventory) => inventory.runtime)) as Record<string, string>,
    sources: ecosystems.flatMap((inventory) => inventory.sources),
    coverage:
      ecosystems.length === 0
        ? 'none'
        : ecosystems.every((inventory) => inventory.coverage === 'resolved')
          ? 'resolved'
          : 'declared-only',
    unsupported,
    digest: digestOfValue({
      packages: packages.map((item) => [item.purl, item.integrityHash ?? '']),
      declared: declared.map((item) => [item.ecosystem, item.name, item.range, item.scope]),
    }),
  };
}

/** Whether the exact versions of an ecosystem are known in this inventory. */
export function isResolved(inventory: RepositoryInventory, ecosystem: string): boolean {
  const found = inventory.ecosystems.filter((item) => item.ecosystem === ecosystem);
  return found.length > 0 && found.every((item) => item.coverage === 'resolved');
}

/**
 * Dependencies present in the candidate that were not in the baseline. Where an ecosystem has
 * no lockfile the declared ranges are compared, and a changed range counts as a change.
 */
export function diffInventories(
  baseline: RepositoryInventory,
  candidate: RepositoryInventory,
): DependencyChange[] {
  const changes: DependencyChange[] = [];
  for (const ecosystem of new Set(candidate.ecosystems.map((item) => item.ecosystem))) {
    if (isResolved(candidate, ecosystem)) {
      const before = new Map<string, string[]>();
      for (const item of baseline.packages) {
        if (item.ecosystem === ecosystem)
          before.set(item.name, [...(before.get(item.name) ?? []), item.version]);
      }
      for (const item of candidate.packages) {
        if (item.ecosystem !== ecosystem) continue;
        const versions = before.get(item.name) ?? [];
        if (versions.includes(item.version)) continue;
        changes.push({
          ecosystem,
          name: item.name,
          version: item.version,
          relationship: item.relationship,
          ...(versions[0] ? { previousVersion: versions[0] } : {}),
        });
      }
      continue;
    }
    const before = new Map(
      baseline.declared.filter((item) => item.ecosystem === ecosystem).map((item) => [item.name, item.range]),
    );
    for (const item of candidate.declared) {
      if (item.ecosystem !== ecosystem || before.get(item.name) === item.range) continue;
      const previous = before.get(item.name);
      changes.push({
        ecosystem,
        name: item.name,
        version: item.range,
        relationship: 'direct',
        ...(previous ? { previousVersion: previous } : {}),
      });
    }
  }
  return changes;
}
