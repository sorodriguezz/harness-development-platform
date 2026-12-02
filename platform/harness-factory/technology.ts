// Technology use cases (MVP 4): inventory, version selection, dependency admission, security
// scan and documentation grounding. All of it is deterministic: no model is involved.
import { existsSync } from 'node:fs';
import {
  type AdmissionDecision,
  HdpError,
  type Id,
  type Principal,
  type SecurityStatus,
} from '../../core/contracts/index.ts';
import { repositoryPath } from '../../systems/workspace/index.ts';
import {
  compareVersions,
  isPrerelease,
  parseVersion,
  type Recommendation,
  readInventory,
  recommendVersion,
  resolveDocumentation,
  satisfies,
  securityStatusOf,
  type VersionCandidate,
} from '../../technology/index.ts';
import type { HarnessParts } from './harness.ts';

export interface PackageSpec {
  ecosystem: string;
  name: string;
  version?: string;
}

/** Parses `npm:name@1.2.3`, `name@1.2.3`, `@scope/name@1.2.3` or a bare name. */
export function parsePackageSpec(text: string): PackageSpec {
  const match = /^(?:([a-z]+):)?(@?[^@\s]+)(?:@(.+))?$/.exec(text.trim());
  if (!match?.[2])
    throw new HdpError('usage', `cannot read package "${text}"; expected ecosystem:name@version`);
  return { ecosystem: match[1] ?? 'npm', name: match[2], ...(match[3] ? { version: match[3] } : {}) };
}

export interface RecommendationView extends Partial<Recommendation> {
  package: string;
  candidates: VersionCandidate[];
  registryStatus?: 'ok' | 'stale';
  latest?: string | null;
  note?: string;
}

export class TechnologyUseCases {
  readonly #parts: HarnessParts;
  readonly #principal: () => Principal;

  constructor(parts: HarnessParts, principal: () => Principal) {
    this.#parts = parts;
    this.#principal = principal;
  }

  /** What each repository actually resolves, and how complete that knowledge is. */
  inventory(repositoryId?: Id) {
    const { workspace, registry } = this.#parts;
    const repositories = repositoryId
      ? [registry.get(workspace.id, repositoryId)]
      : registry.list(workspace.id);
    return repositories.map((repository) => {
      const root = repositoryPath(workspace, repository);
      if (!existsSync(root)) return { repositoryId: repository.id, available: false as const };
      this.#requireRead(repository.id);
      const inventory = readInventory(root, this.#parts.extensions.registry.technologyProviders());
      return {
        repositoryId: repository.id,
        available: true as const,
        coverage: inventory.coverage,
        sources: inventory.sources,
        unsupported: inventory.unsupported,
        runtime: inventory.runtime,
        ecosystems: inventory.ecosystems.map((item) => ({
          ecosystem: item.ecosystem,
          name: item.name ?? null,
          coverage: item.coverage,
          problems: item.problems ?? [],
        })),
        // What the manifests ask for. Without a lockfile this is all that is known.
        declared: inventory.declared,
        direct: inventory.packages.filter((item) => item.relationship === 'direct').length,
        transitive: inventory.packages.filter((item) => item.relationship === 'transitive').length,
        packages: inventory.packages,
        digest: inventory.digest,
      };
    });
  }

  /**
   * Evaluates a dependency for admission and records the decision. Without a version, the
   * one that selection policy recommends is evaluated.
   */
  async evaluateDependency(spec: PackageSpec, repositoryId?: Id): Promise<AdmissionDecision> {
    const { workspace, kernel, admission, journal, user } = this.#parts;
    kernel.require({
      principal: this.#principal(),
      action: 'dependency.admit',
      resource: `package:${spec.ecosystem}/${spec.name}`,
      context: { workspaceId: workspace.id },
    });
    const context = this.#repositoryContext(repositoryId);
    let version = spec.version;
    if (!version || !parseVersion(version)) {
      const recommendation = await this.recommend(spec, repositoryId);
      version = recommendation.recommended;
      if (!version) {
        throw new HdpError(
          'not-found',
          `no admissible version of ${spec.name}${spec.version ? ` in ${spec.version}` : ''}: ${
            recommendation.candidates[0]?.reasons.join('; ') ?? recommendation.note ?? 'no candidates'
          }`,
        );
      }
    }
    const decision = await admission.evaluate({
      workspaceId: workspace.id,
      ecosystem: spec.ecosystem,
      name: spec.name,
      version,
      runtime: context.runtime,
      installed: context.packages,
      decidedBy: user,
    });
    journal.append({
      type: `dependency.${decision.status}`,
      workspaceId: workspace.id,
      principalId: user,
      payload: {
        purl: decision.purl,
        reasons: decision.reasons,
        securityStatus: decision.evidence.securityStatus,
        registryStatus: decision.evidence.registryStatus,
      },
    });
    return decision;
  }

  /** The version that selection policy would choose now, and why the others are not. */
  async recommend(spec: PackageSpec, repositoryId?: Id): Promise<RecommendationView> {
    const { technology, clock, loadedConfig } = this.#parts;
    const context = this.#repositoryContext(repositoryId);
    const installed = context.packages.find(
      (item) => item.name === spec.name && item.relationship === 'direct',
    )?.version;
    const registry = await technology.package(spec.ecosystem, spec.name);
    if (registry.status === 'unavailable') {
      return {
        package: spec.name,
        candidates: [],
        note: `registry metadata unavailable: ${registry.reason}`,
      };
    }
    if (registry.value === null)
      return {
        package: spec.name,
        candidates: [],
        note: `${spec.name} does not exist in ${registry.source}`,
      };
    const metadata = registry.value;
    const range = spec.version && !parseVersion(spec.version) ? spec.version : undefined;
    const inRange = metadata.versions.filter((item) => !range || satisfies(item.version, range) === true);
    // Security evidence is fetched only for the few newest candidates, not for every release.
    const newest = [...inRange]
      .filter(
        (item) =>
          !isPrerelease(item.version) && (!installed || compareVersions(item.version, installed) >= 0),
      )
      .sort((a, b) => compareVersions(b.version, a.version))
      .slice(0, 8);
    const security = new Map<string, SecurityStatus>();
    for (const item of newest) {
      security.set(
        item.version,
        securityStatusOf(await technology.advisories(spec.ecosystem, spec.name, item.version)),
      );
    }
    const recommendation = recommendVersion({
      metadata: { ...metadata, versions: newest },
      runtime: context.runtime,
      now: clock.now(),
      policy: {
        channel: loadedConfig.config.technology.channel,
        maturityDays: loadedConfig.config.technology.maturityDays,
      },
      security,
      ...(installed ? { installed } : {}),
    });
    return {
      package: spec.name,
      ...recommendation,
      registryStatus: registry.status,
      latest: metadata.distTags.latest ?? null,
      ...(registry.status === 'stale'
        ? { note: `registry metadata is out of date (retrieved ${registry.retrievedAt})` }
        : {}),
    };
  }

  /** Known vulnerabilities of what a repository resolves. Never reports "safe". */
  async scan(repositoryId?: Id) {
    const { technology, journal, workspace, user } = this.#parts;
    const reports = [];
    for (const item of this.inventory(repositoryId)) {
      if (!item.available) continue;
      const affected = [];
      const counts: Record<SecurityStatus, number> = {
        affected: 0,
        'no-known-vulnerabilities': 0,
        unknown: 0,
        stale: 0,
      };
      const unknownReasons = new Set<string>();
      for (const identity of item.packages) {
        const outcome = await technology.advisories(identity.ecosystem, identity.name, identity.version);
        const status = securityStatusOf(outcome);
        counts[status] += 1;
        if (outcome.status === 'unavailable') unknownReasons.add(outcome.reason);
        if (status === 'affected' && outcome.status !== 'unavailable') {
          affected.push({
            purl: identity.purl,
            relationship: identity.relationship,
            advisories: outcome.value.map((advisory) => ({
              id: advisory.id,
              severity: advisory.severity,
              fixedIn: advisory.fixedIn,
              summary: advisory.summary,
            })),
          });
        }
      }
      reports.push({
        repositoryId: item.repositoryId,
        packages: item.packages.length,
        inventoryCoverage: item.coverage,
        unsupported: item.unsupported,
        counts,
        affected,
        unknownReasons: [...unknownReasons],
        // What this result does and does not say.
        statement:
          counts.unknown + counts.stale > 0 || item.coverage !== 'resolved' || item.unsupported.length > 0
            ? 'incomplete: some dependencies have no current security evidence'
            : 'no known vulnerabilities in the evidence available at this time; not a guarantee of safety',
      });
    }
    journal.append({
      type: 'technology.scanned',
      workspaceId: workspace.id,
      principalId: user,
      payload: {
        repositories: reports.map((report) => report.repositoryId),
        sourceQueries: technology.queries,
      },
    });
    return { mode: technology.mode, sourceQueries: technology.queries, repositories: reports };
  }

  /** Documentation and API evidence for a package, tied to an exact version. */
  async documentation(spec: PackageSpec, repositoryId: Id, symbols: string[], requireExactVersion: boolean) {
    const { workspace, registry } = this.#parts;
    this.#requireRead(repositoryId);
    return resolveDocumentation(
      {
        repositoryDir: repositoryPath(workspace, registry.get(workspace.id, repositoryId)),
        ecosystem: spec.ecosystem,
        name: spec.name,
        symbols,
        requireExactVersion,
        ...(spec.version ? { version: spec.version } : {}),
      },
      this.#parts.documentationSource,
    );
  }

  #repositoryContext(repositoryId?: Id) {
    const { workspace, registry } = this.#parts;
    if (!repositoryId) return { runtime: {}, packages: [] };
    const root = repositoryPath(workspace, registry.get(workspace.id, repositoryId));
    if (!existsSync(root))
      throw new HdpError('not-found', `repository ${repositoryId} is not available on disk`);
    this.#requireRead(repositoryId);
    const inventory = readInventory(root, this.#parts.extensions.registry.technologyProviders());
    return { runtime: inventory.runtime, packages: inventory.packages };
  }

  #requireRead(repositoryId: Id): void {
    const { kernel, workspace } = this.#parts;
    kernel.require({
      principal: this.#principal(),
      action: 'repository.read',
      resource: `repository:${repositoryId}`,
      context: { workspaceId: workspace.id },
    });
  }
}
