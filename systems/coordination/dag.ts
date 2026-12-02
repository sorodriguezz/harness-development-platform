// Dependency DAG of a change across repositories (spec §17.2). It is derived from what the
// System Graph knows — no model is asked — so a multi-repository task gets its order without
// spending a planning inference. What the graph does not know is reported, never assumed.
import type {
  DagNode,
  DependencyDag,
  ExecutionPlan,
  Id,
  RelationshipType,
  SystemRelationship,
} from '../../core/contracts/index.ts';

/** Relationship types where the source needs the target to exist first. */
const DEPENDS_ON: RelationshipType[] = [
  'imports',
  'calls',
  'consumes-api',
  'consumes-event',
  'reads-database',
  'generates-client',
  'depends-on',
];

export interface DagInput {
  objective: string;
  /** Repositories the task may write. */
  write: Id[];
  components: { id: Id; repositoryId: Id }[];
  relationships: SystemRelationship[];
  contracts: { id: Id; providerRepositoryId: Id; sourceRef: string; consumerComponents: Id[] }[];
  /** Repositories the graph has no coverage of. */
  notIndexed: Id[];
  /** Groups of nodes that depend on each other. Supplied by the scheduler. */
  cyclesOf: (nodes: { id: string; dependencies: string[] }[]) => string[][];
}

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

export function deriveDag(input: DagInput): DependencyDag {
  const write = sorted(input.write);
  const repositoryOf = new Map(input.components.map((component) => [component.id, component.repositoryId]));
  const unknowns: string[] = [];
  for (const repositoryId of write) {
    if (input.notIndexed.includes(repositoryId))
      unknowns.push(`${repositoryId} is not indexed: what it depends on, and what depends on it, is unknown`);
  }

  // Repository-level dependencies among the repositories being changed.
  const edges = new Map<string, { from: Id; to: Id; because: string; contractId?: Id }>();
  for (const relationship of input.relationships) {
    if (!DEPENDS_ON.includes(relationship.type)) continue;
    const from = repositoryOf.get(relationship.sourceComponent);
    const to = repositoryOf.get(relationship.targetComponent);
    if (!from || !to || from === to || !write.includes(from) || !write.includes(to)) continue;
    if (relationship.status === 'stale')
      unknowns.push(
        `${relationship.sourceComponent} ${relationship.type} ${relationship.targetComponent} was last seen in a repository that can no longer be read`,
      );
    const because = `${relationship.sourceComponent} ${relationship.type} ${relationship.targetComponent}${relationship.contractId ? ` (${relationship.contractId})` : ''}`;
    const key = `${from}\0${to}\0${relationship.contractId ?? ''}`;
    if (!edges.has(key))
      edges.set(key, {
        from,
        to,
        because,
        ...(relationship.contractId ? { contractId: relationship.contractId } : {}),
      });
  }

  // A contract changed together with its consumers goes first: once it is fixed, provider
  // and consumers can be implemented against it independently.
  const contractNodes: DagNode[] = [];
  const consumersOfContract = new Map<Id, Id[]>();
  for (const contract of [...input.contracts].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (!write.includes(contract.providerRepositoryId)) continue;
    const consumers = sorted([
      ...contract.consumerComponents.flatMap((component) => repositoryOf.get(component) ?? []),
      ...[...edges.values()].filter((edge) => edge.contractId === contract.id).map((edge) => edge.from),
    ]).filter(
      (repositoryId) => write.includes(repositoryId) && repositoryId !== contract.providerRepositoryId,
    );
    if (consumers.length === 0) continue;
    consumersOfContract.set(contract.id, consumers);
    contractNodes.push({
      id: `contract:${contract.id}`,
      kind: 'contract',
      objective: `Update only the contract ${contract.id} (${contract.providerRepositoryId}/${contract.sourceRef}) as this task requires. Do not change any other file yet. Task: ${input.objective}`,
      dependencies: [],
      repositories: [contract.providerRepositoryId],
      contractId: contract.id,
      reason: `${contract.id} is provided by ${contract.providerRepositoryId} and consumed by ${consumers.join(', ')}, which change in the same task`,
    });
  }

  // Dependencies between implementations. A consumer that depends on a provider only
  // through a contract with its own node depends on that node instead.
  const direct = new Map<Id, Set<Id>>(write.map((repositoryId) => [repositoryId, new Set<Id>()]));
  const viaContract = new Map<Id, Set<string>>(
    write.map((repositoryId) => [repositoryId, new Set<string>()]),
  );
  for (const edge of edges.values()) {
    if (edge.contractId && consumersOfContract.has(edge.contractId))
      viaContract.get(edge.from)?.add(`contract:${edge.contractId}`);
    else direct.get(edge.from)?.add(edge.to);
  }
  for (const [contractId, consumers] of consumersOfContract) {
    for (const consumer of consumers) viaContract.get(consumer)?.add(`contract:${contractId}`);
  }
  for (const node of contractNodes) {
    for (const repositoryId of node.repositories) viaContract.get(repositoryId)?.add(node.id);
  }

  // Repositories that depend on each other are changed as one coordinated group. No order
  // between them is invented.
  const groups = input.cyclesOf(
    write.map((repositoryId) => ({ id: repositoryId, dependencies: sorted(direct.get(repositoryId) ?? []) })),
  );
  const nodeOf = new Map<Id, string>();
  for (const group of groups)
    for (const repositoryId of group) nodeOf.set(repositoryId, `group:${group.join('+')}`);
  for (const repositoryId of write)
    if (!nodeOf.has(repositoryId)) nodeOf.set(repositoryId, `repo:${repositoryId}`);

  const implementation: DagNode[] = [];
  for (const nodeId of sorted(nodeOf.values())) {
    const repositories = write.filter((repositoryId) => nodeOf.get(repositoryId) === nodeId);
    const dependencies = sorted([
      ...repositories.flatMap((repositoryId) =>
        [...(direct.get(repositoryId) ?? [])].map((id) => nodeOf.get(id) ?? ''),
      ),
      ...repositories.flatMap((repositoryId) => [...(viaContract.get(repositoryId) ?? [])]),
    ]).filter((dependency) => dependency && dependency !== nodeId);
    const grouped = repositories.length > 1;
    implementation.push({
      id: nodeId,
      kind: grouped ? 'group' : 'implementation',
      objective: `In ${repositories.join(' and ')}: implement what this task requires there${
        dependencies.length > 0 ? `, building on what ${dependencies.join(', ')} already changed` : ''
      }. Task: ${input.objective}`,
      dependencies,
      repositories,
      reason: grouped
        ? `${repositories.join(' and ')} depend on each other, so they change together as one group`
        : dependencies.length > 0
          ? `${repositories[0]} needs ${dependencies.join(', ')} first`
          : `${repositories[0]} has no known dependency on another repository of this task`,
    });
  }

  const nodes = [...contractNodes, ...implementation];
  if (write.length > 1) {
    nodes.push({
      id: 'integration',
      kind: 'integration',
      objective: 'Verify the changed repositories together, in the exact composition that will be delivered.',
      dependencies: implementation.map((node) => node.id),
      repositories: [],
      reason: 'changes to several repositories are revalidated after they are combined',
    });
  }
  return {
    nodes,
    edges: [...edges.values()]
      .map(({ from, to, because }) => ({ from, to, because }))
      .sort((a, b) => `${a.from}\0${a.to}`.localeCompare(`${b.from}\0${b.to}`)),
    unknowns: sorted(unknowns),
  };
}

/** The steps an agent executes: every node that writes. Integration is verification, not a step. */
export function planFromDag(taskId: Id, dag: DependencyDag, order: string[]): ExecutionPlan {
  const position = new Map(order.map((id, index) => [id, index]));
  const steps = dag.nodes
    .filter((node) => node.kind !== 'integration')
    .sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0));
  return {
    taskId,
    revision: 1,
    assumptions: dag.unknowns,
    steps: steps.map((node) => ({
      id: node.id,
      objective: node.objective,
      dependencies: node.dependencies,
      repositoryScope: { write: node.repositories },
      acceptanceIds: [],
      status: 'pending' as const,
    })),
  };
}

/** Repositories whose change must be published before `repositoryId`'s, per the DAG. */
export function publicationOrder(dag: DependencyDag, changed: Id[]): Record<Id, Id[]> {
  const result: Record<Id, Id[]> = {};
  for (const repositoryId of changed) {
    result[repositoryId] = sorted(
      dag.edges
        .filter((edge) => edge.from === repositoryId && changed.includes(edge.to))
        .map((edge) => edge.to),
    );
  }
  return result;
}
