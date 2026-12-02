// endoflife.date as a lifecycle source. It is a public service: it is only asked about
// products that were mapped to one of its names in configuration, never about a package
// name taken from a repository.
import type { LifecycleCycle, LifecycleSource, ProductLifecycle } from '../../core/contracts/index.ts';

interface EndOfLifeCycle {
  cycle?: string | number;
  releaseDate?: string;
  eol?: string | boolean;
  support?: string | boolean;
  latest?: string;
}

/** Maps the service's answer for one product. Entries without a cycle are dropped. */
export function mapEndOfLife(product: string, payload: unknown): ProductLifecycle {
  const entries = Array.isArray(payload) ? (payload as EndOfLifeCycle[]) : [];
  const cycles: LifecycleCycle[] = [];
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || entry.cycle === undefined) continue;
    cycles.push({
      cycle: String(entry.cycle),
      ...(typeof entry.releaseDate === 'string' ? { releasedAt: entry.releaseDate } : {}),
      // `eol: true` means it ended; `false`, that it has not and no date is announced.
      ...(typeof entry.eol === 'string' || typeof entry.eol === 'boolean' ? { endOfLife: entry.eol } : {}),
      // `support` is the end of active support. `true` there means "still active".
      ...(typeof entry.support === 'string'
        ? { activeSupportEnds: entry.support }
        : typeof entry.support === 'boolean'
          ? { activeSupportEnds: !entry.support }
          : {}),
      ...(typeof entry.latest === 'string' ? { latest: entry.latest } : {}),
    });
  }
  return { product, cycles };
}

export class EndOfLifeDateSource implements LifecycleSource {
  readonly id = 'endoflife.date';
  readonly public = true;
  readonly #baseUrl: string;
  readonly #products: Record<string, string>;
  readonly #fetch: typeof fetch;

  constructor(options: { products: Record<string, string>; baseUrl?: string; fetch?: typeof fetch }) {
    this.#products = options.products;
    this.#baseUrl = (options.baseUrl ?? 'https://endoflife.date/api').replace(/\/$/, '');
    this.#fetch = options.fetch ?? fetch;
  }

  async getLifecycle(product: string): Promise<ProductLifecycle | undefined> {
    const name = this.#products[product];
    // Not mapped: this source is not asked, and so does not know.
    if (!name) return undefined;
    const response = await this.#fetch(`${this.#baseUrl}/${encodeURIComponent(name)}.json`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`endoflife.date answered ${response.status}`);
    return mapEndOfLife(product, await response.json());
  }
}
