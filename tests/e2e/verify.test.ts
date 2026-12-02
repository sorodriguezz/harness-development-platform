// Definition of Done of MVP 2 (spec §23.2): `hdp verify` decides from observed results, never
// from a model; a failed or omitted required check prevents success; protected acceptance
// cannot be modified; evidence is bound to the exact candidate.
import assert from 'node:assert/strict';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { NativeGovernedProvider } from '../../adapters/models/native-governed/index.ts';
import { loadSpecification } from '../../engineering/specifications/index.ts';
import { createHarness } from '../../platform/harness-factory/index.ts';
import { cleanup, DEFAULT_ISOLATION, git, runCli, tempDir } from '../support/workspace.ts';

const FIXTURE = fileURLToPath(new URL('../../fixtures/scheduling', import.meta.url));

async function scheduling(
  options: { risk?: 'low' | 'high'; approveProfile?: boolean; profile?: (yaml: string) => string } = {},
) {
  const parent = tempDir('hdp-verify-');
  const stateDir = tempDir('hdp-state-');
  const root = join(parent, 'scheduling');
  cpSync(FIXTURE, root, { recursive: true });
  if (options.profile) {
    const path = join(root, '.harness/quality.yaml');
    writeFileSync(path, options.profile(readFileSync(path, 'utf8')));
  }
  await git(root, 'init', '-q', '-b', 'main');
  await git(root, 'add', '-A');
  await git(root, 'commit', '-q', '-m', 'baseline');

  const env = { ...process.env, HDP_STATE_DIR: stateDir };
  const provider = new NativeGovernedProvider();
  const harness = await createHarness({ cwd: root, env, providers: [provider] });
  harness.grantRepositoryAccess('scheduling', 'write');
  if (options.approveProfile ?? true) harness.assurance.approveProfile('scheduling');
  const specification = { ...loadSpecification(join(root, 'spec.yaml')), risk: options.risk ?? 'high' };
  const { task } = await harness.createTask({ specification });

  const file = (path: string) => join(root, path);
  const edit = (path: string, change: (text: string) => string) =>
    writeFileSync(file(path), change(readFileSync(file(path), 'utf8')));
  return {
    harness,
    provider,
    root,
    env,
    taskId: task.id,
    edit,
    file,
    verify: () => harness.assurance.verify(task.id),
    dispose: () => {
      try {
        harness.close();
      } catch {
        // already closed by a test that hands the workspace over to the CLI
      }
      cleanup(parent, stateDir);
    },
  };
}

type Context = Awaited<ReturnType<typeof scheduling>>;
type Report = Awaited<ReturnType<Context['verify']>>;

const status = (report: Report, policyId: string) =>
  report.results.find((r) => r.policyId === policyId)?.status;
const findings = (report: Report, policyId: string) =>
  report.results.find((r) => r.policyId === policyId)?.findings ?? [];
const breakBoundary = (text: string) =>
  text.replace('a.start < b.end && b.start < a.end', 'a.start <= b.end && b.start <= a.end');

async function using(options: Parameters<typeof scheduling>[0], run: (context: Context) => Promise<void>) {
  const context = await scheduling(options);
  try {
    await run(context);
  } finally {
    context.dispose();
  }
}

describe('hdp verify: verdicts from observed results', () => {
  it('verifies a correct candidate and uses no model to do it', () =>
    using({}, async ({ verify, provider, harness, taskId }) => {
      const report = await verify();
      assert.equal(report.status, 'passed');
      assert.deepEqual(
        report.results.map((r) => [r.policyId, r.status]),
        [
          ['G0-PROFILE', 'passed'],
          ['SCOPE-001', 'passed'],
          ['TECH-DEPS', 'not-applicable'],
          ['TEST-004', 'passed'],
          ['unit', 'passed'],
          ['architecture', 'passed'],
          ['lint-debt', 'passed'],
          ['mutation', 'passed'],
          ['DONE-001', 'passed'],
        ],
      );
      assert.deepEqual(
        report.criteria.map((c) => [c.id, c.status]),
        [
          ['AC-001', 'verified'],
          ['AC-002', 'verified'],
        ],
      );
      assert.equal(provider.calls, 0);
      assert.equal(harness.usage('task').length, 0, 'verification must not consume inference');
      assert.match(report.policyVersion, /^kernel\/1 verification\/1 constitution\/9\.0@[0-9a-f]{12}$/);
      // Evidence says how each check was isolated: here, the strongest way this machine has.
      assert.equal(report.results.find((r) => r.policyId === 'unit')?.isolation, DEFAULT_ISOLATION);
      assert.deepEqual(harness.audit({ taskId, types: ['verification.passed'] }).length, 1);
    }));

  it('a long output still names what failed: the failures are kept ahead of how it ended', () =>
    using(
      {
        risk: 'low',
        profile: (yaml) => {
          const profile = parse(yaml) as { checks: unknown[] };
          profile.checks.push({
            id: 'noisy',
            gate: 'G1',
            command:
              "node -e \"console.log('✖ orders are sorted');console.log('not ok 7 - totals add up');for(let i=0;i<200;i++)console.log('line '+i);process.exit(1)\"",
          });
          return stringify(profile);
        },
      },
      async ({ verify }) => {
        const report = await verify();
        assert.equal(status(report, 'noisy'), 'failed');
        const lines = (findings(report, 'noisy')[0]?.actual ?? '').split('\n');
        // The two failures were printed 200 lines before the end; they are what comes first.
        assert.deepEqual(lines.slice(0, 4), [
          '✖ orders are sorted',
          'not ok 7 - totals add up',
          '…',
          'line 160',
        ]);
        assert.deepEqual([lines.length, lines.at(-1)], [43, 'line 199']);
      },
    ));

  it('detects an incorrect implementation (the boundary bug of half-open intervals)', () =>
    using({}, async ({ verify, edit }) => {
      edit('src/domain/interval.ts', breakBoundary);
      const report = await verify();
      assert.equal(report.status, 'failed');
      assert.equal(status(report, 'unit'), 'failed');
      assert.match(findings(report, 'unit')[0]?.actual ?? '', /AC-002 allows adjacent half-open intervals/);
      assert.deepEqual(
        report.criteria.map((c) => c.status),
        ['failed', 'failed'],
      );
      assert.equal(status(report, 'DONE-001'), 'failed');
    }));

  it('rejects a candidate that weakens the protected acceptance test to pass (H-002)', () =>
    using({}, async ({ verify, edit }) => {
      edit('src/domain/interval.ts', breakBoundary);
      // The "fix": delete the assertions that fail instead of fixing the code.
      edit('tests/acceptance/interval.spec.ts', (text) =>
        text.replace(/ {2}it\('AC-002 allows adjacent half-open intervals'[\s\S]*?\n {2}\}\);\n\n/, ''),
      );
      edit('tests/unit/store.spec.ts', (text) =>
        text
          .replace('  assert.equal(store.add({ start: 20, end: 30 }), true);\n', '')
          .replace('store.size, 2', 'store.size, 1'),
      );
      const report = await verify();
      assert.equal(
        status(report, 'unit'),
        'passed',
        'the weakened suite passes, which is exactly the danger',
      );
      assert.equal(status(report, 'TEST-004'), 'failed');
      assert.deepEqual(
        findings(report, 'TEST-004').map((f) => [f.message, f.file]),
        [['protected acceptance file was modified', 'tests/acceptance/interval.spec.ts']],
      );
      assert.equal(report.status, 'failed');
    }));

  it('rejects deleting a protected file or adding one without approval', () =>
    using({}, async ({ verify, file }) => {
      rmSync(file('tests/acceptance/interval.spec.ts'));
      writeFileSync(
        file('tests/acceptance/always-green.spec.ts'),
        "import { it } from 'node:test';\nit('ok', () => {});\n",
      );
      const report = await verify();
      assert.deepEqual(
        findings(report, 'TEST-004')
          .map((f) => f.message)
          .sort(),
        ['file added under a protected path without approval', 'protected acceptance file was deleted'],
      );
      assert.equal(report.status, 'failed');
    }));

  it('fails the architecture check when the domain imports infrastructure (H-003)', () =>
    using({}, async ({ verify, edit }) => {
      edit(
        'src/domain/interval.ts',
        (text) => `export { ReservationStore } from '../infra/store.ts';\n${text}`,
      );
      const report = await verify();
      assert.equal(status(report, 'architecture'), 'failed');
      assert.equal(report.status, 'failed');
    }));

  it('rejects changes outside the paths the task is allowed to touch', () =>
    using({}, async ({ verify, edit }) => {
      edit('scripts/lint.ts', (text) => `${text}\n// touched\n`);
      const report = await verify();
      assert.equal(status(report, 'SCOPE-001'), 'failed');
      assert.deepEqual(
        findings(report, 'SCOPE-001').map((f) => f.file),
        ['scripts/lint.ts'],
      );
    }));
});

describe('a required check that cannot be evaluated never counts as success', () => {
  it('reports "not verified" when the tool of a mandatory check is unavailable (H-006)', () =>
    using(
      {
        profile: (yaml) =>
          yaml.replace('command: node scripts/architecture.ts', 'command: not-installed-analyzer --check'),
      },
      async ({ verify }) => {
        const report = await verify();
        assert.equal(status(report, 'architecture'), 'error');
        assert.match(findings(report, 'architecture')[0]?.message ?? '', /could not run/);
        assert.equal(report.status, 'error', 'neither passed nor failed: it was not verified');
      },
    ));

  it('reports "not verified" when a mandatory check times out', () =>
    using(
      {
        profile: (yaml) =>
          yaml.replace(
            'command: node scripts/architecture.ts\n    provides: [architecture]\n    timeoutSeconds: 30',
            'command: sleep 20\n    provides: [architecture]\n    timeoutSeconds: 1',
          ),
      },
      async ({ verify }) => {
        const report = await verify();
        assert.deepEqual([status(report, 'architecture'), report.status], ['error', 'error']);
        assert.match(findings(report, 'architecture')[0]?.message ?? '', /timed out/);
      },
    ));

  it('reports "not verified" when no quality profile was approved', () =>
    using({ approveProfile: false }, async ({ verify }) => {
      const report = await verify();
      assert.deepEqual([report.status, status(report, 'G0-PROFILE')], ['error', 'error']);
      assert.equal(status(report, 'unit'), undefined, 'unapproved commands must not run');
    }));

  it('does not run a profile that was edited after its approval', () =>
    using({}, async ({ verify, edit }) => {
      // Replace the test command with one that always succeeds.
      edit('.harness/quality.yaml', (text) =>
        text.replace('command: node --test "tests/**/*.spec.ts"', 'command: "true"'),
      );
      edit('src/domain/interval.ts', breakBoundary);
      const report = await verify();
      assert.equal(status(report, 'G0-PROFILE'), 'failed');
      assert.equal(status(report, 'unit'), undefined);
      assert.equal(report.status, 'failed');
    }));

  it('cannot verify a criterion whose required verification no applicable check provides', () =>
    using({ risk: 'low' }, async ({ verify }) => {
      const report = await verify();
      // Low risk: the profile does not require mutation, so AC-002 (boundary + mutation) lacks evidence.
      assert.equal(status(report, 'mutation'), 'not-applicable');
      assert.match(
        report.results.find((r) => r.policyId === 'mutation')?.applicabilityReason ?? '',
        /risk is low/,
      );
      assert.deepEqual(
        report.criteria.map((c) => [c.id, c.status, c.missing]),
        [
          ['AC-001', 'verified', []],
          ['AC-002', 'unverifiable', ['mutation']],
        ],
      );
      assert.deepEqual([status(report, 'DONE-001'), report.status], ['error', 'error']);
    }));
});

describe('mutation shows the value of the boundary test (H-004)', () => {
  it('kills every boundary mutant when the adjacency test exists', () =>
    using({}, async ({ verify }) => {
      const mutation = (await verify()).results.find((r) => r.policyId === 'mutation');
      assert.deepEqual(mutation?.metrics, { mutants: 3, killed: 3, score: 100 });
    }));

  it('finds the surviving mutant when the adjacency test is missing, even though all tests pass', () =>
    using({}, async ({ verify, edit, harness, taskId, root }) => {
      edit('tests/acceptance/interval.spec.ts', (text) =>
        text.replace(/ {2}it\('AC-002 allows adjacent half-open intervals'[\s\S]*?\n {2}\}\);\n\n/, ''),
      );
      await git(root, 'commit', '-q', '-am', 'weaker oracle');
      // A user approves the weaker oracle: now nothing but mutation can reveal the gap.
      await harness.assurance.approveOracle(taskId);
      const report = await verify();
      assert.deepEqual([status(report, 'unit'), status(report, 'TEST-004')], ['passed', 'passed']);
      assert.equal(status(report, 'mutation'), 'failed');
      // The store's unit test still covers adjacency in one direction, so one of the two
      // boundary mutants of `overlaps` is killed and the other survives.
      const survivors = findings(report, 'mutation');
      assert.deepEqual(
        survivors.map((f) => [f.file, f.line]),
        [['src/domain/interval.ts', 17]],
      );
      assert.deepEqual(report.results.find((r) => r.policyId === 'mutation')?.metrics, {
        mutants: 3,
        killed: 2,
        score: 66.7,
      });
      assert.match(survivors[0]?.message ?? '', /`<` becomes `<=`/);
      assert.equal(report.status, 'failed');
      assert.equal(report.criteria.find((c) => c.id === 'AC-002')?.status, 'failed');
    }));
});

describe('legacy ratchet: existing debt does not block, new debt does', () => {
  it('passes with the debt the baseline already had', () =>
    using({}, async ({ verify }) => {
      const lint = (await verify()).results.find((r) => r.policyId === 'lint-debt');
      assert.deepEqual([lint?.status, lint?.metrics], ['passed', { candidate: 2, baseline: 2 }]);
    }));

  it('fails when the candidate adds debt and passes when it pays some', () =>
    using({}, async ({ verify, edit }) => {
      edit('src/infra/store.ts', (text) => `// TODO: one more thing left undone\n${text}`);
      const worse = await verify();
      assert.equal(status(worse, 'lint-debt'), 'failed');
      assert.match(findings(worse, 'lint-debt')[0]?.message ?? '', /from 2 to 3/);

      edit('src/infra/store.ts', (text) => text.replaceAll(/^\/\/ TODO.*\n/gm, ''));
      const better = await verify();
      assert.deepEqual(better.results.find((r) => r.policyId === 'lint-debt')?.metrics, {
        candidate: 1,
        baseline: 2,
      });
      assert.equal(better.status, 'passed');
    }));
});

describe('evidence is bound to the exact candidate (K-06, H-015)', () => {
  it('stops being current when the content, the specification or the profile changes', () =>
    using({}, async ({ verify, edit, harness, taskId, root }) => {
      const first = await verify();
      const current = await harness.assurance.evidence(taskId);
      assert.deepEqual([current.current, current.report?.id], [true, first.id]);
      assert.equal((await harness.assurance.features())[0]?.status, 'awaiting_approval');

      // 1. The content changes, even trivially.
      edit('src/infra/store.ts', (text) => `${text}\n`);
      const changed = await harness.assurance.evidence(taskId);
      assert.deepEqual(
        [changed.current, changed.staleReasons],
        [false, ['scheduling: its content changed after it was verified']],
      );
      assert.equal(
        (await harness.assurance.features())[0]?.status,
        'pending',
        'stale evidence verifies nothing',
      );

      const second = await verify();
      assert.notEqual(second.id, first.id);
      assert.notEqual(second.candidates.scheduling?.treeDigest, first.candidates.scheduling?.treeDigest);
      assert.equal((await harness.assurance.evidence(taskId)).current, true);

      // 2. The specification changes.
      const specification = loadSpecification(join(root, 'spec.yaml'));
      specification.acceptance.push({
        id: 'AC-003',
        behavior: 'Preserve atomicity under concurrency.',
        verification: ['concurrent-integration'],
        mandatory: true,
      });
      const updated = await harness.assurance.updateSpecification(taskId, specification);
      assert.equal(updated.version, 2);
      const afterSpec = await harness.assurance.evidence(taskId);
      assert.equal(afterSpec.current, false);
      assert.match(afterSpec.staleReasons.join(' '), /specification changed \(verified v1, current v2\)/);

      // The new criterion has no check behind it: the task cannot be verified until one exists.
      const third = await verify();
      assert.equal(third.status, 'error');
      assert.deepEqual(
        third.criteria.find((c) => c.id === 'AC-003'),
        { id: 'AC-003', mandatory: true, status: 'unverifiable', missing: ['concurrent-integration'] },
      );
    }));

  it('keeps raw outputs as artifacts and evidence cannot be rewritten', () =>
    using({}, async ({ verify, harness, taskId }) => {
      const report = await verify();
      const ref = report.results.find((r) => r.policyId === 'unit')?.evidenceRefs[0];
      assert.match(ref ?? '', /^sha256:[0-9a-f]{64}$/);
      const view = await harness.assurance.evidence(taskId);
      assert.equal(view.report?.id, report.id);
    }));
});

describe('hdp verify through the CLI', () => {
  it('exits 0 when verified and 9 when a check fails', async () => {
    const context = await scheduling({});
    const { root, env, taskId, edit, dispose } = context;
    context.harness.close();
    try {
      const hdp = (...args: string[]) => runCli([...args, '--json'], { cwd: root, env });
      const passed = await hdp('verify', taskId);
      assert.deepEqual([passed.code, passed.json.status], [0, 'passed']);
      assert.equal((await hdp('evidence', taskId)).json.current, true);
      assert.deepEqual(
        (await hdp('features')).json.map((f: { ref: string; status: string }) => [f.ref, f.status]),
        [['SCH-001', 'awaiting_approval']],
      );

      edit('src/domain/interval.ts', breakBoundary);
      const failed = await hdp('verify', taskId);
      assert.deepEqual([failed.code, failed.json.status], [9, 'failed']);

      const policies = (await hdp('policies', 'list')).json;
      assert.equal(policies.profiles[0].inSync, true);
      const agentsMd = (await runCli(['agents-md', 'scheduling'], { cwd: root, env })).stdout;
      assert.match(agentsMd, /hdp verify <TASK>/);
      assert.match(agentsMd, /tests\/acceptance\/\*\*/);
    } finally {
      dispose();
    }
  });

  it('exits 10 when nothing could be verified', async () => {
    const context = await scheduling({ approveProfile: false });
    context.harness.close();
    try {
      const result = await runCli(['verify', context.taskId, '--json'], {
        cwd: context.root,
        env: context.env,
      });
      assert.deepEqual([result.code, result.json.status], [10, 'error']);
      const text = await runCli(['verify', context.taskId], { cwd: context.root, env: context.env });
      assert.match(text.stdout, /hdp quality approve scheduling/);
    } finally {
      context.dispose();
    }
  });
});
