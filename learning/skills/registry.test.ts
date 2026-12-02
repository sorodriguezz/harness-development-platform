import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { TASK_CATEGORIES } from '../../core/contracts/index.ts';
import { loadConstitution } from '../../engineering/knowledge/index.ts';
import { cleanup, tempDir } from '../../tests/support/workspace.ts';
import { SkillRegistry, skillFromFiles } from './registry.ts';

const FOUNDATION = fileURLToPath(
  new URL('../../packs/foundations/software-engineering/skills', import.meta.url),
);
const dirs: string[] = [];
after(() => cleanup(...dirs));

function skillDir(name: string, skill: string, manifest?: string): string {
  const root = tempDir('hdp-skills-');
  dirs.push(root);
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'SKILL.md'), skill);
  if (manifest !== undefined) writeFileSync(join(root, name, 'manifest.yaml'), manifest);
  return root;
}

const valid = (name: string, body = 'Do the thing.') =>
  `---\nname: ${name}\ndescription: Short description. Use when needed.\n---\n\n${body}\n`;
const manifest = (id: string, extra = '') =>
  `id: ${id}\nversion: 1.0.0\nactivation:\n  categories: [bugfix]\n  minimumTier: 1\n${extra}`;

describe('foundation skills', () => {
  const registry = new SkillRegistry().load(FOUNDATION);

  it('ships the four base skills, valid and within their token limits', () => {
    assert.deepEqual(
      registry.list().map((skill) => skill.id),
      ['clean-code', 'debugging', 'solid-design', 'testing'],
    );
    assert.deepEqual(registry.problems(), []);
    for (const skill of registry.list()) {
      assert.ok(skill.discoveryTokens <= 80, `${skill.id} description is too long for discovery`);
      assert.ok(skill.activationTokens <= 800, `${skill.id} body is too long`);
    }
  });

  it('activates nothing for a deterministic task and few skills for a small one (ECO-004)', () => {
    assert.deepEqual(registry.select({ category: 'bugfix', tier: 0 }).active, []);
    assert.deepEqual(
      registry.select({ category: 'micro-edit', tier: 1 }).active.map((s) => s.id),
      ['clean-code'],
    );
    assert.deepEqual(registry.select({ category: 'documentation', tier: 2 }).active, []);
  });

  it('respects the limit, prefers the more specific skill and reports what it left out', () => {
    const selection = registry.select({ category: 'feature-development', tier: 3 }, 2);
    assert.deepEqual(
      selection.active.map((s) => s.id),
      ['solid-design', 'clean-code'],
    );
    assert.deepEqual(selection.deferred, ['testing']);
    assert.equal(
      selection.activationTokens,
      selection.active.reduce((sum, s) => sum + s.activationTokens, 0),
    );
  });

  it('never activates all skills for any category at any tier', () => {
    for (const category of TASK_CATEGORIES) {
      for (const tier of [1, 2, 3, 4, 5, 6] as const) {
        assert.ok(registry.select({ category, tier }).active.length <= 3);
      }
    }
  });
});

describe('skill validation', () => {
  it('rejects a skill over its token budget, with a mismatched name or without frontmatter', () => {
    const problemsOf = (root: string) =>
      new SkillRegistry()
        .load(root)
        .problems()
        .flatMap((p) => p.problems)
        .join('\n');
    assert.match(
      problemsOf(skillDir('big', valid('big', 'word '.repeat(2000)), manifest('big'))),
      /over its activation limit of 800/,
    );
    assert.match(
      problemsOf(skillDir('one', valid('two'), manifest('two'))),
      /must match its directory "one"/,
    );
    assert.match(problemsOf(skillDir('raw', '# no frontmatter', manifest('raw'))), /no YAML frontmatter/);
    assert.match(problemsOf(skillDir('bare', valid('bare'))), /manifest\.yaml is missing/);
    assert.match(problemsOf(skillDir('ver', valid('ver'), 'id: ver\nversion: latest\n')), /semantic version/);
    assert.equal(
      new SkillRegistry().load(skillDir('big', valid('big', 'word '.repeat(2000)), manifest('big'))).list()
        .length,
      0,
    );
  });

  it("a workspace skill overrides the pack's skill of the same id", () => {
    const override = skillDir('testing', valid('testing', 'Company testing rules.'), manifest('testing'));
    const registry = new SkillRegistry().load(FOUNDATION).load(override);
    const testing = registry.list().find((skill) => skill.id === 'testing');
    assert.equal(testing?.body, 'Company testing rules.');
    assert.equal(registry.list().length, 4);
  });

  it('a missing skills directory is not an error', () => {
    assert.deepEqual(new SkillRegistry().load('/nonexistent/skills').list(), []);
  });
});

describe('skill composition', () => {
  const tree = (skills: Record<string, { body?: string; extra?: string }>) => {
    const root = tempDir('hdp-skills-');
    dirs.push(root);
    for (const [name, skill] of Object.entries(skills)) {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, 'SKILL.md'), valid(name, skill.body ?? `Rules of ${name}.`));
      writeFileSync(join(root, name, 'manifest.yaml'), manifest(name, skill.extra ?? ''));
    }
    return new SkillRegistry().load(root);
  };

  it('a skill that extends another is loaded with the text of its parent first, once', () => {
    const registry = tree({
      base: { body: 'Base rules.' },
      spring: { body: 'Spring rules.', extra: 'extends: base\n' },
      'spring-data': { body: 'Repository rules.', extra: 'extends: spring\n' },
    });
    assert.deepEqual(registry.problems(), []);
    const composed = registry.compose('spring-data');
    assert.equal(composed?.body, 'Base rules.\n\nSpring rules.\n\nRepository rules.');
    assert.deepEqual(composed?.composedFrom, ['base', 'spring', 'spring-data']);
    assert.notEqual(composed?.digest, registry.get('spring-data')?.digest);
    // The parents are not loaded a second time next to the skill that carries them.
    const selection = registry.select({ category: 'bugfix', tier: 2 }, 3);
    assert.deepEqual(
      selection.active.map((skill) => skill.id),
      ['spring-data'],
    );
    assert.equal(selection.activationTokens, composed?.activationTokens);
  });

  it('reports a parent that is missing, a cycle, and a composition over the limit', () => {
    const problems = (registry: SkillRegistry) =>
      registry
        .problems()
        .flatMap((problem) => problem.problems)
        .join('\n');
    assert.match(
      problems(tree({ orphan: { extra: 'extends: nowhere\n' } })),
      /"nowhere", which is not installed/,
    );
    assert.match(
      problems(tree({ one: { extra: 'extends: two\n' }, two: { extra: 'extends: one\n' } })),
      /leads back to itself/,
    );
    assert.match(
      problems(
        tree({
          wide: { body: 'word '.repeat(300) },
          narrow: { body: 'word '.repeat(300), extra: 'extends: wide\n' },
        }),
      ),
      /with what it extends it is ~\d+ tokens, over its activation limit of 800/,
    );
    // A skill whose chain is broken is never loaded half.
    assert.deepEqual(
      tree({ orphan: { extra: 'extends: nowhere\n' } }).select({ category: 'bugfix', tier: 2 }).excluded,
      [{ id: 'orphan', reason: 'extends "nowhere", which cannot be resolved' }],
    );
  });
});

describe('version-aware selection', () => {
  const satisfies = (version: string, range: string) =>
    range.startsWith('^') ? version.split('.')[0] === range.slice(1).split('.')[0] : version === range;
  const registry = () => {
    const root = tempDir('hdp-skills-');
    dirs.push(root);
    const add = (name: string, extra: string) => {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, 'SKILL.md'), valid(name));
      writeFileSync(join(root, name, 'manifest.yaml'), manifest(name, extra));
    };
    add('express-four', 'compatibility:\n  technologies:\n    - { id: npm:express, versionRange: ^4.0.0 }\n');
    add('express-five', 'compatibility:\n  technologies:\n    - { id: npm:express, versionRange: ^5.0.0 }\n');
    add('general', '');
    // Continues the `activation` block the manifest ends with.
    add('orders-only', '  repositories: [orders]\n');
    return new SkillRegistry().load(root);
  };
  const select = (environment: Parameters<SkillRegistry['select']>[3]) =>
    registry().select({ category: 'bugfix', tier: 2 }, 5, undefined, environment);

  it('loads the skill written for the versions a task resolves, and says why the other is out', () => {
    const selection = select({
      repositories: ['billing'],
      technologies: () => new Map([['npm:express', ['4.19.2']]]),
      satisfies,
    });
    assert.deepEqual(selection.active.map((skill) => skill.id).sort(), ['express-four', 'general']);
    assert.deepEqual(selection.excluded, [
      { id: 'express-five', reason: 'npm:express@4.19.2 is outside ^5.0.0, which it was written for' },
      { id: 'orders-only', reason: 'written for orders' },
    ]);
  });

  it('does not load a versioned skill when the technology is absent or its version unknown', () => {
    const absent = select({ repositories: ['orders'], technologies: () => new Map(), satisfies });
    assert.deepEqual(absent.active.map((skill) => skill.id).sort(), ['general', 'orders-only']);
    assert.match(absent.excluded[0]?.reason ?? '', /npm:express is not used by the repositories of the task/);
    const unknown = select({ technologies: () => new Map([['npm:express', []]]), satisfies });
    assert.match(unknown.excluded[0]?.reason ?? '', /the version of npm:express is not known/);
  });

  it('asks for the technologies only when a candidate skill declares one', () => {
    let asked = 0;
    const root = tempDir('hdp-skills-');
    dirs.push(root);
    mkdirSync(join(root, 'general'), { recursive: true });
    writeFileSync(join(root, 'general', 'SKILL.md'), valid('general'));
    writeFileSync(join(root, 'general', 'manifest.yaml'), manifest('general'));
    new SkillRegistry().load(root).select({ category: 'bugfix', tier: 2 }, 3, undefined, {
      technologies: () => {
        asked += 1;
        return new Map();
      },
    });
    assert.equal(asked, 0);
  });

  it('leaves out a skill that is blocked, and a skill that extends a blocked one', () => {
    const selection = select({
      technologies: () => new Map([['npm:express', ['4.19.2']]]),
      satisfies,
      blocked: new Map([['general', 'stale: npm:express changed']]),
    });
    assert.ok(!selection.active.some((skill) => skill.id === 'general'));
    assert.deepEqual(
      selection.excluded.find((item) => item.id === 'general'),
      { id: 'general', reason: 'stale: npm:express changed' },
    );
  });

  it('a copy of the registry sees a replaced skill; the original does not', () => {
    const original = registry();
    const general = original.get('general');
    assert.ok(general);
    const parsed = skillFromFiles(
      { skill: valid('general', 'Another text.'), manifest: manifest('general') },
      'general',
      general.path,
    );
    assert.ok(!('problems' in parsed));
    const copy = original.with([parsed]);
    assert.equal(copy.get('general')?.body, 'Another text.');
    assert.equal(original.get('general')?.body, 'Do the thing.');
    assert.equal(copy.list().length, original.list().length);
    // The same two files give the same skill wherever they are read from.
    assert.equal(
      (skillFromFiles(general.files, 'general', general.path) as { digest: string }).digest,
      general.digest,
    );
    assert.deepEqual(skillFromFiles({ skill: valid('general') }, 'general', general.path), {
      path: general.path,
      problems: ['manifest.yaml is missing'],
    });
  });
});

describe('engineering constitution', () => {
  it('is versioned, and its text only changes together with this pinned digest', () => {
    const constitution = loadConstitution();
    assert.equal(constitution.version, '9.0');
    assert.match(constitution.text, /Never weaken tests to obtain success/);
    assert.match(
      constitution.text,
      /A single repository is the simplest instance of an engineering workspace/,
    );
    assert.equal(constitution.digest, PINNED_DIGEST);
  });
});

// Changing constitution.md is a policy change: update this value in the same reviewed change.
const PINNED_DIGEST = 'sha256:a7b2ff0f681cf4d48c1021adc3d52885a944edbddf04e078f22443bbf508e4bd';
