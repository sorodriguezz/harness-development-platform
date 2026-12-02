// Technology Intelligence contracts (spec §15). Knowledge about technologies is evidence with
// a source and a date. Lack of evidence is never evidence of absence: there is no `safe`.
import type { Id } from './task.ts';

export interface TechnologyIdentity {
  ecosystem: string;
  namespace?: string;
  name: string;
  version: string;
  /** Package URL, e.g. `pkg:npm/%40scope/name@1.2.3`. */
  purl: string;
  registry?: string;
  integrityHash?: string;
  relationship: 'direct' | 'transitive';
  scope: 'runtime' | 'dev';
  /** The lockfile states the package runs a script when it is installed. */
  installScript?: boolean;
}

export interface VersionMetadata {
  version: string;
  publishedAt?: string;
  /** Deprecation message from the registry, when the version is deprecated. */
  deprecated?: string;
  yanked?: boolean;
  engines?: Record<string, string>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  license?: string;
  /** What the registry says the artifact is, when it says it. */
  integrity?: string;
  tarball?: string;
}

export interface PackageMetadata {
  ecosystem: string;
  name: string;
  versions: VersionMetadata[];
  distTags: Record<string, string>;
}

export interface SecurityAdvisory {
  id: string;
  aliases: string[];
  summary: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'unknown';
  /** Versions that fix it, when the source states them. */
  fixedIn: string[];
  source: string;
}

/**
 * Outcome of asking a source. `unavailable` and `stale` are first-class results: a source
 * that is down, or data that expired, must never read as "nothing found".
 */
export type SourceOutcome<T> =
  | { status: 'ok'; value: T; source: string; retrievedAt: string; fromCache: boolean }
  | { status: 'stale'; value: T; source: string; retrievedAt: string; expiredAt: string }
  | { status: 'unavailable'; source: string; reason: string };

export interface PackageRegistrySource {
  readonly id: string;
  /** A public source must never be asked about a private package. */
  readonly public: boolean;
  /** `undefined` when the registry states the package does not exist. */
  getPackage(ecosystem: string, name: string): Promise<PackageMetadata | undefined>;
}

export interface AdvisorySource {
  readonly id: string;
  readonly public: boolean;
  getAdvisories(ecosystem: string, name: string, version: string): Promise<SecurityAdvisory[]>;
}

export interface DocumentationEvidence {
  technology: string;
  /** Version the evidence is about. Compare with what was asked before trusting it. */
  version: string;
  exact: boolean;
  source: string;
  sourceRef: string;
  /** Symbols that were asked for and found in this evidence. */
  symbolsFound: string[];
  symbolsMissing: string[];
  excerpt?: string;
}

export interface DocumentationSource {
  readonly id: string;
  /** Documentation for a technology, as close as the source has to `version`. */
  getDocumentation(query: {
    ecosystem: string;
    name: string;
    version: string;
    symbols: string[];
  }): Promise<DocumentationEvidence | undefined>;
}

/** Security status of one package version. There is deliberately no `safe`. */
export type SecurityStatus = 'affected' | 'no-known-vulnerabilities' | 'unknown' | 'stale';

export type AdmissionStatus = 'admitted' | 'rejected' | 'blocked';

export interface AdmissionDecision {
  id: Id;
  ecosystem: string;
  name: string;
  version: string;
  purl: string;
  /** `blocked`: evidence required to decide is missing or outdated (fail closed). */
  status: AdmissionStatus;
  reasons: string[];
  evidence: {
    registry: string;
    registryStatus: 'ok' | 'stale' | 'unavailable';
    securityStatus: SecurityStatus;
    advisories: SecurityAdvisory[];
    advisorySource: string;
    advisoriesRetrievedAt?: string;
    /** How far dependencies of the candidate were examined. */
    transitiveCoverage: 'none' | 'declared-dependencies';
    license?: string;
    publishedAt?: string;
    /** Support status of the release line, when a lifecycle source knows the product. */
    lifecycle?: LifecycleEvidence;
    /** The exception a person approved, when the admission depends on one. */
    exception?: { id: Id; advisories: string[]; expiresAt: string };
  };
  decidedBy: Id;
  decidedAt: string;
}

/** A dependency that appears in a candidate and was not in its baseline. */
export interface DependencyChange {
  ecosystem: string;
  name: string;
  version: string;
  previousVersion?: string;
  relationship: 'direct' | 'transitive';
}

/**
 * Port used by verification: are the dependency changes of a candidate admitted?
 * Implemented by Technology Intelligence, so verification does not depend on it directly.
 */
export interface DependencyGate {
  evaluate(input: { workspaceId: Id; repositoryId: Id; baselineDir: string; candidateDir: string }): Promise<{
    changes: DependencyChange[];
    /** Changes with no valid admission, with the reason. */
    notAdmitted: { change: DependencyChange; reason: string }[];
    /** Manifests found for ecosystems whose dependencies cannot be read yet. */
    unsupported: string[];
  }>;
}

// ---- Lifecycle (spec §15.8) -----------------------------------------------------------------

/** One release line of a product, as its maintainer supports it. */
export interface LifecycleCycle {
  /** `22`, `3.2`: the leading components of the versions it covers. */
  cycle: string;
  releasedAt?: string;
  /** End of security support. `false`: the source states it is supported, with no date. */
  endOfLife?: string | boolean;
  /** End of active support; after it, security fixes only. */
  activeSupportEnds?: string | boolean;
  latest?: string;
}

export interface ProductLifecycle {
  /** `runtime:node`, `npm:express`: a runtime or a package. */
  product: string;
  cycles: LifecycleCycle[];
}

export interface LifecycleSource {
  readonly id: string;
  readonly public: boolean;
  /** Answers from this machine. It is asked even offline, and its answers are not cached. */
  readonly local?: boolean;
  /** `undefined` when the source does not know the product. */
  getLifecycle(product: string): Promise<ProductLifecycle | undefined>;
}

/** `unknown` is a result: no evidence about support is not evidence of support. */
export type LifecycleStatus = 'supported' | 'security-only' | 'end-of-life' | 'unknown';

export interface LifecycleEvidence {
  product: string;
  version: string;
  status: LifecycleStatus;
  cycle?: string;
  endOfLife?: string;
  source: string;
  retrievedAt?: string;
  detail: string;
}

// ---- Supply chain exceptions (spec §15.7) ---------------------------------------------------

/**
 * A person accepts named advisories on one exact package version, for a reason, until a
 * date. It covers nothing else: another advisory, another version or the day after are not
 * excepted.
 */
export interface SupplyChainException {
  id: Id;
  workspaceId: Id;
  ecosystem: string;
  name: string;
  version: string;
  purl: string;
  advisories: string[];
  reason: string;
  approvedBy: Id;
  approvedAt: string;
  expiresAt: string;
  revokedAt?: string;
}

/** What rewriting a dependency's version in a directory did. */
export type VersionEdit = { changed: string[] } | { problem: string };
