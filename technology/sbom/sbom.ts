// Software Bill of Materials (spec §15.2), as CycloneDX JSON. It is written from what the
// inventory actually read and says how far that goes: an ecosystem without a lockfile, a
// manifest nobody reads or a repository that was not available are stated, never left out
// in a way that would read as "nothing there".
import { createHash } from 'node:crypto';
import type { Id, TechnologyIdentity } from '../../core/contracts/index.ts';
import type { RepositoryInventory } from '../inventory/inventory.ts';

export const SBOM_SPEC_VERSION = '1.6';

export interface SbomSubject {
  repositoryId: Id;
  inventory: RepositoryInventory;
  /** Exact commit the inventory was read at, when the tree was clean. */
  commitOid?: string;
}

export interface SbomOptions {
  /** Name of the system or repository the document describes. */
  name: string;
  toolVersion: string;
  /** Omitted for a document that must be byte-identical across runs. */
  timestamp?: string;
  /** Repositories of the system that could not be inventoried, and why. */
  notCovered?: { repositoryId: Id; reason: string }[];
}

interface Property {
  name: string;
  value: string;
}

/** `sha512-<base64>` (and its siblings) as a CycloneDX hash; anything else is not claimed. */
function hashOf(integrity: string | undefined): { alg: string; content: string } | undefined {
  const match = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/]+=*)$/.exec(integrity ?? '');
  if (!match) return undefined;
  const bytes = Buffer.from(match[2] as string, 'base64');
  const expected = { sha1: 20, sha256: 32, sha384: 48, sha512: 64 }[match[1] as 'sha1'];
  if (bytes.length !== expected) return undefined;
  const alg = { sha1: 'SHA-1', sha256: 'SHA-256', sha384: 'SHA-384', sha512: 'SHA-512' }[match[1] as 'sha1'];
  return { alg, content: bytes.toString('hex') };
}

function component(identity: TechnologyIdentity, repositories: Id[]) {
  const hash = hashOf(identity.integrityHash);
  const bare = identity.namespace
    ? identity.name.slice(identity.namespace.length + 1) || identity.name
    : identity.name;
  const properties: Property[] = [
    ...repositories.map((repositoryId) => ({ name: 'hdp:repository', value: repositoryId })),
    { name: 'hdp:relationship', value: identity.relationship },
    ...(identity.registry ? [{ name: 'hdp:registry', value: identity.registry }] : []),
    ...(identity.installScript ? [{ name: 'hdp:install-script', value: 'true' }] : []),
    // An integrity value that is not a recognised digest is carried as written, not as a hash.
    ...(identity.integrityHash && !hash ? [{ name: 'hdp:integrity', value: identity.integrityHash }] : []),
  ];
  return {
    type: 'library',
    'bom-ref': identity.purl,
    ...(identity.namespace ? { group: identity.namespace } : {}),
    name: bare,
    version: identity.version,
    purl: identity.purl,
    // CycloneDX: `excluded` documents components used for tests and other non-runtime purposes.
    scope: identity.scope === 'dev' ? 'excluded' : 'required',
    ...(hash ? { hashes: [hash] } : {}),
    properties,
  };
}

function coverageProperties(subject: SbomSubject): Property[] {
  const { inventory } = subject;
  return [
    { name: 'hdp:coverage', value: inventory.coverage },
    // What was read is the source tree: what was built or deployed from it is not known here.
    { name: 'hdp:evidence-level', value: 'source' },
    { name: 'hdp:inventory-digest', value: inventory.digest },
    ...(subject.commitOid ? [{ name: 'hdp:commit', value: subject.commitOid }] : []),
    ...inventory.sources.map((source) => ({ name: 'hdp:source', value: source })),
    ...inventory.unsupported.map((manifest) => ({ name: 'hdp:not-read', value: manifest })),
    ...inventory.ecosystems
      .filter((ecosystem) => ecosystem.coverage !== 'resolved')
      .map((ecosystem) => ({ name: 'hdp:declared-only', value: ecosystem.ecosystem })),
    ...Object.entries(inventory.runtime).map(([name, version]) => ({
      name: `hdp:runtime:${name}`,
      value: version,
    })),
  ];
}

const repositoryRef = (repositoryId: Id) => `repository:${repositoryId}`;

/**
 * One document for one or many repositories. A library used by several repositories appears
 * once, with every repository that resolves it. Edges are known only from a repository to
 * what it depends on directly: the inventory does not keep the edges between packages.
 */
export function generateSbom(subjects: SbomSubject[], options: SbomOptions) {
  const ordered = [...subjects].sort((a, b) => a.repositoryId.localeCompare(b.repositoryId));
  const libraries = new Map<string, { identity: TechnologyIdentity; repositories: Id[] }>();
  for (const subject of ordered) {
    for (const identity of subject.inventory.packages) {
      const known = libraries.get(identity.purl);
      if (!known) libraries.set(identity.purl, { identity, repositories: [subject.repositoryId] });
      else {
        if (!known.repositories.includes(subject.repositoryId)) known.repositories.push(subject.repositoryId);
        // Direct in one repository is direct for the document; runtime prevails over dev.
        if (identity.relationship === 'direct')
          known.identity = { ...known.identity, relationship: 'direct' };
        if (identity.scope === 'runtime') known.identity = { ...known.identity, scope: 'runtime' };
      }
    }
  }
  const single = ordered.length === 1 && !options.notCovered?.length ? ordered[0] : undefined;
  const rootRef = single ? repositoryRef(single.repositoryId) : `system:${options.name}`;
  const components = [
    ...(single
      ? []
      : ordered.map((subject) => ({
          type: 'application',
          'bom-ref': repositoryRef(subject.repositoryId),
          name: subject.repositoryId,
          properties: coverageProperties(subject),
        }))),
    ...[...libraries.values()]
      .sort((a, b) => a.identity.purl.localeCompare(b.identity.purl))
      .map((entry) => component(entry.identity, entry.repositories)),
  ];
  const directOf = (subject: SbomSubject) =>
    [
      ...new Set(
        subject.inventory.packages.filter((item) => item.relationship === 'direct').map((item) => item.purl),
      ),
    ].sort();
  const dependencies = [
    ...(single
      ? []
      : [{ ref: rootRef, dependsOn: ordered.map((subject) => repositoryRef(subject.repositoryId)) }]),
    ...ordered.map((subject) => ({ ref: repositoryRef(subject.repositoryId), dependsOn: directOf(subject) })),
  ];
  const complete =
    !options.notCovered?.length &&
    ordered.every(
      (subject) => subject.inventory.coverage === 'resolved' && subject.inventory.unsupported.length === 0,
    );
  const body = {
    bomFormat: 'CycloneDX',
    specVersion: SBOM_SPEC_VERSION,
    version: 1,
    metadata: {
      ...(options.timestamp ? { timestamp: options.timestamp } : {}),
      tools: { components: [{ type: 'application', name: 'hdp', version: options.toolVersion }] },
      component: {
        type: 'application',
        'bom-ref': rootRef,
        name: options.name,
        ...(single ? { properties: coverageProperties(single) } : {}),
      },
      properties: [
        { name: 'hdp:completeness', value: complete ? 'resolved' : 'incomplete' },
        { name: 'hdp:dependency-edges', value: 'repository-to-direct-only' },
        ...(options.notCovered ?? []).map((item) => ({
          name: 'hdp:not-covered',
          value: `${item.repositoryId}: ${item.reason}`,
        })),
      ],
    },
    components,
    dependencies,
  };
  // The serial number names the content: the same inventory gives the same document.
  const { timestamp: _timestamp, ...stableMetadata } = body.metadata;
  const hex = createHash('sha256')
    .update(JSON.stringify({ ...body, metadata: stableMetadata }))
    .digest('hex');
  const serialNumber = `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  const { bomFormat, specVersion, ...rest } = body;
  return { bomFormat, specVersion, serialNumber, ...rest };
}

export type Sbom = ReturnType<typeof generateSbom>;
