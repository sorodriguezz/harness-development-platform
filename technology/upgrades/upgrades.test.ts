import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { HdpError, type LifecycleEvidence, type SecurityAdvisory } from '../../core/contracts/index.ts';
import { cleanup, tempDir } from '../../tests/support/workspace.ts';
import type { SharedPackage } from '../shared-graph/graph.ts';
import type { Recommendation } from '../versions/resolver.ts';
import { type PackageEvidence, sortFindings, upgradeFinding } from './planner.ts';
import { applyRecipe, parseRecipe, recipePaths } from './recipe.ts';

const advisory = (id: string, severity: SecurityAdvisory['severity'] = 'high'): SecurityAdvisory => ({
  id,
  aliases: [],
  summary: id,
  severity,
  fixedIn: [],
  source: 'test',
});

const shared = (
  name: string,
  uses: [repository: string, version: string, relationship?: 'direct' | 'transitive'][],
): SharedPackage => ({
  ecosystem: 'npm',
  name,
  uses: uses.map(([repositoryId, version, relationship]) => ({
    repositoryId,
    version,
    relationship: relationship ?? 'direct',
    scope: 'runtime',
  })),
  versions: [...new Set(uses.map(([, version]) => version))],
  repositories: [...new Set(uses.map(([repositoryId]) => repositoryId))],
});

const evidence = (overrides: Partial<PackageEvidence> = {}): PackageEvidence => ({
  advisories: new Map(),
  lifecycle: new Map(),
  ...overrides,
});
const recommend = (recommended: string | undefined, extra: Partial<Recommendation> = {}): Recommendation => ({
  ...(recommended ? { recommended } : {}),
  candidates: [],
  ...extra,
});
const ended: LifecycleEvidence = {
  product: 'npm:framework',
  version: '1.4.0',
  status: 'end-of-life',
  source: 'test',
  detail: 'framework 1 reached end of life on 2025-06-30',
};

describe('update proposals', () => {
  it('says nothing about a package that has no reason to move', () => {
    assert.equal(
      upgradeFinding(shared('zod', [['web', '4.0.0']]), evidence({ recommendation: recommend('4.0.0') })),
      undefined,
    );
    assert.equal(upgradeFinding(shared('zod', [['web', '4.0.0']]), evidence()), undefined);
  });

  it('a vulnerable version is proposed to move to the target the selection accepted', () => {
    const finding = upgradeFinding(
      shared('limiter', [
        ['web', '2.8.4'],
        ['api', '2.8.4'],
        ['tools', '2.8.4', 'transitive'],
      ]),
      evidence({
        advisories: new Map([['2.8.4', [advisory('GHSA-2', 'medium'), advisory('GHSA-1', 'critical')]]]),
        recommendation: recommend('2.8.5', { migrationAvailable: '3.0.0' }),
      }),
    );
    assert.deepEqual(finding, {
      ecosystem: 'npm',
      name: 'limiter',
      repositories: ['api', 'web'],
      transitiveOnly: ['tools'],
      installed: ['2.8.4'],
      reasons: [{ reason: 'vulnerable', versions: ['2.8.4'], detail: 'GHSA-1, GHSA-2' }],
      severity: 'critical',
      migrationAvailable: '3.0.0',
      target: '2.8.5',
      kind: 'patch',
      tierHint: 'T0–T1',
    });
  });

  it('the size of the move gives an orientative tier', () => {
    const kind = (from: string, to: string) => {
      const finding = upgradeFinding(
        shared('x', [['web', from]]),
        evidence({ recommendation: recommend(to) }),
      );
      return [finding?.kind, finding?.tierHint, finding?.reasons[0]?.reason];
    };
    assert.deepEqual(kind('1.0.0', '1.0.1'), ['patch', 'T0–T1', 'outdated']);
    assert.deepEqual(kind('1.0.0', '1.1.0'), ['minor', 'T1–T2', 'outdated']);
    assert.deepEqual(kind('1.0.0', '2.0.0'), ['major', 'T3–T4', 'outdated']);
  });

  it('deprecated, withdrawn and end of life are reasons of their own', () => {
    const finding = upgradeFinding(
      shared('framework', [['web', '1.4.0']]),
      evidence({
        versions: new Map([['1.4.0', { version: '1.4.0', deprecated: 'use 2.x', yanked: true }]]),
        lifecycle: new Map([['1.4.0', ended]]),
        recommendation: recommend('1.4.9'),
      }),
    );
    assert.deepEqual(
      finding?.reasons.map((reason) => [reason.reason, reason.detail]),
      [
        ['deprecated', 'use 2.x'],
        ['withdrawn', 'withdrawn from the registry'],
        ['end-of-life', 'framework 1 reached end of life on 2025-06-30'],
      ],
    );
    assert.equal(finding?.severity, 'none');
  });

  it('with a reason but no acceptable target, it says what is missing instead of proposing the latest', () => {
    const vulnerable = { advisories: new Map([['2.8.4', [advisory('GHSA-1')]]]) };
    const item = shared('limiter', [['web', '2.8.4']]);
    assert.equal(
      upgradeFinding(
        item,
        evidence({ ...vulnerable, registryProblem: 'registry metadata unavailable: offline' }),
      )?.blocked,
      'no version can be proposed: registry metadata unavailable: offline',
    );
    const rejected = upgradeFinding(
      item,
      evidence({
        ...vulnerable,
        recommendation: recommend(undefined, {
          candidates: [
            { version: '2.8.5', eligible: false, reasons: ['published 1 day(s) ago; policy needs 3'] },
          ] as Recommendation['candidates'],
        }),
      }),
    );
    assert.equal(rejected?.target, undefined);
    assert.equal(rejected?.blocked, 'no version can be proposed: published 1 day(s) ago; policy needs 3');
    assert.equal(
      upgradeFinding(item, evidence({ ...vulnerable, recommendation: recommend('2.8.4') }))?.blocked,
      'no version can be proposed: no newer version is known',
    );
  });

  it('a package nobody declares is not proposed for change', () => {
    const finding = upgradeFinding(
      shared('minimist', [['web', '1.2.5', 'transitive']]),
      evidence({
        advisories: new Map([['1.2.5', [advisory('GHSA-9')]]]),
        recommendation: recommend('1.2.8'),
      }),
    );
    assert.deepEqual(finding?.repositories, []);
    assert.match(finding?.blocked ?? '', /no repository declares it/);
  });

  it('repositories on different versions converge on the target', () => {
    const finding = upgradeFinding(
      shared('zod', [
        ['web', '4.0.0'],
        ['api', '4.1.0'],
      ]),
      evidence({ recommendation: recommend('4.1.0') }),
    );
    assert.deepEqual(finding?.reasons, [
      { reason: 'outdated', versions: ['4.0.0'], detail: '4.1.0 is available' },
    ]);
    assert.equal(finding?.target, '4.1.0');
  });

  it('orders what is exploitable before what is unsupported, deprecated or merely old', () => {
    const finding = (name: string, overrides: Partial<PackageEvidence>) =>
      upgradeFinding(
        shared(name, [['web', '1.0.0']]),
        evidence({ recommendation: recommend('1.0.1'), ...overrides }),
      );
    const findings = [
      finding('old', {}),
      finding('deprecated', { versions: new Map([['1.0.0', { version: '1.0.0', deprecated: 'gone' }]]) }),
      finding('low', { advisories: new Map([['1.0.0', [advisory('A', 'low')]]]) }),
      finding('ended', { lifecycle: new Map([['1.0.0', ended]]) }),
      finding('critical', { advisories: new Map([['1.0.0', [advisory('B', 'critical')]]]) }),
      finding('also-old', {}),
    ].filter((item) => item !== undefined);
    assert.deepEqual(
      sortFindings(findings).map((item) => item.name),
      ['critical', 'low', 'ended', 'deprecated', 'also-old', 'old'],
    );
  });
});

const dirs: string[] = [];
after(() => cleanup(...dirs));
function project(files: Record<string, string>): string {
  const dir = tempDir('hdp-recipe-');
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return dir;
}
const recipe = (steps: unknown[], extra: Record<string, unknown> = {}) =>
  parseRecipe({
    metadata: { id: 'rename-call', version: '1.0.0', description: 'Renames a call.' },
    steps,
    ...extra,
  });
const invalid = (issue: RegExp) => (error: unknown) =>
  error instanceof HdpError &&
  error.code === 'invalid-config' &&
  ((error.details?.issues ?? []) as string[]).some((item) => issue.test(item));

describe('recipes', () => {
  it('rewrites the files its globs name, and reports what it did', () => {
    const dir = project({
      'src/a.ts': 'createLimiter(1); createLimiter(2);\n',
      'src/deep/b.ts': 'const x = createLimiter(3);\n',
      'src/c.js': 'createLimiter(4);\n',
      'docs/readme.md': 'createLimiter(5)\n',
    });
    const result = applyRecipe(
      dir,
      recipe([
        {
          replace: {
            files: ['src/**/*.ts'],
            pattern: 'createLimiter(',
            with: 'limiter.create(',
            literal: true,
          },
        },
      ]),
    );
    assert.deepEqual(result, {
      changed: [
        { file: 'src/a.ts', replacements: 2 },
        { file: 'src/deep/b.ts', replacements: 1 },
      ],
      steps: [{ index: 0, files: 2, replacements: 3 }],
      unmatched: [],
    });
    assert.equal(readFileSync(join(dir, 'src/a.ts'), 'utf8'), 'limiter.create(1); limiter.create(2);\n');
    // Files outside the globs are not touched.
    assert.equal(readFileSync(join(dir, 'src/c.js'), 'utf8'), 'createLimiter(4);\n');
    assert.equal(readFileSync(join(dir, 'docs/readme.md'), 'utf8'), 'createLimiter(5)\n');
  });

  it('a regular expression may reuse what it captured', () => {
    const dir = project({ 'src/a.ts': "import { get, put } from 'old-http';\nget('/x');\n" });
    applyRecipe(
      dir,
      recipe([
        {
          replace: {
            files: ['src/*.ts'],
            pattern: "import \\{ ([^}]+) \\} from 'old-http';",
            with: "import { $1 } from 'new-http';",
          },
        },
      ]),
    );
    assert.equal(
      readFileSync(join(dir, 'src/a.ts'), 'utf8'),
      "import { get, put } from 'new-http';\nget('/x');\n",
    );
  });

  it('a literal pattern is text: characters that mean something in an expression are just characters', () => {
    const dir = project({ 'a.txt': 'price is $1.00 (a+b)\n' });
    applyRecipe(
      dir,
      recipe([{ replace: { files: ['*.txt'], pattern: '(a+b)', with: '[$1]', literal: true } }]),
    );
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'price is $1.00 [$1]\n');
  });

  it('applying it twice changes nothing the second time', () => {
    const dir = project({ 'src/a.ts': 'createLimiter(1);\n' });
    const step = [
      { replace: { files: ['src/*.ts'], pattern: 'createLimiter(', with: 'limiter.create(', literal: true } },
    ];
    assert.equal(applyRecipe(dir, recipe(step)).changed.length, 1);
    assert.deepEqual(applyRecipe(dir, recipe(step)).changed, []);
  });

  it('a required step that matches nothing is reported, not passed over', () => {
    const dir = project({ 'src/a.ts': 'nothing to see\n' });
    const result = applyRecipe(
      dir,
      recipe([
        { replace: { files: ['src/*.ts'], pattern: 'absent', with: 'x', required: true } },
        { replace: { files: ['src/*.ts'], pattern: 'absent', with: 'x' } },
      ]),
    );
    assert.deepEqual(result.unmatched, [0]);
    assert.deepEqual(result.changed, []);
  });

  it('does not enter dependency, build or version control directories, nor binary files', () => {
    const dir = project({
      'node_modules/pkg/index.ts': 'createLimiter(1);\n',
      '.git/hooks/x.ts': 'createLimiter(1);\n',
      'dist/out.ts': 'createLimiter(1);\n',
      'src/blob.ts': 'createLimiter(\u0000',
    });
    const result = applyRecipe(
      dir,
      recipe([{ replace: { files: ['**/*.ts'], pattern: 'createLimiter', with: 'x', literal: true } }]),
    );
    assert.deepEqual(result.changed, []);
  });

  it('names the paths it may rewrite, for the scope of the task that applies it', () => {
    assert.deepEqual(
      recipePaths(
        recipe([
          { replace: { files: ['src/**/*.ts', 'test/**/*.ts'], pattern: 'a', with: 'b' } },
          { replace: { files: ['src/**/*.ts'], pattern: 'c', with: 'd' } },
        ]),
      ),
      ['src/**/*.ts', 'test/**/*.ts'],
    );
  });

  it('refuses a recipe that leaves the repository, is not an expression, or carries unknown keys', () => {
    const step = (replace: Record<string, unknown>) => [
      { replace: { files: ['src/*.ts'], pattern: 'a', with: 'b', ...replace } },
    ];
    assert.throws(
      () => recipe(step({ files: ['../other/*.ts'] })),
      invalid(/must be a path inside the repository/),
    );
    assert.throws(
      () => recipe(step({ files: ['/etc/passwd'] })),
      invalid(/must be a path inside the repository/),
    );
    assert.throws(() => recipe(step({ pattern: '(' })), invalid(/not a regular expression/));
    // The same text is fine when it is declared literal.
    assert.equal(recipe(step({ pattern: '(', literal: true })).steps.length, 1);
    assert.throws(() => recipe(step({ run: 'rm -rf /' })), invalid(/steps\.0\.replace/));
    assert.throws(() => recipe([]), invalid(/steps/));
    assert.throws(() => recipe(step({}), { script: 'curl' }), invalid(/script|root/));
    assert.throws(
      () => parseRecipe({ metadata: { id: 'Bad Id', version: '1', description: 'x' }, steps: step({}) }),
      invalid(/metadata\.id/),
    );
  });
});
