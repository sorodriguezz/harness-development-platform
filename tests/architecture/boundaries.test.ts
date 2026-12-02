// Architecture fitness test (spec §3.2, §20.1). It enforces the dependency direction of the
// modular monolith so the kernel stays free of adapters and providers stay behind the gateway.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const AREAS = [
  'apps',
  'core',
  'systems',
  'economics',
  'engineering',
  'execution',
  'learning',
  'meta-harness',
  'technology',
  'context',
  'adapters',
  'platform',
  'benchmarks',
  'tests',
] as const;
type Area = (typeof AREAS)[number];

/** Which areas each area may import from. Anything not listed is forbidden. */
const ALLOWED: Record<Area, Area[]> = {
  core: ['core'],
  systems: ['systems', 'core'],
  economics: ['economics', 'core'],
  engineering: ['engineering', 'core'],
  execution: ['execution', 'core'],
  learning: ['learning', 'core'],
  'meta-harness': ['meta-harness', 'core'],
  technology: ['technology', 'core'],
  context: ['context', 'core'],
  adapters: ['adapters', 'core'],
  platform: [
    'platform',
    'core',
    'systems',
    'economics',
    'engineering',
    'execution',
    'learning',
    'meta-harness',
    'technology',
    'context',
    'adapters',
  ],
  benchmarks: ['benchmarks', 'core', 'economics', 'meta-harness', 'platform'],
  apps: ['apps', 'core', 'systems', 'economics', 'engineering', 'platform', 'benchmarks'],
  tests: [...AREAS],
};

interface Import {
  from: string;
  to: string;
  specifier: string;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

function importsOf(file: string): Import[] {
  const text = readFileSync(file, 'utf8');
  const found: Import[] = [];
  for (const match of text.matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const specifier = match[1];
    if (specifier)
      found.push({
        from: relative(ROOT, file),
        to: relative(ROOT, resolve(dirname(file), specifier)),
        specifier,
      });
  }
  return found;
}

const files = AREAS.flatMap((area) => sourceFiles(join(ROOT, area)));
const production = files.filter(
  (file) => !file.endsWith('.test.ts') && !relative(ROOT, file).startsWith('tests/'),
);
const imports = production.flatMap(importsOf);
const area = (path: string) => path.split('/')[0] as Area;

/**
 * Module of a file: the closest directory, from the file upward, that has an index.ts.
 * That index is the module's public surface.
 */
function moduleOf(path: string): string {
  const parts = path.split('/');
  for (let depth = parts.length - 1; depth >= 1; depth -= 1) {
    const dir = parts.slice(0, depth).join('/');
    if (existsSync(join(ROOT, dir, 'index.ts'))) return dir;
  }
  return parts.slice(0, 2).join('/');
}

describe('architecture boundaries', () => {
  it('finds the code it is supposed to check', () => {
    assert.ok(production.length > 30, `only ${production.length} production files found`);
    assert.ok(imports.length > 80, `only ${imports.length} relative imports found`);
  });

  it('respects the allowed dependency direction between areas', () => {
    const violations = imports.filter((entry) => !ALLOWED[area(entry.from)].includes(area(entry.to)));
    assert.deepEqual(
      violations.map((entry) => `${entry.from} -> ${entry.to}`),
      [],
    );
  });

  it('the contracts module depends on nothing else in the codebase', () => {
    const violations = imports.filter(
      (entry) => moduleOf(entry.from) === 'core/contracts' && moduleOf(entry.to) !== 'core/contracts',
    );
    assert.deepEqual(
      violations.map((entry) => `${entry.from} -> ${entry.to}`),
      [],
    );
  });

  it('only the composition root knows concrete adapters (K-10)', () => {
    const violations = imports.filter(
      (entry) =>
        area(entry.to) === 'adapters' &&
        area(entry.from) !== 'adapters' &&
        moduleOf(entry.from) !== 'platform/harness-factory',
    );
    assert.deepEqual(
      violations.map((entry) => `${entry.from} -> ${entry.to}`),
      [],
    );
  });

  it('modules are consumed through their index, never through internal files', () => {
    const violations = imports.filter(
      (entry) => moduleOf(entry.from) !== moduleOf(entry.to) && !entry.to.endsWith('/index.ts'),
    );
    assert.deepEqual(
      violations.map((entry) => `${entry.from} -> ${entry.to}`),
      [],
    );
  });

  it('nothing outside the gateway and the composition root invokes a model provider', () => {
    const callers = production
      .filter((file) => /\.invoke\(/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(ROOT, file))
      .filter((file) => area(file) !== 'adapters');
    // `gateway.invoke` (the governed entry point) is called from the use-case layer.
    assert.deepEqual(callers.sort(), [
      'economics/inference-gateway/gateway.ts',
      'platform/harness-factory/harness.ts',
    ]);
    const harness = readFileSync(join(ROOT, 'platform/harness-factory/harness.ts'), 'utf8');
    assert.deepEqual(
      [...harness.matchAll(/(\w+)\.invoke\(/g)].map((match) => match[1]),
      ['gateway'],
    );
  });

  it('the kernel and the foundation name no language or ecosystem (spec §12.4)', () => {
    // What a language or a build tool is called belongs to packs and adapters. Comments may
    // give examples; code may not decide anything by one of these names.
    const NAMES =
      /\b(java|kotlin|maven|gradle|typescript|javascript|python|npm|pnpm|yarn)\b|pom\.xml|package\.json|tsconfig/i;
    const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const offenders = production
      .filter((file) =>
        ['core', 'context', 'engineering', 'learning', 'economics'].includes(area(relative(ROOT, file))),
      )
      .filter((file) => NAMES.test(code(readFileSync(file, 'utf8'))))
      .map((file) => relative(ROOT, file));
    assert.deepEqual(offenders, []);
  });

  it('packs are data: they bring no code into the platform', () => {
    const all = (dir: string): string[] =>
      readdirSync(dir).flatMap((entry) => {
        const path = join(dir, entry);
        return statSync(path).isDirectory() ? all(path) : [path];
      });
    const packFiles = all(join(ROOT, 'packs'));
    assert.ok(packFiles.length > 20, `only ${packFiles.length} pack files found`);
    assert.deepEqual(
      packFiles.filter((file) => !/\.(ya?ml|md)$/.test(file)).map((file) => relative(ROOT, file)),
      [],
    );
  });

  it('the extension modules reach nothing protected: no state, budget, sandbox or adapter', () => {
    // What a pack, the plugin protocol and the conformance suite may build on. The plugin
    // store is the one place that persists, and it only sees its own table through core/state.
    const MAY_USE: Record<string, string[]> = {
      'platform/plugin-sdk': ['platform/plugin-sdk', 'core/contracts'],
      'platform/packs': [
        'platform/packs',
        'platform/configuration',
        'core/contracts',
        'context',
        'engineering/verification',
        'technology',
      ],
      'platform/plugins': [
        'platform/plugins',
        'platform/plugin-sdk',
        'platform/packs',
        'core/contracts',
        'core/state',
        'context',
        'technology',
      ],
    };
    const violations = imports.filter((entry) => {
      const allowed = MAY_USE[moduleOf(entry.from)];
      return allowed !== undefined && !allowed.includes(moduleOf(entry.to));
    });
    assert.deepEqual(
      violations.map((entry) => `${entry.from} -> ${entry.to}`),
      [],
    );
    assert.equal(
      imports.some((entry) => moduleOf(entry.from) === 'platform/plugin-sdk'),
      true,
    );
  });

  it('uses only erasable TypeScript syntax, so Node can run the sources directly', () => {
    const offenders = production.filter((file) =>
      /^\s*(export\s+)?(enum|namespace)\s/m.test(readFileSync(file, 'utf8')),
    );
    assert.deepEqual(
      offenders.map((file) => relative(ROOT, file)),
      [],
    );
  });
});
