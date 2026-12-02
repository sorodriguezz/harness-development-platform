// Cross-Repository Impact Analyzer (spec §16.7, §19). From what changed, it derives three
// independent sets — repositories to read, to modify and to verify — and says what it cannot
// know. It never widens a task's scope: it reports what lies outside it.
import type { Id, RepositoryScope, SystemRelationship } from '../../core/contracts/index.ts';
import type { RegisteredContract } from '../contract-registry/index.ts';
import type { ComponentRecord, Coverage } from '../system-graph/index.ts';

const DEPENDENCY_TYPES = new Set([
  'imports',
  'calls',
  'depends-on',
  'consumes-api',
  'consumes-event',
  'generates-client',
]);

export interface ImpactInput {
  /** Changed files per repository. */
  changes: Record<Id, string[]>;
  components: ComponentRecord[];
  contracts: RegisteredContract[];
  relationships: SystemRelationship[];
  coverage: Coverage;
  /** Declared scope of the task, to report what the impact reaches beyond it. */
  scope?: RepositoryScope;
}

export interface ImpactReport {
  changedRepositories: Id[];
  affectedComponents: Id[];
  affectedContracts: { contractId: Id; provider: Id; file: string; version: string }[];
  /** Known consumers of affected contracts, with how each one is known. */
  consumers: {
    contractId: Id;
    componentId: Id;
    repositoryId: Id;
    status: SystemRelationship['status'];
    evidence: string[];
  }[];
  repositories: { read: Id[]; write: Id[]; verify: Id[] };
  unknownDependencies: string[];
  coverage: Coverage;
  /** Affected repositories the task's declared scope does not include. */
  outsideScope: { write: Id[]; verify: Id[] };
}

export function analyzeImpact(input: ImpactInput): ImpactReport {
  const { components, contracts, relationships, coverage } = input;
  const changedRepositories = Object.keys(input.changes)
    .filter((repositoryId) => (input.changes[repositoryId] ?? []).length > 0)
    .sort();
  const repositoryOf = new Map(components.map((component) => [component.id, component.repositoryId]));

  const affected = new Set<Id>();
  for (const component of components) {
    const files = input.changes[component.repositoryId] ?? [];
    const prefix = component.path ? `${component.path.replace(/\/+$/, '')}/` : '';
    if (files.some((file) => !prefix || file.startsWith(prefix))) affected.add(component.id);
  }

  const affectedContracts = contracts
    .filter((contract) => (input.changes[contract.provider.repositoryId] ?? []).includes(contract.sourceRef))
    .map((contract) => ({
      contractId: contract.id,
      provider: contract.provider.componentId,
      file: contract.sourceRef,
      version: contract.version,
    }));
  const contractIds = new Set(affectedContracts.map((contract) => contract.contractId));

  const consumers = relationships
    .filter((r) => r.type === 'consumes-api' && r.contractId && contractIds.has(r.contractId))
    .map((r) => ({
      contractId: r.contractId as Id,
      componentId: r.sourceComponent,
      repositoryId: repositoryOf.get(r.sourceComponent) ?? '(unknown)',
      status: r.status,
      evidence: [...new Set(r.evidence.map((item) => item.kind))].sort(),
    }));

  // Who depends on what changed must be verified; what the changed code depends on must be read.
  const dependents = relationships.filter(
    (r) => DEPENDENCY_TYPES.has(r.type) && affected.has(r.targetComponent),
  );
  const dependencies = relationships.filter(
    (r) => DEPENDENCY_TYPES.has(r.type) && affected.has(r.sourceComponent),
  );
  const repositories = (componentIds: Id[]) =>
    [...new Set(componentIds.flatMap((id) => repositoryOf.get(id) ?? []))].sort();

  const write = changedRepositories;
  const verify = [
    ...new Set([
      ...write,
      ...consumers.map((consumer) => consumer.repositoryId).filter((id) => id !== '(unknown)'),
      ...repositories(dependents.map((r) => r.sourceComponent)),
    ]),
  ].sort();
  const read = repositories(dependencies.map((r) => r.targetComponent)).filter((id) => !write.includes(id));

  const unknownDependencies: string[] = [];
  if (coverage.skipped.length > 0) {
    unknownDependencies.push(
      `repositories not indexed, where consumers may exist: ${coverage.skipped
        .map((item) => `${item.repositoryId} (${item.reason})`)
        .join(', ')}`,
    );
  }
  if (affectedContracts.length > 0) {
    unknownDependencies.push('consumers outside this workspace cannot be known from the graph');
  }
  const stale = [...consumers.filter((c) => c.status === 'stale').map((c) => c.componentId)];
  if (stale.length > 0)
    unknownDependencies.push(`relationships known only from outdated evidence: ${stale.join(', ')}`);

  const scope = input.scope;
  const outsideScope = scope
    ? {
        write: write.filter((id) => !scope.write.includes(id)),
        verify: verify.filter((id) => !scope.verify.includes(id) && !scope.write.includes(id)),
      }
    : { write: [], verify: [] };

  return {
    changedRepositories,
    affectedComponents: [...affected].sort(),
    affectedContracts,
    consumers,
    repositories: { read, write, verify },
    unknownDependencies,
    coverage,
    outsideScope,
  };
}
