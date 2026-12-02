// Definition of Done of MVP 8 (spec §23.2): a feature across a provider and a consumer is
// verified in its exact composition; a branch that moves invalidates the evidence; a partial
// publication failure does not duplicate a change request; an integration failure prevents
// global success; one budget and the scopes hold; a task without cross-repository changes
// takes the fast path; and nothing pretends to be a distributed Git transaction.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { LocalChangeHost } from '../../adapters/change-hosts/index.ts';
import {
  type ChangeHost,
  ChangeHostError,
  type ChangeRequestInput,
  type ChangeRequestRecord,
  HdpError,
} from '../../core/contracts/index.ts';
import {
  BFF_CLIENT,
  BFF_CLIENT_WITH_REFUND,
  BFF_CLIENT_WRONG_PATH,
  CORE_SERVICE_WITH_REFUND,
  type CoordinationOptions,
  type CoordinationWorkspace,
  FEATURE_REPLIES,
  HARNESS_YAML,
  makeCoordinationWorkspace,
  OPENAPI_WITHOUT_CANCEL,
  OPENAPI_WITHOUT_CUSTOMER,
} from '../support/coordination-workspace.ts';
import { runCli, spawnCli } from '../support/workspace.ts';

async function using(
  options: CoordinationOptions,
  body: (workspace: CoordinationWorkspace) => Promise<void>,
) {
  const workspace = await makeCoordinationWorkspace(options);
  try {
    await body(workspace);
  } finally {
    workspace.dispose();
  }
}

const isError = (code: HdpError['code'], pattern?: RegExp) => (error: unknown) =>
  error instanceof HdpError && error.code === code && (!pattern || pattern.test(error.message));

/** Runs the feature task to a completed run and prepares its change set. */
async function prepared(
  workspace: CoordinationWorkspace,
  write = ['core', 'bff'],
  extra: Parameters<CoordinationWorkspace['createTask']>[1] = {},
) {
  await workspace.harness.systems.discover();
  const { task } = await workspace.createTask(write, extra);
  const run = await workspace.harness.runs.start(task.id);
  assert.equal(run.status, 'completed', `${run.stopReason}: ${run.stopDetail}`);
  const changeSet = await workspace.harness.coordination.prepare(run.id);
  return { task, run, changeSet };
}

/** …and takes it through verification and approval. */
async function approved(workspace: CoordinationWorkspace, write = ['core', 'bff']) {
  const context = await prepared(workspace, write);
  const { changeSet, evidence } = await workspace.harness.coordination.verify(context.changeSet.id);
  assert.equal(changeSet.status, 'awaiting_approval', changeSet.blockedReason);
  return {
    ...context,
    evidence,
    changeSet: await workspace.harness.coordination.approve(changeSet.id),
  };
}

type Fault = (
  input: ChangeRequestInput,
  call: number,
) => 'lost-answer' | 'unreachable' | 'refused' | undefined;

/** A change host that misbehaves on chosen calls, on top of the real local one. */
class FlakyHost implements ChangeHost {
  readonly id = 'flaky';
  readonly kind = 'local' as const;
  readonly inner: LocalChangeHost;
  readonly #fault: Fault;
  calls = 0;

  constructor(dir: string, fault: Fault) {
    this.inner = new LocalChangeHost(dir);
    this.#fault = fault;
  }

  async create(input: ChangeRequestInput): Promise<ChangeRequestRecord> {
    this.calls += 1;
    const fault = this.#fault(input, this.calls);
    if (fault === 'refused') throw new ChangeHostError('rejected', 'the host refused the request');
    if (fault === 'unreachable') throw new Error('connection reset before the request was sent');
    const record = await this.inner.create(input);
    if (fault === 'lost-answer') throw new Error('timed out waiting for the answer');
    return record;
  }

  find = (key: string) => this.inner.find(key);
  close = (ref: string, reason: string) => this.inner.close(ref, reason);
  list = () => this.inner.list();
}

const flaky = (fault: Fault) => {
  let host: FlakyHost | undefined;
  return {
    option: (stateDir: string) => {
      host = new FlakyHost(join(stateDir, 'change-host'), fault);
      return host;
    },
    get host() {
      return host as FlakyHost;
    },
  };
};

const operations = (changeSet: { operations: { id: string; status: string }[] }) =>
  Object.fromEntries(changeSet.operations.map((operation) => [operation.id, operation.status]));

describe('a feature across a provider and its consumer', () => {
  it('is ordered from the system graph, implemented step by step and verified in its exact composition', () =>
    using({}, async (workspace) => {
      const { harness, requests } = workspace;
      const { task, run, changeSet } = await prepared(workspace);

      // The order comes from the graph: the contract first, then both sides against it.
      assert.equal(run.strategy.mode, 'planned');
      assert.deepEqual(
        run.plan?.steps.map((step) => [step.id, step.dependencies, step.repositoryScope.write, step.status]),
        [
          ['contract:reservation-api', [], ['core'], 'done'],
          ['repo:bff', ['contract:reservation-api'], ['bff'], 'done'],
          ['repo:core', ['contract:reservation-api'], ['core'], 'done'],
        ],
      );
      // No inference was spent on planning: one call per step, none for coordination.
      assert.equal(requests.length, 3);
      assert.deepEqual(
        harness.usage('phase', task.id).map((row) => row.key),
        ['resolution'],
      );
      const events = harness.audit({ taskId: task.id });
      const planEvent = events.find((event) => event.type === 'plan.created');
      assert.equal(planEvent?.payload.source, 'dependency-graph');
      assert.equal(events.filter((event) => event.type === 'dag.derived').length, 1);

      // The change set records each candidate as a full commit of HDP's own copy.
      assert.deepEqual(
        changeSet.changes.map((change) => [change.repositoryId, change.dependsOn, change.files]),
        [
          ['bff', ['core'], ['src/client.ts']],
          ['core', [], ['openapi/reservations.yaml', 'src/reservations.ts']],
        ],
      );
      for (const change of changeSet.changes) {
        assert.match(change.commitOid, /^[0-9a-f]{40}$/);
        assert.match(change.treeDigest, /^sha256:[0-9a-f]{64}$/);
        assert.equal(change.baseCommitOid, await workspace.git(change.repositoryId, 'rev-parse', 'main'));
      }
      assert.deepEqual(Object.keys(changeSet.baselines), ['integration-tests']);
      assert.equal(changeSet.delivery.automaticMerge, false);

      const verified = await harness.coordination.verify(changeSet.id);
      const evidence = verified.evidence;
      assert.ok(evidence);
      assert.deepEqual([verified.changeSet.status, evidence.status], ['awaiting_approval', 'passed']);
      assert.deepEqual(
        evidence.checks.map((check) => [check.id, check.status]),
        [
          ['repository:bff', 'passed'],
          ['repository:core', 'passed'],
          [`task:${task.id}`, 'passed'],
          ['contract:reservation-api', 'passed'],
          ['integration:contract-calls', 'passed'],
        ],
      );
      // Exact composition: candidates where the change is, baselines everywhere else.
      assert.deepEqual(
        Object.entries(evidence.composition)
          .map(([id, entry]) => [id, entry.role])
          .sort(),
        [
          ['bff', 'candidate'],
          ['core', 'candidate'],
          ['integration-tests', 'baseline'],
        ],
      );
      for (const change of changeSet.changes) {
        assert.equal(evidence.composition[change.repositoryId]?.commitOid, change.commitOid);
        assert.equal(evidence.composition[change.repositoryId]?.treeDigest, change.treeDigest);
      }
      assert.deepEqual(
        evidence.contracts.map((contract) =>
          contract.changes.map((change) => [change.class, change.location]),
        ),
        [[['non-breaking', 'POST /reservations/{id}/refund']]],
      );
      // The matrix tells what the static comparison established, per exact version.
      assert.deepEqual(
        evidence.matrix.map((cell) => [cell.consumer, cell.contractVersion, cell.status]),
        [
          ['bff-app', '1.3.0', 'passed'],
          ['bff-app', '1.2.0', 'incompatible'],
          ['web-ui', '1.3.0', 'passed'],
        ],
      );
      // What was not established is said, never implied.
      assert.ok(
        evidence.uncertainties.some((item) =>
          /no services, databases or message bus were started/.test(item),
        ),
      );
      assert.ok(
        evidence.uncertainties.some((item) =>
          /bff-app against reservation-api@1\.2\.0.*provider must be released first/.test(item),
        ),
      );
      assert.equal(evidence.ledger.consumedTokens, harness.budget(task.id).consumedTokens);

      // Nothing has left HDP's own copies yet, and the user's trees were never touched.
      for (const repository of ['core', 'bff']) {
        assert.equal(await workspace.git(repository, 'branch', '--list', 'hdp/*'), '');
        assert.equal(await workspace.git(repository, 'status', '--porcelain'), '');
      }
      assert.deepEqual(await harness.coordination.changeRequests(), []);
    }));

  it('is published in dependency order after a person approves that exact composition', () =>
    using({}, async (workspace) => {
      const { harness } = workspace;
      const { changeSet, task } = await prepared(workspace);
      // Publishing before verification, or before approval, is refused.
      await assert.rejects(
        harness.coordination.publish(changeSet.id),
        isError('conflict', /only a verified one/),
      );
      await harness.coordination.verify(changeSet.id);
      await assert.rejects(
        harness.coordination.publish(changeSet.id),
        isError('conflict', /only a verified one/),
      );

      const ready = await harness.coordination.approve(changeSet.id);
      assert.equal(ready.status, 'verified');
      const done = await harness.coordination.publish(changeSet.id);
      assert.equal(done.status, 'completed');
      assert.ok(Object.values(operations(done)).every((status) => status === 'succeeded'));

      const requests = await harness.coordination.changeRequests();
      assert.deepEqual(
        requests.map((request) => [
          request.ref,
          request.repositoryId,
          request.sourceBranch,
          request.targetBranch,
          request.state,
        ]),
        [
          ['CR-0001', 'core', 'hdp/task-0001', 'main', 'open'],
          ['CR-0002', 'bff', 'hdp/task-0001', 'main', 'open'],
        ],
      );
      for (const change of done.changes) {
        // The branch exists in the user's repository at the verified commit…
        assert.equal(await workspace.git(change.repositoryId, 'rev-parse', change.branch), change.commitOid);
        // …and neither the target branch, the checked-out branch nor the tree moved.
        assert.equal(await workspace.git(change.repositoryId, 'rev-parse', 'main'), change.baseCommitOid);
        assert.equal(await workspace.git(change.repositoryId, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
        assert.equal(await workspace.git(change.repositoryId, 'status', '--porcelain'), '');
      }
      assert.match(done.nextAction ?? '', /not an approval, a merge or a deployment/);
      // Publishing again does nothing.
      await assert.rejects(harness.coordination.publish(changeSet.id), isError('conflict'));
      assert.equal((await harness.coordination.changeRequests()).length, 2);

      const types = harness.audit({ taskId: task.id }).map((event) => event.type);
      for (const type of [
        'changeset.created',
        'system.verified',
        'changeset.approved',
        'changeset.operation',
      ])
        assert.ok(types.includes(type as (typeof types)[number]), type);
    }));

  it('needs the permission to publish in every repository of the change', () =>
    using({ noPublish: ['bff'] }, async (workspace) => {
      const { harness } = workspace;
      const { changeSet } = await approved(workspace);
      // Being allowed to change a repository is not being allowed to publish to it.
      await assert.rejects(harness.coordination.publish(changeSet.id), isError('authorization-denied'));
      assert.equal(harness.coordination.get(changeSet.id).status, 'verified');
      assert.deepEqual(await harness.coordination.changeRequests(), []);
      assert.equal(await workspace.git('core', 'branch', '--list', 'hdp/*'), '');
      const denied = harness.audit({ types: ['authorization.denied'] }).at(-1);
      assert.deepEqual(
        [denied?.payload.action, denied?.payload.resource],
        ['repository.branch.create', 'repository:bff'],
      );

      harness.grantRepositoryAccess('bff', 'publish');
      assert.equal((await harness.coordination.publish(changeSet.id)).status, 'completed');
    }));

  it('keeps one budget for the whole task, with a share per step', () =>
    using({}, async (workspace) => {
      const { harness } = workspace;
      const { task } = await prepared(workspace);
      const budget = harness.budget(task.id);
      const reservations = harness.ledger.listReservations(task.id);
      assert.equal(reservations.length, 3);
      for (const reservation of reservations) {
        // Every call is charged to the task and to the share of its step, never to a budget per repository.
        assert.equal(reservation.budgetIds.length, 2);
        assert.ok(reservation.budgetIds.includes(budget.id));
        const share = harness.ledger.getState(reservation.budgetIds.find((id) => id !== budget.id) as string);
        assert.equal(share.scopeKind, 'phase');
        assert.ok(share.maxTokens <= budget.maxTokens);
      }
      assert.equal(
        budget.consumedTokens,
        reservations.reduce((sum, reservation) => sum + reservation.chargedTokens, 0),
      );
      assert.ok(budget.consumedTokens <= budget.maxTokens);
    }));

  it('stops inside the one limit when the task has less than two repositories need', () =>
    using({}, async (workspace) => {
      const { harness } = workspace;
      const { task } = await workspace.createTask(['core', 'bff'], { maxTokens: 3_000 });
      const run = await harness.runs.start(task.id);
      assert.deepEqual([run.status, run.stopReason], ['blocked', 'budget-exhausted']);
      const budget = harness.budget(task.id);
      assert.equal(budget.maxTokens, 3_000);
      assert.ok(budget.consumedTokens + budget.uncertainTokens <= budget.maxTokens);
    }));

  it('keeps each step inside its own repositories', () =>
    using(
      {
        replies: {
          ...FEATURE_REPLIES,
          // The consumer's step also tries to change the provider.
          'repo:bff': {
            'bff/src/client.ts': BFF_CLIENT_WITH_REFUND,
            'core/src/reservations.ts': '// rewritten from the consumer step\n',
          },
        },
      },
      async (workspace) => {
        const { task } = await workspace.createTask(['core', 'bff']);
        const run = await workspace.harness.runs.start(task.id);
        const rejected = workspace.harness
          .audit({ taskId: task.id, types: ['agent.edits'] })
          .flatMap(
            (event) => event.payload.rejected as { repositoryId: string; path: string; reason: string }[],
          );
        assert.deepEqual(rejected, [
          {
            repositoryId: 'core',
            path: 'src/reservations.ts',
            reason: 'the repository is not in the write scope of step repo:bff of the plan',
          },
        ]);
        assert.deepEqual(run.editedFiles, {
          core: ['openapi/reservations.yaml', 'src/reservations.ts'],
          bff: ['src/client.ts'],
        });
      },
    ));

  it('uses one agent for a small change across repositories, not one per repository', () =>
    using(
      { harnessYaml: `${HARNESS_YAML}execution:\n  runtime:\n    planFromTier: 5\n` },
      async (workspace) => {
        const { task } = await workspace.createTask(['core', 'bff']);
        const run = await workspace.harness.runs.start(task.id);
        assert.equal(run.status, 'completed');
        assert.deepEqual(
          run.plan?.steps.map((step) => [step.id, step.repositoryScope.write]),
          [['all', ['bff', 'core']]],
        );
        assert.equal(workspace.requests.length, 1);
        const derived = workspace.harness.audit({ taskId: task.id, types: ['dag.derived'] })[0];
        assert.equal(derived?.payload.strategy, 'single-agent-multiple-repositories');
      },
    ));
});

describe('evidence and the branches it stands on', () => {
  it('stops being current when a target branch moves, and nothing is approved on it', () =>
    using({}, async (workspace) => {
      const { harness } = workspace;
      const { changeSet } = await prepared(workspace);
      await harness.coordination.verify(changeSet.id);
      assert.equal((await harness.coordination.evidenceStatus(changeSet.id)).current, true);

      await workspace.commit('core', 'src/other.ts', 'export const other = 1;\n');
      const status = await harness.coordination.evidenceStatus(changeSet.id);
      assert.equal(status.current, false);
      assert.match(status.staleReasons.join('\n'), /main of core moved from [0-9a-f]{12} to [0-9a-f]{12}/);
      await assert.rejects(harness.coordination.approve(changeSet.id), isError('conflict', /not current/));
    }));

  it('blocks publication when a branch moved after the approval, before anything is published', () =>
    using({}, async (workspace) => {
      const { harness } = workspace;
      const { changeSet } = await approved(workspace);
      await workspace.commit('bff', 'src/other.ts', 'export const other = 1;\n');

      const blocked = await harness.coordination.publish(changeSet.id);
      assert.equal(blocked.status, 'blocked');
      assert.match(blocked.blockedReason ?? '', /main of bff moved/);
      assert.ok(Object.values(operations(blocked)).every((status) => status === 'pending'));
      assert.deepEqual(await harness.coordination.changeRequests(), []);
      assert.equal(await workspace.git('core', 'branch', '--list', 'hdp/*'), '');

      // Verifying again does not bring it back: the composition it describes no longer exists.
      const again = await harness.coordination.verify(changeSet.id);
      assert.equal(again.changeSet.status, 'blocked');
      assert.equal(again.evidence, undefined);
      assert.match(again.changeSet.nextAction ?? '', /run the task again on the current base/);
    }));

  it('also depends on the branches of the repositories it was integrated with', () =>
    using({}, async (workspace) => {
      const { harness } = workspace;
      const { changeSet } = await approved(workspace);
      await workspace.commit('integration-tests', 'notes.md', 'changed\n');
      const status = await harness.coordination.evidenceStatus(changeSet.id);
      assert.match(status.staleReasons.join('\n'), /main of integration-tests moved/);
      assert.equal((await harness.coordination.publish(changeSet.id)).status, 'blocked');
    }));

  it('is about one exact candidate: changing it afterwards invalidates the evidence', () =>
    using({}, async (workspace) => {
      const { harness } = workspace;
      const { changeSet, run } = await approved(workspace);
      writeFileSync(join(run.workspaces.bff as string, 'src/client.ts'), `${BFF_CLIENT}// touched\n`);
      const status = await harness.coordination.evidenceStatus(changeSet.id);
      assert.match(
        status.staleReasons.join('\n'),
        /the candidate of bff changed after the change set was prepared/,
      );
      assert.equal((await harness.coordination.publish(changeSet.id)).status, 'blocked');
    }));

  it('refuses to prepare a change set on a base that already moved', () =>
    using({}, async (workspace) => {
      const { task } = await workspace.createTask(['core', 'bff']);
      const run = await workspace.harness.runs.start(task.id);
      await workspace.commit('core', 'src/other.ts', 'export const other = 1;\n');
      await assert.rejects(
        workspace.harness.coordination.prepare(run.id),
        isError('conflict', /main of core moved since/),
      );
    }));
});

describe('a publication that fails half way', () => {
  it('does not create a second change request when the answer of the first was lost', () => {
    const fault = flaky((input) => (input.repositoryId === 'bff' ? 'lost-answer' : undefined));
    return using({ changeHost: fault.option }, async (workspace) => {
      const { harness } = workspace;
      const { changeSet } = await approved(workspace);

      const partial = await harness.coordination.publish(changeSet.id);
      // Not a success and not a rollback: the state says exactly what is known.
      assert.equal(partial.status, 'partially_applied');
      assert.deepEqual(operations(partial), {
        'bff:branch.push': 'succeeded',
        'bff:change.create': 'uncertain',
        'core:branch.push': 'succeeded',
        'core:change.create': 'succeeded',
      });
      assert.match(partial.nextAction ?? '', /hdp changeset reconcile/);
      // Publishing again is refused while an outcome is unknown: it could duplicate.
      await assert.rejects(harness.coordination.publish(changeSet.id), isError('conflict'));
      assert.equal(fault.host.calls, 2);

      const reconciled = await harness.coordination.reconcile(changeSet.id);
      assert.equal(reconciled.status, 'completed');
      assert.equal(fault.host.calls, 2, 'reconciliation looks the request up; it does not create');
      const requests = await harness.coordination.changeRequests();
      assert.deepEqual(
        requests.map((request) => request.repositoryId),
        ['core', 'bff'],
      );
      assert.equal(reconciled.changes.find((change) => change.repositoryId === 'bff')?.changeRef, 'CR-0002');
      assert.ok(
        harness
          .audit({ types: ['changeset.operation'] })
          .some((event) => event.payload.status === 'uncertain'),
      );
    });
  });

  it('retries only what reconciliation shows never happened', () => {
    const fault = flaky((input, call) =>
      input.repositoryId === 'bff' && call === 2 ? 'unreachable' : undefined,
    );
    return using({ changeHost: fault.option }, async (workspace) => {
      const { harness } = workspace;
      const { changeSet } = await approved(workspace);
      assert.equal((await harness.coordination.publish(changeSet.id)).status, 'partially_applied');

      const reconciled = await harness.coordination.reconcile(changeSet.id);
      assert.equal(reconciled.status, 'publishing');
      assert.equal(operations(reconciled)['bff:change.create'], 'pending');
      const done = await harness.coordination.publish(changeSet.id);
      assert.equal(done.status, 'completed');
      assert.equal(fault.host.calls, 3);
      assert.equal((await harness.coordination.changeRequests()).length, 2);
      assert.equal(done.operations.find((operation) => operation.id === 'core:change.create')?.attempts, 1);
    });
  });

  it('withdraws only what HDP published when a person abandons the change set', () => {
    const fault = flaky((input) => (input.repositoryId === 'bff' ? 'refused' : undefined));
    return using({ changeHost: fault.option }, async (workspace) => {
      const { harness } = workspace;
      const { changeSet } = await approved(workspace);
      const partial = await harness.coordination.publish(changeSet.id);
      assert.equal(partial.status, 'partially_applied');
      assert.equal(operations(partial)['bff:change.create'], 'failed');
      // A colleague builds on the branch HDP pushed to bff: it is no longer only HDP's.
      await workspace.git('bff', 'branch', 'colleague', 'hdp/task-0001');
      await workspace.git(
        'bff',
        'update-ref',
        'refs/heads/hdp/task-0001',
        await workspace.git('bff', 'commit-tree', '-p', 'colleague', '-m', 'on top', 'colleague^{tree}'),
      );
      const mainBefore = await workspace.git('core', 'rev-parse', 'main');

      const abandoned = await harness.coordination.abandon(changeSet.id);
      assert.equal(abandoned.status, 'failed');
      assert.deepEqual(operations(abandoned), {
        'bff:branch.push': 'failed',
        'bff:change.create': 'failed',
        'core:branch.push': 'compensated',
        'core:change.create': 'compensated',
      });
      assert.match(
        abandoned.blockedReason ?? '',
        /hdp\/task-0001 of bff is no longer what HDP pushed and was left as it is/,
      );
      assert.equal(await workspace.git('core', 'branch', '--list', 'hdp/*'), '');
      assert.notEqual(await workspace.git('bff', 'branch', '--list', 'hdp/*'), '');
      assert.deepEqual(
        (await harness.coordination.changeRequests()).map((request) => [request.repositoryId, request.state]),
        [['core', 'closed']],
      );
      // Compensation withdrew a proposal. It never rewrote the branch people work on.
      assert.equal(await workspace.git('core', 'rev-parse', 'main'), mainBefore);
    });
  });

  it('survives being killed while a change request is being created', async () => {
    const workspace = await makeCoordinationWorkspace({});
    try {
      const { changeSet } = await approved(workspace);
      workspace.harness.close();
      const { root, env } = workspace;
      const hdp = (...args: string[]) => runCli([...args, '--json'], { cwd: root, env });
      const slow = { ...env, HDP_LOCAL_CHANGE_HOST_OPTIONS: JSON.stringify({ createDelayMs: 600_000 }) };
      const child = spawnCli(['changeset', 'publish', changeSet.id], { cwd: root, env: slow });
      try {
        const deadline = Date.now() + 30_000;
        let reached = false;
        while (Date.now() < deadline && !reached) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          const shown = (await hdp('changeset', 'show', changeSet.id)).json;
          reached = operations(shown)['core:change.create'] === 'executing';
        }
        assert.ok(reached, 'the publication never reached the change host');
      } finally {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }

      // The intent was recorded before the effect: the dead process left it `executing`.
      const interrupted = (await hdp('changeset', 'show', changeSet.id)).json;
      assert.equal(interrupted.status, 'publishing');
      const resumed = await hdp('changeset', 'publish', changeSet.id);
      assert.equal(resumed.code, 10, resumed.stdout + resumed.stderr);
      assert.equal(resumed.json.status, 'partially_applied');
      assert.equal(operations(resumed.json)['core:change.create'], 'uncertain');

      const reconciled = await hdp('changeset', 'reconcile', changeSet.id);
      assert.equal(reconciled.json.status, 'publishing');
      const done = await hdp('changeset', 'publish', changeSet.id);
      assert.deepEqual([done.code, done.json.status], [0, 'completed']);
      const requests = (await hdp('changeset', 'requests')).json as { repositoryId: string }[];
      assert.deepEqual(
        requests.map((request) => request.repositoryId),
        ['core', 'bff'],
      );
    } finally {
      workspace.dispose();
    }
  });
});

describe('integration decides global success', () => {
  it('blocks a change whose repositories each pass alone but do not work together', () =>
    using(
      { replies: { ...FEATURE_REPLIES, 'repo:bff': { 'bff/src/client.ts': BFF_CLIENT_WRONG_PATH } } },
      async (workspace) => {
        const { harness } = workspace;
        const { changeSet, run } = await prepared(workspace);
        assert.equal(run.attempts.at(-1)?.verificationStatus, 'passed');

        const { changeSet: blocked, evidence } = await harness.coordination.verify(changeSet.id);
        assert.deepEqual([blocked.status, evidence?.status], ['blocked', 'failed']);
        const integration = evidence?.checks.find((check) => check.id === 'integration:contract-calls');
        assert.equal(integration?.status, 'failed');
        assert.match(
          integration?.detail ?? '',
          /bff calls paths the contract does not define: \/reservations\/\{id\}\/refunds/,
        );
        assert.match(blocked.blockedReason ?? '', /integration:contract-calls: failed/);

        await assert.rejects(harness.coordination.approve(changeSet.id), isError('conflict'));
        await assert.rejects(harness.coordination.publish(changeSet.id), isError('conflict'));
        assert.deepEqual(await harness.coordination.changeRequests(), []);
        assert.deepEqual(
          harness.coordination
            .blackboard(changeSet.id, 'integration/')
            .map((entry) => [entry.key, (entry.value as { status: string }).status]),
          [['integration/contract-calls', 'failed']],
        );
      },
    ));

  it('does not run integration against a contract its consumers are incompatible with', () =>
    using(
      {
        replies: {
          'contract:reservation-api': { 'core/openapi/reservations.yaml': OPENAPI_WITHOUT_CANCEL },
          'repo:core': { 'core/src/reservations.ts': CORE_SERVICE_WITH_REFUND },
          // The consumer keeps calling the operation that was removed.
          'repo:bff': { 'bff/src/client.ts': `${BFF_CLIENT}// reviewed\n` },
        },
      },
      async (workspace) => {
        const { changeSet } = await prepared(workspace);
        const { changeSet: blocked, evidence } = await workspace.harness.coordination.verify(changeSet.id);
        assert.equal(blocked.status, 'blocked');
        const byId = Object.fromEntries((evidence?.checks ?? []).map((check) => [check.id, check]));
        assert.equal(byId['contract:reservation-api']?.status, 'failed');
        assert.match(
          byId['contract:reservation-api']?.detail ?? '',
          /bff-app \(POST \/reservations\/\{id\}\/cancel was removed\)/,
        );
        // The scheduler blocked what depends on the failure instead of running it.
        assert.equal(byId['integration:contract-calls']?.status, 'blocked');
        assert.match(
          byId['integration:contract-calls']?.detail ?? '',
          /contract:reservation-api did not pass/,
        );
        assert.deepEqual(
          evidence?.matrix
            .filter((cell) => cell.contractVersion === '2.0.0')
            .map((cell) => [cell.consumer, cell.status]),
          [
            ['bff-app', 'incompatible'],
            ['web-ui', 'passed'],
          ],
        );
      },
    ));

  it('does not run integration commands that changed since a person approved them', () =>
    using({ approveIntegration: false }, async (workspace) => {
      const { changeSet } = await prepared(workspace);
      const { changeSet: blocked, evidence } = await workspace.harness.coordination.verify(changeSet.id);
      assert.deepEqual([blocked.status, evidence?.status], ['blocked', 'error']);
      assert.match(
        evidence?.checks.find((check) => check.id === 'integration:contract-calls')?.detail ?? '',
        /not approved as they are now/,
      );
    }));

  it('does not call verified a change to several repositories that nothing runs together', () =>
    using({ manifest: ({ integration: _dropped, ...manifest }) => manifest }, async (workspace) => {
      const { changeSet } = await prepared(workspace);
      const { changeSet: blocked, evidence } = await workspace.harness.coordination.verify(changeSet.id);
      assert.deepEqual([blocked.status, evidence?.status], ['blocked', 'error']);
      assert.match(
        evidence?.checks.find((check) => check.id === 'integration:(missing)')?.detail ?? '',
        /no integration check runs bff, core together with another repository/,
      );
    }));

  it('does not pass a contract whose consumer it is not allowed to read', () =>
    using(
      {
        unreadable: ['frontend'],
        replies: { '*': { 'core/openapi/reservations.yaml': OPENAPI_WITHOUT_CUSTOMER } },
      },
      async (workspace) => {
        const { changeSet } = await prepared(workspace, ['core'], { category: 'bugfix' });
        const { changeSet: blocked, evidence } = await workspace.harness.coordination.verify(changeSet.id);
        assert.equal(blocked.status, 'blocked');
        assert.deepEqual(
          evidence?.matrix.map((cell) => [cell.consumer, cell.status]),
          [
            ['bff-app', 'incompatible'],
            ['web-ui', 'unknown'],
          ],
        );
        assert.match(
          evidence?.matrix.find((cell) => cell.consumer === 'web-ui')?.reasons[0] ?? '',
          /no permission to read its repository/,
        );
      },
    ));
});

describe('a task that changes one repository', () => {
  it('takes the fast path: no plan, no DAG, no blackboard plan, no integration environment', () =>
    using(
      { replies: { '*': { 'docs/README.md': '# Scheduling platform\n\nRefunds are documented here.\n' } } },
      async (workspace) => {
        const { harness, requests } = workspace;
        const { task } = await workspace.createTask(['docs'], { category: 'documentation' });
        const run = await harness.runs.start(task.id);
        assert.deepEqual([run.status, run.strategy.mode, run.plan], ['completed', 'direct', undefined]);
        assert.equal(requests.length, 1);

        const changeSet = await harness.coordination.prepare(run.id);
        assert.deepEqual(
          changeSet.changes.map((change) => [change.repositoryId, change.dependsOn]),
          [['docs', []]],
        );
        assert.deepEqual(changeSet.baselines, {});
        const { evidence, changeSet: verified } = await harness.coordination.verify(changeSet.id);
        assert.equal(verified.status, 'awaiting_approval');
        assert.deepEqual(
          evidence?.checks.map((check) => check.id),
          ['repository:docs', `task:${task.id}`],
        );
        assert.equal(evidence?.integrationProfileDigest, undefined);
        await harness.coordination.approve(changeSet.id);
        assert.equal((await harness.coordination.publish(changeSet.id)).status, 'completed');
        assert.equal((await harness.coordination.changeRequests()).length, 1);

        const events = harness.audit({});
        const types = new Set(events.map((event) => event.type));
        assert.equal(types.has('dag.derived'), false);
        assert.equal(types.has('plan.created'), false);
        assert.equal(events.find((event) => event.type === 'system.verified')?.payload.environment, 'none');
        assert.deepEqual(
          harness.coordination.blackboard(changeSet.id).map((entry) => entry.key),
          ['approval', 'evidence', 'publication/docs', 'verification/docs'],
        );
        // The run stays usable the way it was before change sets existed.
        assert.equal((await harness.runs.apply(run.id)).verification.status, 'passed');
      },
    ));

  it('still checks a contract it changes against the consumers that stay as they are', () =>
    using(
      { replies: { '*': { 'core/openapi/reservations.yaml': OPENAPI_WITHOUT_CUSTOMER } } },
      async (workspace) => {
        const { changeSet } = await prepared(workspace, ['core'], { category: 'bugfix' });
        const { changeSet: blocked, evidence } = await workspace.harness.coordination.verify(changeSet.id);
        assert.equal(blocked.status, 'blocked');
        assert.deepEqual(
          evidence?.matrix.map((cell) => [cell.consumer, cell.consumerRepositoryId, cell.status]),
          [
            ['bff-app', 'bff', 'incompatible'],
            ['web-ui', 'frontend', 'incompatible'],
          ],
        );
        assert.match(evidence?.matrix[1]?.reasons.join(' ') ?? '', /customerId is no longer returned/);
      },
    ));
});

describe('expand, migrate, contract', () => {
  const removeCancel: CoordinationOptions = {
    replies: {
      'contract:reservation-api': { 'core/openapi/reservations.yaml': OPENAPI_WITHOUT_CANCEL },
      'repo:core': { 'core/src/reservations.ts': CORE_SERVICE_WITH_REFUND },
      // The consumer stopped calling the operation that goes away.
      'repo:bff': { 'bff/src/client.ts': BFF_CLIENT.split('\n')[0] as string },
    },
  };
  const phase = async (workspace: CoordinationWorkspace, name: 'expand' | 'contract', discover = true) => {
    if (discover) await workspace.harness.systems.discover();
    const { task } = await workspace.createTask(['core', 'bff']);
    const run = await workspace.harness.runs.start(task.id);
    assert.equal(run.status, 'completed');
    const changeSet = await workspace.harness.coordination.prepare(run.id, {
      strategy: 'expand-migrate-contract',
      phase: name,
    });
    return workspace.harness.coordination.verify(changeSet.id);
  };

  it('expand accepts an addition and refuses anything that breaks an existing consumer', async () => {
    await using({}, async (workspace) => {
      const { changeSet, evidence } = await phase(workspace, 'expand');
      assert.equal(changeSet.status, 'awaiting_approval');
      assert.equal(evidence?.checks.find((check) => check.id === 'delivery:expand')?.status, 'passed');
    });
    await using(removeCancel, async (workspace) => {
      const { changeSet, evidence } = await phase(workspace, 'expand');
      assert.equal(changeSet.status, 'blocked');
      const delivery = evidence?.checks.find((check) => check.id === 'delivery:expand');
      assert.equal(delivery?.status, 'failed');
      assert.match(
        delivery?.detail ?? '',
        /expand must stay compatible.*POST \/reservations\/\{id\}\/cancel was removed/,
      );
    });
  });

  it('contract removes only with every known consumer migrated, a complete graph and an explicit acknowledgement', async () => {
    await using(removeCancel, async (workspace) => {
      // Without discovery the graph covers nothing: absence of consumers proves nothing.
      const { changeSet, evidence } = await phase(workspace, 'contract', false);
      assert.equal(changeSet.status, 'blocked');
      assert.match(
        evidence?.checks.find((check) => check.id === 'delivery:contract')?.detail ?? '',
        /cannot be shown safe on a partial graph/,
      );
    });
    await using(removeCancel, async (workspace) => {
      const { changeSet, evidence } = await phase(workspace, 'contract');
      assert.equal(changeSet.status, 'awaiting_approval', changeSet.blockedReason);
      assert.ok(
        evidence?.uncertainties.some((item) => /consumers outside this workspace cannot be known/.test(item)),
      );
      await assert.rejects(
        workspace.harness.coordination.approve(changeSet.id),
        isError('usage', /--acknowledge-unknown-consumers/),
      );
      const approvedSet = await workspace.harness.coordination.approve(changeSet.id, {
        acknowledgeUnknownConsumers: true,
      });
      assert.equal(approvedSet.approval?.acknowledgedUnknownConsumers, true);
    });
  });
});

describe('the blackboard', () => {
  it('holds what each owner wrote, versioned, and agents cannot write a decision', () =>
    using({}, async (workspace) => {
      const { harness } = workspace;
      const { changeSet, task } = await approved(workspace);
      const entries = harness.coordination.blackboard(changeSet.id);
      assert.deepEqual(
        entries.map((entry) => [entry.key, entry.owner]),
        [
          ['approval', 'user'],
          ['contract/reservation-api', 'coordinator'],
          ['evidence', 'coordinator'],
          ['integration/contract-calls', 'coordinator'],
          ['plan', 'coordinator'],
          ['verification/bff', 'coordinator'],
          ['verification/core', 'coordinator'],
        ],
      );
      const agent = { agentId: 'agent:run', taskId: task.id };
      const forged = {
        decidedBy: 'agent:run',
        evidenceId: 'SYSEV-0001',
        compositionDigest: `sha256:${'0'.repeat(64)}`,
      };
      // Default deny: the agent has no grant on the blackboard at all.
      assert.throws(
        () => harness.coordination.blackboardPut(changeSet.id, 'approval', forged, 1, agent),
        isError('authorization-denied'),
      );
      assert.throws(
        () => harness.coordination.blackboardPut(changeSet.id, 'notes/repo:bff', { text: 'x' }, 0, agent),
        isError('authorization-denied'),
      );

      harness.coordination.grantNotes(changeSet.id, 'agent:run');
      const note = harness.coordination.blackboardPut(
        changeSet.id,
        'notes/repo:bff',
        { text: 'the client now calls the refund operation' },
        0,
        agent,
      );
      assert.deepEqual([note.version, note.owner, note.writtenBy], [1, 'agent', 'agent:run']);
      // The grant covers notes only; a decision stays out of reach.
      assert.throws(
        () => harness.coordination.blackboardPut(changeSet.id, 'approval', forged, 1, agent),
        isError('authorization-denied'),
      );
      // Compare-and-set: a writer that did not read the current version is refused.
      assert.throws(
        () => harness.coordination.blackboardPut(changeSet.id, 'notes/repo:bff', { text: 'again' }, 0, agent),
        isError('conflict', /is at version 1, not 0/),
      );
      assert.equal(
        harness.coordination.blackboardPut(changeSet.id, 'notes/repo:bff', { text: 'again' }, 1, agent)
          .version,
        2,
      );
      // Not even the user can write what the coordinator owns.
      assert.throws(
        () =>
          harness.coordination.blackboardPut(
            changeSet.id,
            'evidence',
            { evidenceId: 'x', status: 'passed', compositionDigest: forged.compositionDigest },
            1,
          ),
        isError('authorization-denied', /owned by the coordinator/),
      );
    }));
});

describe('the command line', () => {
  it('drives a change set from the DAG to publication', async () => {
    const workspace = await makeCoordinationWorkspace({});
    try {
      const { task, run } = await prepared(workspace).then(async (context) => {
        // Start over from the CLI: abandon the change set prepared in-process.
        await workspace.harness.coordination.abandon(context.changeSet.id);
        return context;
      });
      workspace.harness.close();
      const { root, env } = workspace;
      const hdp = (...args: string[]) => runCli(args, { cwd: root, env });
      const json = async (...args: string[]) => {
        const result = await hdp(...args, '--json');
        assert.equal(result.code, 0, result.stdout + result.stderr);
        return result.json;
      };

      const dag = await hdp('task', 'dag', task.id);
      assert.match(dag.stdout, /contract:reservation-api\s+contract\s+core/);
      assert.match(dag.stdout, /order: contract:reservation-api → repo:bff → repo:core → integration/);
      assert.match((await hdp('integration', 'show')).stdout, /approved: yes/);

      const changeSet = await json('changeset', 'prepare', run.id);
      assert.deepEqual([changeSet.id, changeSet.status], ['CHANGE-0002', 'prepared']);
      const verified = await json('changeset', 'verify', changeSet.id);
      assert.equal(verified.changeSet.status, 'awaiting_approval');
      const matrix = await hdp('changeset', 'matrix', changeSet.id);
      assert.match(matrix.stdout, /bff-app\s+passed\s+incompatible/);
      assert.match(matrix.stdout, /web-ui\s+passed\s+-/);
      assert.match((await hdp('changeset', 'evidence', changeSet.id)).stdout, /current\s+yes/);

      assert.equal((await json('changeset', 'approve', changeSet.id)).status, 'verified');
      const published = await hdp('changeset', 'publish', changeSet.id);
      assert.equal(published.code, 0, published.stdout + published.stderr);
      assert.match(published.stdout, /CHANGE-0002 — COMPLETED/);
      assert.match(
        published.stdout,
        /core\s+hdp\/task-0001\s+main\s+[0-9a-f]{12}\s+-\s+succeeded\s+succeeded \(CR-/,
      );
      assert.match(
        (await hdp('blackboard', changeSet.id, '--prefix', 'publication/')).stdout,
        /publication\/bff\s+coordinator/,
      );
      assert.match((await hdp('changeset', 'list')).stdout, /CHANGE-0001\s+TASK-0001\s+failed/);
      // A stale evidence is an exit code a script can act on.
      mkdirSync(dirname(join(workspace.repo('core'), 'src/late.ts')), { recursive: true });
      await workspace.commit('core', 'src/late.ts', 'export const late = 1;\n');
      const stale = await hdp('changeset', 'evidence', changeSet.id);
      assert.equal(stale.code, 10);
      assert.match(stale.stdout, /main of core moved/);
    } finally {
      workspace.dispose();
    }
  });
});
