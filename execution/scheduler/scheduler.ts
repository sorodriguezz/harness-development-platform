// Deterministic Task Scheduler (spec §17.2). Given a graph of nodes and their dependencies
// it decides what may run next, and nothing else: no model is involved and the same graph
// and states always give the same decision. A failed node blocks what depends on it, work
// that does not depend on it continues, two nodes that write the same resource never run
// together, and a cycle is reported — never resolved by inventing an order.

export interface GraphNode {
  id: string;
  dependencies: string[];
  /** Resources the node writes. Nodes sharing one are never run at the same time. */
  writes?: string[];
}

export type NodeState = 'pending' | 'running' | 'done' | 'failed' | 'blocked';

export interface GraphProblem {
  kind: 'duplicate' | 'unknown-dependency' | 'cycle' | 'write-conflict';
  nodes: string[];
  message: string;
  /** A write conflict is handled by the scheduler (mutual exclusion); the others are not. */
  blocking: boolean;
}

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Problems of a graph: duplicate ids, unknown dependencies, cycles and unordered writers. */
export function validateGraph(nodes: GraphNode[]): GraphProblem[] {
  const problems: GraphProblem[] = [];
  const ids = new Set<string>();
  for (const node of nodes) {
    if (ids.has(node.id))
      problems.push({
        kind: 'duplicate',
        nodes: [node.id],
        message: `duplicate node id "${node.id}"`,
        blocking: true,
      });
    ids.add(node.id);
  }
  for (const node of nodes) {
    for (const dependency of node.dependencies) {
      if (!ids.has(dependency))
        problems.push({
          kind: 'unknown-dependency',
          nodes: [node.id, dependency],
          message: `"${node.id}" depends on unknown node "${dependency}"`,
          blocking: true,
        });
    }
  }
  for (const cycle of cycles(nodes)) {
    problems.push({
      kind: 'cycle',
      nodes: cycle,
      message: `${cycle.join(', ')} depend on each other in a cycle; share a contract, expand compatibly or change them as one coordinated group`,
      blocking: true,
    });
  }
  if (problems.some((problem) => problem.blocking)) return problems;

  const reach = reachability(nodes);
  const sorted = [...nodes].sort((a, b) => byId(a.id, b.id));
  for (const [index, a] of sorted.entries()) {
    for (const b of sorted.slice(index + 1)) {
      const shared = (a.writes ?? []).filter((resource) => (b.writes ?? []).includes(resource));
      if (shared.length === 0) continue;
      if (reach.get(a.id)?.has(b.id) || reach.get(b.id)?.has(a.id)) continue;
      problems.push({
        kind: 'write-conflict',
        nodes: [a.id, b.id],
        message: `"${a.id}" and "${b.id}" both write ${shared.join(', ')} and neither depends on the other; they will not run at the same time`,
        blocking: false,
      });
    }
  }
  return problems;
}

/** Groups of nodes that depend on each other (strongly connected components of size > 1, or a self-loop). */
export function cycles(nodes: GraphNode[]): string[][] {
  const known = new Map(nodes.map((node) => [node.id, node]));
  let counter = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const found: string[][] = [];

  const visit = (id: string) => {
    index.set(id, counter);
    low.set(id, counter);
    counter += 1;
    stack.push(id);
    onStack.add(id);
    for (const dependency of [...(known.get(id)?.dependencies ?? [])].sort(byId)) {
      if (!known.has(dependency)) continue;
      if (!index.has(dependency)) {
        visit(dependency);
        low.set(id, Math.min(low.get(id) as number, low.get(dependency) as number));
      } else if (onStack.has(dependency)) {
        low.set(id, Math.min(low.get(id) as number, index.get(dependency) as number));
      }
    }
    if (low.get(id) === index.get(id)) {
      const component: string[] = [];
      let member: string | undefined;
      do {
        member = stack.pop() as string;
        onStack.delete(member);
        component.push(member);
      } while (member !== id);
      const selfLoop = known.get(id)?.dependencies.includes(id) ?? false;
      if (component.length > 1 || selfLoop) found.push(component.sort(byId));
    }
  };
  for (const id of [...known.keys()].sort(byId)) if (!index.has(id)) visit(id);
  return found.sort((a, b) => byId(a[0] ?? '', b[0] ?? ''));
}

/** For each node, everything it depends on, directly or not. */
function reachability(nodes: GraphNode[]): Map<string, Set<string>> {
  const known = new Map(nodes.map((node) => [node.id, node]));
  const reach = new Map<string, Set<string>>();
  const visit = (id: string): Set<string> => {
    const cached = reach.get(id);
    if (cached) return cached;
    const set = new Set<string>();
    reach.set(id, set);
    for (const dependency of known.get(id)?.dependencies ?? []) {
      if (!known.has(dependency)) continue;
      set.add(dependency);
      for (const further of visit(dependency)) set.add(further);
    }
    return set;
  };
  for (const node of nodes) visit(node.id);
  return reach;
}

/** Ids in an order that respects dependencies; ties broken by id. Undefined when there is a cycle. */
export function topologicalOrder(nodes: GraphNode[]): string[] | undefined {
  const done = new Set<string>();
  const ordered: string[] = [];
  let pending = [...nodes].sort((a, b) => byId(a.id, b.id));
  while (pending.length > 0) {
    const ready = pending.find((node) => node.dependencies.every((dependency) => done.has(dependency)));
    if (!ready) return undefined;
    done.add(ready.id);
    ordered.push(ready.id);
    pending = pending.filter((node) => node.id !== ready.id);
  }
  return ordered;
}

/**
 * Marks as blocked every pending node that depends, directly or not, on a failed or blocked
 * one. Returns a new state map.
 */
export function propagateBlocks(
  nodes: GraphNode[],
  states: Record<string, NodeState>,
): Record<string, NodeState> {
  const next = { ...states };
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of nodes) {
      if ((next[node.id] ?? 'pending') !== 'pending') continue;
      if (
        node.dependencies.some(
          (dependency) => next[dependency] === 'failed' || next[dependency] === 'blocked',
        )
      ) {
        next[node.id] = 'blocked';
        changed = true;
      }
    }
  }
  return next;
}

/**
 * The nodes to start now: pending, with every dependency done, not sharing a written
 * resource with a running node or with one chosen before it, in id order, up to the free
 * slots. Pure: the decision depends only on the graph and the states.
 */
export function nextReady(
  nodes: GraphNode[],
  states: Record<string, NodeState>,
  maxConcurrency: number,
): string[] {
  const state = (id: string) => states[id] ?? 'pending';
  const running = nodes.filter((node) => state(node.id) === 'running');
  const slots = Math.max(1, maxConcurrency) - running.length;
  if (slots <= 0) return [];
  const busy = new Set(running.flatMap((node) => node.writes ?? []));
  const chosen: string[] = [];
  for (const node of [...nodes].sort((a, b) => byId(a.id, b.id))) {
    if (chosen.length >= slots) break;
    if (state(node.id) !== 'pending') continue;
    if (!node.dependencies.every((dependency) => state(dependency) === 'done')) continue;
    const writes = node.writes ?? [];
    if (writes.some((resource) => busy.has(resource))) continue;
    for (const resource of writes) busy.add(resource);
    chosen.push(node.id);
  }
  return chosen;
}

export interface RunGraphOptions<N extends GraphNode> {
  maxConcurrency: number;
  /** States carried over from an earlier, interrupted execution. */
  initial?: Record<string, NodeState>;
  signal?: AbortSignal;
  /** Called after every state change, in the order they happen. */
  onChange?: (node: N, state: NodeState) => void;
}

/**
 * Runs a graph to the end. The worker returns whether its node succeeded; a worker that
 * throws counts as failed. Nodes left `running` by an earlier execution are run again: the
 * worker is expected to be idempotent or to reconcile.
 */
export async function runGraph<N extends GraphNode>(
  nodes: N[],
  worker: (node: N, signal?: AbortSignal) => Promise<boolean>,
  options: RunGraphOptions<N>,
): Promise<Record<string, NodeState>> {
  const blocking = validateGraph(nodes).filter((problem) => problem.blocking);
  if (blocking.length > 0) throw new Error(blocking.map((problem) => problem.message).join('; '));

  const known = new Map(nodes.map((node) => [node.id, node]));
  let states: Record<string, NodeState> = {};
  for (const node of nodes) {
    const carried = options.initial?.[node.id];
    states[node.id] = carried === 'done' ? 'done' : 'pending';
  }
  const set = (id: string, state: NodeState) => {
    states[id] = state;
    options.onChange?.(known.get(id) as N, state);
  };
  const active = new Map<string, Promise<void>>();

  while (true) {
    const before = states;
    states = propagateBlocks(nodes, states);
    for (const node of nodes)
      if (states[node.id] !== before[node.id]) options.onChange?.(node, states[node.id] as NodeState);

    if (!options.signal?.aborted) {
      for (const id of nextReady(nodes, states, options.maxConcurrency)) {
        const node = known.get(id) as N;
        set(id, 'running');
        active.set(
          id,
          worker(node, options.signal)
            .then(
              (ok) => (ok ? 'done' : 'failed') as NodeState,
              () => 'failed' as NodeState,
            )
            .then((state) => {
              set(id, state);
              active.delete(id);
            }),
        );
      }
    }
    if (active.size === 0) break;
    await Promise.race(active.values());
  }
  return states;
}
