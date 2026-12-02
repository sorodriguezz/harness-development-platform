// Shared Dependency Graph (spec §17.10): which repositories of a system resolve which
// packages. An advisory or an update is crossed with this graph once, instead of asking
// about each repository. It only knows the repositories it was given; the ones it could not
// read are part of its answer.
import type { Id, TechnologyIdentity } from '../../core/contracts/index.ts';
import { purlOf, type RepositoryInventory } from '../inventory/inventory.ts';

export interface GraphEntry {
  repositoryId: Id;
  inventory: RepositoryInventory;
}

export interface PackageUse {
  repositoryId: Id;
  /** Exact version, when a lockfile gives it. */
  version?: string;
  /** Range as declared, when that is all that is known (or for a direct dependency). */
  range?: string;
  relationship: 'direct' | 'transitive';
  scope: 'runtime' | 'dev' | 'peer';
  purl?: string;
}

export interface SharedPackage {
  ecosystem: string;
  name: string;
  uses: PackageUse[];
  /** Exact versions resolved across the repositories. */
  versions: string[];
  repositories: Id[];
}

export interface InternalEdge {
  /** Repository that publishes the package. */
  provider: Id;
  consumer: Id;
  ecosystem: string;
  name: string;
  range?: string;
  version?: string;
}

export interface Exposure {
  /** Repositories that resolve a version the advisory names. */
  affected: PackageUse[];
  /** Repositories that use the package and resolve a version it does not name. */
  notAffected: PackageUse[];
  /** Uses whose exact version is not known, or cannot be compared: neither yes nor no. */
  unknown: PackageUse[];
}

const key = (ecosystem: string, name: string) => `${ecosystem}:${name}`;

export class SharedDependencyGraph {
  readonly #packages = new Map<string, SharedPackage>();
  readonly #published = new Map<string, Id>();
  readonly notCovered: { repositoryId: Id; reason: string }[];
  readonly repositories: Id[];

  constructor(entries: GraphEntry[], notCovered: { repositoryId: Id; reason: string }[] = []) {
    this.notCovered = notCovered;
    this.repositories = entries.map((entry) => entry.repositoryId).sort();
    for (const { repositoryId, inventory } of [...entries].sort((a, b) =>
      a.repositoryId.localeCompare(b.repositoryId),
    )) {
      for (const ecosystem of inventory.ecosystems)
        if (ecosystem.name) this.#published.set(key(ecosystem.ecosystem, ecosystem.name), repositoryId);
      const resolved = new Set(
        inventory.ecosystems.filter((item) => item.coverage === 'resolved').map((item) => item.ecosystem),
      );
      const ranges = new Map(
        inventory.declared.map((item) => [key(item.ecosystem, item.name), item] as const),
      );
      for (const identity of inventory.packages) {
        const declared = ranges.get(key(identity.ecosystem, identity.name));
        this.#add(identity.ecosystem, identity.name, {
          repositoryId,
          version: identity.version,
          relationship: identity.relationship,
          scope: identity.scope,
          purl: identity.purl,
          ...(identity.relationship === 'direct' && declared ? { range: declared.range } : {}),
        });
      }
      // Without a lockfile the declared range is all there is. It is a use, of unknown version.
      for (const item of inventory.declared) {
        if (resolved.has(item.ecosystem)) continue;
        this.#add(item.ecosystem, item.name, {
          repositoryId,
          range: item.range,
          relationship: 'direct',
          scope: item.scope,
        });
      }
    }
  }

  #add(ecosystem: string, name: string, use: PackageUse): void {
    const id = key(ecosystem, name);
    const entry = this.#packages.get(id) ?? { ecosystem, name, uses: [], versions: [], repositories: [] };
    entry.uses.push(use);
    if (use.version && !entry.versions.includes(use.version)) entry.versions.push(use.version);
    if (!entry.repositories.includes(use.repositoryId)) entry.repositories.push(use.repositoryId);
    this.#packages.set(id, entry);
  }

  packages(): SharedPackage[] {
    return [...this.#packages.values()].sort((a, b) =>
      key(a.ecosystem, a.name).localeCompare(key(b.ecosystem, b.name)),
    );
  }

  package(ecosystem: string, name: string): SharedPackage | undefined {
    return this.#packages.get(key(ecosystem, name));
  }

  /** Packages more than one repository uses. */
  shared(): SharedPackage[] {
    return this.packages().filter((item) => item.repositories.length > 1);
  }

  /** Packages the system resolves at more than one version. */
  skew(): SharedPackage[] {
    return this.packages().filter((item) => item.versions.length > 1);
  }

  /** Every exact package version of the system, once: what a source is asked about. */
  distinct(): Pick<TechnologyIdentity, 'ecosystem' | 'name' | 'version' | 'purl'>[] {
    return this.packages().flatMap((item) =>
      [...item.versions].sort().map((version) => ({
        ecosystem: item.ecosystem,
        name: item.name,
        version,
        purl: purlOf(item.ecosystem, item.name, version),
      })),
    );
  }

  /** Repositories of the system that consume a package another repository publishes. */
  internal(): InternalEdge[] {
    const edges: InternalEdge[] = [];
    for (const item of this.packages()) {
      const provider = this.#published.get(key(item.ecosystem, item.name));
      if (!provider) continue;
      const seen = new Set<Id>();
      for (const use of item.uses) {
        if (use.repositoryId === provider || seen.has(use.repositoryId)) continue;
        if (use.relationship !== 'direct') continue;
        seen.add(use.repositoryId);
        edges.push({
          provider,
          consumer: use.repositoryId,
          ecosystem: item.ecosystem,
          name: item.name,
          ...(use.range ? { range: use.range } : {}),
          ...(use.version ? { version: use.version } : {}),
        });
      }
    }
    return edges;
  }

  /**
   * Who is exposed to something that affects some versions of a package. `isAffected`
   * answers for one exact version; `undefined` means it cannot tell.
   */
  exposure(ecosystem: string, name: string, isAffected: (version: string) => boolean | undefined): Exposure {
    const result: Exposure = { affected: [], notAffected: [], unknown: [] };
    for (const use of this.package(ecosystem, name)?.uses ?? []) {
      const verdict = use.version ? isAffected(use.version) : undefined;
      if (verdict === true) result.affected.push(use);
      else if (verdict === false) result.notAffected.push(use);
      else result.unknown.push(use);
    }
    return result;
  }
}
