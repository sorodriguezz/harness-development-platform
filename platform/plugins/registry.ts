// Extension Registry (spec §12.4). Everything that provides an extension point is registered
// here with where it came from, and conflicts are decided once, before anything runs. Two
// providers never share a key silently: the second one must say it replaces the first, and
// what it replaces must exist.
import { AnalyzerSet, type RegisteredAnalyzer } from '../../context/index.ts';
import {
  EXTENSION_POINTS,
  type ExtensionMode,
  type ExtensionPoint,
  type ExtensionSource,
  HdpError,
  type ProfileDetector,
  type RepositoryAnalyzer,
  type TechnologyProvider,
} from '../../core/contracts/index.ts';

export interface RegistryEntry {
  point: ExtensionPoint;
  /** What the provider answers for: a file extension, or its own id. */
  key: string;
  providerId: string;
  mode: ExtensionMode;
  replaces?: string;
  source: ExtensionSource;
  status: 'active' | 'replaced' | 'disabled' | 'conflict' | 'rejected';
  note?: string;
}

interface Stored extends RegistryEntry {
  provider?: unknown;
}

export interface RegisterOptions {
  mode?: ExtensionMode;
  replaces?: string;
}

export class ExtensionRegistry {
  readonly #entries: Stored[] = [];
  readonly #problems: string[] = [];
  #analyzers?: AnalyzerSet;

  addAnalyzer(analyzer: RepositoryAnalyzer, source: ExtensionSource, options: RegisterOptions = {}): void {
    this.#add('repository.analyzer', [...analyzer.extensions], analyzer.id, analyzer, source, options);
    this.#analyzers = undefined;
  }

  addTechnologyProvider(
    provider: TechnologyProvider,
    source: ExtensionSource,
    options: RegisterOptions = {},
  ): void {
    this.#add('technology.provider', [provider.id], provider.id, provider, source, options);
  }

  addProfileDetector(
    detector: ProfileDetector,
    source: ExtensionSource,
    options: RegisterOptions = {},
  ): void {
    this.#add('verification.profile', [detector.id], detector.id, detector, source, options);
  }

  /** Turns a provider off. Only what is optional can be disabled: nothing protected is here. */
  disable(point: ExtensionPoint, providerId: string, source: ExtensionSource): void {
    this.#add(point, [], `disable:${providerId}`, undefined, source, {
      mode: 'disable',
      replaces: providerId,
    });
    if (point === 'repository.analyzer') this.#analyzers = undefined;
  }

  #add(
    point: ExtensionPoint,
    keys: string[],
    providerId: string,
    provider: unknown,
    source: ExtensionSource,
    options: RegisterOptions,
  ): void {
    if (EXTENSION_POINTS[point] !== 'open') {
      throw new HdpError(
        'governance-rejected',
        `${point} is a protected primitive: ${source.kind} ${source.id} cannot provide, replace or disable it`,
      );
    }
    const mode = options.mode ?? 'extend';
    const origin = `${source.kind} ${source.id}@${source.version}`;
    const active = (key?: string) =>
      this.#entries.filter(
        (entry) =>
          entry.point === point && entry.status === 'active' && (key === undefined || entry.key === key),
      );
    const record = (key: string, status: Stored['status'], note?: string) =>
      this.#entries.push({
        point,
        key,
        providerId,
        mode,
        source,
        status,
        ...(options.replaces ? { replaces: options.replaces } : {}),
        ...(note ? { note } : {}),
        ...(provider !== undefined ? { provider } : {}),
      });
    const reject = (key: string, status: 'conflict' | 'rejected', note: string) => {
      record(key, status, note);
      this.#problems.push(`${point}: ${providerId} (${origin}) ${note}`);
    };

    if (mode !== 'extend') {
      const targets = active().filter((entry) => entry.providerId === options.replaces);
      if (targets.length === 0) {
        reject(keys[0] ?? '-', 'rejected', `wants to ${mode} "${options.replaces}", which is not registered`);
        return;
      }
      if (mode === 'disable') {
        for (const target of targets) {
          target.status = 'disabled';
          target.note = `disabled by ${origin}`;
        }
        return;
      }
      const taken = keys.filter((key) => active(key).some((entry) => entry.providerId !== options.replaces));
      if (taken.length) {
        reject(
          keys[0] ?? '-',
          'conflict',
          `replaces "${options.replaces}" but also claims ${taken.join(', ')}, which belongs to another provider`,
        );
        return;
      }
      for (const target of targets) {
        if (!keys.includes(target.key)) continue;
        target.status = 'replaced';
        target.note = `replaced by ${providerId} (${origin})`;
      }
      for (const key of keys) record(key, 'active');
      return;
    }
    const taken = keys.filter((key) => active(key).length > 0);
    if (taken.length) {
      const owner = active(taken[0])[0];
      reject(
        taken[0] as string,
        'conflict',
        `claims ${taken.join(', ')}, already provided by ${owner?.providerId} (${owner?.source.kind} ${owner?.source.id}); a replacement must be declared`,
      );
      return;
    }
    for (const key of keys) record(key, 'active');
  }

  /** Conflicts and rejected registrations. Empty when the composition is consistent. */
  problems(): string[] {
    return [...this.#problems];
  }

  describe(): RegistryEntry[] {
    return this.#entries.map(({ provider: _provider, ...entry }) => entry);
  }

  #active<T>(point: ExtensionPoint): { entry: Stored; provider: T }[] {
    return this.#entries
      .filter((entry) => entry.point === point && entry.status === 'active' && entry.provider !== undefined)
      .map((entry) => ({ entry, provider: entry.provider as T }));
  }

  analyzers(): AnalyzerSet {
    if (!this.#analyzers) {
      const map = new Map<string, RegisteredAnalyzer>();
      for (const { entry, provider } of this.#active<RepositoryAnalyzer>('repository.analyzer'))
        map.set(entry.key, { analyzer: provider, source: entry.source });
      this.#analyzers = new AnalyzerSet(map);
    }
    return this.#analyzers;
  }

  /** Analyzer registered under an id, whatever its status: what a replacement is measured against. */
  analyzer(id: string): RepositoryAnalyzer | undefined {
    return this.#entries.find((entry) => entry.point === 'repository.analyzer' && entry.providerId === id)
      ?.provider as RepositoryAnalyzer | undefined;
  }

  technologyProviders(): TechnologyProvider[] {
    return this.#active<TechnologyProvider>('technology.provider').map(({ provider }) => provider);
  }

  profileDetectors(): ProfileDetector[] {
    return this.#active<ProfileDetector>('verification.profile').map(({ provider }) => provider);
  }
}
