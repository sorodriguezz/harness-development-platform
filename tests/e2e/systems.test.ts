// Definition of Done of MVP 3 (spec §23.2): provider/consumer relationships are registered
// with their evidence; a contract change identifies known consumers and the coverage of that
// knowledge; unauthorized repositories are not indexed; an exact snapshot of several
// repositories can be restored and a change in one invalidates only the pertinent evidence.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parse, stringify } from 'yaml';
import { digestFiles, GitRepositoryProvider } from '../../adapters/git/index.ts';
import { HdpError } from '../../core/contracts/index.ts';
import { createHarness } from '../../platform/harness-factory/index.ts';
import { makeSystemWorkspace, OPENAPI, type SystemWorkspace } from '../support/system-workspace.ts';
import { cleanup, git, makeRepository, runCli, tempDir } from '../support/workspace.ts';

async function using(run: (workspace: SystemWorkspace) => Promise<void>) {
  const workspace = await makeSystemWorkspace();
  try {
    await run(workspace);
  } finally {
    workspace.dispose();
  }
}

type Graph = ReturnType<SystemWorkspace['harness']['systems']['graph']>;
const edges = (graph: Graph) =>
  graph.relationships.map(
    (r) =>
      `${r.sourceComponent} ${r.type} ${r.targetComponent} [${r.status}: ${[...new Set(r.evidence.map((e) => e.kind))].join('+')}]`,
  );

describe('system graph discovery', () => {
  it('registers relationships with their evidence and status, and reads only authorized repositories', () =>
    using(async ({ harness }) => {
      const report = await harness.systems.discover();
      assert.deepEqual(report.reindexed, ['bff', 'core', 'frontend', 'mono', 'shared']);
      assert.deepEqual(report.coverage, {
        indexed: ['bff', 'core', 'frontend', 'mono', 'shared'],
        skipped: [{ repositoryId: 'private', reason: 'not authorized for indexing' }],
        level: 'partial',
      });

      const graph = harness.systems.graph();
      assert.deepEqual(edges(graph), [
        'bff-app calls core-service [verified: declared]',
        'bff-app consumes-api core-service [verified: declared+inferred]',
        'bff-app imports shared-lib [verified: static]',
        'mono-a imports shared-lib [verified: static]',
        'web-ui consumes-api core-service [inferred: inferred]',
        'web-ui imports shared-lib [verified: static]',
      ]);
      // The unauthorized repository also mentions the API, but it was never read.
      assert.equal(
        graph.relationships.some((r) => r.sourceComponent === 'private-tool'),
        false,
      );
      assert.equal(
        graph.relationships.flatMap((r) => r.evidence).some((e) => e.repositoryId === 'private'),
        false,
      );
      const denied = harness
        .audit({ types: ['authorization.denied'] })
        .filter((event) => event.payload.action === 'repository.index');
      assert.deepEqual(
        denied.map((event) => event.payload.resource),
        ['repository:private'],
      );

      const inferred = graph.relationships.find(
        (r) => r.sourceComponent === 'web-ui' && r.type === 'consumes-api',
      );
      assert.deepEqual(
        inferred?.evidence.map((e) => [e.kind, e.sourceRef, e.repositoryId]),
        [['inferred', 'src/api.ts:2', 'frontend']],
      );
      assert.match(inferred?.evidence[0]?.commitOid ?? '', /^[0-9a-f]{40}$/);
      assert.equal(harness.usage('task').length, 0, 'discovery uses no inference');
    }));

  it('components are not repositories: a monorepo holds several, a library belongs to several systems', () =>
    using(async ({ harness }) => {
      await harness.systems.discover();
      const components = harness.systems.graph().components;
      const byId = Object.fromEntries(components.map((c) => [c.id, c]));
      assert.deepEqual([byId['mono-a']?.repositoryId, byId['mono-b']?.repositoryId], ['mono', 'mono']);
      assert.deepEqual([byId['mono-a']?.packageName, byId['mono-b']?.packageName], ['@acme/a', '@acme/b']);
      assert.deepEqual(byId['shared-lib']?.systems, ['scheduling', 'tooling']);
    }));

  it('is incremental: unchanged repositories are not scanned again', () =>
    using(async ({ harness, write }) => {
      await harness.systems.discover();
      const hash = harness.systems.graph().hash;
      const again = await harness.systems.discover();
      assert.deepEqual([again.reindexed, again.unchanged.length], [[], 5]);
      assert.equal(harness.systems.graph().hash, hash);

      // The undeclared consumer stops calling the API: only that repository is read again.
      write('frontend', 'src/api.ts', 'export const list = () => [];\n');
      const third = await harness.systems.discover();
      assert.deepEqual(third.reindexed, ['frontend']);
      assert.equal(
        edges(harness.systems.graph()).some((edge) => edge.startsWith('web-ui consumes-api')),
        false,
      );
      assert.notEqual(harness.systems.graph().hash, hash);
    }));

  it('indexes a repository once the user authorizes it', () =>
    using(async ({ harness }) => {
      await harness.systems.discover();
      harness.grantRepositoryAccess('private', 'index');
      const report = await harness.systems.discover();
      assert.deepEqual([report.reindexed, report.coverage.level], [['private'], 'complete']);
      assert.ok(
        edges(harness.systems.graph()).includes(
          'private-tool consumes-api core-service [inferred: inferred]',
        ),
      );
    }));

  it('rejects a manifest whose relationships or contracts name unknown components', () =>
    using(async ({ root, env }) => {
      const path = join(root, 'workspace.yaml');
      const manifest = parse(readFileSync(path, 'utf8'));
      manifest.contracts[0].consumers.push('ghost');
      writeFileSync(path, stringify(manifest));
      await assert.rejects(
        createHarness({ cwd: root, env }),
        (error: unknown) => error instanceof HdpError && error.code === 'invalid-config',
      );
    }));
});

describe('contracts and impact analysis', () => {
  it('a contract change identifies known consumers, how they are known and the coverage (SYS-004)', () =>
    using(async ({ harness, write }) => {
      await harness.systems.discover();
      const before = harness.systems.consumers('reservation-api');
      assert.deepEqual([before.contract.version, before.contract.surface], ['1.2.0', ['/reservations']]);

      write(
        'core',
        'openapi/reservations.yaml',
        OPENAPI.replace('version: 1.2.0', 'version: 2.0.0').replace(
          "  /reservations/{id}/cancel:\n    post: { responses: { '204': { description: cancelled } } }\n",
          '',
        ),
      );
      const report = await harness.systems.discover();
      assert.deepEqual(
        report.contractsChanged.map((change) => change.contractId),
        ['reservation-api'],
      );

      const after = harness.systems.consumers('reservation-api');
      assert.equal(after.contract.version, '2.0.0');
      assert.notEqual(after.contract.contentHash, before.contract.contentHash);
      assert.deepEqual(
        after.versions.map((version) => version.version),
        ['1.2.0', '2.0.0'],
      );
      assert.deepEqual(
        after.consumers.map((c) => [c.componentId, c.repositoryId, c.status]),
        [
          ['bff-app', 'bff', 'verified'],
          ['web-ui', 'frontend', 'inferred'],
        ],
      );
      // Known consumers are never presented as all consumers.
      assert.equal(after.coverage.level, 'partial');
      assert.equal(after.externalConsumers, 'unknown');
      assert.equal(harness.audit({ types: ['contract.changed'] }).length, 2);
    }));

  it('derives independent read / write / verify sets and reports what lies outside the task scope', () =>
    using(async ({ harness, write }) => {
      const { task } = await harness.createTask({
        objective: 'change the reservation contract',
        write: ['core'],
        verify: ['core', 'bff'],
      });
      write('core', 'openapi/reservations.yaml', OPENAPI.replace('version: 1.2.0', 'version: 1.3.0'));
      const impact = await harness.systems.impact(task.id);

      assert.deepEqual(impact.changedRepositories, ['core']);
      assert.deepEqual(
        impact.affectedContracts.map((c) => [c.contractId, c.version]),
        [['reservation-api', '1.3.0']],
      );
      assert.deepEqual(
        impact.consumers.map((c) => [c.componentId, c.status, c.evidence]),
        [
          ['bff-app', 'verified', ['declared', 'inferred']],
          ['web-ui', 'inferred', ['inferred']],
        ],
      );
      assert.deepEqual(impact.repositories, {
        read: [],
        write: ['core'],
        verify: ['bff', 'core', 'frontend'],
      });
      // frontend must be verified but is not in the task scope: reported, not added.
      assert.deepEqual(impact.outsideScope, { write: [], verify: ['frontend'] });
      assert.deepEqual(harness.getTask(task.id).contract.scope.verify, ['core', 'bff']);
      assert.match(impact.unknownDependencies.join(' | '), /private \(not authorized for indexing\)/);
      assert.match(impact.unknownDependencies.join(' | '), /outside this workspace/);
    }));

  it('a change to a shared library reaches its dependents; a change in one monorepo component stays there', () =>
    using(async ({ harness, write }) => {
      const shared = await harness.createTask({ objective: 'fix the formatter', write: ['shared'] });
      write(
        'shared',
        'src/index.ts',
        'export const format = (value: string) => value.trim().toLowerCase();\n',
      );
      const wide = await harness.systems.impact(shared.task.id);
      assert.deepEqual(wide.affectedComponents, ['shared-lib']);
      assert.deepEqual(wide.repositories.verify, ['bff', 'frontend', 'mono', 'shared']);
      assert.deepEqual(wide.affectedContracts, []);

      const mono = await harness.createTask({ objective: 'fix package b', write: ['mono'] });
      write('mono', 'packages/b/index.ts', 'export const b = 3;\n');
      const local = await harness.systems.impact(mono.task.id);
      assert.deepEqual(local.affectedComponents, ['mono-b']);
      assert.deepEqual(local.repositories, { read: [], write: ['mono'], verify: ['mono'] });

      // The dependency direction is read, not verified: mono-a depends on shared-lib.
      write('mono', 'packages/a/index.ts', 'export const a = 2;\n');
      assert.deepEqual((await harness.systems.impact(mono.task.id)).repositories.read, ['shared']);
    }));

  it('one repository works with the same contract as six (fast path)', async () => {
    const parent = tempDir();
    const stateDir = tempDir();
    try {
      const repository = await makeRepository(parent, 'library');
      const harness = await createHarness({
        cwd: repository,
        env: { ...process.env, HDP_STATE_DIR: stateDir },
      });
      harness.grantRepositoryAccess('library', ['write', 'index']);
      const report = await harness.systems.discover();
      assert.deepEqual(
        [report.reindexed, report.relationships, report.coverage.level],
        [['library'], 0, 'complete'],
      );
      const { task } = await harness.createTask({ objective: 'fix the bug', write: ['library'] });
      writeFileSync(join(repository, 'README.md'), '# changed\n');
      const impact = await harness.systems.impact(task.id);
      assert.deepEqual(impact.repositories, { read: [], write: ['library'], verify: ['library'] });
      assert.deepEqual(impact.unknownDependencies, []);
      harness.close();
    } finally {
      cleanup(parent, stateDir);
    }
  });
});

describe('snapshots of several repositories', () => {
  it('restores the exact composition and reports what it cannot reproduce', () =>
    using(async ({ harness, write, repo }) => {
      await harness.systems.discover();
      const { snapshot } = await harness.createSnapshot({ repositoryIds: ['core', 'bff'] });
      assert.equal(snapshot.kind, 'baseline');
      assert.equal(snapshot.graphHash, harness.systems.graph().hash);
      assert.deepEqual(Object.keys(snapshot.contractDigests), ['reservation-api']);

      // Both repositories move on after the snapshot.
      write('core', 'src/server.ts', 'export const routes = [1];\n');
      write('bff', 'src/client.ts', 'export const changed = true;\n');
      const destination = join(tempDir(), 'restored');
      const restored = await harness.systems.restoreSnapshot(snapshot.id, destination);
      assert.deepEqual(restored.restored.map((item) => item.repositoryId).sort(), ['bff', 'core']);
      assert.equal(
        readFileSync(join(destination, 'core/src/server.ts'), 'utf8'),
        'export const routes = [];\n',
      );

      // Exact: the restored content hashes to what the snapshot recorded.
      const provider = new GitRepositoryProvider();
      for (const id of ['core', 'bff']) {
        const files = (await provider.listFiles(repo(id))).filter((file) =>
          existsSync(join(destination, id, file)),
        );
        await git(repo(id), 'stash', '-q');
        const committed = await provider.listFiles(repo(id));
        await git(repo(id), 'stash', 'pop', '-q');
        assert.deepEqual(files, committed);
        assert.equal(
          await digestFiles(join(destination, id), committed),
          snapshot.repositories[id]?.treeDigest,
        );
      }
      rmSync(destination, { recursive: true });

      // A snapshot of uncommitted content cannot be reproduced from a commit.
      const dirty = await harness.createSnapshot({ repositoryIds: ['core', 'bff'], kind: 'candidate' });
      assert.notEqual(dirty.snapshot.snapshotHash, snapshot.snapshotHash);
      const partial = await harness.systems.restoreSnapshot(dirty.snapshot.id, join(tempDir(), 'restored'));
      assert.deepEqual(partial.restored, []);
      assert.equal(partial.notRestored.length, 2);
      assert.match(partial.notRestored[0]?.reason ?? '', /uncommitted content/);
    }));

  it('a change in one repository invalidates the evidence of that repository only (SYS-007)', () =>
    using(async ({ harness, write }) => {
      harness.assurance.approveProfile('core');
      harness.assurance.approveProfile('bff');
      const { task } = await harness.createTask({
        specification: {
          objective: 'cancel a reservation',
          requirements: [],
          invariants: [],
          acceptance: [
            {
              id: 'AC-001',
              behavior: 'Cancelling works end to end.',
              verification: ['unit'],
              mandatory: true,
            },
          ],
          scope: { read: [], write: ['core'], verify: ['core', 'bff'], allowedPaths: {} },
          protectedPaths: {},
        },
      });
      const report = await harness.assurance.verify(task.id);
      assert.equal(report.status, 'passed');
      assert.deepEqual(Object.keys(report.candidates), ['bff', 'core']);
      assert.equal((await harness.assurance.evidence(task.id)).current, true);

      write('core', 'src/server.ts', 'export const routes = [2];\n');
      const stale = await harness.assurance.evidence(task.id);
      assert.deepEqual(stale.staleReasons, ['core: its content changed after it was verified']);

      // The consumer breaks: the task is not verified even though the provider passes.
      write('bff', 'BROKEN', '');
      const second = await harness.assurance.verify(task.id);
      assert.equal(second.status, 'failed');
      // bff is verify-only for this task, so changing it is also out of scope.
      assert.deepEqual(
        second.results.filter((r) => r.status === 'failed').map((r) => [r.policyId, r.repositoryId]),
        [
          ['SCOPE-001', 'bff'],
          ['unit', 'bff'],
          ['DONE-001', undefined],
        ],
      );
      assert.equal(second.candidates.core?.treeDigest === report.candidates.core?.treeDigest, false);
    }));
});

describe('workspace lock and on-demand materialization', () => {
  it('locks the commits references resolve to and reports drift', () =>
    using(async ({ harness, write, commit, root }) => {
      assert.deepEqual(await harness.systems.lockStatus(), { locked: false, drift: [] });
      const { lock, path } = await harness.systems.lock();
      assert.equal(existsSync(path), true);
      assert.match(lock.repositories.core?.commitOid ?? '', /^[0-9a-f]{40}$/);
      assert.deepEqual(await harness.systems.lockStatus(), { locked: true, drift: [] });

      write('core', 'src/server.ts', 'export const routes = [3];\n');
      await commit('core');
      const drift = (await harness.systems.lockStatus()).drift;
      assert.equal(drift.length, 1);
      assert.match(drift[0] ?? '', /^core: locked at [0-9a-f]{12}, now at [0-9a-f]{12}$/);
      assert.equal(parse(readFileSync(join(root, 'workspace.lock'), 'utf8')).lockVersion, 1);
    }));

  it('a registered repository is fetched only on demand and only with its own permission', () =>
    using(async ({ harness, root, env }) => {
      // A source repository that exists elsewhere; the workspace only registers it.
      const origin = await makeRepository(tempDir(), 'infra-origin');
      writeFileSync(join(origin, 'charts.yaml'), 'chart: 1\n');
      for (const dir of ['charts', 'scripts']) {
        writeFileSync(join(origin, `${dir}.txt`), dir);
      }
      await git(origin, 'add', '-A');
      await git(origin, 'commit', '-q', '-m', 'content');

      const path = join(root, 'workspace.yaml');
      const manifest = parse(readFileSync(path, 'utf8'));
      manifest.repositories.push({ id: 'infra', path: './repos/infra', source: origin, revision: 'main' });
      writeFileSync(path, stringify(manifest));
      harness.close();
      const reopened = await createHarness({ cwd: root, env });
      try {
        const infra = () => reopened.inspectWorkspace().repositories.find((r) => r.id === 'infra');
        assert.equal(infra()?.materialized, false);

        // Work on other repositories does not need it.
        const { task } = await reopened.createTask({ objective: 'fix the bug', write: ['mono'] });
        assert.equal(task.assessment.repositoryScopeTier, 1);
        // A library that belongs to two systems is a different matter: several systems, R5.
        const shared = await reopened.createTask({ objective: 'fix the bug', write: ['shared'] });
        assert.deepEqual(
          [shared.task.assessment.repositoryScopeTier, shared.task.contract.systemIds],
          [5, ['scheduling', 'tooling']],
        );
        assert.equal(existsSync(join(root, 'repos/infra')), false);

        await assert.rejects(
          reopened.systems.materialize('infra'),
          (error: unknown) => error instanceof HdpError && error.code === 'authorization-denied',
        );
        reopened.grantRepositoryAccess('infra', 'read');
        await assert.rejects(
          reopened.systems.materialize('infra'),
          (error: unknown) => error instanceof HdpError && error.code === 'authorization-denied',
          'read does not authorize fetching',
        );

        reopened.grantRepositoryAccess('infra', 'materialize');
        const result = await reopened.systems.materialize('infra');
        assert.equal(result.commitOid, await git(origin, 'rev-parse', 'HEAD'));
        assert.deepEqual([infra()?.materialized, infra()?.lifecycle], [true, 'materialized']);
        assert.equal(readFileSync(join(root, 'repos/infra/charts.yaml'), 'utf8'), 'chart: 1\n');
        await assert.rejects(
          reopened.systems.materialize('infra'),
          (error: unknown) => error instanceof HdpError && error.code === 'conflict',
        );
      } finally {
        reopened.close();
      }
    }));
});

describe('system commands through the CLI', () => {
  it('discovers, lists consumers and reports impact', () =>
    using(async ({ harness, root, env, write }) => {
      const { task } = await harness.createTask({
        objective: 'change the reservation contract',
        write: ['core'],
      });
      harness.close();
      const hdp = (...args: string[]) => runCli([...args, '--json'], { cwd: root, env });
      const discover = await hdp('system', 'discover');
      assert.deepEqual([discover.code, discover.json.coverage.level], [0, 'partial']);
      const consumers = await hdp('contracts', 'consumers', 'reservation-api');
      assert.deepEqual(
        consumers.json.consumers.map((c: { componentId: string }) => c.componentId),
        ['bff-app', 'web-ui'],
      );
      assert.equal((await hdp('contracts', 'consumers', 'nonexistent')).code, 2);

      write('core', 'openapi/reservations.yaml', OPENAPI.replace('1.2.0', '1.2.1'));
      const impact = await hdp('system', 'impact', task.id);
      assert.deepEqual(impact.json.outsideScope.verify, ['bff', 'frontend']);
      const text = await runCli(['system', 'impact', task.id], { cwd: root, env });
      assert.match(text.stdout, /the scope is not widened automatically/);
      assert.match(
        (await runCli(['system', 'graph'], { cwd: root, env })).stdout,
        /web-ui\s+consumes-api\s+core-service\s+reservation-api\s+inferred/,
      );
      assert.equal((await hdp('repo', 'grant', 'private', '--access', 'index,read')).json.access.length, 2);
    }));
});
