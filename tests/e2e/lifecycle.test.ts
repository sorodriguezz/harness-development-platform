// Definition of Done of MVP 10 (spec §23.2): a shared advisory identifies the known affected
// repositories without a model call per repository; a safe update is proposed and checks the
// graph and compatibility; a failed canary blocks expansion; a vulnerable or unsupported
// version is rejected by policy; exceptions expire; a local task does not update everything;
// nothing is merged or deployed by default.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parse, stringify } from 'yaml';
import { HdpError } from '../../core/contracts/index.ts';
import {
  ADVISORY,
  type LifecycleOptions,
  type LifecycleWorkspace,
  makeLifecycleWorkspace,
  RECIPE,
} from '../support/lifecycle-workspace.ts';

const LIMITER = { ecosystem: 'npm', name: 'rate-limiter' };
const REASON = 'the fix is scheduled for the next release';
const READABLE = ['billing', 'gateway', 'ledger', 'legacy', 'orders', 'reports', 'tooling', 'unlocked'];
const EVERY = [...READABLE, 'private'];

async function using(options: LifecycleOptions, body: (workspace: LifecycleWorkspace) => Promise<void>) {
  const workspace = await makeLifecycleWorkspace(options);
  try {
    await body(workspace);
  } finally {
    workspace.dispose();
  }
}

const rejects = (code: string, message?: RegExp) => (error: unknown) =>
  error instanceof HdpError && error.code === code && (!message || message.test(error.message));

const issuesOf = (error: unknown) => ((error as HdpError).details?.issues ?? []) as string[];

/** Head, status and branches of every repository: what must not change unless stated. */
async function stateOf(workspace: LifecycleWorkspace) {
  const state: Record<string, { head: string; status: string; branches: string[] }> = {};
  for (const id of EVERY)
    state[id] = {
      head: await workspace.head(id),
      status: await workspace.status(id),
      branches: await workspace.branches(id),
    };
  return state;
}

const withRecipe = async (workspace: LifecycleWorkspace) => {
  workspace.workspaceFile('.harness/recipes/rate-limiter.yaml', stringify(RECIPE));
  return workspace.reopen();
};

describe('MVP 10 — a shared advisory identifies the affected repositories without a model', () => {
  it('crosses the advisory with the dependency graph: no source is asked and no model is called', () =>
    using({}, async (workspace) => {
      const { harness, source, provider } = workspace;
      const impact = harness.lifecycle.impact(ADVISORY);

      // Four declare the vulnerable version and one gets it through another package.
      assert.deepEqual(impact.affectedRepositories, ['billing', 'gateway', 'legacy', 'orders', 'tooling']);
      assert.deepEqual(
        impact.affected.find((use) => use.repository === 'tooling'),
        {
          repository: 'tooling',
          version: '2.8.4',
          range: null,
          relationship: 'transitive',
          scope: 'runtime',
        },
      );
      // Already on the fixed version: not affected. No lockfile: not known, which is not "clear".
      assert.deepEqual(
        impact.notAffected.map((use) => [use.repository, use.version]),
        [['reports', '2.8.5']],
      );
      assert.deepEqual(
        impact.unknown.map((use) => [use.repository, use.version, use.range]),
        [['unlocked', null, '^2.8.0']],
      );
      // What this person may not read is named, not silently left out.
      assert.deepEqual(impact.notCovered, [{ repositoryId: 'private', reason: 'no permission to read it' }]);
      assert.deepEqual(impact.repositoriesExamined, READABLE);

      assert.equal(impact.sourceQueries, 0);
      assert.equal(impact.modelCalls, 0);
      assert.deepEqual(source.calls, { registry: 0, advisories: 0 });
      assert.equal(provider.calls, 0);
      assert.equal(harness.listTasks().length, 0);

      const [event] = harness.audit({ types: ['technology.impact-assessed'] });
      assert.deepEqual(event?.payload, {
        advisory: ADVISORY.id,
        package: 'npm:rate-limiter',
        affected: ['billing', 'gateway', 'legacy', 'orders', 'tooling'],
        unknown: ['unlocked'],
        notCovered: ['private'],
      });
    }));

  it('works without any network: the answer comes from what the repositories declare', () =>
    using({ mode: 'offline' }, async ({ harness, source }) => {
      const impact = harness.lifecycle.impact(ADVISORY);
      assert.deepEqual(impact.affectedRepositories, ['billing', 'gateway', 'legacy', 'orders', 'tooling']);
      assert.deepEqual(source.calls, { registry: 0, advisories: 0 });
    }));

  it('a system scan asks once per distinct package version, not once per repository', () =>
    using({}, async ({ harness, source, provider }) => {
      const scan = await harness.lifecycle.scanSystem();
      // Five repositories resolve rate-limiter@2.8.4; it is asked about once.
      assert.equal(scan.distinctVersions, 6);
      assert.equal(scan.sourceQueries, 6);
      assert.deepEqual(source.calls, { registry: 0, advisories: 6 });
      assert.deepEqual(
        scan.advisories.map((item) => [item.id, item.packages, item.repositories]),
        [
          [
            ADVISORY.id,
            ['pkg:npm/rate-limiter@2.8.4'],
            ['billing', 'gateway', 'legacy', 'orders', 'tooling'],
          ],
        ],
      );
      assert.deepEqual(scan.counts, { affected: 1, 'no-known-vulnerabilities': 5, unknown: 0, stale: 0 });
      // A repository without a lockfile and one that cannot be read: the answer says so.
      assert.match(scan.statement, /^incomplete/);
      assert.doesNotMatch(JSON.stringify(scan), /"safe"|is safe/);

      // Evidence that is still current is not asked for again.
      const again = await harness.lifecycle.scanSystem();
      assert.equal(again.sourceQueries, 0);
      assert.deepEqual(again.advisories, scan.advisories);
      assert.equal(provider.calls, 0);
    }));

  it('when the advisory source is down, nothing is reported as clear', () =>
    using({}, async ({ harness, source }) => {
      source.down.advisories = true;
      const scan = await harness.lifecycle.scanSystem();
      assert.deepEqual(scan.counts, { affected: 0, 'no-known-vulnerabilities': 0, unknown: 6, stale: 0 });
      assert.match(scan.statement, /^incomplete/);
      assert.ok(scan.unknownReasons.length > 0);
      // The graph does not need the source: an advisory stated by a person is still answered.
      assert.equal(harness.lifecycle.impact(ADVISORY).affectedRepositories.length, 5);
    }));

  it('the dependency graph shows version skew and who uses a package', () =>
    using({}, async ({ harness }) => {
      const graph = harness.lifecycle.graph();
      assert.ok(!('uses' in graph));
      assert.deepEqual(
        graph.skew.map((item) => [item.package, item.versions]),
        [['npm:rate-limiter', ['2.8.4', '2.8.5']]],
      );
      assert.deepEqual(graph.notCovered, [{ repositoryId: 'private', reason: 'no permission to read it' }]);
      const one = harness.lifecycle.graph(LIMITER);
      assert.ok('uses' in one);
      assert.deepEqual(one.repositories, [
        'billing',
        'gateway',
        'legacy',
        'orders',
        'reports',
        'tooling',
        'unlocked',
      ]);
      assert.throws(
        () => harness.lifecycle.graph({ ecosystem: 'npm', name: 'left-pad' }),
        rejects('not-found'),
      );
    }));

  it('the system SBOM is CycloneDX, reproducible, and states what it does not cover', () =>
    using({}, async ({ harness, source, provider }) => {
      const sbom = await harness.lifecycle.sbom({ reproducible: true });
      assert.equal(sbom.bomFormat, 'CycloneDX');
      assert.equal(sbom.specVersion, '1.6');
      const property = (name: string) =>
        sbom.metadata.properties.filter((item) => item.name === name).map((item) => item.value);
      assert.deepEqual(property('hdp:completeness'), ['incomplete']);
      assert.deepEqual(property('hdp:not-covered'), ['private: no permission to read it']);
      assert.deepEqual(property('hdp:dependency-edges'), ['repository-to-direct-only']);

      const applications = sbom.components.filter((component) => component.type === 'application');
      assert.deepEqual(
        applications.map((component) => component.name),
        READABLE,
      );
      // It is an inventory of source, and each repository says so.
      for (const application of applications)
        assert.ok(
          application.properties?.some(
            (item) => item.name === 'hdp:evidence-level' && item.value === 'source',
          ),
        );
      const coverage = (name: string) =>
        applications
          .find((component) => component.name === name)
          ?.properties?.find((item) => item.name === 'hdp:coverage')?.value;
      assert.equal(coverage('orders'), 'resolved');
      assert.notEqual(coverage('unlocked'), 'resolved');
      assert.ok(
        sbom.components.some(
          (component) => 'purl' in component && component.purl === 'pkg:npm/rate-limiter@2.8.4',
        ),
      );
      assert.ok(!JSON.stringify(sbom).includes('repository:private'));

      // Same repositories, same document; a dated one differs only in its date.
      assert.deepEqual(await harness.lifecycle.sbom({ reproducible: true }), sbom);
      const dated = await harness.lifecycle.sbom();
      assert.equal(dated.metadata.timestamp, '2026-12-01T12:00:00.000Z');
      assert.equal(dated.serialNumber, sbom.serialNumber);

      const single = await harness.lifecycle.sbom({ repositoryId: 'orders', reproducible: true });
      assert.deepEqual(
        single.metadata.properties.find((item) => item.name === 'hdp:completeness')?.value,
        'resolved',
      );
      await assert.rejects(harness.lifecycle.sbom({ repositoryId: 'private' }), rejects('not-found'));

      assert.deepEqual(source.calls, { registry: 0, advisories: 0 });
      assert.equal(provider.calls, 0);
      // Three of the system and one of a repository; the refused one left no document.
      assert.equal(harness.audit({ types: ['sbom.generated'] }).length, 4);
    }));

  it('the CLI answers the same question with an exit code a pipeline can use', () =>
    using({}, async (workspace) => {
      workspace.close();
      const impact = await workspace.hdp([
        'security',
        'impact',
        '--id',
        ADVISORY.id,
        '--package',
        'rate-limiter',
        '--vulnerable',
        ADVISORY.vulnerable,
        '--json',
      ]);
      assert.equal(impact.code, 9, impact.stderr);
      assert.deepEqual(impact.json.affectedRepositories, [
        'billing',
        'gateway',
        'legacy',
        'orders',
        'tooling',
      ]);
      assert.deepEqual([impact.json.sourceQueries, impact.json.modelCalls], [0, 0]);

      // An advisory that affects nothing the system resolves.
      const none = await workspace.hdp([
        'security',
        'impact',
        '--id',
        'GHSA-none',
        '--package',
        'clean-lib',
        '--vulnerable',
        '<0.5.0',
        '--json',
      ]);
      assert.equal(none.code, 0, none.stderr);
      assert.deepEqual(none.json.affectedRepositories, []);

      const sbom = await workspace.hdp(['sbom', 'generate', '--reproducible', '--output', 'sbom.json']);
      assert.equal(sbom.code, 0, sbom.stderr);
      assert.match(sbom.stdout, /completeness\s+incomplete/);
      assert.match(sbom.stdout, /private: no permission to read it/);
    }));
});

describe('MVP 10 — a safe update is proposed, checking the graph and compatibility', () => {
  it('proposes the version that fixes the advisory and is itself acceptable', () =>
    using({}, async ({ harness, provider }) => {
      const found = await harness.lifecycle.discoverUpgrades();
      const limiter = found.findings.find((finding) => finding.name === 'rate-limiter');
      assert.ok(limiter);
      // 2.8.6 was published yesterday, 2.9.0 has an advisory of its own, 3.0.0 is a major.
      assert.equal(limiter.target, '2.8.5');
      assert.equal(limiter.kind, 'patch');
      assert.equal(limiter.tierHint, 'T0–T1');
      assert.equal(limiter.severity, 'high');
      assert.equal(limiter.migrationAvailable, '3.0.0');
      assert.deepEqual(limiter.reasons, [{ reason: 'vulnerable', versions: ['2.8.4'], detail: ADVISORY.id }]);
      // A package that arrives through another one is not proposed: it moves with that one.
      assert.deepEqual(limiter.transitiveOnly, ['tooling']);
      assert.ok(!limiter.repositories.includes('tooling'));
      // The most urgent finding comes first.
      assert.equal(found.findings[0]?.name, 'rate-limiter');

      // Deprecated with nothing to move to: said, not invented.
      const http = found.findings.find((finding) => finding.name === 'old-http');
      assert.equal(http?.target, undefined);
      assert.match(http?.blocked ?? '', /no version can be proposed/);
      // A release line past its end of life is a reason of its own. Leaving it means crossing
      // a major: that is a migration, named as such, not a version slipped into a proposal.
      const framework = found.findings.find((finding) => finding.name === 'old-framework');
      assert.deepEqual(framework?.reasons, [
        {
          reason: 'end-of-life',
          versions: ['1.4.0'],
          detail: 'npm:old-framework 1 reached end of life on 2025-06-30',
        },
      ]);
      assert.equal(framework?.target, undefined);
      assert.equal(framework?.migrationAvailable, '2.1.0');
      assert.match(framework?.blocked ?? '', /requires a migration \(major change from 1\.4\.0\)/);
      // Vulnerable first, then unsupported, then deprecated, then merely old.
      assert.deepEqual(
        found.findings.map((finding) => finding.name),
        ['rate-limiter', 'old-framework', 'old-http', 'clean-lib'],
      );
      assert.deepEqual(
        found.findings.at(-1)?.reasons.map((reason) => reason.reason),
        ['outdated'],
      );

      assert.equal(found.modelCalls, 0);
      assert.equal(provider.calls, 0);
      assert.deepEqual(found.notCovered, [{ repositoryId: 'private', reason: 'no permission to read it' }]);
    }));

  it('offline, with no cached evidence, nothing is proposed and nothing is called up to date', () =>
    using({ mode: 'offline' }, async ({ harness, source }) => {
      const found = await harness.lifecycle.discoverUpgrades();
      assert.deepEqual(source.calls, { registry: 0, advisories: 0 });
      assert.ok(found.withoutEvidence > 0);
      assert.ok(found.findings.every((finding) => finding.target === undefined));
    }));

  it('the plan checks each repository against the target and leaves out what cannot take it', () =>
    using({}, async (workspace) => {
      const { harness } = workspace;
      const before = await stateOf(workspace);
      const plan = await harness.lifecycle.planUpgrade({ package: LIMITER, advisory: ADVISORY });

      assert.equal(plan.subject.version, '2.8.5');
      assert.equal(plan.status, 'planned');
      assert.deepEqual(plan.cohorts, [
        { name: 'canary', repositories: ['orders'] },
        { name: 'wave-1', repositories: ['billing', 'gateway'] },
      ]);
      const excluded = Object.fromEntries(plan.excluded.map((item) => [item.repositoryId, item.reason]));
      assert.deepEqual(Object.keys(excluded).sort(), ['legacy', 'private', 'reports', 'tooling', 'unlocked']);
      // Compatibility: the fixed version needs a runtime this repository does not run.
      assert.match(excluded.legacy ?? '', /incompatible runtime: needs node >=18, the project runs 16/);
      assert.match(excluded.reports ?? '', /already resolves 2\.8\.5/);
      assert.match(excluded.tooling ?? '', /only through another package/);
      assert.match(excluded.unlocked ?? '', /no lockfile/);
      assert.match(excluded.private ?? '', /no permission to read it/);

      // Planning changes nothing and creates no task.
      assert.deepEqual(await stateOf(workspace), before);
      assert.equal(harness.listTasks().length, 0);
    }));

  it('a target that is itself vulnerable, or that no repository can take, is not planned', () =>
    using({}, async ({ harness }) => {
      await assert.rejects(
        harness.lifecycle.planUpgrade({ package: { ...LIMITER, version: '2.8.4' }, advisory: ADVISORY }),
        rejects('governance-rejected', /is itself in the range GHSA-test-0001 affects/),
      );
      // 2.9.0 is outside that range, but has an advisory of its own.
      await assert.rejects(
        harness.lifecycle.planUpgrade({ package: { ...LIMITER, version: '2.9.0' } }),
        (error: unknown) =>
          rejects('governance-rejected', /no repository can take rate-limiter@2\.9\.0/)(error) &&
          issuesOf(error).some((issue) => /orders: .*known vulnerabilities: GHSA-test-0002/.test(issue)),
      );
      await assert.rejects(
        harness.lifecycle.planUpgrade({ package: { ecosystem: 'npm', name: 'left-pad' } }),
        rejects('not-found'),
      );
      assert.equal(harness.lifecycle.batches().length, 0);
    }));

  it('each repository is changed in an isolated copy and verified with its own checks, without a model', () =>
    using({ cohortSize: 1 }, async (workspace) => {
      const harness = await withRecipe(workspace);
      const before = await stateOf(workspace);
      const plan = await harness.lifecycle.planUpgrade({ package: LIMITER, advisory: ADVISORY });
      assert.equal(plan.recipe, 'rate-limiter-create');
      assert.deepEqual(
        plan.cohorts.map((cohort) => [cohort.name, cohort.repositories]),
        [
          ['canary', ['orders']],
          ['wave-1', ['billing']],
          ['wave-2', ['gateway']],
        ],
      );

      const canary = await harness.lifecycle.applyNext(plan.id);
      assert.deepEqual([canary.cohort, canary.batch.status], ['canary', 'in_progress']);
      assert.deepEqual(
        canary.batch.items.map((item) => [item.repositoryId, item.status]),
        [
          ['orders', 'verified'],
          ['billing', 'pending'],
          ['gateway', 'pending'],
        ],
      );
      const first = canary.results[0];
      assert.deepEqual(first?.changedFiles, ['package-lock.json', 'package.json']);
      assert.equal(first?.baselineCommitOid, before.orders?.head);
      assert.match(first?.candidateDigest ?? '', /^sha256:/);

      // The verdict is the engine's, on the exact candidate, and the dependency gate saw it.
      const report = (await harness.assurance.evidence(first?.taskId ?? '')).report;
      assert.ok(report);
      assert.equal(report.id, first?.verificationId);
      assert.equal(report.status, 'passed');
      assert.equal(report.candidates.orders?.treeDigest, first?.candidateDigest);
      assert.equal(report.results.find((result) => result.policyId === 'TECH-DEPS')?.status, 'passed');

      assert.equal((await harness.lifecycle.applyNext(plan.id)).cohort, 'wave-1');
      const last = await harness.lifecycle.applyNext(plan.id);
      assert.deepEqual([last.cohort, last.batch.status], ['wave-2', 'verified']);
      // The recipe rewrote the call the new version removed; without it this repository fails.
      assert.deepEqual(last.results[0]?.changedFiles, ['package-lock.json', 'package.json', 'src/limits.ts']);
      assert.match(
        harness.lifecycle.patches(plan.id).gateway ?? '',
        /\+export const limiter = rateLimiter\.create\(/,
      );
      assert.deepEqual((await harness.lifecycle.applyNext(plan.id)).cohort, null);

      // One deterministic task per repository: tier 0, no tokens, no model call.
      const tasks = harness.listTasks();
      assert.equal(tasks.length, 3);
      for (const task of tasks) {
        assert.equal(task.assessment.tier, 0);
        assert.equal(task.contract.category, 'maintenance-batch');
        assert.equal(harness.budget(task.id).consumedTokens, 0);
      }
      assert.equal(workspace.provider.calls, 0);

      // Nothing has reached any repository yet.
      assert.deepEqual(await stateOf(workspace), before);
    }));
});

describe('MVP 10 — a failed canary blocks expansion', () => {
  it('nothing else is attempted while the canary has not passed', () =>
    using({ canary: ['gateway'] }, async (workspace) => {
      const { harness } = workspace;
      const before = await stateOf(workspace);
      const plan = await harness.lifecycle.planUpgrade({ package: LIMITER, advisory: ADVISORY });
      assert.deepEqual(plan.cohorts, [
        { name: 'canary', repositories: ['gateway'] },
        { name: 'wave-1', repositories: ['billing', 'orders'] },
      ]);

      // gateway still calls what 2.8.5 removed: its own check fails on the candidate.
      const canary = await harness.lifecycle.applyNext(plan.id);
      assert.equal(canary.batch.status, 'blocked');
      assert.equal(canary.batch.blockedReason, 'gateway (canary): failed');
      assert.deepEqual(
        canary.batch.items.map((item) => [item.repositoryId, item.status]),
        [
          ['gateway', 'failed'],
          ['billing', 'pending'],
          ['orders', 'pending'],
        ],
      );
      assert.match(canary.results[0]?.detail ?? '', /verification failed: unit failed/);
      assert.equal(canary.results[0]?.followUp, 'a migration task for this repository');
      // A failed candidate has no patch to deliver.
      assert.equal(canary.results[0]?.patchRef, undefined);
      assert.deepEqual(harness.lifecycle.patches(plan.id), {});

      // Asking again does not move on to the next cohort.
      await assert.rejects(
        harness.lifecycle.applyNext(plan.id),
        (error: unknown) =>
          rejects('conflict', /does not expand: cohort canary has repositories that did not pass/)(error) &&
          issuesOf(error).some((issue) => issue.startsWith('gateway (failed)')),
      );
      // The other repositories were never touched: no task, no copy, no change.
      assert.deepEqual(
        harness.listTasks().map((task) => task.contract.scope.write),
        [['gateway']],
      );
      assert.deepEqual(await stateOf(workspace), before);

      // A canary is not skipped, and a blocked batch is not delivered.
      assert.throws(
        () => harness.lifecycle.skip(plan.id, 'gateway', 'it always fails, leave it out'),
        rejects('governance-rejected', /a canary that does not pass stops the batch/),
      );
      await assert.rejects(harness.lifecycle.deliver(plan.id), rejects('conflict', /is blocked/));
      assert.deepEqual(await stateOf(workspace), before);

      assert.deepEqual(
        harness
          .audit({ types: ['batch.planned', 'batch.cohort-applied', 'batch.blocked'] })
          .map((event) => event.type),
        ['batch.planned', 'batch.cohort-applied', 'batch.blocked'],
      );

      // Retrying runs the canary again, and only the canary.
      harness.lifecycle.retry(plan.id, 'gateway');
      const retried = await harness.lifecycle.applyNext(plan.id);
      assert.deepEqual([retried.cohort, retried.batch.status], ['canary', 'blocked']);
      assert.deepEqual(
        retried.batch.items.map((item) => item.status),
        ['failed', 'pending', 'pending'],
      );
      assert.equal(harness.lifecycle.abandon(plan.id).status, 'abandoned');
      await assert.rejects(harness.lifecycle.applyNext(plan.id), rejects('conflict'));
    }));

  it('a later cohort that fails also stops the batch, until a person leaves that repository out', () =>
    using({ cohortSize: 1 }, async (workspace) => {
      const { harness } = workspace;
      const plan = await harness.lifecycle.planUpgrade({ package: LIMITER, advisory: ADVISORY });
      await harness.lifecycle.applyNext(plan.id);
      await harness.lifecycle.applyNext(plan.id);
      const last = await harness.lifecycle.applyNext(plan.id);
      assert.deepEqual([last.cohort, last.batch.status], ['wave-2', 'blocked']);
      await assert.rejects(harness.lifecycle.deliver(plan.id), rejects('conflict', /is blocked/));

      assert.throws(() => harness.lifecycle.skip(plan.id, 'gateway', 'no'), rejects('usage'));
      assert.throws(
        () => harness.lifecycle.skip(plan.id, 'orders', 'it already passed, nothing to skip'),
        rejects('governance-rejected'),
      );
      const skipped = harness.lifecycle.skip(plan.id, 'gateway', 'needs a migration of its own');
      assert.equal(skipped.status, 'verified');
      const gateway = skipped.items.find((item) => item.repositoryId === 'gateway');
      assert.equal(gateway?.status, 'skipped');
      assert.match(gateway?.detail ?? '', /needs a migration of its own \(skipped by user:.*it had failed/);
      assert.equal(gateway?.followUp, 'a task of its own for this repository');

      const delivery = await harness.lifecycle.deliver(plan.id);
      assert.deepEqual(delivery.delivered, ['orders', 'billing']);
      assert.equal(await workspace.status('gateway'), '');
    }));

  it('planning a batch and accepting a vulnerability are decisions of a person, on record', () =>
    using({}, async ({ harness }) => {
      // The kernel refuses both actions to any agent (core/kernel/kernel.test.ts). Here: the
      // use cases ask the kernel as the person, and the decision is in the journal.
      const plan = await harness.lifecycle.planUpgrade({ package: LIMITER, advisory: ADVISORY });
      assert.equal(plan.createdBy, harness.user);
      harness.lifecycle.approveException({
        package: { ...LIMITER, version: '2.8.4' },
        advisories: [ADVISORY.id],
        reason: REASON,
        expiresAt: '2026-12-11T12:00:00.000Z',
      });
      const decisions = harness
        .audit({ types: ['authorization.allowed'] })
        .filter((event) => ['batch.manage', 'dependency.except'].includes(String(event.payload.action)));
      assert.deepEqual(
        decisions.map((event) => [event.principalId, event.payload.action, event.payload.resource]),
        [
          [harness.user, 'batch.manage', 'package:npm/rate-limiter'],
          [harness.user, 'dependency.except', 'package:npm/rate-limiter'],
        ],
      );
      // The only thing denied to this person was reading the repository they have no access to.
      assert.deepEqual(
        [
          ...new Set(
            harness.audit({ types: ['authorization.denied'] }).map((event) => event.payload.resource),
          ),
        ],
        ['repository:private'],
      );
    }));
});

describe('MVP 10 — a vulnerable or unsupported version is rejected by policy', () => {
  it('a version with a known vulnerability is rejected', () =>
    using({}, async ({ harness }) => {
      const decision = await harness.technology.evaluateDependency(
        { ...LIMITER, version: '2.8.4' },
        'orders',
      );
      assert.equal(decision.status, 'rejected');
      assert.deepEqual(decision.reasons, [`known vulnerabilities: ${ADVISORY.id}`]);
    }));

  it('a version whose release line is past its end of life is rejected as unsupported', () =>
    using({}, async ({ harness }) => {
      const old = await harness.technology.evaluateDependency(
        { ecosystem: 'npm', name: 'old-framework', version: '1.4.0' },
        'orders',
      );
      assert.equal(old.status, 'rejected');
      assert.deepEqual(old.reasons, ['unsupported: npm:old-framework 1 reached end of life on 2025-06-30']);
      // Not vulnerable: it is rejected for being unsupported, and the evidence says which.
      assert.equal(old.evidence.securityStatus, 'no-known-vulnerabilities');
      assert.deepEqual(
        [old.evidence.lifecycle?.status, old.evidence.lifecycle?.cycle, old.evidence.lifecycle?.source],
        ['end-of-life', '1', 'lifecycle-file'],
      );

      const current = await harness.technology.evaluateDependency(
        { ecosystem: 'npm', name: 'old-framework', version: '2.1.0' },
        'orders',
      );
      assert.equal(current.status, 'admitted');
      assert.equal(current.evidence.lifecycle?.status, 'supported');
    }));

  it('a version nothing is known about is not called supported', () =>
    using({}, async ({ harness }) => {
      const decision = await harness.technology.evaluateDependency(
        { ecosystem: 'npm', name: 'clean-lib', version: '1.1.0' },
        'orders',
      );
      assert.equal(decision.status, 'admitted');
      assert.equal(decision.evidence.lifecycle?.status, 'unknown');
    }));

  it('the lifecycle report keeps end of life, deprecated and unknown apart', () =>
    using({}, async ({ harness, provider }) => {
      const report = await harness.lifecycle.lifecycleReport();
      const runtime = (repository: string) => report.runtimes.find((item) => item.repository === repository);
      assert.deepEqual([runtime('legacy')?.status, runtime('legacy')?.version], ['end-of-life', '16.0.0']);
      assert.ok((runtime('legacy')?.daysLeft ?? 0) < 0);
      assert.deepEqual([runtime('orders')?.status, runtime('orders')?.daysLeft], ['supported', 515]);
      // No data about this runtime: unknown, not supported.
      assert.deepEqual([runtime('ledger')?.runtime, runtime('ledger')?.status], ['java', 'unknown']);
      assert.deepEqual(
        report.packages.map((item) => [item.package, item.version, item.states, item.repositories]),
        [
          ['npm:old-framework', '1.4.0', ['end-of-life'], ['legacy']],
          ['npm:old-http', '1.0.0', ['deprecated'], ['billing']],
        ],
      );
      assert.equal(report.modelCalls, 0);
      assert.equal(provider.calls, 0);
    }));

  it('says ahead of time what stops holding: support that ends and exceptions that expire', () =>
    using({}, async (workspace) => {
      const { harness } = workspace;
      harness.lifecycle.approveException({
        package: { ...LIMITER, version: '2.8.4' },
        advisories: [ADVISORY.id],
        reason: REASON,
        expiresAt: '2026-12-11T12:00:00.000Z',
      });
      // Not asked for, not computed.
      assert.equal('expiring' in (await harness.lifecycle.lifecycleReport()), false);

      const month = (await harness.lifecycle.lifecycleReport({ withinDays: 30 })).expiring;
      assert.deepEqual(
        [month?.runtimes, month?.exceptions.map((item) => [item.id, item.purl, item.daysLeft])],
        [[], [['EXC-0001', 'pkg:npm/rate-limiter@2.8.4', 10]]],
      );
      // Further ahead, every repository on the runtime whose support ends in 515 days is
      // listed; the one whose runtime already ended is not something that is about to.
      const far = (await harness.lifecycle.lifecycleReport({ withinDays: 600 })).expiring;
      assert.deepEqual(
        far?.runtimes.map((item) => [item.repository, item.daysLeft]),
        ['billing', 'gateway', 'orders', 'reports', 'tooling', 'unlocked'].map((id) => [id, 515]),
      );
      assert.equal(
        far?.runtimes.some((item) => item.repository === 'legacy'),
        false,
      );
      assert.equal(
        far?.packages.some((item) => item.package === 'npm:old-framework' && item.version === '1.4.0'),
        false,
      );
      const week = (await harness.lifecycle.lifecycleReport({ withinDays: 7 })).expiring;
      assert.deepEqual([week?.runtimes, week?.exceptions], [[], []]);
      await assert.rejects(harness.lifecycle.lifecycleReport({ withinDays: -1 }), rejects('usage'));

      workspace.close();
      // The command line runs on the clock of the machine: only what does not depend on
      // today's date is asserted here.
      const cli = await workspace.hdp(['lifecycle', 'report', '--within', '30d']);
      assert.equal(cli.code, 0, cli.stderr);
      assert.match(cli.stdout, /stops holding within 30 day\(s\):\n {2}\S/);
      assert.equal((await workspace.hdp(['lifecycle', 'report', '--within', 'soon'])).code, 2);
    }));

  it('the requirement is a policy: the system may turn it off, and the version is still not called supported', () =>
    using({ technology: { policy: { requireSupportedVersions: false } } }, async ({ harness }) => {
      const old = await harness.technology.evaluateDependency(
        { ecosystem: 'npm', name: 'old-framework', version: '1.4.0' },
        'orders',
      );
      assert.equal(old.status, 'admitted');
      assert.equal(old.evidence.lifecycle?.status, 'end-of-life');
      // The vulnerability rule is not a switch: it still rejects.
      const vulnerable = await harness.technology.evaluateDependency(
        { ...LIMITER, version: '2.8.4' },
        'orders',
      );
      assert.equal(vulnerable.status, 'rejected');
    }));

  it('a user cannot relax it, nor lengthen exceptions; an organization that requires it prevails', () =>
    using(
      {
        technology: { policy: { requireSupportedVersions: false } },
        files: {
          'profiles/user.yaml': stringify({
            technology: { policy: { requireIntegrity: false }, exceptions: { maxDays: 365 } },
          }),
          'profiles/organization.yaml': stringify({
            technology: { policy: { requireSupportedVersions: true } },
          }),
        },
      },
      async (workspace) => {
        workspace.close();
        const profile = (file: string) => join(workspace.root, 'profiles', file);

        const user = await workspace.hdp(['deps', 'exceptions'], { HDP_USER_PROFILE: profile('user.yaml') });
        assert.equal(user.code, 2);
        assert.match(
          user.stderr,
          /technology\.policy\.requireIntegrity .*it turns a required control off; the user layer may tighten a control, not relax it/,
        );
        assert.match(user.stderr, /technology\.exceptions\.maxDays .*it raises a limit from 30 to 365/);

        const organization = await workspace.hdp(['deps', 'exceptions'], {
          HDP_ORGANIZATION_PROFILE: profile('organization.yaml'),
        });
        assert.equal(organization.code, 2);
        assert.match(
          organization.stderr,
          /technology\.policy\.requireSupportedVersions .*the value was set by the organization layer, which prevails/,
        );
      },
    ));
});

describe('MVP 10 — exceptions expire', () => {
  const VULNERABLE = { ...LIMITER, version: '2.8.4' };
  const evaluate = (workspace: LifecycleWorkspace) =>
    workspace.harness.technology.evaluateDependency(VULNERABLE, 'orders');

  it('an accepted advisory admits the version only until the exception ends', () =>
    using({}, async (workspace) => {
      const { harness, clock } = workspace;
      assert.equal((await evaluate(workspace)).status, 'rejected');

      const exception = harness.lifecycle.approveException({
        package: VULNERABLE,
        advisories: [ADVISORY.id],
        reason: REASON,
        expiresAt: '2026-12-11T12:00:00.000Z',
      });
      assert.deepEqual(
        [exception.id, exception.purl, exception.approvedBy, exception.expiresAt],
        ['EXC-0001', 'pkg:npm/rate-limiter@2.8.4', harness.user, '2026-12-11T12:00:00.000Z'],
      );

      const accepted = await evaluate(workspace);
      assert.equal(accepted.status, 'admitted');
      // Admitted, but never presented as clean: the reason and the evidence name the exception.
      assert.deepEqual(accepted.reasons, [
        `accepted by exception EXC-0001 until 2026-12-11T12:00:00.000Z: known vulnerabilities ${ADVISORY.id}`,
      ]);
      assert.equal(accepted.evidence.securityStatus, 'affected');
      assert.deepEqual(accepted.evidence.exception, {
        id: 'EXC-0001',
        advisories: [ADVISORY.id],
        expiresAt: '2026-12-11T12:00:00.000Z',
      });
      // Only that exact version.
      const other = await harness.technology.evaluateDependency({ ...LIMITER, version: '2.9.0' }, 'orders');
      assert.equal(other.status, 'rejected');

      // The day after it ends, with nobody doing anything, the version is rejected again.
      clock.advanceHours(24 * 10 + 1);
      assert.deepEqual(
        harness.lifecycle.exceptions().map((item) => [item.id, item.state]),
        [['EXC-0001', 'expired']],
      );
      const expired = await evaluate(workspace);
      assert.equal(expired.status, 'rejected');
      assert.deepEqual(expired.reasons, [`known vulnerabilities: ${ADVISORY.id}`]);
      assert.equal(expired.evidence.exception, undefined);

      const events = harness.audit({ types: ['dependency.exception-approved'] });
      assert.equal(events.length, 1);
      assert.equal(events[0]?.payload.reason, REASON);
    }));

  it('an admission that stood on an exception stops being valid when the exception ends', () =>
    using({}, async (workspace) => {
      const { harness, clock } = workspace;
      // A candidate that takes reports back to the vulnerable version.
      const { task } = await harness.createTask({
        objective: 'go back to the previous limiter',
        write: ['reports'],
      });
      for (const file of ['package.json', 'package-lock.json'])
        workspace.write('reports', file, workspace.read('reports', file).replaceAll('2.8.5', '2.8.4'));
      const gate = async () =>
        (await harness.assurance.verify(task.id)).results.find((result) => result.policyId === 'TECH-DEPS');
      const evaluate = () => harness.technology.evaluateDependency(VULNERABLE, 'reports');

      assert.match(
        (await gate())?.findings[0]?.message ?? '',
        /rate-limiter@2\.8\.4 is not admitted: never evaluated/,
      );
      assert.equal((await evaluate()).status, 'rejected');
      assert.match(
        (await gate())?.findings[0]?.message ?? '',
        /not admitted: rejected: known vulnerabilities/,
      );

      harness.lifecycle.approveException({
        package: VULNERABLE,
        advisories: [ADVISORY.id],
        reason: REASON,
        expiresAt: '2026-12-03T12:00:00.000Z',
      });
      assert.equal((await evaluate()).status, 'admitted');
      assert.equal((await gate())?.status, 'passed');

      // Two days later nobody has evaluated anything again: the gate no longer accepts it.
      clock.advanceHours(49);
      const after = await gate();
      assert.equal(after?.status, 'failed');
      assert.match(after?.findings[0]?.message ?? '', /rate-limiter@2\.8\.4 is not admitted/);
    }));

  it('revoking ends it at once', () =>
    using({}, async (workspace) => {
      const { harness } = workspace;
      const exception = harness.lifecycle.approveException({
        package: VULNERABLE,
        advisories: [ADVISORY.id],
        reason: REASON,
        expiresAt: '2026-12-20T12:00:00.000Z',
      });
      assert.equal((await evaluate(workspace)).status, 'admitted');
      assert.equal(harness.lifecycle.supplyChain('orders').exceptions.length, 1);

      const revoked = harness.lifecycle.revokeException(exception.id);
      assert.equal(revoked.revokedAt, '2026-12-01T12:00:00.000Z');
      assert.deepEqual(
        harness.lifecycle.exceptions().map((item) => item.state),
        ['revoked'],
      );
      assert.equal((await evaluate(workspace)).status, 'rejected');
      assert.equal(harness.lifecycle.supplyChain('orders').exceptions.length, 0);
      assert.throws(() => harness.lifecycle.revokeException(exception.id), rejects('conflict'));
      assert.equal(harness.audit({ types: ['dependency.exception-revoked'] }).length, 1);
    }));

  it('an exception covers the advisories it names, not the ones that appear later', () =>
    using({}, async (workspace) => {
      const { harness, clock, fixtures } = workspace;
      harness.lifecycle.approveException({
        package: VULNERABLE,
        advisories: [ADVISORY.id],
        reason: REASON,
        expiresAt: '2026-12-20T12:00:00.000Z',
      });
      assert.equal((await evaluate(workspace)).status, 'admitted');

      fixtures.advisories['rate-limiter@2.8.4']?.push({
        id: 'GHSA-test-0009',
        aliases: [],
        summary: 'Remote code execution',
        severity: 'critical',
        fixedIn: ['2.8.5'],
        source: 'fixture',
      });
      clock.advanceHours(3);
      const decision = await evaluate(workspace);
      assert.equal(decision.status, 'rejected');
      assert.deepEqual(decision.reasons, ['known vulnerabilities: GHSA-test-0001, GHSA-test-0009']);
    }));

  it('an exception without a version, a named advisory, a reason or a near end is refused', () =>
    using({}, async ({ harness }) => {
      const base = {
        package: VULNERABLE,
        advisories: [ADVISORY.id],
        reason: REASON,
        expiresAt: '2026-12-20T12:00:00.000Z',
      };
      const refused = (input: Partial<typeof base>, code: string, message: RegExp) =>
        assert.throws(
          () => harness.lifecycle.approveException({ ...base, ...input }),
          rejects(code, message),
        );
      refused({ package: LIMITER as typeof VULNERABLE }, 'usage', /one exact version/);
      refused({ advisories: [] }, 'usage', /names the advisories it accepts/);
      refused({ reason: 'because' }, 'usage', /a reason someone else can judge/);
      refused({ expiresAt: '2027-06-20T12:00:00.000Z' }, 'governance-rejected', /at most 30 day\(s\)/);
      refused({ expiresAt: '2026-12-01T12:00:00.000Z' }, 'usage', /must end in the future/);
      assert.deepEqual(harness.lifecycle.exceptions(), []);
    }));

  it('the CLI records who accepted what, and until when', () =>
    using({}, async (workspace) => {
      workspace.close();
      // The CLI runs on the real clock.
      const expires = new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const approved = await workspace.hdp([
        'deps',
        'approve',
        'rate-limiter@2.8.4',
        '--advisory',
        ADVISORY.id,
        '--reason',
        REASON,
        '--expires',
        expires,
        '--json',
      ]);
      assert.equal(approved.code, 0, approved.stderr);
      assert.equal(approved.json.id, 'EXC-0001');
      const listed = await workspace.hdp(['deps', 'exceptions', '--json']);
      assert.deepEqual(
        listed.json.map((item: { id: string; state: string }) => [item.id, item.state]),
        [['EXC-0001', 'active']],
      );
      const tooLong = await workspace.hdp([
        'deps',
        'approve',
        'rate-limiter@2.8.4',
        '--advisory',
        ADVISORY.id,
        '--reason',
        REASON,
        '--expires',
        '2099-01-01',
        '--json',
      ]);
      assert.notEqual(tooLong.code, 0);
      const revoked = await workspace.hdp(['deps', 'revoke', 'EXC-0001', '--json']);
      assert.equal(revoked.code, 0, revoked.stderr);
      assert.ok(revoked.json.revokedAt);
    }));
});

describe('MVP 10 — a local task does not update everything', () => {
  it('work on one repository asks no technology source and touches no other repository', () =>
    using({}, async (workspace) => {
      const { harness, source } = workspace;
      const before = await stateOf(workspace);
      const { task } = await harness.createTask({
        objective: 'rename a helper in orders',
        write: ['orders'],
      });
      workspace.write('orders', 'src/helper.ts', 'export const helper = 1;\n');
      const report = await harness.assurance.verify(task.id);
      assert.equal(report.status, 'passed');
      assert.deepEqual(
        report.results.find((result) => result.policyId === 'TECH-DEPS')?.applicabilityReason,
        'no dependency manifest or lockfile changed',
      );
      // orders resolves a vulnerable and an outdated package: neither was looked up or moved.
      assert.deepEqual(source.calls, { registry: 0, advisories: 0 });
      assert.equal(harness.lifecycle.batches().length, 0);
      const after = await stateOf(workspace);
      for (const id of EVERY.filter((repository) => repository !== 'orders'))
        assert.deepEqual(after[id], before[id]);
      assert.match(workspace.read('orders', 'package-lock.json'), /"version": "2\.8\.4"/);
    }));

  it('a batch moves one package in the repositories that need it, and nothing else', () =>
    using({}, async (workspace) => {
      const harness = await withRecipe(workspace);
      const before = await stateOf(workspace);
      const plan = await harness.lifecycle.planUpgrade({ package: LIMITER, advisory: ADVISORY });
      await harness.lifecycle.applyNext(plan.id);
      await harness.lifecycle.applyNext(plan.id);
      await harness.lifecycle.deliver(plan.id);

      // Each task could write the manifests of its repository and what the recipe names.
      for (const task of harness.listTasks()) {
        const [repository] = task.contract.scope.write;
        assert.equal(task.contract.scope.write.length, 1);
        assert.deepEqual(task.contract.scope.allowedPaths?.[repository ?? ''], [
          'package.json',
          'package-lock.json',
          'pnpm-lock.yaml',
          'src/**/*.ts',
        ]);
      }

      const after = await stateOf(workspace);
      assert.equal(after.orders?.status, 'M package-lock.json\n M package.json');
      assert.equal(after.billing?.status, 'M package-lock.json\n M package.json');
      assert.equal(after.gateway?.status, 'M package-lock.json\n M package.json\n M src/limits.ts');
      // Repositories outside the batch are exactly as they were.
      for (const id of ['legacy', 'reports', 'tooling', 'unlocked', 'private', 'ledger'])
        assert.deepEqual(after[id], before[id]);

      // Other packages of the same repositories stay where they were, outdated or deprecated.
      const locked = (repository: string, name: string) =>
        JSON.parse(workspace.read(repository, 'package-lock.json')).packages[`node_modules/${name}`].version;
      assert.equal(locked('orders', 'rate-limiter'), '2.8.5');
      assert.equal(locked('orders', 'clean-lib'), '1.0.0');
      assert.equal(locked('billing', 'old-http'), '1.0.0');
      assert.equal(JSON.parse(workspace.read('orders', 'package.json')).dependencies['clean-lib'], '^1.0.0');
    }));
});

describe('MVP 10 — nothing is merged or deployed by default', () => {
  const verified = async (workspace: LifecycleWorkspace) => {
    const harness = await withRecipe(workspace);
    const plan = await harness.lifecycle.planUpgrade({ package: LIMITER, advisory: ADVISORY });
    await harness.lifecycle.applyNext(plan.id);
    const done = await harness.lifecycle.applyNext(plan.id);
    assert.equal(done.batch.status, 'verified');
    return { harness, plan };
  };

  it('delivery leaves uncommitted changes in the working trees, and stops there', () =>
    using({}, async (workspace) => {
      const before = await stateOf(workspace);
      const { harness, plan } = await verified(workspace);
      // Verified is not delivered: until a person asks, no repository has changed.
      assert.deepEqual(await stateOf(workspace), before);

      const delivery = await harness.lifecycle.deliver(plan.id);
      assert.deepEqual(delivery.delivered, ['orders', 'billing', 'gateway']);
      assert.deepEqual(delivery.notDone, ['commit', 'push', 'merge', 'deploy']);
      assert.equal(delivery.batch.status, 'delivered');

      const after = await stateOf(workspace);
      for (const id of EVERY) {
        // No commit, no branch: every repository is on the commit it was on.
        assert.equal(after[id]?.head, before[id]?.head, id);
        assert.deepEqual(after[id]?.branches, ['main'], id);
      }
      assert.notEqual(after.orders?.status, '');

      const [event] = harness.audit({ types: ['batch.delivered'] });
      assert.deepEqual(event?.payload, {
        batch: plan.id,
        repositories: ['orders', 'billing', 'gateway'],
        committed: false,
      });
      // Nothing was published anywhere.
      assert.equal(harness.audit({}).filter((item) => /publish|merge|deploy|push/.test(item.type)).length, 0);
      // Delivering twice does nothing more.
      await assert.rejects(harness.lifecycle.deliver(plan.id), rejects('conflict'));
    }));

  it('evidence built on a commit that is no longer the head is stale and is not delivered', () =>
    using({}, async (workspace) => {
      const { harness, plan } = await verified(workspace);
      assert.deepEqual(
        await harness.lifecycle.verifyBatch(plan.id).then((check) => [check.current, check.stale]),
        [true, []],
      );

      workspace.write('billing', 'README.md', 'billing\n');
      await workspace.commit('billing', 'unrelated change');
      const before = await stateOf(workspace);
      await assert.rejects(
        harness.lifecycle.deliver(plan.id),
        (error: unknown) =>
          rejects('conflict', /is blocked/)(error) &&
          issuesOf(error).includes('billing: the branch moved since the candidate was built'),
      );
      // Not even the repositories whose evidence still holds received anything.
      assert.deepEqual(await stateOf(workspace), before);
      assert.equal(
        harness.lifecycle.batch(plan.id).items.find((item) => item.repositoryId === 'billing')?.status,
        'stale',
      );

      // Built again on the new commit, the batch can be delivered.
      harness.lifecycle.retry(plan.id, 'billing');
      assert.equal((await harness.lifecycle.applyNext(plan.id)).batch.status, 'verified');
      assert.deepEqual((await harness.lifecycle.deliver(plan.id)).delivered, [
        'orders',
        'billing',
        'gateway',
      ]);
    }));

  it('evidence stops holding when the quality profile it was verified with is no longer the approved one', () =>
    using({}, async (workspace) => {
      const { harness, plan } = await verified(workspace);
      // A person adds a check to the profile of one repository and approves it. Nothing is
      // committed: the branch has not moved.
      const profile = parse(workspace.read('billing', '.harness/quality.yaml')) as { checks: unknown[] };
      profile.checks.push({ id: 'licenses', gate: 'G2', command: 'node -e ""', provides: ['licenses'] });
      workspace.write('billing', '.harness/quality.yaml', stringify(profile));
      harness.assurance.approveProfile('billing');

      const check = await harness.lifecycle.verifyBatch(plan.id);
      assert.deepEqual(
        [check.current, check.stale],
        [
          false,
          [
            {
              repository: 'billing',
              reason: 'the approved quality profile changed since the candidate was verified',
            },
          ],
        ],
      );
      await assert.rejects(harness.lifecycle.deliver(plan.id), rejects('conflict', /is blocked/));
    }));

  it('evidence stops holding when the recipe that wrote the candidates is changed or removed', () =>
    using({}, async (workspace) => {
      const { harness, plan } = await verified(workspace);
      assert.equal(plan.recipe, RECIPE.metadata.id);
      workspace.workspaceFile(
        '.harness/recipes/rate-limiter.yaml',
        stringify({ ...RECIPE, metadata: { ...RECIPE.metadata, description: 'Rewritten after the fact.' } }),
      );
      const check = await harness.lifecycle.verifyBatch(plan.id);
      assert.deepEqual(
        check.stale.map((item) => [item.repository, item.reason]),
        ['orders', 'billing', 'gateway'].map((id) => [
          id,
          'recipe rate-limiter-create changed since the candidate was written with it',
        ]),
      );
      await assert.rejects(harness.lifecycle.deliver(plan.id), rejects('conflict', /is blocked/));
    }));

  it('a target that stopped being acceptable after verification is not delivered', () =>
    using({}, async (workspace) => {
      const { harness, plan } = await verified(workspace);
      workspace.fixtures.advisories['rate-limiter@2.8.5'] = [
        {
          id: 'GHSA-test-0010',
          aliases: [],
          summary: 'The fix was incomplete',
          severity: 'high',
          fixedIn: ['2.8.6'],
          source: 'fixture',
        },
      ];
      workspace.clock.advanceHours(3);
      const before = await stateOf(workspace);
      const check = await harness.lifecycle.verifyBatch(plan.id);
      assert.equal(check.current, false);
      assert.deepEqual(
        check.stale.map((item) => item.repository),
        ['orders', 'billing', 'gateway'],
      );
      assert.match(
        check.stale[0]?.reason ?? '',
        /rate-limiter@2\.8\.5 is no longer admitted: known vulnerabilities: GHSA-test-0010/,
      );
      await assert.rejects(harness.lifecycle.deliver(plan.id), rejects('conflict'));
      assert.deepEqual(await stateOf(workspace), before);
    }));

  it('a working tree with changes of its own that conflict stops the whole delivery', () =>
    using({}, async (workspace) => {
      const { harness, plan } = await verified(workspace);
      workspace.write(
        'gateway',
        'src/limits.ts',
        "import { createLimiter } from 'rate-limiter';\n\nexport const limiter = createLimiter({ perMinute: 120 });\n",
      );
      const before = await stateOf(workspace);
      await assert.rejects(
        harness.lifecycle.deliver(plan.id),
        rejects('conflict', /does not apply cleanly to gateway/),
      );
      // All or nothing: orders and billing were not changed either, and nothing was overwritten.
      assert.deepEqual(await stateOf(workspace), before);
      assert.match(workspace.read('gateway', 'src/limits.ts'), /perMinute: 120/);
    }));

  it('the whole flow from the CLI: plan, canary, wave, and a delivery that is not a merge', () =>
    using({}, async (workspace) => {
      const before = await stateOf(workspace);
      workspace.close();
      const hdp = (...args: string[]) => workspace.hdp([...args, '--json']);

      const plan = await hdp(
        'upgrade',
        'plan',
        'rate-limiter@2.8.5',
        '--id',
        ADVISORY.id,
        '--vulnerable',
        ADVISORY.vulnerable,
      );
      assert.equal(plan.code, 0, plan.stderr);
      assert.equal(plan.json.id, 'BATCH-0001');
      assert.deepEqual(plan.json.cohorts[0], { name: 'canary', repositories: ['orders'] });

      const canary = await hdp('upgrade', 'apply', 'BATCH-0001');
      assert.equal(canary.code, 0, canary.stderr);
      assert.equal(canary.json.cohort, 'canary');

      // gateway fails its check: the exit code says the batch is blocked.
      const wave = await hdp('upgrade', 'apply', 'BATCH-0001');
      assert.equal(wave.code, 9, wave.stderr);
      assert.equal(wave.json.batch.status, 'blocked');
      const refused = await hdp('upgrade', 'deliver', 'BATCH-0001');
      assert.notEqual(refused.code, 0);
      assert.deepEqual(await stateOf(workspace), before);

      const skipped = await hdp(
        'upgrade',
        'skip',
        'BATCH-0001',
        '--repo',
        'gateway',
        '--reason',
        'needs a migration of its own',
      );
      assert.equal(skipped.code, 0, skipped.stderr);
      assert.equal((await hdp('upgrade', 'verify', 'BATCH-0001')).code, 0);

      const delivered = await hdp('upgrade', 'deliver', 'BATCH-0001');
      assert.equal(delivered.code, 0, delivered.stderr);
      assert.deepEqual(delivered.json.delivered, ['orders', 'billing']);
      assert.deepEqual(delivered.json.notDone, ['commit', 'push', 'merge', 'deploy']);

      const after = await stateOf(workspace);
      for (const id of EVERY) assert.equal(after[id]?.head, before[id]?.head, id);
      assert.equal(after.orders?.status, 'M package-lock.json\n M package.json');
      assert.equal(after.gateway?.status, '');

      const listed = await hdp('upgrade', 'list');
      assert.deepEqual(
        listed.json.map((batch: { id: string; status: string }) => [batch.id, batch.status]),
        [['BATCH-0001', 'delivered']],
      );
    }));
});
