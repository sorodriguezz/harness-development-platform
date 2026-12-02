// Extension API (spec §12.4): the versioned contracts through which languages, ecosystems
// and user capabilities reach the platform. The kernel and the foundation depend on these
// ports only; which language or tool sits behind one is decided by packs, adapters and
// plugins registered at composition time.
import type { CodeSymbol } from './context.ts';
import type { Digest } from './task.ts';
import type { TechnologyIdentity, VersionEdit } from './technology.ts';

export const ARCHITECTURE_VERSION = '9.0.0';
/** Version of the contracts in this file. A pack or plugin declares the range it supports. */
export const EXTENSION_API_VERSION = '1.0.0';

/**
 * Extension points of this API version. `open`: a pack or an isolated plugin may provide it.
 * `protected`: a primitive the kernel relies on; only the composition root wires it, and no
 * ordinary extension may provide, replace or disable it.
 */
export const EXTENSION_POINTS = {
  'repository.analyzer': 'open',
  'technology.provider': 'open',
  'verification.profile': 'open',
  'knowledge.provider': 'open',
  'tool.provider': 'open',
  'policy.provider': 'open',
  'agent.provider': 'protected',
  'execution.sandbox': 'protected',
  'state.store': 'protected',
  'verification.oracle': 'protected',
  'evidence.exporter': 'protected',
  'delivery.provider': 'protected',
} as const;
export type ExtensionPoint = keyof typeof EXTENSION_POINTS;

/** How a provider relates to what is already registered under the same key. */
export type ExtensionMode = 'extend' | 'replace' | 'disable';

/** Capabilities the foundation itself provides; packs may require them. */
export const FOUNDATION_CAPABILITIES = [
  'core.verification',
  'core.tool-gateway',
  'core.context',
  'core.technology',
  'core.skills',
  'core.knowledge',
  'core.coordination',
] as const;

export type SymbolDraft = Omit<CodeSymbol, 'id' | 'repositoryId' | 'file'>;

export interface SourceFile {
  /** Path relative to the repository root. */
  file: string;
  source: string;
}

export interface AnalyzedFile {
  file: string;
  symbols: SymbolDraft[];
}

/** `repository.analyzer`: finds the declarations of the files it supports. */
export interface RepositoryAnalyzer {
  readonly id: string;
  /** File extensions, with the dot, this analyzer is responsible for. */
  readonly extensions: readonly string[];
  analyze(files: SourceFile[], signal?: AbortSignal): Promise<AnalyzedFile[]>;
}

export interface DeclaredDependency {
  ecosystem: string;
  name: string;
  /** Version or range exactly as written in the manifest. */
  range: string;
  /** `peer`: expected from whoever uses the package, not installed by it. */
  scope: 'runtime' | 'dev' | 'peer';
}

export interface EcosystemInventory {
  ecosystem: string;
  /** Name the directory publishes itself under in this ecosystem, when it declares one. */
  name?: string;
  packages: TechnologyIdentity[];
  declared: DeclaredDependency[];
  /** Exact runtime versions the project pins, e.g. `{ node: '22.3.0' }`. */
  runtime: Record<string, string>;
  /** Files the inventory was read from, relative to the directory. */
  sources: string[];
  /** `resolved`: exact versions from a lockfile. `declared-only`: ranges, versions unknown. */
  coverage: 'resolved' | 'declared-only';
  /** Why part of what the directory declares could not be read. Never silent. */
  problems?: string[];
}

/** `technology.provider`: reads what one ecosystem declares and resolves in a directory. */
export interface TechnologyProvider {
  readonly id: string;
  readonly ecosystem: string;
  /** Manifests and lockfiles whose change means dependencies may have changed. */
  readonly manifests: readonly string[];
  /** Undefined when the directory does not use this ecosystem. Never throws on bad input. */
  read(dir: string): EcosystemInventory | undefined;
  /**
   * Rewrites a direct dependency to an exact version in the manifest (and in the lockfile,
   * when that is possible without resolving anything). It never runs a package manager: if
   * the lockfile cannot be brought to a consistent state by editing, it says so.
   */
  setVersion?(
    dir: string,
    name: string,
    version: string,
    metadata?: { integrity?: string; tarball?: string; dependencies?: Record<string, string> },
  ): VersionEdit;
}

export interface ProposedCheck {
  id: string;
  gate: 'G1' | 'G2' | 'G3' | 'G4' | 'G5';
  command: string;
  provides: string[];
}

export interface ProfileProposal {
  /** Template the proposal came from, e.g. `languages/java:maven`. */
  source: string;
  checks: ProposedCheck[];
  /** Ignored paths of the working tree to link into the candidate copy. */
  link: string[];
}

/** `verification.profile`: proposes quality checks from what a repository declares. */
export interface ProfileDetector {
  readonly id: string;
  detect(repositoryRoot: string): ProfileProposal | undefined;
}

/** Where a registered provider came from, for the inspector and the lockfile. */
export interface ExtensionSource {
  kind: 'foundation' | 'pack' | 'plugin';
  id: string;
  version: string;
  integrity?: Digest;
}
