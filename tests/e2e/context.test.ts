// Definition of Done of MVP 5 (spec §23.2): the same local task with 1 and N repositories
// does not load the N; constraints and contracts survive compaction and resume; a full
// artifact stays recoverable under its access rules; tokens are counted before inferring;
// the impact is measured, not assumed.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { NativeGovernedProvider } from '../../adapters/models/native-governed/index.ts';
import { HdpError } from '../../core/contracts/index.ts';
import { createHarness } from '../../platform/harness-factory/index.ts';
import { makeSystemWorkspace, type SystemWorkspace } from '../support/system-workspace.ts';
import { git, makeWorkspace, runCli } from '../support/workspace.ts';

async function using(run: (workspace: SystemWorkspace) => Promise<void>) {
  const workspace = await makeSystemWorkspace();
  try {
    await workspace.harness.systems.discover();
    await run(workspace);
  } finally {
    workspace.dispose();
  }
}

const SPEC = {
  objective: 'Fix the validation of a reservation',
  requirements: ['REQ-1'],
  invariants: ['Start must be strictly before end.', 'A cancelled reservation cannot be cancelled twice.'],
  acceptance: [
    {
      id: 'AC-001',
      behavior: 'Reject a reservation that ends before it starts.',
      verification: ['unit'],
      mandatory: true,
    },
    { id: 'AC-002', behavior: 'Accept adjacent reservations.', verification: ['unit'], mandatory: true },
  ],
  scope: { read: [], write: ['core'], verify: ['core'], allowedPaths: { core: ['src/**'] } },
  protectedPaths: {},
};

describe('context assembly', () => {
  it('gives an inference the rules, the contract, the applicable skills and only relevant code', () =>
    using(async ({ harness }) => {
      const { task } = await harness.createTask({ specification: { ...SPEC, category: 'bugfix' } });
      const view = await harness.context.inspect(task.id);
      const ids = view.items.map((item) => item.id);

      assert.deepEqual(ids.slice(0, 2), ['policy:task-rules', `requirement:${task.id}`]);
      assert.deepEqual(
        view.items.filter((item) => item.protected).map((item) => item.kind),
        ['policy', 'requirement', 'contract'],
      );
      assert.deepEqual(
        ids.filter((id) => id.startsWith('skill:')),
        // Three at most: the packs that apply to the repository take turns, so the general
        // discipline and the language of the repository are both represented.
        ['skill:clean-code@1.0.0', 'skill:debugging@1.0.0', 'skill:typescript-async@1.0.0'],
      );
      // The symbol the task is about is there; unrelated code of the same repository is not.
      assert.ok(ids.includes('symbol:core:src/reservations.ts#validateReservation'));
      assert.equal(
        ids.some((id) => id.includes('computeInvoice')),
        false,
      );
      assert.ok(ids.includes('map:core'));

      // Only the task's repository is in the context, out of six registered.
      assert.deepEqual(view.repositories, [{ repositoryId: 'core', role: 'write', included: true }]);
      assert.equal(view.registeredRepositories, 6);
      assert.deepEqual([...new Set(view.items.flatMap((item) => item.repositoryId ?? []))], ['core']);
      assert.equal(
        view.profile.byKind.reduce((sum, row) => sum + row.tokens, 0),
        view.profile.estimatedTokens,
      );
    }));

  it('follows dependencies of the scope, and never opens a repository it may not read', () =>
    using(async ({ harness }) => {
      const { task } = await harness.createTask({
        objective: 'fix getReservation in the client',
        write: ['bff'],
      });
      const view = await harness.context.inspect(task.id, { query: 'validate reservation' });
      const roles = Object.fromEntries(view.repositories.map((r) => [r.repositoryId, [r.role, r.included]]));
      // bff calls core and imports shared: both are consulted as dependencies.
      assert.deepEqual(roles, {
        bff: ['write', true],
        core: ['dependency', true],
        shared: ['dependency', true],
      });
      const ids = view.items.map((item) => item.id);
      assert.ok(ids.includes('symbol:bff:src/client.ts#getReservation'));
      assert.ok(ids.includes('symbol:core:src/reservations.ts#validateReservation'));
      // As a consumer of the contract, the task sees its identity and surface.
      const contract = view.items.find((item) => item.kind === 'contract');
      assert.equal(contract?.protected, true);
      assert.equal(
        ids.some((id) => id.includes('private')),
        false,
      );
      assert.equal(
        view.items.some((item) => item.repositoryId === 'frontend' || item.repositoryId === 'private'),
        false,
      );
    }));

  it('says why a repository in scope is left out', () =>
    using(async ({ harness }) => {
      harness.grantRepositoryAccess('private', 'read');
      const { task } = await harness.createTask({
        objective: 'explain the internal report',
        read: ['private'],
      });
      const view = await harness.context.inspect(task.id);
      assert.deepEqual(view.repositories, [
        {
          repositoryId: 'private',
          role: 'read',
          included: false,
          reason: 'no index permission: its symbols are not available',
        },
      ]);
    }));
});

describe('a local task costs the same with 1 or 100 registered repositories (SYS-002, SYS-019)', () => {
  async function measure(count: number) {
    const ws = await makeWorkspace(count);
    const provider = new NativeGovernedProvider();
    const root = join(ws.root, 'repos', 'repo-001');
    writeFileSync(
      join(root, 'pricing.ts'),
      'export function applyDiscount(total: number, percent: number): number {\n  return total - (total * percent) / 100;\n}\n',
    );
    await git(root, 'add', '-A');
    await git(root, 'commit', '-q', '-m', 'code');
    const harness = await createHarness({ cwd: ws.root, env: ws.env, providers: [provider] });
    try {
      // Every repository is readable and indexable: being allowed is not a reason to load it.
      for (const id of ws.repositories) harness.grantRepositoryAccess(id, ['write', 'index']);
      const { task } = await harness.createTask({
        objective: 'fix the discount calculation',
        write: ['repo-001'],
      });
      const view = await harness.context.inspect(task.id);
      const result = await harness.infer({
        taskId: task.id,
        prompt: 'why is the discount wrong for 100 percent?',
        context: true,
      });
      return {
        registered: view.registeredRepositories,
        contextVersion: view.contextVersion,
        tokens: view.profile.estimatedTokens,
        repositories: view.repositories.map((r) => r.repositoryId),
        indexed: harness.context.findSymbol('applyDiscount').length,
        inputTokens: result.usage.tokens.totalInputTokens,
      };
    } finally {
      harness.close();
      ws.dispose();
    }
  }

  it('assembles the identical context and spends the identical input tokens', async () => {
    const one = await measure(1);
    const hundred = await measure(100);
    assert.deepEqual([one.registered, hundred.registered], [1, 100]);
    assert.deepEqual(hundred.repositories, ['repo-001']);
    assert.equal(hundred.contextVersion, one.contextVersion);
    assert.equal(hundred.tokens, one.tokens);
    assert.equal(hundred.inputTokens, one.inputTokens);
    assert.equal(hundred.indexed, 1, 'the other 99 repositories were not even indexed');
  });
});

describe('tokens are counted before inferring', () => {
  it('sizes the context to the budget and reserves for exactly what is sent', () =>
    using(async ({ harness }) => {
      const { task } = await harness.createTask({ specification: { ...SPEC, category: 'bugfix' } });
      const result = await harness.infer({
        taskId: task.id,
        prompt: 'what is wrong?',
        context: true,
        maxOutputTokens: 50,
      });
      const reservation = harness.ledger.getReservation(result.reservationId);
      // The deterministic provider counts exactly: what was reserved for input is what was used.
      assert.equal(reservation.estimatedInputTokens, result.usage.tokens.totalInputTokens);
      assert.equal(result.overrun, false);
      const [assembled] = harness.audit({ taskId: task.id, types: ['context.assembled'] });
      const [reserved] = harness.audit({ taskId: task.id, types: ['budget.reserved'] });
      assert.ok(
        (assembled?.sequence ?? 0) < (reserved?.sequence ?? 0),
        'context is compiled before the reservation',
      );
    }));

  it('blocks the inference when the protected context does not fit, without calling the model', async () => {
    const workspace = await makeSystemWorkspace();
    const provider = new NativeGovernedProvider();
    workspace.harness.close();
    const harness = await createHarness({ cwd: workspace.root, env: workspace.env, providers: [provider] });
    try {
      await harness.systems.discover();
      // 1,300 tokens in total: after the output reserve, less than the protected context needs.
      const { task } = await harness.createTask({
        specification: { ...SPEC, category: 'bugfix' },
        maxTokens: 1_300,
      });
      await assert.rejects(
        harness.infer({ taskId: task.id, prompt: 'go', context: true }),
        (error: unknown) =>
          error instanceof HdpError &&
          error.code === 'budget-exhausted' &&
          /protected instructions are never dropped/.test(error.message),
      );
      assert.equal(provider.calls, 0);
      assert.equal(harness.budget(task.id).consumedTokens, 0);

      // With a little more room the protected part is kept whole and optional items give way.
      const roomy = await harness.createTask({
        specification: { ...SPEC, category: 'bugfix' },
        maxTokens: 2_100,
      });
      const view = await harness.context.inspect(roomy.task.id);
      assert.ok(view.profile.droppedItems > 0);
      assert.deepEqual(
        view.items.filter((item) => item.protected).map((item) => item.kind),
        ['policy', 'requirement', 'contract'],
      );
      assert.ok(view.profile.estimatedTokens <= view.profile.tokenBudget);
    } finally {
      harness.close();
      workspace.dispose();
    }
  });
});

describe('constraints and contracts survive compaction and resume', () => {
  it('keeps every invariant, criterion, contract and open problem exactly; drops only resolved history', async () => {
    const workspace = await makeSystemWorkspace();
    const { harness, root, env } = workspace;
    try {
      await harness.systems.discover();
      const { task } = await harness.createTask({ specification: { ...SPEC, category: 'bugfix' } });
      const noise = (label: string) =>
        Array.from({ length: 300 }, (_, index) => `${label} line ${index}`).join('\n');
      for (let run = 0; run < 4; run += 1)
        harness.context.record(task.id, {
          subject: 'tests',
          status: 'failed',
          output: noise(`run ${run}`),
          repositoryId: 'core',
        });
      harness.context.record(task.id, {
        subject: 'tests',
        status: 'passed',
        output: '142 passed',
        repositoryId: 'core',
      });
      harness.context.record(task.id, {
        subject: 'lint',
        status: 'failed',
        output: 'src/reservations.ts:9 unexpected any',
        repositoryId: 'core',
      });

      const before = await harness.context.inspect(task.id);
      const compacted = harness.context.compact(task.id);
      assert.ok(compacted.after < compacted.before);
      harness.close();

      // Resume: a new process, nothing but the durable state.
      const resumed = await createHarness({ cwd: root, env });
      try {
        const { bundle } = await resumed.context.assemble(task.id);
        for (const text of [
          ...SPEC.invariants,
          ...SPEC.acceptance.map((criterion) => criterion.behavior),
          'AC-001',
          'AC-002',
          'core: src/**',
        ]) {
          assert.ok(bundle.system.includes(text), `the contract lost: ${text}`);
        }
        const contract = bundle.items.find((item) => item.kind === 'contract');
        const registered = resumed.systems.contracts()[0];
        assert.ok(
          contract?.content.includes(registered?.contentHash ?? 'missing'),
          'the contract keeps its exact content hash',
        );
        assert.equal(bundle.prefixHash, before.prefixHash, 'the protected prefix is unchanged');

        const observations = bundle.items.filter((item) => item.kind === 'tool-result');
        assert.deepEqual(
          observations.map((item) => [item.title, item.protected]),
          [
            ['Observation: tests', false],
            ['Observation: lint', true],
          ],
        );
        assert.ok(
          observations[1]?.content.includes('src/reservations.ts:9 unexpected any'),
          'an open problem keeps its literal text',
        );
        assert.equal(
          observations.some((item) => item.content.includes('superseded')),
          false,
        );
      } finally {
        resumed.close();
      }
    } finally {
      workspace.dispose();
    }
  });
});

describe('offloaded artifacts stay recoverable, under the access rules of their source', () => {
  it('returns the full original to who may read the repository, and to nobody else', () =>
    using(async ({ harness }) => {
      const { task } = await harness.createTask({ objective: 'fix the build', write: ['core'] });
      const original = `${Array.from({ length: 500 }, (_, index) => `[build] step ${index} ok`).join('\n')}\nerror: cannot find module './missing.ts'`;
      const observation = harness.context.record(task.id, {
        subject: 'build',
        status: 'failed',
        output: original,
        repositoryId: 'core',
      });
      assert.ok(observation.summary.length < original.length / 5);
      assert.match(observation.summary, /cannot find module/);
      const digest = observation.artifactRef as string;

      assert.equal(harness.context.rehydrate(digest), original);
      assert.equal(harness.audit({ types: ['artifact.read'] }).length, 1);

      // Another user, and an agent working on another task, have no read access to `core`.
      for (const principal of [
        { userId: 'user:someone-else' },
        { agentId: 'agent:x', taskId: 'TASK-9999' },
      ]) {
        assert.throws(
          () => harness.context.rehydrate(digest, principal),
          (error: unknown) => error instanceof HdpError && error.code === 'authorization-denied',
        );
      }
      // An agent working on this task reads it through the task's own grant.
      assert.equal(harness.context.rehydrate(digest, { agentId: 'agent:impl', taskId: task.id }), original);
      assert.throws(
        () => harness.context.rehydrate('sha256:0000'),
        (error: unknown) => error instanceof HdpError && error.code === 'not-found',
      );
    }));
});

describe('measured impact against sending everything (no target is assumed)', () => {
  it('reports the reduction and keeps the code the task needs', () =>
    using(async ({ harness }) => {
      const { task } = await harness.createTask({ specification: { ...SPEC, category: 'bugfix' } });
      const comparison = await harness.context.compare(task.id);
      assert.deepEqual(
        [comparison.registeredRepositories, comparison.naive.repositories, comparison.selective.repositories],
        [6, 5, 1],
      );
      assert.ok(comparison.naive.tokens > 0);
      // Recall: the gold symbol for this task is in the assembled context.
      assert.ok(comparison.selective.items.includes('symbol:core:src/reservations.ts#validateReservation'));
      assert.equal(typeof comparison.measuredReductionPercent, 'number');
      assert.match(comparison.note, /not a target/);
      // On this tiny fixture, the protected contract and skills weigh more than all the code:
      // the selective context is larger. That is reported as measured, not hidden.
      assert.equal(
        comparison.measuredReductionPercent < 0,
        comparison.selective.tokens > comparison.naive.tokens,
      );
    }));
});

describe('context commands through the CLI', () => {
  it('inspects a context, maps a repository and infers with context', () =>
    using(async ({ harness, root, env }) => {
      const { task } = await harness.createTask({ specification: { ...SPEC, category: 'bugfix' } });
      harness.close();
      const hdp = (...args: string[]) => runCli([...args, '--json'], { cwd: root, env });
      const inspect = await hdp('context', 'inspect', task.id);
      assert.equal(inspect.code, 0, inspect.stdout + inspect.stderr);
      assert.ok(
        inspect.json.items.some(
          (item: { id: string }) => item.id === 'symbol:core:src/reservations.ts#validateReservation',
        ),
      );
      const map = await hdp('repo', 'map', 'core', '--max-tokens', '200');
      assert.match(
        map.json.map,
        /src\/reservations\.ts: Reservation, validateReservation, ReservationService/,
      );
      assert.deepEqual(
        (await hdp('repo', 'symbol', 'cancelReservation')).json.map((s: { name: string }) => s.name),
        ['ReservationService.cancelReservation'],
      );
      const infer = await hdp('infer', '--task', task.id, '--prompt', 'what is wrong?', '--context');
      assert.equal(infer.code, 0, infer.stdout + infer.stderr);
      assert.ok(infer.json.usage.tokens.totalInputTokens > 300);
      assert.equal((await hdp('repo', 'map', 'private')).code, 3);
      assert.match(
        (await runCli(['context', 'profile', task.id], { cwd: root, env })).stdout,
        /measured reduction/,
      );
    }));
});
