import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { DeclarativeAnalyzer } from '../../context/index.ts';
import { HdpError } from '../../core/contracts/index.ts';
import { TemplateProfileDetector } from '../../engineering/verification/index.ts';
import { readSkill } from '../../learning/skills/index.ts';
import { analyzerConformance, profileDetectorConformance } from '../plugin-sdk/index.ts';
import { directoryDigest, findPackDirs, isActive, type LoadedPack, loadPack, resolvePacks } from './index.ts';

const BUILTIN = fileURLToPath(new URL('../../packs', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'hdp-packs-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
/** Writes a pack directory from a manifest fragment and extra files, and loads it. */
function pack(
  id: string,
  manifest: Record<string, unknown> = {},
  files: Record<string, string> = {},
  version = '1.0.0',
): LoadedPack {
  counter += 1;
  const dir = join(scratch, `pack-${counter}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'pack.yaml'),
    stringify({ apiVersion: 'hdp.io/v1', kind: 'EngineeringPack', metadata: { id, version }, ...manifest }),
  );
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return loadPack(dir, 'workspace');
}

const invalid = (issue: RegExp) => (error: unknown) =>
  error instanceof HdpError &&
  error.code === 'invalid-config' &&
  issue.test(`${error.message} ${((error.details.issues as string[]) ?? []).join(' ')}`);

const resolve = (requested: string[], available: LoadedPack[]) =>
  resolvePacks(
    requested.map((id) => ({ id })),
    available,
  );
const codes = (resolution: ReturnType<typeof resolvePacks>) =>
  resolution.problems.map((problem) => `${problem.pack}:${problem.code}`).sort();

describe('built-in packs', () => {
  const packs = findPackDirs(BUILTIN).map((dir) => loadPack(dir, 'builtin'));

  it('all load, and resolve together on the foundation and the bundled ecosystems', () => {
    assert.deepEqual(packs.map((item) => item.id).sort(), [
      'foundations/software-engineering',
      'languages/java',
      'languages/python',
      'languages/typescript',
    ]);
    const resolution = resolvePacks(
      packs.map((item) => ({ id: item.id })),
      packs,
      { capabilities: ['ecosystem.npm', 'ecosystem.maven'] },
    );
    assert.deepEqual(resolution.problems, []);
    assert.equal(resolution.capabilities['language.java'], 'languages/java');
    assert.equal(resolution.capabilities['core.verification'], 'foundation');
  });

  it('a language pack is unusable where its ecosystem adapter is missing, and says so', () => {
    const resolution = resolvePacks([{ id: 'languages/java' }], packs);
    assert.deepEqual(codes(resolution), ['languages/java:missing-capability']);
    assert.match(resolution.problems[0]?.message ?? '', /ecosystem\.maven/);
  });

  for (const item of packs) {
    for (const definition of item.analyzers) {
      it(`${item.id}: analyzer ${definition.id} passes the conformance suite with its golden cases`, async () => {
        const cases = item.analyzerCases
          .filter((entry) => entry.analyzer === definition.id)
          .flatMap((entry) => entry.cases);
        assert.ok(cases.length > 0, 'an analyzer ships at least one golden case');
        const results = await analyzerConformance(new DeclarativeAnalyzer(definition), cases);
        assert.deepEqual(
          results.filter((result) => !result.passed),
          [],
        );
        assert.ok(results.some((result) => result.check.startsWith('golden:')));
      });
    }
    for (const template of item.profiles) {
      it(`${item.id}: profile template ${template.id} proposes nothing for an empty repository`, () => {
        const results = profileDetectorConformance(new TemplateProfileDetector(template, item.id));
        assert.deepEqual(
          results.filter((result) => !result.passed),
          [],
        );
      });
    }
    if (item.skillsDir) {
      it(`${item.id}: its skills are valid and fit the discovery budget it declares`, () => {
        const skills = findSkillDirs(item.skillsDir as string).map(readSkill);
        assert.ok(skills.length > 0);
        assert.deepEqual(
          skills.filter((skill) => 'problems' in skill),
          [],
        );
        const discovery = skills.reduce(
          (sum, skill) => sum + ('problems' in skill ? 0 : skill.discoveryTokens),
          0,
        );
        assert.ok(
          discovery <= item.manifest.context.discoveryMaxTokens,
          `${discovery} discovery tokens, limit ${item.manifest.context.discoveryMaxTokens}`,
        );
      });
    }
  }
});

/** Skill directories directly under a skills directory. */
function findSkillDirs(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .map((entry) => join(dir, entry))
    .filter((path) => statSync(path).isDirectory() && existsSync(join(path, 'SKILL.md')));
}

describe('pack manifest', () => {
  it('rejects a pack that claims a foundation capability or an extension point', () => {
    assert.throws(() => pack('x/steal', { provides: ['core.verification'] }), invalid(/reserved/));
    assert.throws(() => pack('x/steal', { provides: ['execution.sandbox'] }), invalid(/reserved/));
  });

  it('rejects contributions outside the pack, eager loading and unknown keys', () => {
    assert.throws(
      () => pack('x/escape', { contributes: { skills: '../elsewhere' } }),
      invalid(/inside the pack/),
    );
    assert.throws(() => pack('x/eager', { context: { eagerLoading: true } }), invalid(/progressively/));
    assert.throws(() => pack('x/extra', { hooks: { postInstall: 'curl evil' } }), invalid(/hooks/));
    assert.throws(
      () => pack('x/missing', { contributes: { skills: './skills' } }),
      invalid(/does not exist/),
    );
  });

  it('rejects a pack whose analyzer or golden cases are malformed, as a whole', () => {
    assert.throws(
      () =>
        pack(
          'x/bad-analyzer',
          { contributes: { analyzers: './analyzers' } },
          {
            'analyzers/x.yaml': stringify({
              id: 'x',
              extensions: ['.x'],
              blocks: 'braces',
              declarations: [{ kind: 'class', pattern: 'class (\\w+' }],
            }),
          },
        ),
      invalid(/regular expression|named group/),
    );
    assert.throws(
      () =>
        pack(
          'x/bad-cases',
          { contributes: { evaluations: './evaluations' } },
          {
            'evaluations/cases.yaml': stringify({
              kind: 'AnalyzerCases',
              analyzer: 'x',
              cases: [{ name: 'a' }],
            }),
          },
        ),
      invalid(/analyzer cases/),
    );
  });

  it('its integrity covers every file', () => {
    const first = pack('x/digest', {}, { 'notes.md': 'one' });
    const before = first.integrity;
    writeFileSync(join(first.dir, 'notes.md'), 'two');
    assert.notEqual(directoryDigest(first.dir), before);
    writeFileSync(join(first.dir, 'notes.md'), 'one');
    assert.equal(directoryDigest(first.dir), before);
  });
});

describe('pack resolver', () => {
  it('orders dependencies first and says who provides each capability', () => {
    const base = pack('base/platform', { provides: ['build.base'] });
    const framework = pack('frameworks/web', {
      dependencies: { 'base/platform': '^1.0.0' },
      requires: ['build.base', 'core.context'],
      provides: ['framework.web'],
    });
    const resolution = resolve(['frameworks/web', 'base/platform'], [framework, base]);
    assert.deepEqual(resolution.problems, []);
    assert.deepEqual(
      resolution.packs.map((item) => item.id),
      ['base/platform', 'frameworks/web'],
    );
    assert.equal(resolution.capabilities['framework.web'], 'frameworks/web');
  });

  it('rejects a pack written for another architecture or another extension API', () => {
    const future = pack('x/future', { compatibility: { extensionApi: '^2.0.0' } });
    const old = pack('x/old', { compatibility: { architectureVersion: '^8.0.0' } });
    const resolution = resolve(['x/future', 'x/old'], [future, old]);
    assert.deepEqual(codes(resolution), ['x/future:incompatible', 'x/old:incompatible']);
    assert.deepEqual(resolution.packs, []);
    assert.match(resolution.problems[0]?.message ?? '', /extension API \^2\.0\.0; this is 1\.0\.0/);
  });

  it('never installs or picks anything on its own: what is missing is a problem', () => {
    const needsPack = pack('x/needs-pack', { dependencies: { 'x/absent': '^1.0.0' } });
    const needsVersion = pack('x/needs-version', { dependencies: { 'x/lib': '^2.0.0' } });
    const lib = pack('x/lib');
    const needsCapability = pack('x/needs-capability', { requires: ['database.postgres'] });
    const resolution = resolve(
      ['x/needs-pack', 'x/needs-version', 'x/lib', 'x/needs-capability', 'x/not-installed'],
      [needsPack, needsVersion, lib, needsCapability],
    );
    assert.deepEqual(codes(resolution), [
      'x/needs-capability:missing-capability',
      'x/needs-pack:missing-dependency',
      'x/needs-version:missing-dependency',
      'x/not-installed:not-found',
    ]);
    assert.deepEqual(
      resolution.packs.map((item) => item.id),
      ['x/lib'],
    );
  });

  it('a dependency that was not requested is not pulled in', () => {
    const lib = pack('x/lib2');
    const app = pack('x/app2', { dependencies: { 'x/lib2': '^1.0.0' } });
    const resolution = resolve(['x/app2'], [app, lib]);
    assert.deepEqual(codes(resolution), ['x/app2:missing-dependency']);
  });

  it('removes what depended on a rejected pack, transitively', () => {
    const broken = pack('x/broken', { requires: ['nothing.provides.this'], provides: ['cap.a'] });
    const middle = pack('x/middle', { dependencies: { 'x/broken': '*' }, provides: ['cap.b'] });
    const top = pack('x/top', { requires: ['cap.b'] });
    const resolution = resolve(['x/top', 'x/middle', 'x/broken'], [top, middle, broken]);
    assert.deepEqual(resolution.packs, []);
    assert.deepEqual(codes(resolution), [
      'x/broken:missing-capability',
      'x/middle:missing-dependency',
      'x/top:missing-capability',
    ]);
  });

  it('rejects declared conflicts, version requests that do not match, and cycles', () => {
    const a = pack('x/a', { conflicts: ['x/b'] });
    const b = pack('x/b');
    assert.deepEqual(codes(resolve(['x/a', 'x/b'], [a, b])), ['x/a:conflict']);

    const pinned = resolvePacks([{ id: 'x/b', version: '^2.0.0' }], [b]);
    assert.deepEqual(codes(pinned), ['x/b:version-mismatch']);

    const one = pack('x/one', { dependencies: { 'x/two': '*' } });
    const two = pack('x/two', { dependencies: { 'x/one': '*' } });
    const user = pack('x/user', { dependencies: { 'x/one': '*' } });
    const cyclic = resolve(['x/one', 'x/two', 'x/user'], [one, two, user]);
    assert.deepEqual(cyclic.packs, []);
    assert.deepEqual(codes(cyclic), ['x/one:cycle', 'x/two:cycle', 'x/user:blocked-by-dependency']);
  });

  it('is deterministic whatever the order packs are given in', () => {
    const packs = [
      pack('x/p1', { provides: ['p.one'] }),
      pack('x/p2', { requires: ['p.one'] }),
      pack('x/p3'),
    ];
    const ids = ['x/p1', 'x/p2', 'x/p3'];
    const forward = resolve(ids, packs);
    const backward = resolve([...ids].reverse(), [...packs].reverse());
    assert.deepEqual(
      forward.packs.map((item) => item.id),
      backward.packs.map((item) => item.id),
    );
    assert.deepEqual(forward.capabilities, backward.capabilities);
  });
});

describe('pack activation', () => {
  const analyzers = {
    'analyzers/k.yaml': stringify({
      id: 'kay',
      extensions: ['.k'],
      blocks: 'braces',
      declarations: [{ kind: 'class', pattern: 'class (?<name>\\w+)' }],
    }),
  };
  const language = pack(
    'x/lang',
    {
      contributes: { analyzers: './analyzers' },
      activation: { anyOf: [{ files: ['k.toml'] }, { language: 'kay' }] },
    },
    analyzers,
  );
  const everywhere = pack('x/everywhere');
  const repository = (files: string[], extensions: string[]) => ({
    hasFile: (path: string) => files.includes(path),
    extensions: new Set(extensions),
  });

  it('a pack applies where one of its rules holds; without rules, everywhere', () => {
    assert.equal(isActive(language, repository(['k.toml'], [])), true);
    assert.equal(isActive(language, repository([], ['.k'])), true);
    assert.equal(isActive(language, repository(['package.json'], ['.ts'])), false);
    assert.equal(isActive(everywhere, repository([], [])), true);
  });
});
