// Cross-repository coordination use cases (MVP 8): the dependency DAG of a task, the
// blackboard, System Change Sets, system verification in an exact composition, approval and
// publication with partial-failure recovery. A task that changes one repository does not go
// through any of this unless a change set is asked for.
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import {
  type BlackboardEntry,
  type ChangeOperation,
  type CompatibilityCell,
  type CompositionEntry,
  type ContractChange,
  type DeliveryPhase,
  type DeliveryStrategy,
  type DependencyDag,
  type Digest,
  digestOf,
  digestOfValue,
  type EngineeringRun,
  type ExecutionPlan,
  HdpError,
  type Id,
  type IntegrationCheck,
  type Principal,
  type RepositoryChange,
  type SystemChangeSet,
  type SystemCheckResult,
  type SystemEvidencePackage,
  type VerificationReport,
} from '../../core/contracts/index.ts';
import {
  cycles,
  type GraphNode,
  type GraphProblem,
  runGraph,
  topologicalOrder,
  validateGraph,
} from '../../execution/scheduler/index.ts';
import {
  abandonChangeSet,
  type PublishPorts,
  publishChangeSet,
  reconcileChangeSet,
} from '../../systems/change-sets/index.ts';
import {
  buildMatrix,
  type ConsumerSide,
  diffOpenApi,
  matrixTable,
} from '../../systems/contract-compatibility/index.ts';
import { deriveDag, planFromDag, publicationOrder } from '../../systems/coordination/index.ts';
import {
  applicableChecks,
  type CompositionSource,
  composeEnvironment,
  ENVIRONMENT_KIND,
  ENVIRONMENT_LIMITS,
  type IntegrationEnvironment,
  integrationDigest,
  runIntegrationCheck,
} from '../../systems/integration-environments/index.ts';
import { repositoryPath } from '../../systems/workspace/index.ts';
import type { AssuranceUseCases } from './assurance.ts';
import type { HarnessParts } from './harness.ts';
import { requireSecondPerson } from './separation.ts';

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.java',
  '.kt',
  '.py',
  '.go',
  '.rb',
  '.cs',
]);
const MAX_SOURCE_FILES = 2_000;
const MAX_SOURCE_BYTES = 256 * 1024;

export interface EvidenceStatus {
  changeSetId: Id;
  current: boolean;
  staleReasons: string[];
  evidence?: SystemEvidencePackage;
}

interface CheckNode extends GraphNode {
  level: SystemCheckResult['level'];
  repositories: Id[];
  run(): Promise<SystemCheckResult>;
}

export class CoordinationUseCases {
  readonly #parts: HarnessParts;
  readonly #principal: () => Principal;
  readonly #assurance: AssuranceUseCases;

  constructor(parts: HarnessParts, principal: () => Principal, assurance: AssuranceUseCases) {
    this.#parts = parts;
    this.#principal = principal;
    this.#assurance = assurance;
  }

  // ---- Dependency DAG --------------------------------------------------------------------

  /** The DAG of a task, derived from the system graph without asking a model. */
  dag(taskId: Id): { dag: DependencyDag; problems: GraphProblem[]; order: string[] } {
    const { workspace, tasks, graph } = this.#parts;
    const task = tasks.get(taskId);
    const { manifest } = workspace;
    const coverage = graph.coverage(workspace);
    const consumersOf = (contractId: Id) => [
      ...(manifest.contracts.find((contract) => contract.id === contractId)?.consumers ?? []),
      ...graph.consumersOf(workspace.id, contractId).map((relationship) => relationship.sourceComponent),
    ];
    const dag = deriveDag({
      objective: task.contract.objective,
      write: task.contract.scope.write,
      components: manifest.components.map((component) => ({
        id: component.id,
        repositoryId: component.repository,
      })),
      relationships: graph.relationships(workspace.id),
      contracts: manifest.contracts.flatMap((contract) => {
        const provider = manifest.components.find((component) => component.id === contract.provider);
        return provider
          ? [
              {
                id: contract.id,
                providerRepositoryId: provider.repository,
                sourceRef: contract.source,
                consumerComponents: consumersOf(contract.id),
              },
            ]
          : [];
      }),
      notIndexed: coverage.skipped.map((item) => item.repositoryId),
      cyclesOf: (nodes) => cycles(nodes),
    });
    const nodes = dag.nodes.map((node) => ({
      id: node.id,
      dependencies: node.dependencies,
      writes: node.repositories,
    }));
    return { dag, problems: validateGraph(nodes), order: topologicalOrder(nodes) ?? [] };
  }

  /**
   * The plan of a run that changes several repositories. `undefined` for a task that writes
   * one repository: it takes the fast path and nothing here is consulted again.
   */
  planFor(taskId: Id): ExecutionPlan | undefined {
    const { tasks, journal, workspace, user, loadedConfig } = this.#parts;
    const task = tasks.get(taskId);
    if (task.contract.scope.write.length < 2) return undefined;
    const { dag, problems, order } = this.dag(taskId);
    const blocking = problems.filter((problem) => problem.blocking);
    if (blocking.length > 0)
      throw new HdpError('invalid-config', blocking.map((problem) => problem.message).join('; '));
    const plan = planFromDag(taskId, dag, order);
    // A small change across repositories is one agent with a selective context, not one
    // agent per repository (§17.1).
    const single = task.assessment.tier < loadedConfig.config.execution.runtime.planFromTier;
    const result: ExecutionPlan = single
      ? {
          ...plan,
          steps: [
            {
              id: 'all',
              objective: task.contract.objective,
              dependencies: [],
              repositoryScope: { write: [...task.contract.scope.write].sort() },
              acceptanceIds: [],
              status: 'pending',
            },
          ],
        }
      : plan;
    journal.append({
      type: 'dag.derived',
      workspaceId: workspace.id,
      principalId: user,
      taskId,
      payload: {
        nodes: dag.nodes.map((node) => ({ id: node.id, kind: node.kind, dependencies: node.dependencies })),
        edges: dag.edges,
        unknowns: dag.unknowns,
        steps: result.steps.map((step) => step.id),
        strategy: single ? 'single-agent-multiple-repositories' : 'sequential-coordination',
      },
    });
    return result;
  }

  // ---- Integration checks ----------------------------------------------------------------

  integrationChecks(): { checks: IntegrationCheck[]; digest: Digest; approved: boolean; approvedBy?: Id } {
    const { workspace, db } = this.#parts;
    const checks = workspace.manifest.integration?.checks ?? [];
    const digest = integrationDigest(checks);
    const row = db
      .prepare('SELECT digest, approved_by AS approvedBy FROM integration_profiles WHERE workspace_id = ?')
      .get(workspace.id) as { digest: string; approvedBy: string } | undefined;
    const approved = checks.length > 0 && row?.digest === digest;
    return { checks, digest, approved, ...(approved && row ? { approvedBy: row.approvedBy } : {}) };
  }

  /** A person approves the integration commands of the workspace manifest, as they are now. */
  approveIntegration() {
    const { workspace, db, kernel, journal, user, clock } = this.#parts;
    kernel.require({
      principal: this.#principal(),
      action: 'integration.approve',
      resource: `workspace:${workspace.id}`,
      context: { workspaceId: workspace.id },
    });
    const { checks, digest } = this.integrationChecks();
    if (checks.length === 0)
      throw new HdpError(
        'usage',
        'the workspace manifest declares no integration checks (integration.checks)',
      );
    db.prepare(
      `INSERT INTO integration_profiles (workspace_id, digest, approved_by, approved_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET digest = excluded.digest, approved_by = excluded.approved_by,
         approved_at = excluded.approved_at`,
    ).run(workspace.id, digest, user, clock.now().toISOString());
    journal.append({
      type: 'integration.approved',
      workspaceId: workspace.id,
      principalId: user,
      payload: { digest, checks: checks.map((check) => check.id) },
    });
    return this.integrationChecks();
  }

  // ---- Blackboard ------------------------------------------------------------------------

  blackboard(scope: Id, prefix = ''): BlackboardEntry[] {
    return this.#parts.blackboard.list(this.#parts.workspace.id, scope, prefix);
  }

  /**
   * A write by a person or an agent. Agents need a grant for the key and can only write the
   * keys agents own; a decision of a person can never be written by an agent.
   */
  blackboardPut(
    scope: Id,
    key: string,
    value: unknown,
    expectedVersion: number,
    actor: { agentId?: Id; taskId?: Id } = {},
  ): BlackboardEntry {
    const { kernel, workspace, blackboard, journal, user } = this.#parts;
    const principal: Principal = actor.agentId
      ? { agentId: actor.agentId, ...(actor.taskId ? { taskId: actor.taskId } : {}) }
      : this.#principal();
    kernel.require({
      principal,
      action: 'blackboard.write',
      resource: `blackboard:${scope}/${key}`,
      context: { workspaceId: workspace.id },
    });
    const entry = blackboard.put({
      workspaceId: workspace.id,
      scope,
      key,
      value,
      expectedVersion,
      as: actor.agentId ? 'agent' : 'user',
      writtenBy: actor.agentId ?? user,
    });
    journal.append({
      type: 'blackboard.written',
      workspaceId: workspace.id,
      principalId: actor.agentId ?? user,
      ...(actor.taskId ? { taskId: actor.taskId } : {}),
      payload: { scope, key, version: entry.version, owner: entry.owner },
    });
    return entry;
  }

  /** Lets the agent of a task leave notes on the blackboard of a change set or run. */
  grantNotes(scope: Id, agentId: Id): void {
    const { kernel } = this.#parts;
    kernel.grant({
      grantedBy: this.#principal(),
      principalKind: 'agent',
      principalId: agentId,
      action: 'blackboard.write',
      resource: `blackboard:${scope}/notes/*`,
    });
  }

  /** The coordinator's own write: read the version, then compare-and-set. */
  #post(scope: Id, key: string, value: unknown): void {
    const { blackboard, workspace, user, journal } = this.#parts;
    const current = blackboard.get(workspace.id, scope, key);
    if (current && JSON.stringify(current.value) === JSON.stringify(value)) return;
    const entry = blackboard.put({
      workspaceId: workspace.id,
      scope,
      key,
      value,
      expectedVersion: current?.version ?? 0,
      as: 'coordinator',
      writtenBy: user,
    });
    journal.append({
      type: 'blackboard.written',
      workspaceId: workspace.id,
      principalId: user,
      payload: { scope, key, version: entry.version, owner: entry.owner },
    });
  }

  // ---- Change sets -----------------------------------------------------------------------

  get(changeSetId: Id): SystemChangeSet {
    return this.#parts.changeSets.get(changeSetId);
  }

  list(): SystemChangeSet[] {
    return this.#parts.changeSets.list(this.#parts.workspace.id);
  }

  changeRequests() {
    return this.#parts.changeHost.list();
  }

  #require(resource: string): void {
    const { kernel, workspace } = this.#parts;
    kernel.require({
      principal: this.#principal(),
      action: 'changeset.manage',
      resource,
      context: { workspaceId: workspace.id },
    });
  }

  #userRoot(repositoryId: Id): string {
    const { workspace, registry } = this.#parts;
    return repositoryPath(workspace, registry.get(workspace.id, repositoryId));
  }

  /** The branch a repository's changes target, and where it is now. */
  async #target(repositoryId: Id): Promise<{ branch: string; head: string }> {
    const { workspace, registry, repositoryProvider } = this.#parts;
    const record = registry.get(workspace.id, repositoryId);
    const root = repositoryPath(workspace, record);
    const branch =
      record.revision === 'HEAD' ? await repositoryProvider.currentBranch(root) : record.revision;
    const head = branch ? await repositoryProvider.branchHead(root, branch) : undefined;
    if (!branch || !head)
      throw new HdpError(
        'conflict',
        `${repositoryId} has no local branch to target (revision "${record.revision}")`,
      );
    return { branch, head };
  }

  #readable(repositoryId: Id): boolean {
    const { kernel, workspace } = this.#parts;
    return kernel.check({
      principal: this.#principal(),
      action: 'repository.read',
      resource: `repository:${repositoryId}`,
      context: { workspaceId: workspace.id },
    }).allowed;
  }

  /**
   * Turns the verified result of a run into a change set: commits each candidate in HDP's
   * own copy, records the exact composition and the operations publication will need.
   * Nothing leaves this machine and no repository of the user is touched.
   */
  async prepare(
    runId: Id,
    options: { strategy?: DeliveryStrategy; phase?: DeliveryPhase } = {},
  ): Promise<SystemChangeSet> {
    const { runs, tasks, changeSets, repositoryProvider, workspace, user, loadedConfig } = this.#parts;
    this.#require(`run:${runId}`);
    const run = runs.get(runId);
    if (run.status !== 'completed')
      throw new HdpError(
        'conflict',
        `run ${runId} is ${run.status}; a change set is prepared from a completed run`,
      );
    const alive = changeSets.forRun(runId).find((item) => item.status !== 'failed');
    if (alive)
      throw new HdpError('conflict', `run ${runId} already has change set ${alive.id} (${alive.status})`);
    const strategy = options.strategy ?? 'coordinated-change';
    if (strategy === 'expand-migrate-contract' && !options.phase)
      throw new HdpError('usage', 'expand-migrate-contract needs a phase: expand, migrate or contract');
    if (strategy !== 'expand-migrate-contract' && options.phase)
      throw new HdpError('usage', 'a phase only applies to the expand-migrate-contract strategy');

    const task = tasks.get(run.taskId);
    const verified = run.attempts.at(-1)?.candidates ?? {};
    const changed = Object.keys(run.patchRefs).sort();
    if (changed.length === 0) throw new HdpError('conflict', `run ${runId} changed nothing`);
    const config = loadedConfig.config.coordination;
    const branch = `${config.branchPrefix}${run.taskId.toLowerCase()}`;
    const title = (task.contract.objective.split('\n')[0] ?? run.taskId).slice(0, 72);

    // Fast path: one repository has no order to derive and nothing to integrate with.
    const dependsOn =
      changed.length > 1
        ? withoutCycles(publicationOrder(this.dag(run.taskId).dag, changed))
        : { [changed[0] as string]: [] };

    const changes: RepositoryChange[] = [];
    for (const repositoryId of changed) {
      const root = run.workspaces[repositoryId];
      const baseline = run.baselines[repositoryId];
      if (!root || !baseline)
        throw new HdpError('internal', `run ${runId} has no workspace for ${repositoryId}`);
      const target = await this.#target(repositoryId);
      if (target.head !== baseline)
        throw new HdpError(
          'conflict',
          `${target.branch} of ${repositoryId} moved since the task was specified (${baseline.slice(0, 12)} → ${target.head.slice(0, 12)}); run the task again on the new base`,
        );
      if ((await repositoryProvider.treeDigest(root)) !== verified[repositoryId])
        throw new HdpError(
          'conflict',
          `${repositoryId} changed after the run verified it; run the task again`,
        );
      const files = await repositoryProvider.changedFiles(root, baseline);
      const commitOid = await repositoryProvider.commitAll(root, {
        branch,
        message: `${title}\n\nTask: ${run.taskId}\nRun: ${run.id}\n`,
        ...(config.commitAuthor ? { author: config.commitAuthor } : {}),
      });
      const treeDigest = await repositoryProvider.treeDigest(root);
      if (treeDigest !== verified[repositoryId])
        throw new HdpError('internal', `committing ${repositoryId} changed its content`);
      changes.push({
        repositoryId,
        branch,
        targetBranch: target.branch,
        baseCommitOid: baseline,
        commitOid,
        treeDigest,
        dependsOn: dependsOn[repositoryId] ?? [],
        files,
      });
    }

    // Everything else that is evaluated together with the changes, at its baseline.
    const baselines: Record<Id, CompositionEntry> = {};
    const others = new Set<Id>([
      ...Object.keys(run.workspaces),
      ...(changed.length > 1 || this.#touchesContract(changed)
        ? applicableChecks(this.integrationChecks().checks, changed).flatMap((check) => check.repositories)
        : []),
    ]);
    for (const repositoryId of [...others].filter((id) => !changed.includes(id)).sort()) {
      if (!this.#readable(repositoryId)) continue;
      const target = await this.#target(repositoryId);
      const root = run.workspaces[repositoryId];
      const commitOid = run.baselines[repositoryId] ?? target.head;
      baselines[repositoryId] = {
        role: 'baseline',
        commitOid,
        treeDigest: root ? await repositoryProvider.treeDigest(root) : digestOf(`commit:${commitOid}`),
        targetBranch: target.branch,
        targetHeadOid: target.head,
      };
    }

    const changeSet = changeSets.create(
      {
        taskId: run.taskId,
        runId,
        workspaceId: workspace.id,
        status: 'prepared',
        title,
        changes,
        baselines,
        delivery: { strategy, automaticMerge: false, ...(options.phase ? { phase: options.phase } : {}) },
        operations: (id) =>
          changes.flatMap((change) =>
            (['branch.push', 'change.create'] as const).map(
              (kind, index): ChangeOperation => ({
                id: `${change.repositoryId}:${kind}`,
                kind,
                repositoryId: change.repositoryId,
                idempotencyKey: `${id}:${change.repositoryId}:${index === 0 ? 'push' : 'change'}:${change.commitOid}`,
                expectedBase: change.baseCommitOid,
                expectedHead: change.commitOid,
                status: 'pending',
                attempts: 0,
                updatedAt: this.#parts.clock.now().toISOString(),
              }),
            ),
          ),
        nextAction: 'verify the composition: hdp changeset verify',
      },
      user,
    );
    if (changed.length > 1) {
      const { dag } = this.dag(run.taskId);
      this.#post(changeSet.id, 'plan', {
        nodes: dag.nodes.map(({ id, kind, dependencies, repositories }) => ({
          id,
          kind,
          dependencies,
          repositories,
        })),
        unknowns: dag.unknowns,
      });
    }
    return changeSet;
  }

  /** Whether any changed file is the source of a declared contract. */
  #touchesContract(changed: Id[]): boolean {
    const { manifest } = this.#parts.workspace;
    return manifest.contracts.some((contract) => {
      const provider = manifest.components.find((component) => component.id === contract.provider);
      return provider !== undefined && changed.includes(provider.repository);
    });
  }

  /** Identity of what a change set proposes to deliver. */
  #compositionDigest(changeSet: SystemChangeSet): Digest {
    return digestOfValue({
      changes: changeSet.changes.map((change) => [
        change.repositoryId,
        change.commitOid,
        change.treeDigest,
        change.targetBranch,
        change.baseCommitOid,
      ]),
      baselines: Object.keys(changeSet.baselines)
        .sort()
        .map((id) => [id, changeSet.baselines[id]?.commitOid, changeSet.baselines[id]?.targetHeadOid]),
      delivery: [changeSet.delivery.strategy, changeSet.delivery.phase ?? null],
    });
  }

  /** How what exists now differs from the composition a change set recorded. */
  async #drift(changeSet: SystemChangeSet, run: EngineeringRun): Promise<string[]> {
    const { repositoryProvider } = this.#parts;
    const reasons: string[] = [];
    const moved = async (repositoryId: Id, branch: string, expected: string) => {
      const head = await repositoryProvider
        .branchHead(this.#userRoot(repositoryId), branch)
        .catch(() => undefined);
      if (head !== expected)
        reasons.push(
          `${branch} of ${repositoryId} moved from ${expected.slice(0, 12)} to ${head?.slice(0, 12) ?? 'nowhere'}`,
        );
    };
    for (const change of changeSet.changes) {
      const root = run.workspaces[change.repositoryId];
      if (!root || !(await repositoryProvider.findRoot(root).catch(() => undefined))) {
        reasons.push(`the candidate of ${change.repositoryId} is no longer available`);
        continue;
      }
      if ((await repositoryProvider.treeDigest(root)) !== change.treeDigest)
        reasons.push(`the candidate of ${change.repositoryId} changed after the change set was prepared`);
      if ((await repositoryProvider.head(root)).commitOid !== change.commitOid)
        reasons.push(`the commit of ${change.repositoryId} is no longer the one that was prepared`);
      await moved(change.repositoryId, change.targetBranch, change.baseCommitOid);
    }
    for (const [repositoryId, entry] of Object.entries(changeSet.baselines))
      await moved(repositoryId, entry.targetBranch, entry.targetHeadOid);
    return reasons;
  }

  /**
   * Whether the evidence of a change set still describes what exists. A branch that moved,
   * a candidate that changed or integration checks that changed make it stale (K-06).
   */
  async evidenceStatus(changeSetId: Id): Promise<EvidenceStatus> {
    const { changeSets, runs, specifications, evidence: reports } = this.#parts;
    const changeSet = changeSets.get(changeSetId);
    if (!changeSet.evidenceId)
      return { changeSetId, current: false, staleReasons: ['the change set has never been verified'] };
    const evidence = changeSets.evidence(changeSet.evidenceId);
    const staleReasons = await this.#drift(changeSet, runs.get(changeSet.runId));
    if (evidence.compositionDigest !== this.#compositionDigest(changeSet))
      staleReasons.push('the composition changed after it was verified');
    const integration = this.integrationChecks();
    if (evidence.integrationProfileDigest && evidence.integrationProfileDigest !== integration.digest)
      staleReasons.push('the integration checks changed after they ran');
    const report = evidence.verificationId
      ? reports.list(changeSet.taskId).find((item) => item.id === evidence.verificationId)
      : undefined;
    if (report && specifications.current(changeSet.taskId)?.version !== report.specificationVersion)
      staleReasons.push('the specification of the task changed after it was verified');
    return { changeSetId, current: staleReasons.length === 0, staleReasons, evidence };
  }

  // ---- System verification ---------------------------------------------------------------

  /**
   * Verifies the change set as a system: each repository, each contract against its
   * consumers, and the repositories together in an ephemeral environment built from the
   * exact content of each. The verdict comes from exit codes and digests only.
   */
  async verify(
    changeSetId: Id,
    signal?: AbortSignal,
  ): Promise<{ changeSet: SystemChangeSet; evidence?: SystemEvidencePackage }> {
    const { changeSets, runs, tasks, user, workspace, journal, ledger, graph, loadedConfig } = this.#parts;
    this.#require(`changeset:${changeSetId}`);
    let changeSet = changeSets.get(changeSetId);
    if (!['prepared', 'blocked', 'verified', 'awaiting_approval'].includes(changeSet.status))
      throw new HdpError(
        'conflict',
        `change set ${changeSetId} is ${changeSet.status} and cannot be verified`,
      );
    const run = runs.get(changeSet.runId);
    const task = tasks.get(changeSet.taskId);
    const config = loadedConfig.config.coordination;

    const drift = await this.#drift(changeSet, run);
    if (drift.length > 0) {
      changeSet = changeSets.save(changeSet, user, {
        status: 'blocked',
        blockedReason: drift.join('; '),
        nextAction: 'the composition no longer exists as prepared; run the task again on the current base',
      });
      return { changeSet };
    }

    const changed = changeSet.changes.map((change) => change.repositoryId);
    const uncertainties: string[] = [];
    const contractEvidence: SystemEvidencePackage['contracts'] = [];
    const matrix: CompatibilityCell[] = [];
    const report = await this.#repositoryReport(changeSet, run);

    // ---- nodes: repositories ----
    const nodes: CheckNode[] = [];
    const repositoryIds = [...new Set([...Object.keys(report.candidates), ...changed])].sort();
    for (const repositoryId of repositoryIds) {
      nodes.push({
        id: `repository:${repositoryId}`,
        dependencies: [],
        level: 'repository',
        repositories: [repositoryId],
        run: async () => repositoryResult(report, repositoryId),
      });
    }
    nodes.push({
      id: `task:${task.contract.id}`,
      dependencies: [],
      level: 'repository',
      repositories: repositoryIds,
      run: async () => ({
        id: `task:${task.contract.id}`,
        level: 'repository',
        status: report.status,
        repositories: repositoryIds,
        detail:
          report.status === 'passed'
            ? `acceptance criteria verified (${report.id})`
            : `the task is not verified (${report.id}): ${
                report.criteria
                  .filter((criterion) => criterion.status !== 'verified')
                  .map((criterion) => criterion.id)
                  .join(', ') || report.status
              }`,
        evidenceRefs: [],
        durationMs: 0,
      }),
    });

    // ---- nodes: contracts ----
    const contractNodes = await this.#contractNodes(changeSet, run, {
      onContract: (entry) => contractEvidence.push(entry),
      onCells: (cells) => matrix.push(...cells),
      note: (text) => uncertainties.push(text),
    });
    for (const node of contractNodes) {
      node.dependencies = node.dependencies.filter((dependency) =>
        nodes.some((item) => item.id === dependency),
      );
      nodes.push(node);
    }

    // ---- node: delivery phase ----
    const { phase } = changeSet.delivery;
    if (phase) {
      nodes.push({
        id: `delivery:${phase}`,
        dependencies: contractNodes.map((node) => node.id),
        level: 'contract',
        repositories: changed,
        run: async () => {
          const breaking = contractEvidence.flatMap((entry) =>
            entry.changes
              .filter((change) => change.class === 'breaking')
              .map((change) => `${entry.id}: ${change.message}`),
          );
          const base = {
            id: `delivery:${phase}`,
            level: 'contract' as const,
            repositories: changed,
            evidenceRefs: [],
            durationMs: 0,
          };
          if (phase !== 'contract') {
            return breaking.length === 0
              ? { ...base, status: 'passed', detail: `${phase}: no contract breaks an existing consumer` }
              : {
                  ...base,
                  status: 'failed',
                  detail: `${phase} must stay compatible with existing consumers, but: ${breaking.join('; ')}`,
                };
          }
          const coverage = graph.coverage(workspace);
          if (coverage.level !== 'complete') {
            return {
              ...base,
              status: 'error',
              detail: `removing something cannot be shown safe on a partial graph: ${coverage.skipped.map((item) => item.repositoryId).join(', ')} not indexed`,
            };
          }
          uncertainties.push(
            'contract phase: consumers outside this workspace cannot be known; the approval must acknowledge it',
          );
          return {
            ...base,
            status: 'passed',
            detail: 'every known consumer was evaluated against the reduced contract',
          };
        },
      });
    }

    // ---- nodes: integration ----
    const integration = this.integrationChecks();
    const involved = changed.length > 1 || contractNodes.length > 0;
    const checks = involved ? applicableChecks(integration.checks, changed) : [];
    let environment: Promise<IntegrationEnvironment> | undefined;
    const environmentFor = () => {
      environment ??= this.#compose(changeSet, run, checks);
      return environment;
    };
    for (const check of checks) {
      nodes.push({
        id: `integration:${check.id}`,
        dependencies: [
          ...check.repositories.map((repositoryId) => `repository:${repositoryId}`),
          ...contractNodes
            .filter((node) => node.repositories.some((id) => check.repositories.includes(id)))
            .map((node) => node.id),
        ].filter((dependency) => nodes.some((item) => item.id === dependency)),
        level: 'integration',
        repositories: check.repositories,
        run: async () => {
          const base = {
            id: `integration:${check.id}`,
            level: 'integration' as const,
            repositories: check.repositories,
            evidenceRefs: [],
            durationMs: 0,
          };
          if (!integration.approved)
            return {
              ...base,
              status: 'error',
              detail: 'the integration checks are not approved as they are now (hdp integration approve)',
            };
          try {
            return await runIntegrationCheck(
              check,
              await environmentFor(),
              this.#parts.sandbox,
              this.#parts.artifacts,
              signal,
            );
          } catch (error) {
            return {
              ...base,
              status: 'error',
              detail: `the environment could not be built: ${(error as Error).message}`,
            };
          }
        },
      });
    }
    if (changed.length > 1 && config.requireIntegration) {
      const uncovered = changed.filter(
        (repositoryId) =>
          !checks.some((check) => check.repositories.includes(repositoryId) && check.repositories.length > 1),
      );
      if (uncovered.length > 0) {
        nodes.push({
          id: 'integration:(missing)',
          dependencies: [],
          level: 'integration',
          repositories: uncovered,
          run: async () => ({
            id: 'integration:(missing)',
            level: 'integration',
            status: 'error',
            repositories: uncovered,
            detail: `no integration check runs ${uncovered.join(', ')} together with another repository; integration was not verified`,
            evidenceRefs: [],
            durationMs: 0,
          }),
        });
      }
    }
    if (checks.length > 0) uncertainties.push(...ENVIRONMENT_LIMITS);

    // ---- run the checks: a failed repository blocks what integrates it, nothing else ----
    const results = new Map<string, SystemCheckResult>();
    let states: Awaited<ReturnType<typeof runGraph>>;
    try {
      states = await runGraph(
        nodes,
        async (node) => {
          const result = await node.run();
          results.set(node.id, result);
          return result.status === 'passed';
        },
        { maxConcurrency: config.maxParallelChecks, ...(signal ? { signal } : {}) },
      );
    } finally {
      await environment?.then((item) => item.dispose()).catch(() => undefined);
    }
    const checksResult: SystemCheckResult[] = nodes.map(
      (node) =>
        results.get(node.id) ?? {
          id: node.id,
          level: node.level,
          status: states[node.id] === 'blocked' ? 'blocked' : 'not-run',
          repositories: node.repositories,
          detail:
            states[node.id] === 'blocked'
              ? `not run: ${node.dependencies.filter((dependency) => states[dependency] !== 'done').join(', ')} did not pass`
              : 'not run',
          evidenceRefs: [],
          durationMs: 0,
        },
    );
    const status: SystemEvidencePackage['status'] = checksResult.some((check) => check.status === 'failed')
      ? 'failed'
      : checksResult.every((check) => check.status === 'passed')
        ? 'passed'
        : 'error';

    // ---- evidence ----
    const coverage = graph.coverage(workspace);
    if (coverage.level !== 'complete')
      uncertainties.push(
        `the system graph does not cover ${coverage.skipped.map((item) => item.repositoryId).join(', ')}: consumers there are unknown`,
      );
    const budget = ledger.getState(task.budgetId);
    const composition: Record<Id, CompositionEntry> = { ...changeSet.baselines };
    for (const change of changeSet.changes)
      composition[change.repositoryId] = {
        role: 'candidate',
        commitOid: change.commitOid,
        treeDigest: change.treeDigest,
        targetBranch: change.targetBranch,
        targetHeadOid: change.baseCommitOid,
      };
    const compositionDigest = this.#compositionDigest(changeSet);
    const evidence = changeSets.saveEvidence({
      changeSetId,
      taskId: changeSet.taskId,
      workspaceId: workspace.id,
      status,
      composition,
      compositionDigest,
      contracts: contractEvidence,
      matrix,
      checks: checksResult,
      verificationId: report.id,
      ...(checks.length > 0 ? { integrationProfileDigest: integration.digest } : {}),
      graphCoverage: {
        indexed: coverage.indexed,
        notIndexed: coverage.skipped.map((item) => item.repositoryId),
      },
      uncertainties: [...new Set(uncertainties)],
      ledger: {
        consumedTokens: budget.consumedTokens,
        uncertainTokens: budget.uncertainTokens,
        limitTokens: budget.maxTokens,
      },
    });

    // ---- blackboard: what the next step reads to know whether it may proceed ----
    for (const check of checksResult) {
      if (check.id.startsWith('repository:')) {
        const repositoryId = check.repositories[0] as Id;
        const treeDigest =
          composition[repositoryId]?.treeDigest ?? report.candidates[repositoryId]?.treeDigest;
        if (treeDigest)
          this.#post(changeSetId, `verification/${repositoryId}`, {
            status: check.status,
            treeDigest,
            verificationId: report.id,
          });
      } else if (check.id.startsWith('integration:')) {
        this.#post(changeSetId, `integration/${check.id.slice('integration:'.length).replace(/[()]/g, '')}`, {
          status: check.status,
          evidenceRefs: check.evidenceRefs.slice(0, 20),
        });
      }
    }
    for (const entry of contractEvidence) {
      this.#post(changeSetId, `contract/${entry.id}`, {
        baselineDigest: entry.baselineDigest,
        candidateDigest: entry.candidateDigest,
        breaking: entry.changes.filter((change) => change.class === 'breaking').length,
        unknown: entry.changes.filter((change) => change.class === 'unknown').length,
        status: checksResult.find((check) => check.id === `contract:${entry.id}`)?.status ?? 'not-run',
      });
    }
    this.#post(changeSetId, 'evidence', { evidenceId: evidence.id, status, compositionDigest });

    journal.append({
      type: 'system.verified',
      workspaceId: workspace.id,
      principalId: user,
      taskId: changeSet.taskId,
      runId: changeSet.runId,
      payload: {
        changeSetId,
        evidenceId: evidence.id,
        status,
        compositionDigest,
        environment: checks.length > 0 ? ENVIRONMENT_KIND : 'none',
        notPassed: checksResult
          .filter((check) => check.status !== 'passed')
          .map((check) => `${check.id}: ${check.status}`),
      },
    });

    const approved = changeSet.approval?.compositionDigest === compositionDigest;
    const notPassed = checksResult.filter((check) => check.status !== 'passed');
    changeSet = changeSets.save(changeSet, user, {
      evidenceId: evidence.id,
      verifiedCompositionDigest: compositionDigest,
      ...(status === 'passed'
        ? config.requireApproval && !approved
          ? {
              status: 'awaiting_approval',
              nextAction: `a person reviews and approves: hdp changeset approve ${changeSetId}`,
            }
          : { status: 'verified', nextAction: `publish: hdp changeset publish ${changeSetId}` }
        : {
            status: 'blocked',
            blockedReason: notPassed.map((check) => `${check.id}: ${check.status}`).join('; '),
            nextAction:
              status === 'failed'
                ? 'the change does not hold together; repair it in a new run'
                : 'some checks could not establish a result; resolve what is missing and verify again',
          }),
    });
    return { changeSet, evidence };
  }

  /** The task's verification report for the exact candidates, reused only when equivalent. */
  async #repositoryReport(changeSet: SystemChangeSet, run: EngineeringRun): Promise<VerificationReport> {
    const { evidence, specifications, repositoryProvider } = this.#parts;
    const latest = evidence.latest(changeSet.taskId);
    if (
      latest &&
      latest.specificationVersion === specifications.current(changeSet.taskId)?.version &&
      latest.policyVersion === this.#assurance.policyVersion()
    ) {
      let same = Object.keys(latest.candidates).length > 0;
      for (const [repositoryId, candidate] of Object.entries(latest.candidates)) {
        const root = run.workspaces[repositoryId];
        if (!root || (await repositoryProvider.treeDigest(root)) !== candidate.treeDigest) same = false;
      }
      if (same) return latest;
    }
    return this.#assurance.verify(changeSet.taskId, { roots: run.workspaces });
  }

  /** One node per contract this change set touches, from either side. */
  async #contractNodes(
    changeSet: SystemChangeSet,
    run: EngineeringRun,
    sink: {
      onContract(entry: SystemEvidencePackage['contracts'][number]): void;
      onCells(cells: CompatibilityCell[]): void;
      note(text: string): void;
    },
  ): Promise<CheckNode[]> {
    const { workspace, graph, repositoryProvider } = this.#parts;
    const { manifest } = workspace;
    const changes = new Map(changeSet.changes.map((change) => [change.repositoryId, change]));
    const repositoryOf = (componentId: Id) =>
      manifest.components.find((component) => component.id === componentId)?.repository;
    const nodes: CheckNode[] = [];

    for (const contract of [...manifest.contracts].sort((a, b) => a.id.localeCompare(b.id))) {
      const providerRepository = repositoryOf(contract.provider);
      if (!providerRepository) continue;
      const consumers = [
        ...new Set([
          ...contract.consumers,
          ...graph.consumersOf(workspace.id, contract.id).map((relationship) => relationship.sourceComponent),
        ]),
      ].sort();
      const providerChange = changes.get(providerRepository);
      const sourceChanged = providerChange?.files.includes(contract.source) ?? false;
      const consumerChanged = consumers.some((component) => changes.has(repositoryOf(component) ?? ''));
      if (!sourceChanged && !consumerChanged) continue;

      const id = `contract:${contract.id}`;
      const repositories = [
        ...new Set([providerRepository, ...consumers.flatMap((component) => repositoryOf(component) ?? [])]),
      ].sort();
      const base = {
        id,
        level: 'contract' as const,
        repositories,
        evidenceRefs: [] as Digest[],
        durationMs: 0,
      };
      const node = (run_: () => Promise<SystemCheckResult>): CheckNode => ({
        id,
        dependencies: [`repository:${providerRepository}`],
        level: 'contract',
        repositories,
        run: run_,
      });

      if (contract.type !== 'openapi') {
        if (sourceChanged)
          nodes.push(
            node(async () => ({
              ...base,
              status: 'error',
              detail: `${contract.id} (${contract.type}) changed and HDP has no verifier for ${contract.type} contracts; its compatibility is unknown`,
            })),
          );
        continue;
      }

      nodes.push(
        node(async () => {
          const providerRoot =
            run.workspaces[providerRepository] ??
            (this.#readable(providerRepository) ? this.#userRoot(providerRepository) : undefined);
          const baselineCommit =
            run.baselines[providerRepository] ?? changeSet.baselines[providerRepository]?.commitOid;
          if (!providerRoot || !baselineCommit)
            return {
              ...base,
              status: 'error',
              detail: `the provider ${providerRepository} cannot be read; the contract was not compared`,
            };
          const baselineText = await repositoryProvider.readFileAt(
            providerRoot,
            baselineCommit,
            contract.source,
          );
          const candidateText = sourceChanged
            ? await readFile(join(providerRoot, contract.source), 'utf8').catch(() => undefined)
            : baselineText;
          if (baselineText === undefined || candidateText === undefined)
            return {
              ...base,
              status: 'error',
              detail:
                baselineText === undefined
                  ? `${contract.source} did not exist at the baseline; there is nothing to compare against`
                  : `${contract.source} was removed; whether consumers can do without it is unknown`,
            };
          const differences: ContractChange[] = sourceChanged ? diffOpenApi(baselineText, candidateText) : [];
          const sides: ConsumerSide[] = [];
          for (const component of consumers) {
            const repositoryId = repositoryOf(component);
            if (!repositoryId) continue;
            const change = changes.get(repositoryId);
            const root =
              run.workspaces[repositoryId] ??
              (this.#readable(repositoryId) ? this.#userRoot(repositoryId) : undefined);
            if (!root) {
              sides.push({
                component,
                repositoryId,
                ref: `${repositoryId}@unread`,
                changed: false,
                unreadableReason: 'there is no permission to read its repository',
              });
              continue;
            }
            const head = change?.commitOid ?? (await repositoryProvider.head(root)).commitOid ?? 'no-commit';
            sides.push({
              component,
              repositoryId,
              ref: `${repositoryId}@${head}`,
              changed: change !== undefined,
              files: await this.#sources(root),
            });
          }
          const version = (text: string) => ({
            version: /^\s*version:\s*['"]?([^'"\s]+)/m.exec(text)?.[1] ?? 'unversioned',
            digest: digestOf(text),
            text,
          });
          const candidate = version(candidateText);
          const cells = buildMatrix({
            contractId: contract.id,
            baseline: version(baselineText),
            candidate,
            changes: differences,
            consumers: sides,
          });
          sink.onContract({
            id: contract.id,
            baselineDigest: digestOf(baselineText),
            candidateDigest: candidate.digest,
            changes: differences,
          });
          sink.onCells(cells);
          const breaking = differences.filter((change) => change.class === 'breaking');
          if (breaking.length > 0)
            sink.note(
              `${contract.id} has ${breaking.length} breaking difference(s): provider and consumers must be released together, and consumers outside this workspace are not covered`,
            );
          if (sourceChanged && consumers.length === 0)
            sink.note(`${contract.id} changed and has no known consumer; unknown consumers are not covered`);
          for (const cell of cells) {
            if (cell.contractDigest !== candidate.digest && cell.status !== 'passed')
              sink.note(
                `${cell.consumer} against ${contract.id}@${cell.contractVersion} (deployed today): ${cell.status} — ${cell.reasons.join('; ')}`,
              );
          }
          const delivered = cells.filter((cell) => cell.contractDigest === candidate.digest);
          const incompatible = delivered.filter((cell) => cell.status === 'incompatible');
          const unknown = delivered.filter((cell) => cell.status === 'unknown');
          const summary = `${breaking.length} breaking, ${differences.filter((change) => change.class === 'unknown').length} unclassified difference(s); ${delivered.length} consumer(s) evaluated`;
          if (incompatible.length > 0)
            return {
              ...base,
              status: 'failed',
              detail: `${summary}. Incompatible: ${incompatible.map((cell) => `${cell.consumer} (${cell.reasons.join('; ')})`).join(' | ')}`,
            };
          if (unknown.length > 0)
            return {
              ...base,
              status: 'error',
              detail: `${summary}. Unknown: ${unknown.map((cell) => `${cell.consumer} (${cell.reasons.join('; ')})`).join(' | ')}`,
            };
          return {
            ...base,
            status: 'passed',
            detail: `${summary}; static comparison, behaviour is shown by the integration checks`,
          };
        }),
      );
    }
    return nodes;
  }

  async #sources(root: string): Promise<{ path: string; text: string }[]> {
    const files = (await this.#parts.repositoryProvider.listFiles(root))
      .filter((file) => SOURCE_EXTENSIONS.has(extname(file)))
      .slice(0, MAX_SOURCE_FILES);
    const sources: { path: string; text: string }[] = [];
    for (const path of files) {
      const text = await readFile(join(root, path), 'utf8').catch(() => undefined);
      if (text !== undefined && text.length <= MAX_SOURCE_BYTES) sources.push({ path, text });
    }
    return sources;
  }

  /** Builds the ephemeral environment: exact candidates, baselines for everything else. */
  async #compose(
    changeSet: SystemChangeSet,
    run: EngineeringRun,
    checks: IntegrationCheck[],
  ): Promise<IntegrationEnvironment> {
    const { repositoryProvider, stateDir } = this.#parts;
    const sources: Record<Id, CompositionSource> = {};
    for (const repositoryId of new Set(checks.flatMap((check) => check.repositories))) {
      const change = changeSet.changes.find((item) => item.repositoryId === repositoryId);
      const baseline = changeSet.baselines[repositoryId];
      const root = run.workspaces[repositoryId];
      if (change && root)
        sources[repositoryId] = { role: 'candidate', root, expectedTreeDigest: change.treeDigest };
      else if (baseline)
        sources[repositoryId] = {
          role: 'baseline',
          root: root ?? this.#userRoot(repositoryId),
          commitOid: baseline.commitOid,
        };
      // A repository that cannot be read is left out: the checks that need it report it.
    }
    return composeEnvironment(join(stateDir, 'environments', changeSet.id), sources, repositoryProvider);
  }

  /** The compatibility matrix of the latest evidence of a change set. */
  compatibility(changeSetId: Id) {
    const { changeSets } = this.#parts;
    const changeSet = changeSets.get(changeSetId);
    if (!changeSet.evidenceId)
      throw new HdpError('conflict', `change set ${changeSetId} has not been verified`);
    const evidence = changeSets.evidence(changeSet.evidenceId);
    return {
      changeSetId,
      evidenceId: evidence.id,
      cells: evidence.matrix,
      table: matrixTable(evidence.matrix),
      contracts: evidence.contracts,
    };
  }

  // ---- Approval and delivery -------------------------------------------------------------

  /** A person approves the verified composition. The approval is bound to that composition. */
  async approve(
    changeSetId: Id,
    options: { acknowledgeUnknownConsumers?: boolean } = {},
  ): Promise<SystemChangeSet> {
    const { kernel, workspace, changeSets, journal, user, clock, blackboard } = this.#parts;
    kernel.require({
      principal: this.#principal(),
      action: 'approval.decide',
      resource: `changeset:${changeSetId}`,
      context: { workspaceId: workspace.id },
    });
    const changeSet = changeSets.get(changeSetId);
    if (changeSet.status !== 'awaiting_approval')
      throw new HdpError(
        'conflict',
        `change set ${changeSetId} is ${changeSet.status}, not awaiting approval`,
      );
    requireSecondPerson(this.#parts.loadedConfig.config, 'change-set', user, [
      {
        id: journal
          .query({ taskId: changeSet.taskId, types: ['changeset.created'] })
          .find((event) => event.payload.changeSetId === changeSetId)?.principalId,
        did: 'created the change set',
      },
    ]);
    const status = await this.evidenceStatus(changeSetId);
    if (!status.current || status.evidence?.status !== 'passed')
      throw new HdpError(
        'conflict',
        `the evidence of ${changeSetId} is not current (${status.staleReasons.join('; ') || status.evidence?.status}); verify again before approving`,
      );
    if (changeSet.delivery.phase === 'contract' && !options.acknowledgeUnknownConsumers)
      throw new HdpError(
        'usage',
        'the contract phase removes something consumers outside this workspace may still use; approve with --acknowledge-unknown-consumers',
      );
    const approval = {
      decidedBy: user,
      decidedAt: clock.now().toISOString(),
      compositionDigest: status.evidence.compositionDigest,
      evidenceId: status.evidence.id,
      ...(options.acknowledgeUnknownConsumers ? { acknowledgedUnknownConsumers: true } : {}),
    };
    blackboard.put({
      workspaceId: workspace.id,
      scope: changeSetId,
      key: 'approval',
      value: {
        decidedBy: user,
        evidenceId: approval.evidenceId,
        compositionDigest: approval.compositionDigest,
      },
      expectedVersion: blackboard.get(workspace.id, changeSetId, 'approval')?.version ?? 0,
      as: 'user',
      writtenBy: user,
    });
    const saved = changeSets.save(changeSet, user, {
      status: 'verified',
      approval,
      nextAction: `publish: hdp changeset publish ${changeSetId}`,
    });
    journal.append({
      type: 'changeset.approved',
      workspaceId: workspace.id,
      principalId: user,
      taskId: changeSet.taskId,
      runId: changeSet.runId,
      payload: {
        changeSetId,
        evidenceId: approval.evidenceId,
        compositionDigest: approval.compositionDigest,
      },
    });
    return saved;
  }

  #ports(changeSet: SystemChangeSet): PublishPorts {
    const { changeSets, changeHost, clock, user, repositoryProvider, runs, registry, workspace, journal } =
      this.#parts;
    const run = runs.get(changeSet.runId);
    return {
      store: changeSets,
      host: changeHost,
      clock,
      principalId: user,
      order: (current) =>
        topologicalOrder(
          current.changes.map((change) => ({ id: change.repositoryId, dependencies: change.dependsOn })),
        ) ?? current.changes.map((change) => change.repositoryId).sort(),
      targetHead: (change) =>
        repositoryProvider.branchHead(this.#userRoot(change.repositoryId), change.targetBranch),
      publishedHead: (change) =>
        repositoryProvider.branchHead(this.#userRoot(change.repositoryId), change.branch),
      push: (change) =>
        repositoryProvider.pushBranch(
          run.workspaces[change.repositoryId] as string,
          this.#userRoot(change.repositoryId),
          change.branch,
          change.commitOid,
        ),
      withdrawBranch: (change) =>
        repositoryProvider.deleteBranch(this.#userRoot(change.repositoryId), change.branch, change.commitOid),
      describe: (change) => ({
        repository: registry.get(workspace.id, change.repositoryId).identity,
        title: changeSet.changes.length > 1 ? `${changeSet.title} (${change.repositoryId})` : changeSet.title,
        body: [
          `Task: ${changeSet.taskId}`,
          `Change set: ${changeSet.id} (${changeSet.changes.map((item) => item.repositoryId).join(', ')})`,
          `Evidence: ${changeSet.evidenceId ?? 'none'} — composition ${changeSet.verifiedCompositionDigest ?? 'unverified'}`,
          change.dependsOn.length > 0
            ? `Depends on the change of: ${change.dependsOn.join(', ')}`
            : 'Depends on no other change',
          `Delivery: ${changeSet.delivery.strategy}${changeSet.delivery.phase ? ` / ${changeSet.delivery.phase}` : ''}; merging is a decision of a person`,
        ].join('\n'),
      }),
      onOperation: (current, operation) => {
        const change = current.changes.find((item) => item.repositoryId === operation.repositoryId);
        const state = (kind: ChangeOperation['kind']) =>
          current.operations.find(
            (item) => item.repositoryId === operation.repositoryId && item.kind === kind,
          )?.status ?? 'pending';
        if (change)
          this.#post(current.id, `publication/${operation.repositoryId}`, {
            branch: change.branch,
            headOid: change.commitOid,
            push: state('branch.push'),
            change: state('change.create'),
            ...(change.changeRef ? { changeRef: change.changeRef } : {}),
          });
        journal.append({
          type: 'changeset.operation',
          workspaceId: workspace.id,
          principalId: user,
          taskId: current.taskId,
          runId: current.runId,
          payload: {
            changeSetId: current.id,
            operation: operation.id,
            status: operation.status,
            attempts: operation.attempts,
            ...(operation.externalRef ? { externalRef: operation.externalRef } : {}),
            ...(operation.error ? { error: operation.error } : {}),
          },
        });
      },
    };
  }

  /**
   * Publishes the change set: one branch and one change request per repository, in
   * dependency order. It checks, right before, that the evidence is current and approved for
   * this exact composition. It never merges and never deploys.
   */
  async publish(changeSetId: Id, signal?: AbortSignal): Promise<SystemChangeSet> {
    const { kernel, workspace, changeSets, user, blackboard, loadedConfig } = this.#parts;
    this.#require(`changeset:${changeSetId}`);
    let changeSet = changeSets.get(changeSetId);
    if (changeSet.status !== 'verified' && changeSet.status !== 'publishing')
      throw new HdpError(
        'conflict',
        `change set ${changeSetId} is ${changeSet.status}; only a verified one can be published`,
      );
    for (const change of changeSet.changes) {
      for (const action of ['repository.branch.create', 'repository.pr.create'] as const)
        kernel.require({
          principal: this.#principal(),
          action,
          resource: `repository:${change.repositoryId}`,
          context: { workspaceId: workspace.id },
        });
    }
    changeSets.acquireLease(changeSetId);
    try {
      if (changeSet.status === 'verified') {
        const status = await this.evidenceStatus(changeSetId);
        if (!status.current) {
          changeSet = changeSets.save(changeSet, user, {
            status: 'blocked',
            blockedReason: `the evidence is no longer current: ${status.staleReasons.join('; ')}`,
            nextAction: `verify again: hdp changeset verify ${changeSetId}`,
          });
          return changeSet;
        }
        // Readiness is read from the blackboard, where each fact was written by its owner.
        const digest = this.#compositionDigest(changeSet);
        const evidence = blackboard.get(workspace.id, changeSetId, 'evidence')?.value as
          | { status: string; compositionDigest: string }
          | undefined;
        const approval = blackboard.get(workspace.id, changeSetId, 'approval')?.value as
          | { compositionDigest: string }
          | undefined;
        if (evidence?.status !== 'passed' || evidence.compositionDigest !== digest)
          throw new HdpError(
            'conflict',
            `change set ${changeSetId} has no passing evidence for its composition`,
          );
        if (loadedConfig.config.coordination.requireApproval && approval?.compositionDigest !== digest)
          throw new HdpError(
            'conflict',
            `change set ${changeSetId} is not approved for its current composition`,
          );
      }
      return await publishChangeSet(changeSet, this.#ports(changeSet), signal);
    } finally {
      changeSets.releaseLease(changeSetId);
    }
  }

  /** Finds out what happened to operations that did not end cleanly. Creates nothing. */
  async reconcile(changeSetId: Id): Promise<SystemChangeSet> {
    const { changeSets } = this.#parts;
    this.#require(`changeset:${changeSetId}`);
    const changeSet = changeSets.get(changeSetId);
    changeSets.acquireLease(changeSetId);
    try {
      return await reconcileChangeSet(changeSet, this.#ports(changeSet));
    } finally {
      changeSets.releaseLease(changeSetId);
    }
  }

  /** A person gives up on a change set; what HDP published for it is withdrawn. */
  async abandon(changeSetId: Id): Promise<SystemChangeSet> {
    const { kernel, workspace, changeSets } = this.#parts;
    kernel.require({
      principal: this.#principal(),
      action: 'approval.decide',
      resource: `changeset:${changeSetId}`,
      context: { workspaceId: workspace.id },
    });
    const changeSet = changeSets.get(changeSetId);
    changeSets.acquireLease(changeSetId);
    try {
      return await abandonChangeSet(changeSet, this.#ports(changeSet));
    } finally {
      changeSets.releaseLease(changeSetId);
    }
  }
}

/** Result of one repository, from the checks the verification engine ran on it. */
function repositoryResult(report: VerificationReport, repositoryId: Id): SystemCheckResult {
  const own = report.results.filter((result) => result.repositoryId === repositoryId && result.mandatory);
  const failed = own.filter((result) => result.status === 'failed');
  const errors = own.filter((result) => result.status === 'error' || result.status === 'skipped');
  const candidate = report.candidates[repositoryId];
  return {
    id: `repository:${repositoryId}`,
    level: 'repository',
    status: !candidate ? 'error' : failed.length > 0 ? 'failed' : errors.length > 0 ? 'error' : 'passed',
    repositories: [repositoryId],
    detail: !candidate
      ? `${repositoryId} was not part of the verification ${report.id}`
      : failed.length + errors.length > 0
        ? `${[...failed, ...errors].map((result) => `${result.policyId}: ${result.status}`).join(', ')} (${report.id})`
        : `${own.length} mandatory check(s) passed at ${candidate.treeDigest.slice(0, 19)} (${report.id})`,
    evidenceRefs: own.flatMap((result) => result.evidenceRefs).slice(0, 20),
    durationMs: own.reduce((sum, result) => sum + result.durationMs, 0),
  };
}

/** Repositories that depend on each other have no publication order between them. */
function withoutCycles(order: Record<Id, Id[]>): Record<Id, Id[]> {
  const groups = cycles(Object.entries(order).map(([id, dependencies]) => ({ id, dependencies })));
  const result: Record<Id, Id[]> = {};
  for (const [id, dependencies] of Object.entries(order)) {
    const group = groups.find((members) => members.includes(id));
    result[id] = dependencies.filter((dependency) => dependency !== id && !group?.includes(dependency));
  }
  return result;
}
