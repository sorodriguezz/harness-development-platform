import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { NpmProvider } from '../../adapters/languages/index.ts';
import { cleanup, tempDir } from '../../tests/support/workspace.ts';
import { readInventory } from '../inventory/inventory.ts';
import { generateSbom, SBOM_SPEC_VERSION, type SbomSubject } from './sbom.ts';

const dirs: string[] = [];
after(() => cleanup(...dirs));

const SHA512 = `sha512-${Buffer.alloc(64, 7).toString('base64')}`;

function subject(repositoryId: string, files: Record<string, unknown>, commitOid?: string): SbomSubject {
  const dir = tempDir('hdp-sbom-');
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), JSON.stringify(content));
  }
  return {
    repositoryId,
    inventory: readInventory(dir, [new NpmProvider()]),
    ...(commitOid ? { commitOid } : {}),
  };
}

const locked = (name: string, dependencies: Record<string, string>, packages: Record<string, unknown>) => ({
  'package.json': { name, dependencies },
  'package-lock.json': { name, lockfileVersion: 3, packages: { '': { name, dependencies }, ...packages } },
});

const web = () =>
  subject(
    'web',
    locked(
      'web',
      { '@acme/core': '^1.0.0', lodash: '^4.17.21' },
      {
        'node_modules/@acme/core': {
          version: '1.2.0',
          resolved: 'https://npm.acme.test/@acme/core/-/core-1.2.0.tgz',
          integrity: SHA512,
        },
        'node_modules/lodash': {
          version: '4.17.21',
          integrity: 'sha512-not-a-digest',
          hasInstallScript: true,
        },
        'node_modules/minimist': { version: '1.2.8', integrity: SHA512 },
      },
    ),
    'a'.repeat(40),
  );
const api = () =>
  subject(
    'api',
    locked(
      'api',
      { lodash: '^4.17.21' },
      {
        'node_modules/lodash': {
          version: '4.17.21',
          integrity: 'sha512-not-a-digest',
          hasInstallScript: true,
        },
      },
    ),
  );
const scripts = () =>
  subject('scripts', { 'package.json': { name: 'scripts', dependencies: { lodash: '^4.0.0' } } });

const OPTIONS = { name: 'shop', toolVersion: '9.0.0' };
const property = (properties: { name: string; value: string }[] | undefined, name: string) =>
  (properties ?? []).filter((item) => item.name === name).map((item) => item.value);

describe('SBOM', () => {
  it('is a CycloneDX document with one component per package version, whoever resolves it', () => {
    const sbom = generateSbom([web(), api()], OPTIONS);
    assert.deepEqual([sbom.bomFormat, sbom.specVersion], ['CycloneDX', SBOM_SPEC_VERSION]);
    assert.match(
      sbom.serialNumber,
      /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    assert.deepEqual(
      sbom.components.map((component) => [component.type, component['bom-ref']]),
      [
        ['application', 'repository:api'],
        ['application', 'repository:web'],
        ['library', 'pkg:npm/%40acme/core@1.2.0'],
        ['library', 'pkg:npm/lodash@4.17.21'],
        ['library', 'pkg:npm/minimist@1.2.8'],
      ],
    );
    const lodash = sbom.components.find((component) => component['bom-ref'] === 'pkg:npm/lodash@4.17.21');
    assert.deepEqual(property(lodash?.properties, 'hdp:repository'), ['api', 'web']);
    assert.deepEqual(property(lodash?.properties, 'hdp:install-script'), ['true']);
  });

  it('claims a hash only for an integrity value that is a real digest', () => {
    const sbom = generateSbom([web()], OPTIONS);
    const of = (ref: string) =>
      sbom.components.find((component) => component['bom-ref'] === ref) as Record<string, unknown> & {
        properties: { name: string; value: string }[];
      };
    const core = of('pkg:npm/%40acme/core@1.2.0');
    assert.deepEqual(core.hashes, [{ alg: 'SHA-512', content: Buffer.alloc(64, 7).toString('hex') }]);
    assert.deepEqual([core.group, core.name, core.version], ['@acme', 'core', '1.2.0']);
    assert.deepEqual(property(core.properties, 'hdp:registry'), ['npm.acme.test']);
    // Not a digest: carried as written, not as a hash.
    const lodash = of('pkg:npm/lodash@4.17.21');
    assert.equal(lodash.hashes, undefined);
    assert.deepEqual(property(lodash.properties, 'hdp:integrity'), ['sha512-not-a-digest']);
  });

  it('draws edges only from a repository to what it declares, and says so', () => {
    const sbom = generateSbom([web(), api()], OPTIONS);
    assert.deepEqual(sbom.dependencies, [
      { ref: 'system:shop', dependsOn: ['repository:api', 'repository:web'] },
      { ref: 'repository:api', dependsOn: ['pkg:npm/lodash@4.17.21'] },
      // minimist is in the lockfile but not declared: listed as a component, not as an edge.
      { ref: 'repository:web', dependsOn: ['pkg:npm/%40acme/core@1.2.0', 'pkg:npm/lodash@4.17.21'] },
    ]);
    assert.deepEqual(property(sbom.metadata.properties, 'hdp:dependency-edges'), [
      'repository-to-direct-only',
    ]);
  });

  it('states what it does not cover instead of leaving it out', () => {
    const complete = generateSbom([web(), api()], OPTIONS);
    assert.deepEqual(property(complete.metadata.properties, 'hdp:completeness'), ['resolved']);

    const partial = generateSbom([web(), scripts()], {
      ...OPTIONS,
      notCovered: [{ repositoryId: 'vault', reason: 'no permission to read it' }],
    });
    assert.deepEqual(property(partial.metadata.properties, 'hdp:completeness'), ['incomplete']);
    assert.deepEqual(property(partial.metadata.properties, 'hdp:not-covered'), [
      'vault: no permission to read it',
    ]);
    const application = (name: string) => partial.components.find((component) => component.name === name);
    assert.deepEqual(property(application('scripts')?.properties, 'hdp:coverage'), ['declared-only']);
    assert.deepEqual(property(application('web')?.properties, 'hdp:evidence-level'), ['source']);
    // The commit is named only when the inventory was read at one.
    assert.deepEqual(property(application('web')?.properties, 'hdp:commit'), ['a'.repeat(40)]);
    assert.deepEqual(property(application('scripts')?.properties, 'hdp:commit'), []);
    // A range is not a version: no component is invented for it.
    assert.ok(
      !partial.components.some((component) => component.name === 'lodash' && !('version' in component)),
    );
  });

  it('a single repository is the root of its own document', () => {
    const sbom = generateSbom([web()], { ...OPTIONS, name: 'web' });
    assert.equal(sbom.metadata.component['bom-ref'], 'repository:web');
    assert.ok(sbom.components.every((component) => component.type === 'library'));
    assert.deepEqual(sbom.dependencies, [
      { ref: 'repository:web', dependsOn: ['pkg:npm/%40acme/core@1.2.0', 'pkg:npm/lodash@4.17.21'] },
    ]);
  });

  it('is byte-identical for the same content, and its serial number follows the content', () => {
    const first = generateSbom([web(), api()], OPTIONS);
    // Same content, repositories given in another order.
    const second = generateSbom([api(), web()], OPTIONS);
    assert.equal(JSON.stringify(second), JSON.stringify(first));
    assert.equal(first.metadata.timestamp, undefined);

    const dated = generateSbom([web(), api()], { ...OPTIONS, timestamp: '2026-12-01T12:00:00.000Z' });
    assert.equal(dated.metadata.timestamp, '2026-12-01T12:00:00.000Z');
    assert.equal(dated.serialNumber, first.serialNumber);
    assert.notEqual(generateSbom([web()], OPTIONS).serialNumber, first.serialNumber);
  });
});
