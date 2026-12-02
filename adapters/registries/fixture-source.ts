// Dated, local technology source. It serves registry metadata and advisories from data given
// to it (or from files), so decisions can be reproduced and tested without a network, and an
// organization can run fully offline with a curated mirror.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AdvisorySource,
  PackageMetadata,
  PackageRegistrySource,
  SecurityAdvisory,
} from '../../core/contracts/index.ts';

export interface TechnologyFixtures {
  packages: Record<string, PackageMetadata>;
  /** Advisories keyed by `name@version`. A version with no entry has no known advisory. */
  advisories: Record<string, SecurityAdvisory[]>;
}

export class FixtureTechnologySource implements PackageRegistrySource, AdvisorySource {
  readonly id: string;
  readonly public = false;
  readonly #fixtures: TechnologyFixtures;
  /** Simulates an outage of the registry, the advisory database, or both. */
  down: { registry?: boolean; advisories?: boolean } = {};
  calls = { registry: 0, advisories: 0 };

  constructor(fixtures: TechnologyFixtures, id = 'fixture') {
    this.#fixtures = fixtures;
    this.id = id;
  }

  /** Reads `technology-fixtures.json` from a directory. */
  static fromDirectory(dir: string): FixtureTechnologySource {
    const path = join(dir, 'technology-fixtures.json');
    if (!existsSync(path)) throw new Error(`${path} not found`);
    return new FixtureTechnologySource(
      JSON.parse(readFileSync(path, 'utf8')) as TechnologyFixtures,
      `fixture:${dir}`,
    );
  }

  async getPackage(_ecosystem: string, name: string): Promise<PackageMetadata | undefined> {
    this.calls.registry += 1;
    if (this.down.registry) throw new Error('registry is down');
    return this.#fixtures.packages[name];
  }

  async getAdvisories(_ecosystem: string, name: string, version: string): Promise<SecurityAdvisory[]> {
    this.calls.advisories += 1;
    if (this.down.advisories) throw new Error('advisory database is down');
    return this.#fixtures.advisories[`${name}@${version}`] ?? [];
  }
}
