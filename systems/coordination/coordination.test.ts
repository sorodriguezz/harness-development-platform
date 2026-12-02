import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HdpError, type SystemRelationship, systemClock } from '../../core/contracts/index.ts';
import { openDatabase } from '../../core/state/index.ts';
import { Blackboard, type DagInput, deriveDag, planFromDag, publicationOrder, ruleFor } from './index.ts';

const edge = (
  source: string,
  type: SystemRelationship['type'],
  target: string,
  extra: Partial<SystemRelationship> = {},
): SystemRelationship => ({
  id: `${source}-${type}-${target}`,
  sourceComponent: source,
  targetComponent: target,
  type,
  status: 'verified',
  evidence: [],
  ...extra,
});

/** Cycles of a small graph, by brute force: enough for these tests. */
const cyclesOf: DagInput['cyclesOf'] = (nodes) => {
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean => {
    if (seen.has(from)) return false;
    seen.add(from);
    const next = nodes.find((node) => node.id === from)?.dependencies ?? [];
    return next.includes(to) || next.some((id) => reaches(id, to, seen));
  };
  const groups: string[][] = [];
  for (const node of nodes) {
    if (groups.some((group) => group.includes(node.id))) continue;
    const group = nodes
      .filter((other) => other.id === node.id || (reaches(node.id, other.id) && reaches(other.id, node.id)))
      .map((other) => other.id)
      .sort();
    if (group.length > 1) groups.push(group);
  }
  return groups;
};

const input = (overrides: Partial<DagInput>): DagInput => ({
  objective: 'Cancel a reservation from the web application',
  write: ['core', 'bff', 'frontend'],
  components: [
    { id: 'core-service', repositoryId: 'core' },
    { id: 'bff-app', repositoryId: 'bff' },
    { id: 'web-ui', repositoryId: 'frontend' },
    { id: 'notifier', repositoryId: 'notifications' },
  ],
  relationships: [edge('bff-app', 'calls', 'core-service'), edge('web-ui', 'calls', 'bff-app')],
  contracts: [],
  notIndexed: [],
  cyclesOf,
  ...overrides,
});
const shape = (dag: ReturnType<typeof deriveDag>) => dag.nodes.map((node) => [node.id, node.dependencies]);

describe('dependency DAG', () => {
  it('orders a consumer after its provider', () => {
    const dag = deriveDag(input({}));
    assert.deepEqual(shape(dag), [
      ['repo:bff', ['repo:core']],
      ['repo:core', []],
      ['repo:frontend', ['repo:bff']],
      ['integration', ['repo:bff', 'repo:core', 'repo:frontend']],
    ]);
    assert.deepEqual(dag.unknowns, []);
    assert.deepEqual(publicationOrder(dag, ['bff', 'core', 'frontend']), {
      bff: ['core'],
      core: [],
      frontend: ['bff'],
    });
  });

  it('puts a contract first when provider and consumers change together', () => {
    const dag = deriveDag(
      input({
        write: ['core', 'bff', 'notifications'],
        relationships: [edge('bff-app', 'consumes-api', 'core-service', { contractId: 'api' })],
        contracts: [
          {
            id: 'api',
            providerRepositoryId: 'core',
            sourceRef: 'openapi.yaml',
            consumerComponents: ['notifier'],
          },
        ],
      }),
    );
    // Once the contract is fixed, both sides are implemented against it, in no forced order.
    assert.deepEqual(shape(dag), [
      ['contract:api', []],
      ['repo:bff', ['contract:api']],
      ['repo:core', ['contract:api']],
      ['repo:notifications', ['contract:api']],
      ['integration', ['repo:bff', 'repo:core', 'repo:notifications']],
    ]);
    const plan = planFromDag('TASK-1', dag, ['contract:api', 'repo:bff', 'repo:core', 'repo:notifications']);
    assert.deepEqual(
      plan.steps.map((step) => [step.id, step.repositoryScope.write]),
      [
        ['contract:api', ['core']],
        ['repo:bff', ['bff']],
        ['repo:core', ['core']],
        ['repo:notifications', ['notifications']],
      ],
    );
  });

  it('leaves a contract alone when its consumers are not part of the task', () => {
    const dag = deriveDag(
      input({
        write: ['core', 'frontend'],
        relationships: [],
        contracts: [
          {
            id: 'api',
            providerRepositoryId: 'core',
            sourceRef: 'openapi.yaml',
            consumerComponents: ['bff-app'],
          },
        ],
      }),
    );
    assert.deepEqual(shape(dag), [
      ['repo:core', []],
      ['repo:frontend', []],
      ['integration', ['repo:core', 'repo:frontend']],
    ]);
  });

  it('changes repositories that depend on each other as one group, without inventing an order', () => {
    const dag = deriveDag(
      input({
        relationships: [
          edge('bff-app', 'calls', 'core-service'),
          edge('core-service', 'imports', 'bff-app'),
          edge('web-ui', 'calls', 'bff-app'),
        ],
      }),
    );
    assert.deepEqual(shape(dag), [
      ['group:bff+core', []],
      ['repo:frontend', ['group:bff+core']],
      ['integration', ['group:bff+core', 'repo:frontend']],
    ]);
    const group = dag.nodes[0];
    assert.deepEqual([group?.kind, group?.repositories], ['group', ['bff', 'core']]);
    assert.match(group?.reason ?? '', /depend on each other/);
  });

  it('says what it does not know instead of assuming independence', () => {
    const dag = deriveDag(
      input({
        notIndexed: ['frontend'],
        relationships: [edge('bff-app', 'calls', 'core-service', { status: 'stale' })],
      }),
    );
    assert.deepEqual(dag.unknowns, [
      'bff-app calls core-service was last seen in a repository that can no longer be read',
      'frontend is not indexed: what it depends on, and what depends on it, is unknown',
    ]);
  });

  it('ignores relationships that do not order work, and repositories outside the task', () => {
    const dag = deriveDag(
      input({
        write: ['core', 'bff'],
        relationships: [
          edge('core-service', 'tested-by', 'bff-app'),
          edge('web-ui', 'calls', 'core-service'),
        ],
      }),
    );
    assert.deepEqual(shape(dag), [
      ['repo:bff', []],
      ['repo:core', []],
      ['integration', ['repo:bff', 'repo:core']],
    ]);
  });

  it('has no integration node for one repository', () => {
    assert.deepEqual(shape(deriveDag(input({ write: ['core'] }))), [['repo:core', []]]);
  });
});

describe('blackboard', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const board = () => {
    const dir = mkdtempSync(join(tmpdir(), 'hdp-board-'));
    const db = openDatabase(join(dir, 'hdp.sqlite'));
    return {
      blackboard: new Blackboard(db, systemClock),
      dispose: () => {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  };
  const write = { workspaceId: 'ws', scope: 'CHANGE-0001', writtenBy: 'user:test' };
  const isError = (code: HdpError['code'], pattern: RegExp) => (error: unknown) =>
    error instanceof HdpError && error.code === code && pattern.test(error.message);

  it('versions every key and refuses a writer that did not read the current version', () => {
    const { blackboard, dispose } = board();
    try {
      const value = { status: 'passed' as const, treeDigest: digest };
      const first = blackboard.put({
        ...write,
        key: 'verification/core',
        value,
        expectedVersion: 0,
        as: 'coordinator',
      });
      assert.deepEqual([first.version, first.owner], [1, 'coordinator']);
      assert.throws(
        () =>
          blackboard.put({
            ...write,
            key: 'verification/core',
            value,
            expectedVersion: 0,
            as: 'coordinator',
          }),
        isError('conflict', /is at version 1, not 0/),
      );
      const second = blackboard.put({
        ...write,
        key: 'verification/core',
        value: { ...value, status: 'failed' },
        expectedVersion: 1,
        as: 'coordinator',
      });
      assert.equal(second.version, 2);
      assert.deepEqual(blackboard.get('ws', 'CHANGE-0001', 'verification/core')?.value, {
        status: 'failed',
        treeDigest: digest,
      });
      // Scopes are separate.
      assert.equal(blackboard.get('ws', 'CHANGE-0002', 'verification/core'), undefined);
      assert.deepEqual(
        blackboard.list('ws', 'CHANGE-0001', 'verification/').map((entry) => entry.key),
        ['verification/core'],
      );
    } finally {
      dispose();
    }
  });

  it('lets only the owner of a key write it', () => {
    const { blackboard, dispose } = board();
    try {
      const approval = { decidedBy: 'agent:run', evidenceId: 'SYSEV-1', compositionDigest: digest };
      for (const as of ['agent', 'coordinator'] as const) {
        assert.throws(
          () => blackboard.put({ ...write, key: 'approval', value: approval, expectedVersion: 0, as }),
          isError('authorization-denied', /owned by the user/),
        );
      }
      assert.equal(
        blackboard.put({ ...write, key: 'approval', value: approval, expectedVersion: 0, as: 'user' })
          .version,
        1,
      );
      assert.equal(ruleFor('notes/step-1')?.owner, 'agent');
      assert.equal(ruleFor('notes/'), undefined);
    } finally {
      dispose();
    }
  });

  it('accepts only known keys, valid values and bounded sizes', () => {
    const { blackboard, dispose } = board();
    try {
      const put = (key: string, value: unknown, as: 'agent' | 'coordinator' = 'agent') =>
        blackboard.put({ ...write, key, value, expectedVersion: 0, as });
      assert.throws(
        () => put('conversation', { text: 'hello' }),
        isError('usage', /is not a key of the blackboard/),
      );
      assert.throws(() => put('notes/a', { text: 'x', extra: true }), isError('usage', /invalid value/));
      assert.throws(() => put('notes/a', { text: 'x'.repeat(2001) }), isError('usage', /invalid value/));
      assert.throws(
        () => put('verification/core', { status: 'green', treeDigest: digest }, 'coordinator'),
        isError('usage', /invalid value/),
      );
      assert.throws(
        () =>
          put(
            'plan',
            {
              nodes: Array.from({ length: 60 }, (_, index) => ({
                id: `node-${index}`,
                kind: 'implementation',
                dependencies: Array.from({ length: 20 }, (_item, other) => `dependency-${other}`),
                repositories: ['core'],
              })),
              unknowns: [],
            },
            'coordinator',
          ),
        isError('usage', /larger than 8192 bytes; store it as an artifact/),
      );
      assert.deepEqual(put('notes/a', { text: 'done' }).value, { text: 'done', artifactRefs: [] });
    } finally {
      dispose();
    }
  });
});
