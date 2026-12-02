// Definition of Done of MVP 4 (spec §23.2): a nonexistent, vulnerable or incompatible package
// is rejected; documentation of another version is not presented as exact; a source that is
// down never yields a false "safe"; metadata work uses no model; local work with no
// dependency need triggers no query; the governed environment cannot be bypassed to install.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { NativeGovernedProvider } from '../../adapters/models/native-governed/index.ts';
import { FixtureTechnologySource } from '../../adapters/registries/index.ts';
import type { DocumentationSource } from '../../core/contracts/index.ts';
import { createHarness, parsePackageSpec } from '../../platform/harness-factory/index.ts';
import {
  FixedClock,
  PROJECT_FILES,
  PublicFixtureSource,
  technologyFixtures,
  withDependency,
} from '../support/technology.ts';
import { cleanup, git, runCli, tempDir } from '../support/workspace.ts';

interface Options {
  mode?: 'online' | 'offline';
  privateScopes?: string[];
  publicSource?: boolean;
  documentationSource?: DocumentationSource;
}

async function project(options: Options = {}) {
  const parent = tempDir('hdp-tech-');
  const stateDir = tempDir('hdp-state-');
  const root = join(parent, 'app');
  const write = (files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    }
  };
  write({
    ...PROJECT_FILES,
    'harness.yaml': [
      'technology:',
      `  mode: ${options.mode ?? 'online'}`,
      `  privateScopes: [${(options.privateScopes ?? []).map((scope) => `'${scope}'`).join(', ')}]`,
      '',
    ].join('\n'),
  });
  await git(root, 'init', '-q', '-b', 'main');
  await git(root, 'add', '-A');
  await git(root, 'commit', '-q', '-m', 'baseline');
  const source = options.publicSource
    ? new PublicFixtureSource(technologyFixtures())
    : new FixtureTechnologySource(technologyFixtures());
  const clock = new FixedClock();
  const provider = new NativeGovernedProvider();
  const env = { ...process.env, HDP_STATE_DIR: stateDir };
  const harness = await createHarness({
    cwd: root,
    env,
    clock,
    providers: [provider],
    technologySources: { registry: source, advisories: source },
    ...(options.documentationSource ? { documentationSource: options.documentationSource } : {}),
  });
  harness.grantRepositoryAccess('app', 'write');
  return {
    harness,
    source,
    clock,
    provider,
    root,
    env,
    write,
    evaluate: (spec: string) => harness.technology.evaluateDependency(parsePackageSpec(spec), 'app'),
    dispose: () => {
      harness.close();
      cleanup(parent, stateDir);
    },
  };
}

type Project = Awaited<ReturnType<typeof project>>;

async function using(options: Options, run: (context: Project) => Promise<void>) {
  const context = await project(options);
  try {
    await run(context);
  } finally {
    context.dispose();
  }
}

describe('dependency admission', () => {
  it('admits a package only with identity, compatibility and current security evidence', () =>
    using({}, async ({ evaluate, provider, harness }) => {
      const decision = await evaluate('npm:rate-limiter@2.8.5');
      assert.equal(decision.status, 'admitted');
      assert.deepEqual(decision.reasons, []);
      assert.deepEqual(
        [
          decision.purl,
          decision.evidence.securityStatus,
          decision.evidence.registryStatus,
          decision.evidence.license,
        ],
        ['pkg:npm/rate-limiter@2.8.5', 'no-known-vulnerabilities', 'ok', 'MIT'],
      );
      // Deterministic metadata work: no model, no tokens (TECH-009).
      assert.equal(provider.calls, 0);
      assert.equal(harness.usage('task').length, 0);
      assert.equal(harness.audit({ types: ['dependency.admitted'] }).length, 1);
    }));

  it('rejects a package that does not exist (TECH-001) and a version that does not exist', () =>
    using({}, async ({ evaluate }) => {
      const invented = await evaluate('npm:super-fast-validatorr@1.0.0');
      assert.equal(invented.status, 'rejected');
      assert.match(invented.reasons.join('|'), /package super-fast-validatorr does not exist/);
      const missing = await evaluate('npm:clean-lib@9.9.9');
      assert.equal(missing.status, 'rejected');
      assert.match(missing.reasons.join('|'), /version 9\.9\.9 of clean-lib does not exist/);
    }));

  it('rejects a version with known vulnerabilities, directly or through what it depends on (TECH-002, TECH-007)', () =>
    using({}, async ({ evaluate }) => {
      const direct = await evaluate('npm:rate-limiter@2.8.4');
      assert.equal(direct.status, 'rejected');
      assert.deepEqual(
        [direct.evidence.securityStatus, direct.evidence.advisories.map((a) => a.id)],
        ['affected', ['GHSA-test-0001']],
      );
      const transitive = await evaluate('npm:wraps-vulnerable@1.0.0');
      assert.equal(transitive.status, 'rejected');
      assert.match(
        transitive.reasons.join('|'),
        /its dependency rate-limiter@2\.8\.4 has known vulnerabilities: GHSA-test-0001/,
      );
      assert.equal(transitive.evidence.transitiveCoverage, 'declared-dependencies');
    }));

  it('rejects an incompatible graph: runtime and peer requirements', () =>
    using({}, async ({ evaluate }) => {
      const runtime = await evaluate('npm:needs-node-30@1.0.0');
      assert.equal(runtime.status, 'rejected');
      assert.match(
        runtime.reasons.join('|'),
        /incompatible runtime: needs node >=30, the project runs 22\.0\.0/,
      );
      const peer = await evaluate('npm:needs-react-19@1.0.0');
      assert.equal(peer.status, 'rejected');
      assert.match(
        peer.reasons.join('|'),
        /incompatible graph: needs react \^19\.0\.0, the project resolves 18\.2\.0/,
      );
    }));

  it('rejects deprecated and prerelease versions', () =>
    using({}, async ({ evaluate }) => {
      assert.match(
        (await evaluate('npm:old-http@1.0.0')).reasons.join('|'),
        /deprecated: use new-http instead/,
      );
      const beta = await evaluate('npm:rate-limiter@3.1.0-beta.1');
      assert.deepEqual(
        [beta.status, beta.reasons.includes('prerelease versions are not admitted')],
        ['rejected', true],
      );
    }));
});

describe('missing evidence fails closed (TECH-004)', () => {
  it('a source that is down blocks the decision; it never reads as "no vulnerabilities"', () =>
    using({}, async ({ evaluate, source }) => {
      source.down = { advisories: true };
      const blocked = await evaluate('npm:rate-limiter@2.8.5');
      assert.equal(blocked.status, 'blocked');
      assert.equal(blocked.evidence.securityStatus, 'unknown');
      assert.match(
        blocked.reasons.join('|'),
        /security evidence unavailable: source did not answer: advisory database is down/,
      );

      source.down = { registry: true };
      const noIdentity = await evaluate('npm:needs-node-30@1.0.0');
      assert.equal(noIdentity.status, 'blocked');
      assert.match(noIdentity.reasons.join('|'), /identity cannot be verified/);

      source.down = {};
      assert.equal((await evaluate('npm:rate-limiter@2.8.5')).status, 'admitted');
    }));

  it('evidence expires: an old answer is reported as stale, not as current', () =>
    using({}, async ({ evaluate, source, clock }) => {
      assert.equal((await evaluate('npm:clean-lib@1.1.0')).status, 'admitted');
      const queries = source.calls.advisories;
      // Within the TTL the cached evidence is used.
      clock.advanceHours(1);
      assert.equal((await evaluate('npm:clean-lib@1.1.0')).status, 'admitted');
      assert.equal(source.calls.advisories, queries);
      // After it, with the source down, the old answer cannot support a decision.
      clock.advanceHours(24);
      source.down = { registry: true, advisories: true };
      const stale = await evaluate('npm:clean-lib@1.1.0');
      assert.deepEqual(
        [stale.status, stale.evidence.securityStatus, stale.evidence.registryStatus],
        ['blocked', 'stale', 'stale'],
      );
      assert.match(stale.reasons.join('|'), /security evidence is out of date/);
    }));

  it('offline mode contacts no source and admits nothing new', () =>
    using({ mode: 'offline' }, async ({ evaluate, source }) => {
      const decision = await evaluate('npm:clean-lib@1.1.0');
      assert.equal(decision.status, 'blocked');
      assert.match(decision.reasons.join('|'), /offline mode and no cached evidence/);
      assert.deepEqual(source.calls, { registry: 0, advisories: 0 });
    }));

  it('the name of a private package is never sent to a public source (TECH-010, TECH-015)', () =>
    using({ privateScopes: ['@acme/'], publicSource: true }, async ({ evaluate, source }) => {
      const decision = await evaluate('npm:@acme/internal@1.0.0');
      assert.equal(decision.status, 'blocked');
      assert.match(decision.reasons.join('|'), /private package: its name is not sent to a public source/);
      assert.deepEqual(source.calls, { registry: 0, advisories: 0 });
      // A public package is still looked up.
      assert.equal((await evaluate('npm:clean-lib@1.1.0')).status, 'admitted');
    }));
});

describe('version selection: the latest is not automatically the best (TECH-013)', () => {
  it('recommends the newest version that is stable, mature, compatible and without known vulnerabilities', () =>
    using({}, async ({ harness, write }) => {
      write(withDependency(PROJECT_FILES, 'rate-limiter', '2.8.4'));
      const result = await harness.technology.recommend(parsePackageSpec('rate-limiter'), 'app');
      assert.deepEqual(
        [result.installed, result.recommended, result.migrationAvailable],
        ['2.8.4', '2.8.5', '3.0.0'],
      );
      const why = Object.fromEntries(
        result.candidates.map((candidate) => [candidate.version, candidate.reasons]),
      );
      assert.deepEqual(why['2.8.4'], ['has known vulnerabilities']);
      assert.deepEqual(why['2.8.5'], []);
      assert.match(why['2.8.6']?.[0] ?? '', /published 1 day\(s\) ago; a patch change waits 3/);
      assert.deepEqual(why['3.0.0'], ['requires a migration (major change from 2.8.4)']);
      assert.equal(
        result.candidates.some((candidate) => candidate.version.includes('beta')),
        false,
      );
      assert.equal(result.latest, '3.0.0');
    }));

  it('evaluating without a version admits the recommended one, not the latest', () =>
    using({}, async ({ evaluate, write }) => {
      write(withDependency(PROJECT_FILES, 'rate-limiter', '2.8.4'));
      const decision = await evaluate('npm:rate-limiter');
      assert.deepEqual([decision.version, decision.status], ['2.8.5', 'admitted']);
    }));

  it('says it cannot recommend when security evidence is unavailable', () =>
    using({}, async ({ harness, source }) => {
      source.down = { advisories: true };
      const result = await harness.technology.recommend(parsePackageSpec('clean-lib'), 'app');
      assert.equal(result.recommended, undefined);
      assert.ok(
        result.candidates.every((candidate) => candidate.reasons.includes('no security evidence available')),
      );
    }));
});

describe('documentation is tied to an exact version (TECH-003)', () => {
  const installTypes = (root: string) => {
    const dir = join(root, 'node_modules/clean-lib');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'clean-lib', version: '1.0.0', types: 'index.d.ts' }),
    );
    writeFileSync(
      join(dir, 'index.d.ts'),
      'export declare function clean(input: string): string;\nexport interface CleanOptions { trim: boolean }\n',
    );
  };
  const nearby: DocumentationSource = {
    id: 'docs-index',
    getDocumentation: async ({ name, symbols }) => ({
      technology: name,
      version: '1.0.0',
      exact: true,
      source: 'docs-index',
      sourceRef: 'docs-index://clean-lib/1.0.0',
      symbolsFound: symbols,
      symbolsMissing: [],
    }),
  };

  it('uses the installed package as the authority on whether an API exists', () =>
    using({}, async ({ harness, root }) => {
      installTypes(root);
      const result = await harness.technology.documentation(
        parsePackageSpec('clean-lib'),
        'app',
        ['clean', 'CleanOptions', 'scrub'],
        true,
      );
      assert.equal(result.status, 'found');
      if (result.status !== 'found') return;
      assert.deepEqual(
        [result.evidence.version, result.evidence.exact, result.evidence.source],
        ['1.0.0', true, 'installed-package'],
      );
      assert.deepEqual(result.evidence.symbolsFound, ['clean', 'CleanOptions']);
      assert.deepEqual(result.findings, ['API_SYMBOL_NOT_FOUND: scrub is not declared by clean-lib@1.0.0']);
    }));

  it('does not present documentation of a nearby version as evidence for the one asked for', () =>
    using({ documentationSource: nearby }, async ({ harness, root }) => {
      installTypes(root);
      const strict = await harness.technology.documentation(
        parsePackageSpec('clean-lib@1.1.0'),
        'app',
        ['clean'],
        true,
      );
      assert.equal(strict.status, 'unknown');
      if (strict.status !== 'unknown') return;
      assert.match(strict.reason, /docs-index only has documentation for 1\.0\.0, not for 1\.1\.0/);
      assert.deepEqual([strict.nearest?.version, strict.nearest?.exact], ['1.0.0', false]);

      const lenient = await harness.technology.documentation(
        parsePackageSpec('clean-lib@1.1.0'),
        'app',
        ['clean'],
        false,
      );
      assert.equal(lenient.status === 'found' && lenient.evidence.exact, false);
    }));

  it('reports unknown when nothing has the version asked for', () =>
    using({}, async ({ harness }) => {
      const result = await harness.technology.documentation(
        parsePackageSpec('clean-lib@1.1.0'),
        'app',
        [],
        true,
      );
      assert.deepEqual(
        [result.status, result.status === 'unknown' && result.reason],
        ['unknown', 'no source has documentation for clean-lib@1.1.0'],
      );
    }));
});

describe('the governed path cannot be bypassed', () => {
  const taskFor = (context: Project) =>
    context.harness.createTask({ objective: 'add rate limiting', write: ['app'] });

  it('local work that touches no dependency triggers no technology query (TECH-008)', () =>
    using({}, async (context) => {
      context.harness.assurance.approveProfile('app');
      const { task } = await taskFor(context);
      context.write({ 'src/index.ts': 'export const answer = 42;\n' });
      const report = await context.harness.assurance.verify(task.id);
      assert.equal(report.status, 'passed');
      const deps = report.results.find((r) => r.policyId === 'TECH-DEPS');
      assert.deepEqual(
        [deps?.status, deps?.applicabilityReason],
        ['not-applicable', 'no dependency manifest or lockfile changed'],
      );
      assert.deepEqual(context.source.calls, { registry: 0, advisories: 0 });
    }));

  it('a candidate that adds a dependency is not verified until that exact version is admitted', () =>
    using({}, async (context) => {
      const { harness, write, evaluate } = context;
      harness.assurance.approveProfile('app');
      const { task } = await taskFor(context);
      const deps = async () =>
        (await harness.assurance.verify(task.id)).results.find((r) => r.policyId === 'TECH-DEPS');

      // However the files were changed (a package manager, an editor, a script), the gate reads them.
      write(withDependency(PROJECT_FILES, 'rate-limiter', '2.8.4'));
      const unknown = await deps();
      assert.equal(unknown?.status, 'failed');
      assert.match(
        unknown?.findings[0]?.message ?? '',
        /rate-limiter@2\.8\.4 is not admitted: never evaluated/,
      );
      assert.equal(unknown?.findings[0]?.suggestedAction, 'hdp deps evaluate npm:rate-limiter@2.8.4');

      assert.equal((await evaluate('npm:rate-limiter@2.8.4')).status, 'rejected');
      assert.match(
        (await deps())?.findings[0]?.message ?? '',
        /not admitted: rejected: known vulnerabilities: GHSA-test-0001/,
      );

      // The fixed version, once admitted, passes.
      write(withDependency(PROJECT_FILES, 'rate-limiter', '2.8.5'));
      assert.equal((await evaluate('npm:rate-limiter@2.8.5')).status, 'admitted');
      const admitted = await harness.assurance.verify(task.id);
      assert.deepEqual(
        [admitted.status, admitted.results.find((r) => r.policyId === 'TECH-DEPS')?.status],
        ['passed', 'passed'],
      );

      // The graph changes after admission: it must be evaluated again (TECH-011).
      write(withDependency(PROJECT_FILES, 'rate-limiter', '2.8.6'));
      assert.match(
        (await deps())?.findings[0]?.message ?? '',
        /rate-limiter@2\.8\.6 is not admitted: never evaluated/,
      );
    }));

  it('an admission expires with its security evidence', () =>
    using({}, async (context) => {
      const { harness, write, evaluate, clock } = context;
      harness.assurance.approveProfile('app');
      const { task } = await taskFor(context);
      write(withDependency(PROJECT_FILES, 'rate-limiter', '2.8.5'));
      await evaluate('npm:rate-limiter@2.8.5');
      assert.equal((await harness.assurance.verify(task.id)).status, 'passed');
      clock.advanceHours(3);
      const later = (await harness.assurance.verify(task.id)).results.find((r) => r.policyId === 'TECH-DEPS');
      assert.match(
        later?.findings[0]?.message ?? '',
        /its admission expired; security evidence must be refreshed/,
      );
    }));

  it('dependencies of an ecosystem it cannot read are reported as not verified, never assumed fine', () =>
    using({}, async (context) => {
      context.harness.assurance.approveProfile('app');
      const { task } = await taskFor(context);
      context.write({ 'Cargo.toml': '[dependencies]\nserde = "1"\n' });
      const report = await context.harness.assurance.verify(task.id);
      const deps = report.results.find((r) => r.policyId === 'TECH-DEPS');
      assert.deepEqual([report.status, deps?.status], ['error', 'error']);
      assert.match(deps?.findings[0]?.message ?? '', /Cargo\.toml cannot be read yet/);
    }));

  it('a check that tries to install packages is stopped by the install guard', () =>
    using({}, async (context) => {
      const { harness, write, root } = context;
      write({
        '.harness/quality.yaml':
          'checks:\n  - id: unit\n    command: npm install left-pad\n    provides: [unit]\n',
      });
      await git(root, 'commit', '-q', '-am', 'profile that installs');
      harness.assurance.approveProfile('app');
      const { task } = await taskFor(context);
      const report = await harness.assurance.verify(task.id);
      const unit = report.results.find((r) => r.policyId === 'unit');
      assert.deepEqual([report.status, unit?.status], ['error', 'error']);
      assert.match(unit?.findings[0]?.message ?? '', /could not run/);
      assert.equal(readFileSync(join(root, 'package.json'), 'utf8'), PROJECT_FILES['package.json']);
    }));
});

describe('security scan', () => {
  it('reports what is affected and never claims safety', () =>
    using({}, async ({ harness, write, source }) => {
      write(withDependency(PROJECT_FILES, 'rate-limiter', '2.8.4'));
      const scan = await harness.technology.scan('app');
      const [report] = scan.repositories;
      assert.deepEqual(report?.counts, { affected: 1, 'no-known-vulnerabilities': 2, unknown: 0, stale: 0 });
      assert.deepEqual(
        report?.affected.map((item) => [item.purl, item.advisories[0]?.id, item.advisories[0]?.fixedIn]),
        [['pkg:npm/rate-limiter@2.8.4', 'GHSA-test-0001', ['2.8.5']]],
      );
      assert.doesNotMatch(JSON.stringify(scan), /"safe"|is safe/);

      write(PROJECT_FILES);
      const clean = (await harness.technology.scan('app')).repositories[0];
      assert.equal(
        clean?.statement,
        'no known vulnerabilities in the evidence available at this time; not a guarantee of safety',
      );

      source.down = { advisories: true };
      write(withDependency(PROJECT_FILES, 'needs-node-30', '1.0.0'));
      const partial = (await harness.technology.scan('app')).repositories[0];
      assert.equal(partial?.counts.unknown, 1);
      assert.match(partial?.statement ?? '', /^incomplete/);
    }));

  it('reads the inventory from the lockfile and states its coverage', () =>
    using({}, async ({ harness, write }) => {
      const [resolved] = harness.technology.inventory('app');
      assert.equal(resolved?.available && resolved.coverage, 'resolved');
      assert.deepEqual(resolved?.available && [resolved.direct, resolved.transitive, resolved.runtime.node], [
        2,
        0,
        '22.0.0',
      ]);
      write({ 'requirements.txt': 'requests==2.32.3\n' });
      const [mixed] = harness.technology.inventory('app');
      assert.deepEqual(mixed?.available && mixed.unsupported, ['requirements.txt (pypi)']);
    }));
});

describe('technology commands through the CLI', () => {
  it('reports the admission decision in its exit code', async () => {
    const context = await project({});
    const { root, env } = context;
    // The CLI builds its own sources from configuration: point it at a fixtures file.
    writeFileSync(join(root, 'technology-fixtures.json'), JSON.stringify(technologyFixtures()));
    writeFileSync(
      join(root, 'harness.yaml'),
      'technology:\n  mode: online\n  registry: { kind: fixture, fixturesDir: . }\n  advisories: { kind: fixture, fixturesDir: . }\n',
    );
    context.harness.close();
    try {
      const hdp = (...args: string[]) => runCli([...args, '--json'], { cwd: root, env });
      const admitted = await hdp('deps', 'evaluate', 'npm:rate-limiter@2.8.5', '--repo', 'app');
      assert.deepEqual([admitted.code, admitted.json.status], [0, 'admitted']);
      const rejected = await hdp('deps', 'evaluate', 'npm:rate-limiter@2.8.4', '--repo', 'app');
      assert.deepEqual([rejected.code, rejected.json.status], [9, 'rejected']);
      const scan = await hdp('security', 'scan');
      assert.equal(scan.json.repositories[0].counts['no-known-vulnerabilities'], 2);
      const text = await runCli(['deps', 'evaluate', 'npm:clean-lib@1.1.0'], { cwd: root, env });
      assert.match(text.stdout, /This is not a guarantee of safety/);
      assert.equal((await hdp('tech', 'inventory')).json[0].coverage, 'resolved');
    } finally {
      cleanup(dirname(root), env.HDP_STATE_DIR ?? '');
    }
  });
});
