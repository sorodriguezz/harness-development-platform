// Assurance use cases (MVP 2): specifications, quality profiles, verification, evidence,
// feature list and skills. Verdicts come from the Verification Engine; nothing here trusts a
// statement made by an agent.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type AcceptanceCriterion,
  HdpError,
  type Id,
  type Principal,
  type VerificationReport,
} from '../../core/contracts/index.ts';
import { KERNEL_LAYER } from '../../core/policies/index.ts';
import { immediate } from '../../core/state/index.ts';
import type { TaskRecord } from '../../core/tasks/index.ts';
import { loadConstitution, renderAgentsMd } from '../../engineering/knowledge/index.ts';
import {
  type ApprovedSpecification,
  computeOracle,
  type Oracle,
  type TaskSpecification,
} from '../../engineering/specifications/index.ts';
import {
  detectProfile,
  PROFILE_PATH,
  profileViolations,
  type RepositoryVerificationInput,
  readProfile,
  VERIFICATION_POLICY_VERSION,
} from '../../engineering/verification/index.ts';
import { repositoryPath } from '../../systems/workspace/index.ts';
import type { ExtensionsUseCases } from './extensions.ts';
import type { HarnessParts } from './harness.ts';
import { learningTask, type SkillRouter } from './skill-router.ts';

export type FeatureStatus = 'pending' | 'verified' | 'awaiting_approval' | 'failed' | 'blocked';

export interface EvidenceView {
  taskId: Id;
  report?: VerificationReport;
  /** True only when the evidence describes exactly what exists now. */
  current: boolean;
  staleReasons: string[];
}

export class AssuranceUseCases {
  readonly #parts: HarnessParts;
  readonly #principal: () => Principal;
  readonly #extensions: ExtensionsUseCases;

  readonly #router: SkillRouter;

  constructor(
    parts: HarnessParts,
    principal: () => Principal,
    extensions: ExtensionsUseCases,
    router: SkillRouter,
  ) {
    this.#parts = parts;
    this.#principal = principal;
    this.#extensions = extensions;
    this.#router = router;
  }

  /** Identifies every protected policy a verdict was produced under. */
  policyVersion(): string {
    const constitution = loadConstitution();
    return [
      `kernel/${KERNEL_LAYER.version}`,
      `verification/${VERIFICATION_POLICY_VERSION}`,
      `constitution/${constitution.version}@${constitution.digest.slice('sha256:'.length, 'sha256:'.length + 12)}`,
    ].join(' ');
  }

  policies() {
    const { workspace, registry, profiles } = this.#parts;
    const constitution = loadConstitution();
    return {
      policyVersion: this.policyVersion(),
      constitution: { version: constitution.version, digest: constitution.digest },
      profiles: registry.list(workspace.id).map((repository) => {
        const approved = profiles.get(workspace.id, repository.id);
        const root = repositoryPath(workspace, repository);
        const current = existsSync(root) ? readProfileSafely(root) : undefined;
        return {
          repositoryId: repository.id,
          approved: approved
            ? {
                digest: approved.digest,
                profile: approved.profile.profile,
                approvedBy: approved.approvedBy,
                approvedAt: approved.approvedAt,
              }
            : null,
          inSync: approved ? current?.digest === approved.digest : false,
          checks: (approved?.profile.checks ?? []).map((check) => ({
            id: check.id,
            gate: check.gate,
            kind: check.kind,
            severity: check.severity,
            requiredFrom: check.requiredFrom,
            provides: check.provides,
          })),
        };
      }),
    };
  }

  // ---- Quality profiles -----------------------------------------------------------------

  /** Proposes a profile from what the repository declares. Writes it only when asked to. */
  proposeProfile(repositoryId: Id, write: boolean) {
    const root = this.#root(repositoryId);
    const path = join(root, PROFILE_PATH);
    const proposal = detectProfile(root, this.#parts.extensions.registry.profileDetectors());
    if (!proposal)
      throw new HdpError('not-found', `no known build or test scripts detected in ${repositoryId}`);
    if (write) {
      if (existsSync(path)) throw new HdpError('conflict', `${path} already exists`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, proposal.yaml);
    }
    return {
      repositoryId,
      path,
      written: write,
      detected: proposal.detected,
      sources: proposal.sources,
      yaml: proposal.yaml,
    };
  }

  /** A user approves the profile file as it is now. Agents cannot (kernel layer). */
  approveProfile(repositoryId: Id) {
    const { kernel, workspace, profiles, journal, user } = this.#parts;
    kernel.require({
      principal: this.#principal(),
      action: 'quality.approve',
      resource: `repository:${repositoryId}`,
      context: { workspaceId: workspace.id },
    });
    const root = this.#root(repositoryId);
    const current = readProfile(root);
    if (!current)
      throw new HdpError(
        'not-found',
        `${repositoryId} has no ${PROFILE_PATH}; \`hdp quality init\` proposes one`,
      );
    // A profile below the minimums that policies impose is not approvable, whoever asks.
    const requirements = this.#extensions.requirementsFor(repositoryId, current.profile);
    const violations = profileViolations(current.profile, requirements);
    if (violations.length > 0) {
      throw new HdpError(
        'governance-rejected',
        `the quality profile of ${repositoryId} does not meet policy`,
        {
          issues: violations,
          policies: requirements.sources,
        },
      );
    }
    const approved = profiles.approve(workspace.id, repositoryId, current.profile, current.digest, user);
    journal.append({
      type: 'quality.approved',
      workspaceId: workspace.id,
      principalId: user,
      payload: {
        repositoryId,
        digest: approved.digest,
        checks: approved.profile.checks.map((check) => check.id),
      },
    });
    return { repositoryId, ...approved };
  }

  agentsMd(repositoryId: Id): string {
    const { workspace, profiles, specifications, tasks } = this.#parts;
    this.#root(repositoryId);
    const approved = profiles.get(workspace.id, repositoryId);
    const protectedPaths = new Set<string>();
    for (const task of tasks.list(workspace.id)) {
      for (const glob of specifications.current(task.id)?.specification.protectedPaths[repositoryId] ?? []) {
        protectedPaths.add(glob);
      }
    }
    return renderAgentsMd({
      repositoryId,
      checks: (approved?.profile.checks ?? []).flatMap((check) =>
        check.kind === 'command' ? [{ id: check.id, command: check.command }] : [],
      ),
      protectedPaths: [...protectedPaths].sort(),
    });
  }

  // ---- Specifications -------------------------------------------------------------------

  /**
   * Approves a specification version for a task: fixes the content of its protected oracle
   * and, on the first version, the commit each repository is measured against.
   */
  async approveSpecification(
    task: TaskRecord,
    declared: TaskSpecification,
    /** `baselines`: measure against these commits, and take the protected oracle from them. */
    pinned: { baselines?: Record<Id, string> } = {},
  ): Promise<ApprovedSpecification> {
    let specification = declared;
    const {
      kernel,
      workspace,
      specifications,
      repositoryProvider,
      registry,
      journal,
      clock,
      user,
      db,
      tasks,
    } = this.#parts;
    kernel.require({
      principal: this.#principal(),
      action: 'specification.approve',
      resource: `task:${task.id}`,
      context: { workspaceId: workspace.id },
    });
    const previous = specifications.current(task.id);
    const oracles: Record<Id, Oracle> = {};
    const baselines: Record<Id, string> = { ...(previous?.baselines ?? {}) };
    // Paths that policy protects are protected in every task, on top of what the task declares.
    const protectedPaths: Record<Id, string[]> = { ...specification.protectedPaths };
    for (const repositoryId of specification.scope.write) {
      const byPolicy = this.#extensions.policyFor(repositoryId).protectedPaths;
      if (byPolicy.length > 0)
        protectedPaths[repositoryId] = [...new Set([...(protectedPaths[repositoryId] ?? []), ...byPolicy])];
    }
    specification = { ...specification, protectedPaths };
    const { scope } = specification;
    for (const repositoryId of new Set([...scope.read, ...scope.write, ...scope.verify])) {
      const root = repositoryPath(workspace, registry.get(workspace.id, repositoryId));
      if (!existsSync(root) || !(await repositoryProvider.findRoot(root))) continue;
      const pinnedCommit = previous ? undefined : pinned.baselines?.[repositoryId];
      if (pinnedCommit) baselines[repositoryId] = pinnedCommit;
      if (!baselines[repositoryId]) {
        const head = await repositoryProvider.head(root);
        if (head.commitOid) baselines[repositoryId] = head.commitOid;
      }
      const globs = specification.protectedPaths[repositoryId] ?? [];
      if (globs.length)
        oracles[repositoryId] = pinnedCommit
          ? await this.#oracleAt(repositoryId, root, pinnedCommit, globs)
          : await computeOracle(root, await repositoryProvider.listFiles(root), globs);
    }

    return immediate(db, () => {
      const approved = specifications.approve({
        taskId: task.id,
        specification,
        oracles,
        baselines,
        approvedBy: user,
        approvedAt: clock.now().toISOString(),
      });
      const acceptance: AcceptanceCriterion[] = specification.acceptance.map((criterion) => ({
        id: criterion.id,
        behavior: criterion.behavior,
        verificationCapabilities: criterion.verification,
        mandatory: criterion.mandatory,
      }));
      const risk = specification.risk ?? task.contract.risk;
      tasks.updateAssessment(
        task.id,
        {
          ...task.contract,
          objective: specification.objective,
          requirements: specification.requirements,
          invariants: specification.invariants,
          acceptance,
          risk,
          approvalRequired: risk === 'high' || risk === 'critical',
          specificationVersion: String(approved.version),
        },
        task.assessment,
        clock.now().toISOString(),
      );
      journal.append({
        type: 'specification.approved',
        workspaceId: workspace.id,
        principalId: user,
        taskId: task.id,
        payload: {
          version: approved.version,
          digest: approved.digest,
          acceptance: acceptance.map((criterion) => criterion.id),
          protectedFiles: Object.fromEntries(
            Object.entries(oracles).map(([id, oracle]) => [id, Object.keys(oracle.files).length]),
          ),
        },
      });
      return approved;
    });
  }

  /** The protected oracle as it was at a commit, read from a copy of it and not from the tree. */
  async #oracleAt(repositoryId: Id, root: string, commitOid: string, globs: string[]): Promise<Oracle> {
    const directory = mkdtempSync(join(tmpdir(), 'hdp-oracle-'));
    try {
      await this.#parts.repositoryProvider.exportCommit(root, commitOid, directory);
      return await computeOracle(directory, filesUnder(directory), globs);
    } catch (error) {
      if (error instanceof HdpError) throw error;
      throw new HdpError('not-found', `commit ${commitOid} cannot be read from ${repositoryId}`, {
        issues: [(error as Error).message],
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  specification(taskId: Id): ApprovedSpecification {
    this.#parts.tasks.get(taskId);
    const current = this.#parts.specifications.current(taskId);
    if (!current) throw new HdpError('not-found', `task ${taskId} has no approved specification`);
    return current;
  }

  /** Replaces the specification of a task. It is a new version: earlier evidence stops applying. */
  async updateSpecification(taskId: Id, specification: TaskSpecification): Promise<ApprovedSpecification> {
    const task = this.#parts.tasks.get(taskId);
    const previous = this.specification(taskId).specification;
    const sameScope = JSON.stringify(scopeIds(previous)) === JSON.stringify(scopeIds(specification));
    if (!sameScope) {
      throw new HdpError(
        'usage',
        'the repository scope of a task cannot change; create a new task for a different scope',
      );
    }
    return this.approveSpecification(task, specification);
  }

  /** Re-approves the protected oracle as it is now, e.g. after a reviewed change to its tests. */
  async approveOracle(taskId: Id): Promise<ApprovedSpecification> {
    return this.approveSpecification(this.#parts.tasks.get(taskId), this.specification(taskId).specification);
  }

  // ---- Verification and evidence --------------------------------------------------------

  /**
   * Verifies a task. `roots` points at where the candidate of each repository is: by default
   * the user's working tree; for a run, its isolated copy.
   */
  async verify(taskId: Id, options: { roots?: Record<Id, string> } = {}): Promise<VerificationReport> {
    const {
      kernel,
      workspace,
      tasks,
      registry,
      profiles,
      repositoryProvider,
      engine,
      evidence,
      journal,
      user,
    } = this.#parts;
    const task = tasks.get(taskId);
    this.#parts.assertCurrent('a verification');
    kernel.require({
      principal: this.#principal(),
      action: 'verification.run',
      resource: `task:${taskId}`,
      context: { workspaceId: workspace.id },
    });
    const approved = this.specification(taskId);
    const { specification } = approved;
    const repositoryIds = [...new Set([...specification.scope.write, ...specification.scope.verify])].sort();
    if (repositoryIds.length === 0) {
      throw new HdpError('usage', `task ${taskId} has no repository to verify (its scope is empty)`);
    }

    const repositories: RepositoryVerificationInput[] = [];
    for (const repositoryId of repositoryIds) {
      const root =
        options.roots?.[repositoryId] ?? repositoryPath(workspace, registry.get(workspace.id, repositoryId));
      const baselineCommitOid = approved.baselines[repositoryId];
      if (!baselineCommitOid || !(await repositoryProvider.findRoot(root))) {
        throw new HdpError(
          'not-found',
          `repository ${repositoryId} is not available on disk with a baseline commit`,
        );
      }
      const approvedProfile = profiles.get(workspace.id, repositoryId);
      const currentProfileDigest = readProfileSafely(root)?.digest;
      const allowedPaths = specification.scope.allowedPaths[repositoryId];
      const approvedOracle = approved.oracles[repositoryId];
      repositories.push({
        repositoryId,
        root,
        writable: specification.scope.write.includes(repositoryId),
        protectedGlobs: specification.protectedPaths[repositoryId] ?? [],
        baselineCommitOid,
        ...(allowedPaths ? { allowedPaths } : {}),
        ...(approvedProfile ? { approvedProfile } : {}),
        ...(currentProfileDigest ? { currentProfileDigest } : {}),
        ...(approvedOracle ? { approvedOracle } : {}),
        requirements: this.#extensions.requirementsFor(repositoryId, approvedProfile?.profile),
      });
    }

    const base = { workspaceId: workspace.id, principalId: user, taskId };
    journal.append({
      ...base,
      type: 'verification.started',
      payload: { repositories: repositoryIds, specificationVersion: approved.version },
    });
    const report = evidence.save(
      await engine.verify({
        taskId,
        workspaceId: workspace.id,
        risk: tasks.get(taskId).contract.risk,
        specificationVersion: approved.version,
        acceptance: task.contract.acceptance,
        policyVersion: this.policyVersion(),
        repositories,
      }),
    );
    journal.append({
      ...base,
      type: `verification.${report.status}`,
      payload: {
        verificationId: report.id,
        candidates: Object.fromEntries(
          Object.entries(report.candidates).map(([id, candidate]) => [id, candidate.treeDigest]),
        ),
        notPassed: report.results
          .filter(
            (result) => result.mandatory && result.status !== 'passed' && result.status !== 'not-applicable',
          )
          .map((result) => result.policyId),
      },
    });
    return report;
  }

  /**
   * Latest evidence of a task and whether it still describes what exists. Evidence about a
   * different candidate, specification or policy is never presented as current (K-06).
   */
  async evidence(taskId: Id): Promise<EvidenceView> {
    const { workspace, tasks, registry, profiles, repositoryProvider, evidence, specifications } =
      this.#parts;
    tasks.get(taskId);
    const report = evidence.latest(taskId);
    if (!report) return { taskId, current: false, staleReasons: ['the task has never been verified'] };
    const staleReasons: string[] = [];
    const version = specifications.current(taskId)?.version;
    if (version !== report.specificationVersion) {
      staleReasons.push(
        `the specification changed (verified v${report.specificationVersion}, current v${version})`,
      );
    }
    if (report.policyVersion !== this.policyVersion()) staleReasons.push('the policy version changed');
    for (const [repositoryId, candidate] of Object.entries(report.candidates)) {
      const root = repositoryPath(workspace, registry.get(workspace.id, repositoryId));
      if (!(await repositoryProvider.findRoot(root))) {
        staleReasons.push(`${repositoryId}: the repository is no longer available`);
        continue;
      }
      if ((await repositoryProvider.treeDigest(root)) !== candidate.treeDigest) {
        staleReasons.push(`${repositoryId}: its content changed after it was verified`);
      }
      if (profiles.get(workspace.id, repositoryId)?.digest !== candidate.profileDigest) {
        staleReasons.push(`${repositoryId}: its approved quality profile changed`);
      }
    }
    return { taskId, report, current: staleReasons.length === 0, staleReasons };
  }

  /** Feature list derived from evidence, never from what a plan or an agent claims (§6.2). */
  async features() {
    const { workspace, tasks, specifications } = this.#parts;
    const features = [];
    for (const task of tasks.list(workspace.id)) {
      // A replay of the learning pipeline measures a skill; it is not a feature of the product.
      if (learningTask(this.#parts.db, task.id)) continue;
      const specification = specifications.current(task.id)?.specification;
      const view = await this.evidence(task.id);
      const usable = view.current ? view.report : undefined;
      const status: FeatureStatus = !usable
        ? 'pending'
        : usable.status === 'failed'
          ? 'failed'
          : usable.status === 'error'
            ? 'blocked'
            : task.contract.approvalRequired
              ? 'awaiting_approval'
              : 'verified';
      features.push({
        taskId: task.id,
        ref: specification?.id ?? null,
        objective: task.contract.objective,
        requirements: task.contract.requirements,
        risk: task.contract.risk,
        status: task.status === 'cancelled' ? ('blocked' as const) : status,
        criteria: task.contract.acceptance.map((criterion) => ({
          id: criterion.id,
          behavior: criterion.behavior,
          mandatory: criterion.mandatory,
          status: usable?.criteria.find((result) => result.id === criterion.id)?.status ?? 'pending',
        })),
        evidence: view.report
          ? { id: view.report.id, current: view.current, staleReasons: view.staleReasons }
          : null,
      });
    }
    return features;
  }

  // ---- Skills ---------------------------------------------------------------------------

  skills(taskId?: Id) {
    const { skills, tasks, skillVersions, workspace } = this.#parts;
    const blocked = skillVersions.blocked(workspace.id, skills.list());
    const available = skills.list().map((skill) => ({
      id: skill.id,
      version: skill.version,
      namespace: skill.namespace,
      description: skill.description,
      discoveryTokens: skill.discoveryTokens,
      activationTokens: skill.activationTokens,
      // Installed and not loadable: stale, quarantined or deprecated, with the reason.
      ...(blocked.has(skill.id) ? { blocked: blocked.get(skill.id) as string } : {}),
    }));
    const result = {
      available,
      discoveryTokens: available.reduce((sum, skill) => sum + skill.discoveryTokens, 0),
      problems: skills.problems(),
    };
    if (!taskId) return result;
    const task = tasks.get(taskId);
    const selection = this.#router.select(taskId);
    return {
      ...result,
      task: {
        taskId,
        category: task.assessment.category,
        tier: task.assessment.tier,
        active: selection.active.map((skill) => skill.id),
        activationTokens: selection.activationTokens,
        deferred: selection.deferred,
        excluded: selection.excluded,
      },
    };
  }

  #root(repositoryId: Id): string {
    const { workspace, registry } = this.#parts;
    const root = repositoryPath(workspace, registry.get(workspace.id, repositoryId));
    if (!existsSync(root))
      throw new HdpError('not-found', `repository ${repositoryId} is not available on disk`);
    return root;
  }
}

/** Files under a directory, as paths relative to it. Symbolic links are listed, not followed. */
function filesUnder(directory: string, prefix = ''): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(directory, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...filesUnder(directory, path));
    else files.push(path);
  }
  return files;
}

function scopeIds(specification: TaskSpecification) {
  const { read, write, verify } = specification.scope;
  return { read: [...read].sort(), write: [...write].sort(), verify: [...verify].sort() };
}

/** A profile file that does not parse has no usable digest: it cannot match an approval. */
function readProfileSafely(root: string) {
  try {
    return readProfile(root);
  } catch {
    return undefined;
  }
}
