// npm registry adapter. It asks a registry for the metadata of one package by name: nothing
// about the project is sent. The Source Gateway decides whether a name may be sent at all.
import { z } from 'zod';
import type { PackageMetadata, PackageRegistrySource, VersionMetadata } from '../../core/contracts/index.ts';

const versionSchema = z.looseObject({
  version: z.string(),
  deprecated: z.union([z.string(), z.boolean()]).optional(),
  engines: z.union([z.record(z.string(), z.string()), z.array(z.unknown())]).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
  license: z.union([z.string(), z.looseObject({ type: z.string().optional() })]).optional(),
});

const packumentSchema = z.looseObject({
  name: z.string(),
  'dist-tags': z.record(z.string(), z.string()).default({}),
  versions: z.record(z.string(), versionSchema),
  time: z.record(z.string(), z.string()).default({}),
});

/** Maps a registry document to package metadata. A shape it does not recognize is an error. */
export function mapPackument(raw: unknown): PackageMetadata {
  const document = packumentSchema.parse(raw);
  const versions: VersionMetadata[] = Object.values(document.versions).map((entry) => {
    const license = typeof entry.license === 'string' ? entry.license : entry.license?.type;
    const published = document.time[entry.version];
    const deprecated = entry.deprecated === true ? 'deprecated' : entry.deprecated || undefined;
    return {
      version: entry.version,
      ...(published ? { publishedAt: published } : {}),
      ...(deprecated ? { deprecated } : {}),
      ...(entry.engines && !Array.isArray(entry.engines) ? { engines: entry.engines } : {}),
      ...(entry.dependencies ? { dependencies: entry.dependencies } : {}),
      ...(entry.peerDependencies ? { peerDependencies: entry.peerDependencies } : {}),
      ...(license ? { license } : {}),
    };
  });
  return { ecosystem: 'npm', name: document.name, versions, distTags: document['dist-tags'] };
}

export class NpmRegistrySource implements PackageRegistrySource {
  readonly id: string;
  readonly public: boolean;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(
    options: { baseUrl?: string; public?: boolean; fetch?: typeof fetch; timeoutMs?: number } = {},
  ) {
    this.#baseUrl = (options.baseUrl ?? 'https://registry.npmjs.org').replace(/\/+$/, '');
    this.public = options.public ?? true;
    this.id = new URL(this.#baseUrl).host;
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
  }

  async getPackage(ecosystem: string, name: string): Promise<PackageMetadata | undefined> {
    if (ecosystem !== 'npm') throw new Error(`the npm registry does not serve the ${ecosystem} ecosystem`);
    const response = await this.#fetch(`${this.#baseUrl}/${name.replace('/', '%2F')}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`registry answered ${response.status}`);
    return mapPackument(await response.json());
  }
}
