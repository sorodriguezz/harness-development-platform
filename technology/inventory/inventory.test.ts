import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { GradleProvider, MavenProvider, NpmProvider } from '../../adapters/languages/index.ts';
import { ProcessSandbox } from '../../execution/sandbox/index.ts';
import { cleanup, tempDir } from '../../tests/support/workspace.ts';
import { diffInventories, purlOf, readInventory as readWith } from './inventory.ts';

const PROVIDERS = [new NpmProvider(), new MavenProvider(), new GradleProvider()];
const readInventory = (dir: string) => readWith(dir, PROVIDERS);

const dirs: string[] = [];
after(() => cleanup(...dirs));
function project(files: Record<string, string>): string {
  const dir = tempDir('hdp-inventory-');
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return dir;
}

describe('technology inventory', () => {
  it("reads this repository's own pnpm lockfile", () => {
    const inventory = readInventory(fileURLToPath(new URL('../..', import.meta.url)));
    assert.equal(inventory.coverage, 'resolved');
    const direct = (name: string) =>
      inventory.packages.find((item) => item.name === name && item.relationship === 'direct');
    assert.deepEqual(
      [direct('zod')?.scope, direct('yaml')?.scope, direct('typescript')?.scope],
      ['runtime', 'runtime', 'dev'],
    );
    assert.match(direct('zod')?.purl ?? '', /^pkg:npm\/zod@\d+\.\d+\.\d+$/);
    assert.ok(inventory.packages.some((item) => item.relationship === 'transitive'));
    assert.ok(
      inventory.packages.every((item) => item.integrityHash),
      'every resolved package has an integrity hash',
    );
  });

  it('reads an npm lockfile, including nested and scoped packages', () => {
    const dir = project({
      'package.json': JSON.stringify({
        dependencies: { a: '^1.0.0' },
        devDependencies: { '@scope/tool': '^2.0.0' },
      }),
      'package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/a': {
            version: '1.2.0',
            integrity: 'sha512-a',
            resolved: 'https://registry.npmjs.org/a/-/a-1.2.0.tgz',
          },
          'node_modules/a/node_modules/b': { version: '0.9.0', integrity: 'sha512-b' },
          'node_modules/@scope/tool': { version: '2.1.0', dev: true, integrity: 'sha512-t' },
          'node_modules/linked': { link: true },
        },
      }),
    });
    const inventory = readInventory(dir);
    assert.deepEqual(
      inventory.packages.map((item) => [item.purl, item.relationship, item.scope]),
      [
        ['pkg:npm/%40scope/tool@2.1.0', 'direct', 'dev'],
        ['pkg:npm/a@1.2.0', 'direct', 'runtime'],
        ['pkg:npm/b@0.9.0', 'transitive', 'runtime'],
      ],
    );
    assert.equal(inventory.packages.find((item) => item.name === 'a')?.registry, 'registry.npmjs.org');
  });

  it('without a lockfile it knows only what is declared, and says so', () => {
    const inventory = readInventory(
      project({ 'package.json': JSON.stringify({ dependencies: { a: '^1.0.0' } }) }),
    );
    assert.deepEqual(
      [inventory.coverage, inventory.packages.length, inventory.declared],
      ['declared-only', 0, [{ ecosystem: 'npm', name: 'a', range: '^1.0.0', scope: 'runtime' }]],
    );
    assert.equal(readInventory(project({ 'README.md': '' })).coverage, 'none');
  });

  it('lists ecosystems it cannot read instead of ignoring them', () => {
    const dir = project({ 'pom.xml': '<project/>', 'go.mod': 'module x', 'Cargo.toml': '' });
    // With no reader for Maven, its manifest is one more thing nobody can read.
    assert.deepEqual(readWith(dir, [new NpmProvider()]).unsupported, [
      'pom.xml (maven)',
      'Cargo.toml (cargo)',
      'go.mod (go)',
    ]);
    // With one, it is read, and only what still has no reader is listed.
    const inventory = readInventory(dir);
    assert.deepEqual(inventory.unsupported, ['Cargo.toml (cargo)', 'go.mod (go)']);
    assert.deepEqual(
      inventory.ecosystems.map((item) => [item.ecosystem, item.coverage]),
      [['maven', 'declared-only']],
    );
  });

  it('a manifest its reader cannot parse is reported, never treated as empty', () => {
    const inventory = readInventory(project({ 'pom.xml': '<project><dependencies>' }));
    assert.deepEqual(inventory.unsupported, ['pom.xml (maven: pom.xml cannot be parsed)']);
  });

  it('takes the runtime from a version file, not from a range', () => {
    assert.equal(
      readInventory(project({ '.nvmrc': 'v20.11\n', 'package.json': '{}' })).runtime.node,
      '20.11.0',
    );
    assert.equal(
      readInventory(project({ 'package.json': JSON.stringify({ engines: { node: '>=18' } }) })).runtime.node,
      undefined,
    );
    assert.equal(
      readInventory(project({ 'package.json': JSON.stringify({ engines: { node: '22.1.0' } }) })).runtime
        .node,
      '22.1.0',
    );
  });

  it('diffs resolved versions, and declared ranges when there is no lockfile', () => {
    const lock = (packages: Record<string, string>) => ({
      'package.json': '{}',
      'package-lock.json': JSON.stringify({
        packages: {
          '': {},
          ...Object.fromEntries(
            Object.entries(packages).map(([name, version]) => [`node_modules/${name}`, { version }]),
          ),
        },
      }),
    });
    const changes = diffInventories(
      readInventory(project(lock({ a: '1.0.0', b: '1.0.0' }))),
      readInventory(project(lock({ a: '1.0.1', b: '1.0.0', c: '2.0.0' }))),
    );
    assert.deepEqual(
      changes.map((c) => [c.name, c.version, c.previousVersion]),
      [
        ['a', '1.0.1', '1.0.0'],
        ['c', '2.0.0', undefined],
      ],
    );
    const declared = diffInventories(
      readInventory(project({ 'package.json': JSON.stringify({ dependencies: { a: '^1.0.0' } }) })),
      readInventory(project({ 'package.json': JSON.stringify({ dependencies: { a: '^2.0.0' } }) })),
    );
    assert.deepEqual(
      declared.map((c) => [c.name, c.version, c.previousVersion]),
      [['a', '^2.0.0', '^1.0.0']],
    );
    assert.equal(purlOf('npm', '@acme/core', '1.0.0'), 'pkg:npm/%40acme/core@1.0.0');
  });
});

describe('install guard in the process sandbox', () => {
  const sandbox = new ProcessSandbox();
  const run = (command: string) => sandbox.run({ command, cwd: project({}), timeoutMs: 20_000 });

  it('refuses to install or fetch packages, with a message that says what to do', async () => {
    for (const command of [
      'npm install left-pad',
      'npm i',
      'npm --silent ci',
      'pnpm add zod',
      'yarn',
      'yarn add x',
      'npx cowsay hi',
      'pip install requests',
      'cargo add serde',
      'go get example.com/x',
    ]) {
      const result = await run(command);
      assert.equal(result.exitCode, 126, command);
      assert.match(result.stderr, /hdp install guard: .* is blocked/, command);
      assert.match(result.stderr, /hdp deps evaluate/, command);
      assert.ok(result.startFailure, `${command} must not count as a failed check`);
    }
  });

  it('lets other subcommands of the same tools through', async () => {
    const version = await run('npm --version');
    assert.equal(version.exitCode, 0);
    assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/);
    assert.equal((await run('node -e "process.exit(0)"')).exitCode, 0);
  });

  it('can be turned off for a trusted setup step', async () => {
    const unguarded = new ProcessSandbox(process.env, { installGuard: false });
    const result = await unguarded.run({ command: 'command -v npm', cwd: project({}), timeoutMs: 20_000 });
    assert.doesNotMatch(result.stdout, /hdp-guard/);
    assert.match((await run('command -v npm')).stdout, /\.hdp-guard\/npm/);
  });
});
