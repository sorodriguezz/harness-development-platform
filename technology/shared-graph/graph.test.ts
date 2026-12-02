import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { NpmProvider } from '../../adapters/languages/index.ts';
import { cleanup, tempDir } from '../../tests/support/workspace.ts';
import { readInventory } from '../inventory/inventory.ts';
import { satisfies } from '../versions/semver.ts';
import { type GraphEntry, SharedDependencyGraph } from './graph.ts';

const dirs: string[] = [];
after(() => cleanup(...dirs));

interface Project {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  /** Versions in the lockfile; a name that is not declared is transitive. */
  locked?: Record<string, string>;
}

function entry(repositoryId: string, project: Project): GraphEntry {
  const dir = tempDir('hdp-graph-');
  dirs.push(dir);
  const write = (file: string, content: unknown) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), JSON.stringify(content));
  };
  const manifest = {
    name: project.name ?? repositoryId,
    dependencies: project.dependencies ?? {},
    devDependencies: project.devDependencies ?? {},
  };
  write('package.json', manifest);
  if (project.locked)
    write('package-lock.json', {
      name: manifest.name,
      lockfileVersion: 3,
      packages: {
        '': manifest,
        ...Object.fromEntries(
          Object.entries(project.locked).map(([name, version]) => [
            `node_modules/${name}`,
            { version, integrity: 'sha512-x', ...(name in manifest.devDependencies ? { dev: true } : {}) },
          ]),
        ),
      },
    });
  return { repositoryId, inventory: readInventory(dir, [new NpmProvider()]) };
}

const system = () =>
  new SharedDependencyGraph(
    [
      entry('web', {
        dependencies: { lodash: '^4.17.20', '@acme/core': '^1.0.0' },
        locked: { lodash: '4.17.20', '@acme/core': '1.2.0' },
      }),
      entry('api', {
        dependencies: { lodash: '^4.17.21' },
        locked: { lodash: '4.17.21', minimist: '1.2.5' },
      }),
      entry('core', {
        name: '@acme/core',
        devDependencies: { lodash: '^4.17.21' },
        locked: { lodash: '4.17.21' },
      }),
      entry('scripts', { dependencies: { lodash: '^4.0.0' } }),
    ],
    [{ repositoryId: 'vault', reason: 'no permission to read it' }],
  );

describe('shared dependency graph', () => {
  it('knows which repositories resolve a package, at which versions and how', () => {
    const graph = system();
    assert.deepEqual(graph.repositories, ['api', 'core', 'scripts', 'web']);
    const lodash = graph.package('npm', 'lodash');
    assert.deepEqual(lodash?.repositories, ['api', 'core', 'scripts', 'web']);
    assert.deepEqual([...(lodash?.versions ?? [])].sort(), ['4.17.20', '4.17.21']);
    assert.deepEqual(
      lodash?.uses.map((use) => [use.repositoryId, use.version, use.range, use.relationship, use.scope]),
      [
        ['api', '4.17.21', '^4.17.21', 'direct', 'runtime'],
        ['core', '4.17.21', '^4.17.21', 'direct', 'dev'],
        // No lockfile: the range is all that is known.
        ['scripts', undefined, '^4.0.0', 'direct', 'runtime'],
        ['web', '4.17.20', '^4.17.20', 'direct', 'runtime'],
      ],
    );
    assert.deepEqual(
      graph.package('npm', 'minimist')?.uses.map((use) => [use.repositoryId, use.relationship, use.range]),
      [['api', 'transitive', undefined]],
    );
    assert.equal(graph.package('npm', 'left-pad'), undefined);
  });

  it('lists what is shared, what is resolved at more than one version, and each version once', () => {
    const graph = system();
    assert.deepEqual(
      graph.shared().map((item) => item.name),
      ['lodash'],
    );
    assert.deepEqual(
      graph.skew().map((item) => item.name),
      ['lodash'],
    );
    // Three repositories resolve lodash; a source is asked about two versions, not three uses.
    assert.deepEqual(
      graph.distinct().map((item) => item.purl),
      [
        'pkg:npm/%40acme/core@1.2.0',
        'pkg:npm/lodash@4.17.20',
        'pkg:npm/lodash@4.17.21',
        'pkg:npm/minimist@1.2.5',
      ],
    );
  });

  it('sees the repositories that consume what another repository of the system publishes', () => {
    assert.deepEqual(system().internal(), [
      {
        provider: 'core',
        consumer: 'web',
        ecosystem: 'npm',
        name: '@acme/core',
        range: '^1.0.0',
        version: '1.2.0',
      },
    ]);
  });

  it('crosses an advisory with the graph: affected, not affected, and not known', () => {
    const exposure = system().exposure('npm', 'lodash', (version) => satisfies(version, '<4.17.21'));
    assert.deepEqual(
      exposure.affected.map((use) => use.repositoryId),
      ['web'],
    );
    assert.deepEqual(
      exposure.notAffected.map((use) => use.repositoryId),
      ['api', 'core'],
    );
    // Without an exact version the answer is neither yes nor no.
    assert.deepEqual(
      exposure.unknown.map((use) => use.repositoryId),
      ['scripts'],
    );
    // A version the advisory cannot be compared with is unknown too.
    const undecidable = system().exposure('npm', 'lodash', () => undefined);
    assert.equal(undecidable.unknown.length, 4);
    assert.deepEqual(
      system().exposure('npm', 'left-pad', () => true),
      {
        affected: [],
        notAffected: [],
        unknown: [],
      },
    );
  });

  it('carries the repositories it could not read as part of its answer', () => {
    assert.deepEqual(system().notCovered, [{ repositoryId: 'vault', reason: 'no permission to read it' }]);
    assert.ok(!system().repositories.includes('vault'));
  });
});
