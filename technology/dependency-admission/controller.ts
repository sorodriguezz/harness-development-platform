// Dependency Admission Controller (spec §15.6, §15.7). No new dependency enters through any
// other path. Decisions are deterministic, use no model, and fail closed: when the evidence
// needed to decide is missing or outdated the dependency is blocked, not waved through.
import type {
  AdmissionDecision,
  Clock,
  Id,
  IdGenerator,
  SecurityAdvisory,
  SecurityStatus,
  SourceOutcome,
  TechnologyIdentity,
  VersionMetadata,
} from '../../core/contracts/index.ts';
import type { Database } from '../../core/state/index.ts';
import type { SourceGateway } from '../freshness/gateway.ts';
import { purlOf } from '../inventory/inventory.ts';
import { evaluateLifecycle } from '../lifecycle/tracker.ts';
import type { ExceptionStore } from '../supply-chain/exceptions.ts';
import { compareVersions, isPrerelease, satisfies } from '../versions/semver.ts';

export interface AdmissionRequest {
  workspaceId: Id;
  ecosystem: string;
  name: string;
  /** Exact version. */
  version: string;
  runtime: { node?: string };
  /** What the project already resolves, to check peer requirements against. */
  installed: TechnologyIdentity[];
  decidedBy: Id;
}

export function securityStatusOf(outcome: SourceOutcome<SecurityAdvisory[]>): SecurityStatus {
  if (outcome.status === 'unavailable') return 'unknown';
  if (outcome.status === 'stale') return 'stale';
  return outcome.value.length > 0 ? 'affected' : 'no-known-vulnerabilities';
}

export class AdmissionController {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #ids: IdGenerator;
  readonly #gateway: SourceGateway;
  readonly #validityHours: number;
  readonly #exceptions: ExceptionStore | undefined;
  readonly #requireSupported: boolean;

  constructor(deps: {
    db: Database;
    clock: Clock;
    ids: IdGenerator;
    gateway: SourceGateway;
    validityHours: number;
    /** Exceptions a person approved. Without a store, nothing is ever excepted. */
    exceptions?: ExceptionStore;
    /** Reject a version whose release line is known to be past its end of life. */
    requireSupportedVersions?: boolean;
  }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#ids = deps.ids;
    this.#gateway = deps.gateway;
    this.#validityHours = deps.validityHours;
    this.#exceptions = deps.exceptions;
    this.#requireSupported = deps.requireSupportedVersions ?? true;
  }

  async evaluate(request: AdmissionRequest): Promise<AdmissionDecision> {
    const { ecosystem, name, version } = request;
    const reasons: string[] = [];
    let blocked = false;
    const evidence: AdmissionDecision['evidence'] = {
      registry: '',
      registryStatus: 'unavailable',
      securityStatus: 'unknown',
      advisories: [],
      advisorySource: '',
      transitiveCoverage: 'none',
    };

    // 1. Identity: the package and the version exist in an authorized registry.
    const registry = await this.#gateway.package(ecosystem, name);
    evidence.registry = registry.source;
    evidence.registryStatus = registry.status;
    let metadata: VersionMetadata | undefined;
    if (registry.status === 'unavailable') {
      blocked = true;
      reasons.push(`identity cannot be verified: ${registry.reason}`);
    } else if (registry.value === null) {
      reasons.push(`package ${name} does not exist in ${registry.source}`);
    } else {
      if (registry.status === 'stale') {
        blocked = true;
        reasons.push(`registry metadata is out of date (retrieved ${registry.retrievedAt})`);
      }
      metadata = registry.value.versions.find((item) => item.version === version);
      if (!metadata) reasons.push(`version ${version} of ${name} does not exist in ${registry.source}`);
    }

    if (metadata) {
      if (metadata.license) evidence.license = metadata.license;
      if (metadata.publishedAt) evidence.publishedAt = metadata.publishedAt;
      // 2. Lifecycle.
      if (isPrerelease(version)) reasons.push('prerelease versions are not admitted');
      if (metadata.deprecated) reasons.push(`deprecated: ${metadata.deprecated}`);
      if (metadata.yanked) reasons.push('the version was withdrawn from the registry');
      // Support of the release line, when a lifecycle source knows the product. Unknown is
      // recorded as unknown: it neither rejects nor counts as supported.
      const product = `${ecosystem}:${name}`;
      const lifecycle = await this.#gateway.lifecycle(product);
      if (lifecycle.status !== 'unavailable') {
        evidence.lifecycle = evaluateLifecycle({
          product,
          version,
          lifecycle: lifecycle.value ?? undefined,
          now: this.#clock.now(),
          source: lifecycle.source,
          retrievedAt: lifecycle.retrievedAt,
        });
        if (evidence.lifecycle.status === 'end-of-life' && this.#requireSupported)
          reasons.push(`unsupported: ${evidence.lifecycle.detail}`);
      }

      // 3. Compatibility with the runtime and with what is already installed.
      const nodeRange = metadata.engines?.node;
      if (nodeRange && request.runtime.node) {
        const compatible = satisfies(request.runtime.node, nodeRange);
        if (compatible === false)
          reasons.push(
            `incompatible runtime: needs node ${nodeRange}, the project runs ${request.runtime.node}`,
          );
      }
      for (const [peer, range] of Object.entries(metadata.peerDependencies ?? {})) {
        const present = request.installed.filter((item) => item.name === peer);
        if (present.length === 0) continue;
        if (!present.some((item) => satisfies(item.version, range) === true)) {
          reasons.push(
            `incompatible graph: needs ${peer} ${range}, the project resolves ${present.map((item) => item.version).join(', ')}`,
          );
        }
      }
    }

    // 4. Known vulnerabilities, of the package and of what it declares it depends on.
    const advisories = await this.#gateway.advisories(ecosystem, name, version);
    evidence.advisorySource = advisories.source;
    evidence.securityStatus = securityStatusOf(advisories);
    if (advisories.status !== 'unavailable') {
      evidence.advisories = advisories.value;
      evidence.advisoriesRetrievedAt = advisories.retrievedAt;
    }
    if (evidence.securityStatus === 'affected') {
      const ids = evidence.advisories.map((advisory) => advisory.id);
      const exception = this.#exceptions?.covering(request.workspaceId, ecosystem, name, version, ids);
      if (exception) {
        evidence.exception = { id: exception.id, advisories: ids, expiresAt: exception.expiresAt };
        reasons.push(
          `${ACCEPTED} ${exception.id} until ${exception.expiresAt}: known vulnerabilities ${ids.join(', ')}`,
        );
      } else reasons.push(`known vulnerabilities: ${ids.join(', ')}`);
    } else if (evidence.securityStatus === 'unknown') {
      blocked = true;
      reasons.push(
        `security evidence unavailable: ${advisories.status === 'unavailable' ? advisories.reason : 'unknown'}`,
      );
    } else if (evidence.securityStatus === 'stale') {
      blocked = true;
      reasons.push('security evidence is out of date');
    }

    if (metadata && registry.status !== 'unavailable' && registry.value) {
      evidence.transitiveCoverage = 'declared-dependencies';
      for (const [dependency, range] of Object.entries(metadata.dependencies ?? {})) {
        const resolved = await this.#resolveDependency(ecosystem, dependency, range);
        if ('problem' in resolved) {
          blocked = true;
          reasons.push(`dependency ${dependency}@${range}: ${resolved.problem}`);
          continue;
        }
        const status = securityStatusOf(resolved.advisories);
        if (status === 'affected' && resolved.advisories.status !== 'unavailable') {
          reasons.push(
            `its dependency ${dependency}@${resolved.version} has known vulnerabilities: ${resolved.advisories.value.map((advisory) => advisory.id).join(', ')}`,
          );
        } else if (status !== 'no-known-vulnerabilities') {
          blocked = true;
          reasons.push(`security evidence for its dependency ${dependency}@${resolved.version} is ${status}`);
        }
      }
    }

    const rejected = reasons.some((reason) => !isBlockingReason(reason) && !reason.startsWith(ACCEPTED));
    const status: AdmissionDecision['status'] = rejected ? 'rejected' : blocked ? 'blocked' : 'admitted';
    const now = this.#clock.now();
    const decision: AdmissionDecision = {
      id: this.#ids.uuid(),
      ecosystem,
      name,
      version,
      purl: purlOf(ecosystem, name, version),
      status,
      reasons,
      evidence,
      decidedBy: request.decidedBy,
      decidedAt: now.toISOString(),
    };
    this.#db
      .prepare(
        `INSERT INTO dependency_admissions (id, workspace_id, ecosystem, name, version, status, decision_json,
           decided_at, valid_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        decision.id,
        request.workspaceId,
        ecosystem,
        name,
        version,
        status,
        JSON.stringify(decision),
        decision.decidedAt,
        // An admission that stands on an exception ends when the exception does.
        [
          new Date(now.getTime() + this.#validityHours * 3_600_000).toISOString(),
          evidence.exception?.expiresAt,
        ]
          .filter((value): value is string => value !== undefined)
          .sort()[0] as string,
      );
    return decision;
  }

  /** Latest decision for a package version, and whether its evidence is still valid. */
  latest(
    workspaceId: Id,
    ecosystem: string,
    name: string,
    version: string,
  ): { decision: AdmissionDecision; valid: boolean } | undefined {
    const row = this.#db
      .prepare(
        `SELECT decision_json, valid_until FROM dependency_admissions
         WHERE workspace_id = ? AND ecosystem = ? AND name = ? AND version = ?
         ORDER BY decided_at DESC, rowid DESC LIMIT 1`,
      )
      .get(workspaceId, ecosystem, name, version) as
      | { decision_json: string; valid_until: string }
      | undefined;
    if (!row) return undefined;
    const decision = JSON.parse(row.decision_json) as AdmissionDecision;
    const excepted = decision.evidence.exception;
    // A revoked exception stops covering at once, not when the admission would have expired.
    const exceptionHolds =
      !excepted ||
      (this.#exceptions !== undefined &&
        this.#exceptions.stateOf(this.#exceptions.get(workspaceId, excepted.id)) === 'active');
    return { decision, valid: exceptionHolds && row.valid_until > this.#clock.now().toISOString() };
  }

  async #resolveDependency(ecosystem: string, name: string, range: string) {
    const registry = await this.#gateway.package(ecosystem, name);
    if (registry.status === 'unavailable') return { problem: `cannot be resolved (${registry.reason})` };
    if (registry.value === null) return { problem: 'does not exist in the registry' };
    const matching = registry.value.versions
      .filter(
        (item) => !item.deprecated && !isPrerelease(item.version) && satisfies(item.version, range) === true,
      )
      .sort((a, b) => compareVersions(b.version, a.version));
    const version = matching[0]?.version;
    if (!version) return { problem: 'no published version satisfies the range' };
    return { version, advisories: await this.#gateway.advisories(ecosystem, name, version) };
  }
}

/** Prefix of a reason that a person accepted through an exception: recorded, not rejecting. */
const ACCEPTED = 'accepted by exception';

/** Reasons that mean "evidence is missing", as opposed to "the evidence says no". */
function isBlockingReason(reason: string): boolean {
  return (
    reason.startsWith('identity cannot be verified') ||
    reason.startsWith('registry metadata is out of date') ||
    reason.startsWith('security evidence') ||
    /^dependency .*: cannot be resolved/.test(reason)
  );
}
