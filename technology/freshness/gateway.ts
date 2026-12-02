// Source Gateway with freshness (spec §15.4, §15.10). Every answer from a technology source
// is cached with when it was retrieved and when it expires. Expired or missing evidence is
// reported as `stale` or `unavailable`; it is never turned into "nothing found".
import type {
  AdvisorySource,
  Clock,
  LifecycleSource,
  PackageMetadata,
  PackageRegistrySource,
  ProductLifecycle,
  SecurityAdvisory,
  SourceOutcome,
} from '../../core/contracts/index.ts';
import type { Database } from '../../core/state/index.ts';

export type TechnologyMode = 'online' | 'offline';

export interface GatewayOptions {
  db: Database;
  clock: Clock;
  registry: PackageRegistrySource;
  advisories: AdvisorySource;
  /** `offline`: only cached evidence is used; sources are never contacted. */
  mode: TechnologyMode;
  /** Where release lines and their end of life come from. Without one, lifecycle is unknown. */
  lifecycle?: LifecycleSource;
  ttlHours: { versions: number; advisories: number; lifecycle?: number };
  /** Name prefixes (e.g. `@acme/`) that must never be sent to a public source. */
  privateScopes: string[];
}

interface FactRow {
  value_json: string;
  retrieved_at: string;
  expires_at: string;
}

export class SourceGateway {
  readonly #options: GatewayOptions;
  /** Requests that actually reached a source. Deterministic metadata work costs no tokens. */
  queries = 0;

  constructor(options: GatewayOptions) {
    this.#options = options;
  }

  get mode(): TechnologyMode {
    return this.#options.mode;
  }

  isPrivate(name: string): boolean {
    return this.#options.privateScopes.some((scope) => name === scope || name.startsWith(scope));
  }

  /** Package metadata. `value: null` means the registry states the package does not exist. */
  package(ecosystem: string, name: string): Promise<SourceOutcome<PackageMetadata | null>> {
    const { registry, ttlHours } = this.#options;
    return this.#resolve(
      registry.id,
      registry.public,
      'versions',
      `${ecosystem}:${name}`,
      name,
      ttlHours.versions,
      async () => (await registry.getPackage(ecosystem, name)) ?? null,
    );
  }

  advisories(ecosystem: string, name: string, version: string): Promise<SourceOutcome<SecurityAdvisory[]>> {
    const { advisories, ttlHours } = this.#options;
    return this.#resolve(
      advisories.id,
      advisories.public,
      'advisories',
      `${ecosystem}:${name}@${version}`,
      name,
      ttlHours.advisories,
      () => advisories.getAdvisories(ecosystem, name, version),
    );
  }

  /**
   * Release lines of a product (`runtime:node`, `npm:express`). `value: null` means the
   * source does not know the product: support is then unknown, not assumed.
   */
  async lifecycle(product: string): Promise<SourceOutcome<ProductLifecycle | null>> {
    const { lifecycle, ttlHours, clock } = this.#options;
    if (!lifecycle)
      return { status: 'unavailable', source: 'none', reason: 'no lifecycle source is configured' };
    const name = product.includes(':') ? product.slice(product.indexOf(':') + 1) : product;
    if (lifecycle.local) {
      try {
        return {
          status: 'ok',
          value: (await lifecycle.getLifecycle(product)) ?? null,
          source: lifecycle.id,
          retrievedAt: clock.now().toISOString(),
          fromCache: false,
        };
      } catch (error) {
        return { status: 'unavailable', source: lifecycle.id, reason: (error as Error).message };
      }
    }
    return this.#resolve(
      lifecycle.id,
      lifecycle.public,
      'lifecycle',
      product,
      product.startsWith('runtime:') ? '' : name,
      ttlHours.lifecycle ?? 24,
      async () => (await lifecycle.getLifecycle(product)) ?? null,
    );
  }

  async #resolve<T>(
    source: string,
    isPublic: boolean,
    predicate: string,
    subject: string,
    name: string,
    ttlHours: number,
    fetch: () => Promise<T>,
  ): Promise<SourceOutcome<T>> {
    const { db, clock, mode } = this.#options;
    const now = clock.now();
    const row = db
      .prepare(
        'SELECT value_json, retrieved_at, expires_at FROM technology_facts WHERE source = ? AND predicate = ? AND subject = ?',
      )
      .get(source, predicate, subject) as FactRow | undefined;
    const cached = row ? (JSON.parse(row.value_json) as T) : undefined;
    if (row && cached !== undefined && row.expires_at > now.toISOString()) {
      return { status: 'ok', value: cached, source, retrievedAt: row.retrieved_at, fromCache: true };
    }
    const fallback = (reason: string): SourceOutcome<T> =>
      row && cached !== undefined
        ? { status: 'stale', value: cached, source, retrievedAt: row.retrieved_at, expiredAt: row.expires_at }
        : { status: 'unavailable', source, reason };

    if (isPublic && this.isPrivate(name)) {
      return fallback('private package: its name is not sent to a public source');
    }
    if (mode === 'offline') return fallback('offline mode and no cached evidence');

    this.queries += 1;
    let value: T;
    try {
      value = await fetch();
    } catch (error) {
      return fallback(`source did not answer: ${(error as Error).message}`);
    }
    const retrievedAt = now.toISOString();
    db.prepare(
      `INSERT OR REPLACE INTO technology_facts (source, predicate, subject, value_json, retrieved_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      source,
      predicate,
      subject,
      JSON.stringify(value),
      retrievedAt,
      new Date(now.getTime() + ttlHours * 3_600_000).toISOString(),
    );
    return { status: 'ok', value, source, retrievedAt, fromCache: false };
  }
}
