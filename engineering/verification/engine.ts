// Verification Engine (spec §7.1, §7.2, §7.5). It is the trusted supervisor: it freezes the
// exact candidate, runs approved checks on a disposable copy inside a sandbox, and derives
// the verdict from observed exit codes and digests. Nothing here asks a model, and nothing
// the candidate says about itself is taken as evidence.

import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AcceptanceCriterion,
  ArtifactStore,
  CandidateIdentity,
  CheckStatus,
  Clock,
  CriterionResult,
  DependencyGate,
  Digest,
  Finding,
  Id,
  PolicyResult,
  RepositoryProvider,
  Risk,
  Sandbox,
  SandboxResult,
  VerificationReport,
  VerificationStatus,
} from '../../core/contracts/index.ts';
import { failureLines } from '../../core/contracts/index.ts';
import { compareOracle, computeOracle, matchesAny, type Oracle } from '../specifications/index.ts';
import type { BaselineKey } from './evidence.ts';
import { applyMutant, findMutants } from './mutation.ts';
import type { ApprovedProfile, CommandCheck, MutationCheck, QualityProfile } from './profile.ts';
import { profileViolations, type QualityRequirements } from './requirements.ts';

export const VERIFICATION_POLICY_VERSION = '1';
const RISK_ORDER: Risk[] = ['low', 'medium', 'high', 'critical'];

export interface RepositoryVerificationInput {
  repositoryId: Id;
  root: string;
  /** The task may modify this repository. */
  writable: boolean;
  /** Globs changes must stay within. Undefined: any path of a writable repository. */
  allowedPaths?: string[];
  /** Profile approved by a user, or undefined when the repository has none. */
  approvedProfile?: ApprovedProfile;
  /** Digest of the profile file as it is in the repository now. */
  currentProfileDigest?: Digest;
  protectedGlobs: string[];
  approvedOracle?: Oracle;
  /** Commit recorded when the specification was approved. */
  baselineCommitOid: string;
  /** Minimums the policies in force impose on the profile of this repository. */
  requirements?: QualityRequirements;
}

export interface VerifyTaskInput {
  taskId: Id;
  workspaceId: Id;
  risk: Risk;
  specificationVersion: number;
  acceptance: AcceptanceCriterion[];
  policyVersion: string;
  repositories: RepositoryVerificationInput[];
}

export interface BaselineMetrics {
  get(key: BaselineKey): number | undefined;
  set(key: BaselineKey, metric: number): void;
}

export interface VerificationEngineDeps {
  repositories: RepositoryProvider;
  sandbox: Sandbox;
  artifacts: ArtifactStore;
  baselines: BaselineMetrics;
  clock: Clock;
  /** Decides whether the dependency changes of a candidate were admitted. */
  dependencyGate?: DependencyGate;
  /** Names of the manifests and lockfiles whose change means dependencies may have changed. */
  dependencyFiles: () => ReadonlySet<string>;
}

interface CheckContext {
  repositoryId: Id;
  workspaceId: Id;
  candidateDir: string;
  profile: QualityProfile;
  profileDigest: Digest;
  root: string;
  baselineCommitOid: string;
}

export class VerificationEngine {
  readonly #deps: VerificationEngineDeps;

  constructor(deps: VerificationEngineDeps) {
    this.#deps = deps;
  }

  async verify(input: VerifyTaskInput): Promise<Omit<VerificationReport, 'id'>> {
    const startedAt = this.#deps.clock.now().toISOString();
    const results: PolicyResult[] = [];
    const candidates: Record<Id, CandidateIdentity> = {};

    for (const repository of input.repositories) {
      const outcome = await this.#verifyRepository(repository, input);
      results.push(...outcome.results);
      if (outcome.candidate) candidates[repository.repositoryId] = outcome.candidate;
    }

    const criteria = evaluateCriteria(input.acceptance, results);
    results.push(doneResult(criteria));

    return {
      taskId: input.taskId,
      workspaceId: input.workspaceId,
      status: overallStatus(results),
      risk: input.risk,
      specificationVersion: input.specificationVersion,
      policyVersion: input.policyVersion,
      candidates,
      results,
      criteria,
      startedAt,
      finishedAt: this.#deps.clock.now().toISOString(),
    };
  }

  async #verifyRepository(
    repository: RepositoryVerificationInput,
    input: VerifyTaskInput,
  ): Promise<{ results: PolicyResult[]; candidate?: CandidateIdentity }> {
    const { repositories } = this.#deps;
    const { repositoryId } = repository;
    const results: PolicyResult[] = [];
    const integrity = (status: CheckStatus, message?: string, suggestedAction?: string): PolicyResult =>
      result('G0-PROFILE', 'G0', repositoryId, status, {
        findings: message ? [finding('G0-PROFILE', repositoryId, message, { suggestedAction })] : [],
      });

    // G0 — the checks that will run must be the ones a person approved.
    const approved = repository.approvedProfile;
    if (!approved) {
      results.push(
        integrity(
          'error',
          'no approved quality profile: nothing can be verified',
          `hdp quality approve ${repositoryId}`,
        ),
      );
      return { results };
    }
    if (repository.currentProfileDigest !== approved.digest) {
      results.push(
        integrity(
          'failed',
          repository.currentProfileDigest
            ? 'the quality profile in the repository differs from the approved one'
            : 'the approved quality profile was removed from the repository',
          `review the change and run: hdp quality approve ${repositoryId}`,
        ),
      );
      return { results };
    }
    results.push(integrity('passed'));

    // G0 — a profile approved before a policy existed does not escape the policy.
    const requirements = repository.requirements;
    if (requirements && requirements.sources.length > 0) {
      const violations = profileViolations(approved.profile, requirements);
      results.push(
        result('G0-POLICY', 'G0', repositoryId, violations.length ? 'failed' : 'passed', {
          findings: violations.map((message) =>
            finding('G0-POLICY', repositoryId, message, {
              suggestedAction: `bring .harness/quality.yaml up to the policy (${requirements.sources.join(', ')}) and approve it again`,
            }),
          ),
        }),
      );
      if (violations.length) return { results };
    }

    const head = await repositories.head(repository.root);
    if (!head.commitOid) {
      results.push(
        result('G0-CANDIDATE', 'G0', repositoryId, 'error', {
          findings: [finding('G0-CANDIDATE', repositoryId, 'repository has no commits')],
        }),
      );
      return { results };
    }

    const workDir = await mkdtemp(join(tmpdir(), 'hdp-verify-'));
    try {
      const candidateDir = join(workDir, 'candidate');
      const { files, treeDigest } = await repositories.materialize(repository.root, candidateDir);
      const candidate: CandidateIdentity = {
        baseCommitOid: head.commitOid,
        baselineCommitOid: repository.baselineCommitOid,
        treeDigest,
        profileDigest: approved.digest,
      };

      const changed = await repositories.changedFiles(repository.root, repository.baselineCommitOid);
      results.push(scopeResult(repository, changed));
      results.push(
        await this.#dependencyResult(repository, input.workspaceId, changed, candidateDir, workDir),
      );
      results.push(await protectedResult(repository, candidateDir, files));

      const context: CheckContext = {
        repositoryId,
        workspaceId: input.workspaceId,
        candidateDir,
        profile: approved.profile,
        profileDigest: approved.digest,
        root: repository.root,
        baselineCommitOid: repository.baselineCommitOid,
      };
      await linkEnvironment(repository.root, candidateDir, approved.profile.environment.link);

      for (const check of approved.profile.checks) {
        const mandatory = check.severity === 'blocking';
        const shared = { mandatory, provides: check.provides };
        if (RISK_ORDER.indexOf(input.risk) < RISK_ORDER.indexOf(check.requiredFrom)) {
          results.push(
            result(check.id, check.gate, repositoryId, 'not-applicable', {
              ...shared,
              applicabilityReason: `task risk is ${input.risk}; the profile requires this check from ${check.requiredFrom}`,
            }),
          );
          continue;
        }
        const partial =
          check.kind === 'mutation'
            ? await this.#runMutation(check, context, workDir)
            : await this.#runCommand(check, context, workDir);
        results.push(result(check.id, check.gate, repositoryId, partial.status, { ...shared, ...partial }));
      }
      return { results, candidate };
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }

  /**
   * TECH-DEPS: every dependency the candidate adds or changes was admitted. It is evaluated
   * only when a dependency manifest changed, so ordinary work triggers no technology query.
   */
  async #dependencyResult(
    repository: RepositoryVerificationInput,
    workspaceId: Id,
    changed: string[],
    candidateDir: string,
    workDir: string,
  ): Promise<PolicyResult> {
    const { repositoryId } = repository;
    const dependencyFiles = this.#deps.dependencyFiles();
    const manifests = changed.filter((file) => dependencyFiles.has(file.slice(file.lastIndexOf('/') + 1)));
    if (manifests.length === 0) {
      return result('TECH-DEPS', 'G0', repositoryId, 'not-applicable', {
        applicabilityReason: 'no dependency manifest or lockfile changed',
      });
    }
    const gate = this.#deps.dependencyGate;
    const error = (message: string, file?: string) =>
      result('TECH-DEPS', 'G0', repositoryId, 'error', {
        findings: [finding('TECH-DEPS', repositoryId, message, file ? { file } : {})],
      });
    if (!gate) return error('dependency manifests changed but no dependency gate is configured');
    const nested = manifests.find((file) => file.includes('/'));
    if (nested) return error('dependency manifests outside the repository root are not covered yet', nested);

    const baselineDir = join(workDir, 'baseline-dependencies');
    await this.#deps.repositories.exportCommit(repository.root, repository.baselineCommitOid, baselineDir);
    const outcome = await gate.evaluate({ workspaceId, repositoryId, baselineDir, candidateDir });
    const unreadable = manifests.filter((file) =>
      outcome.unsupported.some((item) => item.startsWith(`${file} `)),
    );
    if (unreadable.length > 0) {
      return error(
        `dependencies declared in ${unreadable.join(', ')} cannot be read yet, so they cannot be checked`,
      );
    }
    const findings = outcome.notAdmitted.map(({ change, reason }) =>
      finding(
        'TECH-DEPS',
        repositoryId,
        `dependency ${change.name}@${change.version} is not admitted: ${reason}`,
        {
          suggestedAction: `hdp deps evaluate ${change.ecosystem}:${change.name}@${change.version}`,
        },
      ),
    );
    return result('TECH-DEPS', 'G0', repositoryId, findings.length ? 'failed' : 'passed', {
      findings,
      metrics: { dependencyChanges: outcome.changes.length },
    });
  }

  async #runCommand(
    check: CommandCheck,
    context: CheckContext,
    workDir: string,
  ): Promise<Partial<PolicyResult> & { status: CheckStatus }> {
    const run = await this.#execute(check.command, context.candidateDir, context, check.timeoutSeconds);
    const evidenceRefs = [this.#storeOutput(run)];
    const base = { evidenceRefs, durationMs: run.durationMs, isolation: run.isolation };
    const unavailable = unavailableReason(run);
    if (unavailable) {
      return {
        ...base,
        status: 'error',
        findings: [finding(check.id, context.repositoryId, unavailable, { evidenceRefs })],
      };
    }

    if (!check.ratchet) {
      if (run.exitCode === 0) return { ...base, status: 'passed', findings: [] };
      return {
        ...base,
        status: 'failed',
        findings: [
          finding(check.id, context.repositoryId, `command exited with code ${run.exitCode}`, {
            actual: tail(run),
            evidenceRefs,
          }),
        ],
      };
    }

    // Legacy ratchet: pre-existing debt does not block; making it worse does.
    const pattern = new RegExp(check.ratchet.pattern);
    const candidateMetric = metricOf(pattern, run);
    if (candidateMetric === undefined) {
      return {
        ...base,
        status: 'error',
        findings: [
          finding(check.id, context.repositoryId, 'ratchet metric not found in the command output', {
            actual: tail(run),
            evidenceRefs,
          }),
        ],
      };
    }
    const baseline = await this.#baselineMetric(check, pattern, context, workDir);
    if (baseline === undefined) {
      return {
        ...base,
        status: 'error',
        findings: [
          finding(check.id, context.repositoryId, 'ratchet metric could not be measured on the baseline', {
            evidenceRefs,
          }),
        ],
      };
    }
    const metrics = { candidate: candidateMetric, baseline };
    if (candidateMetric <= baseline) return { ...base, status: 'passed', findings: [], metrics };
    return {
      ...base,
      status: 'failed',
      metrics,
      findings: [
        finding(
          check.id,
          context.repositoryId,
          `the candidate increases the measured debt from ${baseline} to ${candidateMetric}`,
          {
            expected: `<= ${baseline}`,
            actual: String(candidateMetric),
            evidenceRefs,
          },
        ),
      ],
    };
  }

  async #baselineMetric(
    check: CommandCheck,
    pattern: RegExp,
    context: CheckContext,
    workDir: string,
  ): Promise<number | undefined> {
    const key: BaselineKey = {
      workspaceId: context.workspaceId,
      repositoryId: context.repositoryId,
      commitOid: context.baselineCommitOid,
      checkId: check.id,
      profileDigest: context.profileDigest,
    };
    const cached = this.#deps.baselines.get(key);
    if (cached !== undefined) return cached;
    const baselineDir = join(workDir, `baseline-${check.id}`);
    await this.#deps.repositories.exportCommit(context.root, context.baselineCommitOid, baselineDir);
    await linkEnvironment(context.root, baselineDir, context.profile.environment.link);
    const run = await this.#execute(check.command, baselineDir, context, check.timeoutSeconds);
    if (unavailableReason(run)) return undefined;
    const metric = metricOf(pattern, run);
    if (metric !== undefined) this.#deps.baselines.set(key, metric);
    return metric;
  }

  async #runMutation(
    check: MutationCheck,
    context: CheckContext,
    workDir: string,
  ): Promise<Partial<PolicyResult> & { status: CheckStatus }> {
    const started = performance.now();
    const { repositoryId, candidateDir } = context;
    const error = (message: string, extra: Partial<Finding> = {}) => ({
      status: 'error' as const,
      durationMs: performance.now() - started,
      findings: [finding(check.id, repositoryId, message, extra)],
    });

    // Tests must pass on the unmodified candidate, or a "killed" mutant means nothing.
    const clean = await this.#execute(check.testCommand, candidateDir, context, check.timeoutSeconds);
    const unavailable = unavailableReason(clean);
    if (unavailable) return error(unavailable);
    if (clean.exitCode !== 0)
      return error('the test command fails without any mutation', { actual: tail(clean) });

    const files = (await this.#deps.repositories.listFiles(context.root)).filter(
      (file) => matchesAny(file, check.targets) && existsSync(join(candidateDir, file)),
    );
    const mutants = [];
    for (const file of files)
      mutants.push(...findMutants(file, await readFile(join(candidateDir, file), 'utf8')));
    if (mutants.length === 0)
      return error(`no boundary operator found in ${check.targets.join(', ')}: nothing to mutate`);
    if (mutants.length > check.maxMutants) {
      return error(
        `${mutants.length} mutants exceed maxMutants (${check.maxMutants}); narrow the targets or raise the limit`,
      );
    }

    const survivors: Finding[] = [];
    for (const [index, mutant] of mutants.entries()) {
      const mutantDir = join(workDir, `mutant-${check.id}-${index}`);
      await cp(candidateDir, mutantDir, { recursive: true, verbatimSymlinks: true });
      const path = join(mutantDir, mutant.file);
      await writeFile(path, applyMutant(await readFile(path, 'utf8'), mutant));
      const run = await this.#execute(check.testCommand, mutantDir, context, check.timeoutSeconds);
      await rm(mutantDir, { recursive: true, force: true });
      if (run.startFailure) return error(unavailableReason(run) ?? run.startFailure);
      // A mutant that makes the tests hang is detected: it counts as killed.
      if (run.exitCode === 0 && !run.timedOut) {
        survivors.push(
          finding(
            check.id,
            repositoryId,
            `tests still pass when \`${mutant.original}\` becomes \`${mutant.replacement}\``,
            {
              file: mutant.file,
              line: mutant.line,
              expected: 'a test fails',
              actual: 'all tests pass',
              suggestedAction: 'add a test for the boundary this operator decides',
            },
          ),
        );
      }
    }
    const score = Math.round(((mutants.length - survivors.length) / mutants.length) * 1000) / 10;
    return {
      status: score >= check.minimumScore ? 'passed' : 'failed',
      durationMs: performance.now() - started,
      isolation: clean.isolation,
      findings: survivors,
      metrics: { mutants: mutants.length, killed: mutants.length - survivors.length, score },
    };
  }

  #execute(
    command: string,
    cwd: string,
    context: Pick<CheckContext, 'profile' | 'root'>,
    timeoutSeconds: number,
  ): Promise<SandboxResult> {
    const { environment } = context.profile;
    return this.#deps.sandbox.run({
      command,
      cwd,
      env: environment.env,
      // What the copy links to instead of copying is read where it is, in the repository.
      readable: environment.link.map((link) => join(context.root, link)),
      timeoutMs: timeoutSeconds * 1000,
    });
  }

  #storeOutput(run: SandboxResult): Digest {
    return this.#deps.artifacts.put(
      `exit: ${run.exitCode}\n--- stdout ---\n${run.stdout}\n--- stderr ---\n${run.stderr}`,
    );
  }
}

/** SCOPE-001: changes stay inside the repositories and paths the task is allowed to touch. */
function scopeResult(repository: RepositoryVerificationInput, changed: string[]): PolicyResult {
  const { repositoryId } = repository;
  const findings: Finding[] = [];
  if (changed.length > 0 && !repository.writable) {
    findings.push(
      finding(
        'SCOPE-001',
        repositoryId,
        `repository is not in the task's write scope but ${changed.length} file(s) changed`,
        {
          actual: changed.slice(0, 10).join(', '),
        },
      ),
    );
  } else if (repository.allowedPaths) {
    for (const file of changed.filter((candidate) => !matchesAny(candidate, repository.allowedPaths ?? []))) {
      findings.push(
        finding('SCOPE-001', repositoryId, 'file changed outside the allowed paths of the task', {
          file,
          expected: repository.allowedPaths.join(', '),
        }),
      );
    }
  }
  return result('SCOPE-001', 'G0', repositoryId, findings.length ? 'failed' : 'passed', {
    findings,
    metrics: { changedFiles: changed.length },
  });
}

/** TEST-004: the acceptance oracle is exactly what was approved (H-002). */
async function protectedResult(
  repository: RepositoryVerificationInput,
  candidateDir: string,
  files: string[],
): Promise<PolicyResult> {
  const { repositoryId, protectedGlobs, approvedOracle } = repository;
  if (protectedGlobs.length === 0 || !approvedOracle) {
    return result('TEST-004', 'G0', repositoryId, 'not-applicable', {
      applicabilityReason: 'the specification declares no protected paths for this repository',
    });
  }
  const difference = compareOracle(approvedOracle, await computeOracle(candidateDir, files, protectedGlobs));
  const findings = [
    ...difference.changed.map((file) => ['protected acceptance file was modified', file] as const),
    ...difference.removed.map((file) => ['protected acceptance file was deleted', file] as const),
    ...difference.added.map((file) => ['file added under a protected path without approval', file] as const),
  ].map(([message, file]) =>
    finding('TEST-004', repositoryId, message, {
      file,
      suggestedAction: 'restore it, or have a user approve the new oracle',
    }),
  );
  return result('TEST-004', 'G0', repositoryId, findings.length ? 'failed' : 'passed', { findings });
}

async function linkEnvironment(root: string, target: string, links: string[]): Promise<void> {
  for (const link of links) {
    const source = join(root, link);
    const destination = join(target, link);
    if (existsSync(source) && !existsSync(destination)) await symlink(source, destination);
  }
}

/**
 * DONE-001: every mandatory criterion has evidence. A criterion is verified only when a
 * passing check provides each verification capability it asks for.
 */
export function evaluateCriteria(
  acceptance: AcceptanceCriterion[],
  results: PolicyResult[],
): CriterionResult[] {
  const provided = (statuses: CheckStatus[]) =>
    new Set(results.filter((r) => statuses.includes(r.status)).flatMap((r) => r.provides));
  const passed = provided(['passed']);
  const failed = provided(['failed']);
  const unevaluated = provided(['error', 'skipped']);
  return acceptance.map((criterion) => {
    const needed = criterion.verificationCapabilities;
    // With several repositories, a capability that passes in one and fails in another is not
    // satisfied: every applicable check that provides it must pass.
    const broken = needed.filter((capability) => failed.has(capability));
    if (broken.length > 0)
      return { id: criterion.id, mandatory: criterion.mandatory, status: 'failed', missing: broken };
    const missing = needed.filter((capability) => !passed.has(capability) || unevaluated.has(capability));
    return {
      id: criterion.id,
      mandatory: criterion.mandatory,
      status: missing.length === 0 ? 'verified' : 'unverifiable',
      missing,
    };
  });
}

function doneResult(criteria: CriterionResult[]): PolicyResult {
  if (criteria.length === 0) {
    return result('DONE-001', 'G6', undefined, 'not-applicable', {
      applicabilityReason: 'the task defines no acceptance criteria; only profile checks were evaluated',
    });
  }
  const mandatory = criteria.filter((criterion) => criterion.mandatory);
  const describe = (criterion: CriterionResult, message: string) =>
    finding('DONE-001', undefined, `${criterion.id}: ${message} (${criterion.missing.join(', ')})`, {
      acceptanceIds: [criterion.id],
    });
  const findings = [
    ...mandatory
      .filter((c) => c.status === 'failed')
      .map((c) => describe(c, 'the checks that verify it failed')),
    ...mandatory
      .filter((c) => c.status === 'unverifiable')
      .map((c) => describe(c, 'no applicable check provides the required verification')),
  ];
  const status: CheckStatus = mandatory.some((c) => c.status === 'failed')
    ? 'failed'
    : mandatory.some((c) => c.status === 'unverifiable')
      ? 'error'
      : 'passed';
  return result('DONE-001', 'G6', undefined, status, { findings });
}

/** A failed mandatory check means failed; one that could not be evaluated means not verified. */
export function overallStatus(results: PolicyResult[]): VerificationStatus {
  const mandatory = results.filter((r) => r.mandatory);
  if (mandatory.some((r) => r.status === 'failed')) return 'failed';
  if (mandatory.some((r) => r.status === 'error' || r.status === 'skipped')) return 'error';
  return 'passed';
}

function unavailableReason(run: SandboxResult): string | undefined {
  if (run.startFailure) return `the check could not run: ${run.startFailure}`;
  if (run.timedOut) return 'the check timed out; it was not evaluated';
  if (run.exitCode === null) return 'the check was terminated before finishing';
  return undefined;
}

function metricOf(pattern: RegExp, run: SandboxResult): number | undefined {
  const match = pattern.exec(`${run.stdout}\n${run.stderr}`);
  const value = match?.[1] === undefined ? Number.NaN : Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

/** Failures named above the end of a long output that are kept with it, at most. */
const NAMED_FAILURES = 20;

/**
 * The end of what a check printed. When the output is longer than that, the lines that name
 * a failure further up are kept first: which tests failed matters more than how it ended.
 */
function tail(run: SandboxResult, lines = 40): string {
  const all = `${run.stdout}\n${run.stderr}`.trim().split('\n');
  const end = all.slice(-lines);
  if (all.length <= lines) return end.join('\n');
  const shown = new Set(end.map((line) => line.trim()));
  const named = failureLines(all.slice(0, -lines).join('\n')).filter((line) => !shown.has(line));
  if (named.length === 0) return end.join('\n');
  return [
    ...named.slice(0, NAMED_FAILURES),
    ...(named.length > NAMED_FAILURES ? [`… and ${named.length - NAMED_FAILURES} more failure(s)`] : []),
    '…',
    ...end,
  ].join('\n');
}

let findingSequence = 0;

function finding(
  policyId: string,
  repositoryId: Id | undefined,
  message: string,
  extra: Partial<Finding> = {},
): Finding {
  findingSequence += 1;
  const { suggestedAction, ...rest } = extra;
  return {
    id: `F-${findingSequence}`,
    policyId,
    severity: 'blocking',
    message,
    acceptanceIds: [],
    evidenceRefs: [],
    ...(repositoryId ? { repositoryId } : {}),
    ...rest,
    ...(suggestedAction ? { suggestedAction } : {}),
  };
}

function result(
  policyId: string,
  gate: PolicyResult['gate'],
  repositoryId: Id | undefined,
  status: CheckStatus,
  extra: Partial<PolicyResult> = {},
): PolicyResult {
  return {
    policyId,
    policyVersion: VERIFICATION_POLICY_VERSION,
    gate,
    status,
    mandatory: true,
    provides: [],
    findings: [],
    evidenceRefs: [],
    durationMs: 0,
    ...(repositoryId ? { repositoryId } : {}),
    ...extra,
  };
}
