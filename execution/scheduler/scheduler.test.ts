import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import {
  cycles,
  type GraphNode,
  nextReady,
  propagateBlocks,
  runGraph,
  topologicalOrder,
  validateGraph,
} from './index.ts';

const node = (id: string, dependencies: string[] = [], writes: string[] = []): GraphNode => ({
  id,
  dependencies,
  writes,
});

/** The graph of spec §17.2: a contract, three implementations, integration. */
const FEATURE = [
  node('contract'),
  node('core', ['contract'], ['core']),
  node('bff', ['contract'], ['bff']),
  node('notify', ['contract'], ['notifications']),
  node('ui', ['bff'], ['frontend']),
  node('integration', ['core', 'ui', 'notify']),
];

describe('graph validation', () => {
  it('accepts a graph with no problems', () => {
    assert.deepEqual(validateGraph(FEATURE), []);
  });

  it('reports duplicates and unknown dependencies', () => {
    const problems = validateGraph([node('a'), node('a'), node('b', ['ghost'])]);
    assert.deepEqual(
      problems.map((problem) => problem.kind),
      ['duplicate', 'unknown-dependency'],
    );
  });

  it('reports every cycle with its members and does not order them', () => {
    const graph = [node('a', ['c']), node('b', ['a']), node('c', ['b']), node('d'), node('e', ['e'])];
    assert.deepEqual(cycles(graph), [['a', 'b', 'c'], ['e']]);
    assert.equal(topologicalOrder(graph), undefined);
    const problems = validateGraph(graph);
    assert.deepEqual(
      problems.map((problem) => [problem.kind, problem.nodes]),
      [
        ['cycle', ['a', 'b', 'c']],
        ['cycle', ['e']],
      ],
    );
    assert.match(problems[0]?.message ?? '', /coordinated group/);
  });

  it('detects two unordered nodes that write the same resource', () => {
    const problems = validateGraph([
      node('a', [], ['core']),
      node('b', [], ['core']),
      node('c', ['a'], ['core']),
    ]);
    assert.deepEqual(
      problems.map((problem) => [problem.kind, problem.nodes, problem.blocking]),
      [
        ['write-conflict', ['a', 'b'], false],
        ['write-conflict', ['b', 'c'], false],
      ],
    );
  });
});

describe('scheduling decisions', () => {
  it('orders ties by id, whatever the order the nodes were given in', () => {
    const order = topologicalOrder(FEATURE);
    assert.deepEqual(order, ['contract', 'bff', 'core', 'notify', 'ui', 'integration']);
    assert.deepEqual(topologicalOrder([...FEATURE].reverse()), order);
  });

  it('starts only what is ready, within the concurrency limit', () => {
    assert.deepEqual(nextReady(FEATURE, {}, 4), ['contract']);
    const afterContract = { contract: 'done' as const };
    assert.deepEqual(nextReady(FEATURE, afterContract, 2), ['bff', 'core']);
    assert.deepEqual(nextReady(FEATURE, { ...afterContract, bff: 'running' }, 2), ['core']);
    assert.deepEqual(nextReady(FEATURE, { ...afterContract, bff: 'running', core: 'running' }, 2), []);
  });

  it('never starts two writers of the same resource together', () => {
    const graph = [node('a', [], ['core']), node('b', [], ['core']), node('c', [], ['bff'])];
    assert.deepEqual(nextReady(graph, {}, 3), ['a', 'c']);
    assert.deepEqual(nextReady(graph, { a: 'running', c: 'running' }, 3), []);
    assert.deepEqual(nextReady(graph, { a: 'done', c: 'running' }, 3), ['b']);
  });

  it('blocks everything that depends on a failure and nothing else', () => {
    const states = propagateBlocks(FEATURE, { contract: 'done', bff: 'failed' });
    assert.deepEqual(states, { contract: 'done', bff: 'failed', ui: 'blocked', integration: 'blocked' });
    assert.deepEqual(nextReady(FEATURE, states, 4), ['core', 'notify']);
  });
});

describe('running a graph', () => {
  it('respects dependencies and the concurrency limit', async () => {
    let running = 0;
    let peak = 0;
    const finished: string[] = [];
    const states = await runGraph(
      FEATURE,
      async (item) => {
        for (const dependency of item.dependencies) assert.ok(finished.includes(dependency));
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        finished.push(item.id);
        return true;
      },
      { maxConcurrency: 2 },
    );
    assert.equal(peak, 2);
    assert.ok(Object.values(states).every((state) => state === 'done'));
  });

  it('lets independent work finish when a node fails, and blocks its dependents', async () => {
    const started: string[] = [];
    const states = await runGraph(
      FEATURE,
      async (item) => {
        started.push(item.id);
        if (item.id === 'bff') throw new Error('boom');
        return true;
      },
      { maxConcurrency: 1 },
    );
    assert.deepEqual(started, ['contract', 'bff', 'core', 'notify']);
    assert.deepEqual(states, {
      contract: 'done',
      core: 'done',
      bff: 'failed',
      notify: 'done',
      ui: 'blocked',
      integration: 'blocked',
    });
  });

  it('continues an interrupted execution without repeating what was done', async () => {
    const started: string[] = [];
    await runGraph(
      FEATURE,
      async (item) => {
        started.push(item.id);
        return true;
      },
      { maxConcurrency: 1, initial: { contract: 'done', bff: 'done', core: 'running', ui: 'failed' } },
    );
    assert.deepEqual(started, ['core', 'notify', 'ui', 'integration']);
  });

  it('refuses a graph with a cycle', async () => {
    await assert.rejects(
      runGraph([node('a', ['b']), node('b', ['a'])], async () => true, { maxConcurrency: 1 }),
      /cycle/,
    );
  });

  it('is deterministic and complete for any acyclic graph (property)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(fc.nat(), { maxLength: 4 }), { minLength: 1, maxLength: 12 }),
        fc.integer({ min: 1, max: 4 }),
        async (shape, maxConcurrency) => {
          // Node i may depend only on earlier nodes, so the graph is acyclic by construction.
          const graph = shape.map((dependencies, index) =>
            node(`n${String(index).padStart(2, '0')}`, [
              ...new Set(
                dependencies
                  .filter(() => index > 0)
                  .map((value) => `n${String(value % index).padStart(2, '0')}`),
              ),
            ]),
          );
          const trace = async () => {
            const order: string[] = [];
            const done = new Set<string>();
            const states = await runGraph(
              graph,
              async (item) => {
                assert.ok(item.dependencies.every((dependency) => done.has(dependency)));
                order.push(item.id);
                done.add(item.id);
                return true;
              },
              { maxConcurrency },
            );
            assert.ok(Object.values(states).every((state) => state === 'done'));
            return order;
          };
          assert.deepEqual(await trace(), await trace());
        },
      ),
      { numRuns: 60 },
    );
  });
});
