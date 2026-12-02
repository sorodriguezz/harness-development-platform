// OSV adapter (https://osv.dev). It sends an ecosystem, a package name and a version, nothing
// else. An answer it cannot parse is an error: it must never be read as "no vulnerabilities".
import { z } from 'zod';
import type { AdvisorySource, SecurityAdvisory } from '../../core/contracts/index.ts';

const responseSchema = z.looseObject({
  vulns: z
    .array(
      z.looseObject({
        id: z.string(),
        summary: z.string().optional(),
        aliases: z.array(z.string()).default([]),
        database_specific: z.looseObject({ severity: z.string().optional() }).optional(),
        affected: z
          .array(
            z.looseObject({
              ranges: z
                .array(z.looseObject({ events: z.array(z.record(z.string(), z.string())).default([]) }))
                .default([]),
            }),
          )
          .default([]),
      }),
    )
    .default([]),
  next_page_token: z.string().optional(),
});

const ECOSYSTEMS: Record<string, string> = {
  npm: 'npm',
  pypi: 'PyPI',
  maven: 'Maven',
  cargo: 'crates.io',
  go: 'Go',
};

const SEVERITY: Record<string, SecurityAdvisory['severity']> = {
  CRITICAL: 'critical',
  HIGH: 'high',
  MODERATE: 'medium',
  MEDIUM: 'medium',
  LOW: 'low',
};

export function mapOsvResponse(raw: unknown, source = 'osv.dev'): SecurityAdvisory[] {
  const response = responseSchema.parse(raw);
  return response.vulns.map((vuln) => ({
    id: vuln.id,
    aliases: vuln.aliases,
    summary: vuln.summary ?? '',
    severity: SEVERITY[vuln.database_specific?.severity?.toUpperCase() ?? ''] ?? 'unknown',
    fixedIn: [
      ...new Set(
        vuln.affected.flatMap((affected) =>
          affected.ranges.flatMap((range) =>
            range.events.flatMap((event) => (event.fixed ? [event.fixed] : [])),
          ),
        ),
      ),
    ],
    source,
  }));
}

export class OsvAdvisorySource implements AdvisorySource {
  readonly id = 'osv.dev';
  readonly public = true;
  readonly #url: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: { url?: string; fetch?: typeof fetch; timeoutMs?: number } = {}) {
    this.#url = options.url ?? 'https://api.osv.dev/v1/query';
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
  }

  async getAdvisories(ecosystem: string, name: string, version: string): Promise<SecurityAdvisory[]> {
    const osvEcosystem = ECOSYSTEMS[ecosystem];
    if (!osvEcosystem) throw new Error(`OSV ecosystem unknown for ${ecosystem}`);
    const advisories: SecurityAdvisory[] = [];
    let pageToken: string | undefined;
    // Results can be paginated: stopping at the first page would under-report.
    for (let page = 0; page < 20; page += 1) {
      const response = await this.#fetch(this.#url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          package: { ecosystem: osvEcosystem, name },
          version,
          ...(pageToken ? { page_token: pageToken } : {}),
        }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (!response.ok) throw new Error(`OSV answered ${response.status}`);
      const raw = await response.json();
      advisories.push(...mapOsvResponse(raw, this.id));
      pageToken = responseSchema.parse(raw).next_page_token;
      if (!pageToken) return advisories;
    }
    throw new Error('OSV returned more pages than expected');
  }
}
