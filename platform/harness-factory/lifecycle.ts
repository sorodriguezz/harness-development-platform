// Continuous Technology Lifecycle use cases (MVP 10): system inventory and SBOM, the shared
// dependency graph, lifecycle and supply chain reports, exceptions that expire, update
// proposals and batch changes with a canary. Everything here is deterministic: an advisory
// is crossed with the graph once, not asked about per repository, and no model is involved.
// Nothing is merged or deployed: a batch ends in verified patches a person delivers.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  type BatchChange,
  type BatchItem,
  type Digest,
  digestOf,
  HdpError,
  type Id,
  type LifecycleEvidence,
  type Principal,
  type SecurityAdvisory,
  type VersionMetadata,
} from '../../core/contracts/index.ts';
import type { TaskRecord } from '../../core/tasks/index.ts';
import type { TaskSpecification } from '../../engineering/specifications/index.ts';
import { CANARY, itemOf, nextCohort, planCohorts } from '../../systems/batch-changes/index.ts';
import { repositoryPath } from '../../systems/workspace/index.ts';
import {
  applyRecipe,
  compareVersions,
  DEFAULT_PUBLIC_REGISTRIES,
  daysUntilEndOfLife,
  evaluateLifecycle,
  type GraphEntry,
  generateSbom,
  isPrerelease,
  type PackageEvidence,
  parseRecipe,
  type Recipe,
  readInventory,
  recipePaths,
  recommendVersion,
  SharedDependencyGraph,
  type SharedPackage,
  SUPPLY_CHAIN_SCOPE,
  satisfies,
  securityStatusOf,
  sortFindings,
  supplyChainFindings,
  type UpgradeFinding,
  upgradeFinding,
} from '../../technology/index.ts';
import type { AssuranceUseCases } from './assurance.ts';
import type { CreateTaskInput, HarnessParts } from './harness.ts';
import type { PackageSpec } from './technology.ts';

const HDP_VERSION = '9.0.0';
const RECIPES_DIR = '.harness/recipes';

/** An advisory as a person or a feed states it: which versions of a package it affects. */
export interface AdvisoryStatement {
  id: string;
  ecosystem: string;
  name: string;
  /** Range of affected versions, e.g. `<2.8.5`. */
  vulnerable: string;
  fixedIn?: string[];
  severity?: SecurityAdvisory['severity'];
  summary?: string;
}

export function parseAdvisoryStatement(raw: unknown, source = 'advisory'): AdvisoryStatement {
  const value = (raw ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof value[key] === 'string' ? (value[key] as string).trim() : '');
  const problems = ['id', 'name', 'vulnerable'].filter((key) => !text(key));
  if (problems.length > 0)
    throw new HdpError('invalid-config', `invalid advisory (${source})`, {
      issues: problems.map((key) => `${key}: required`),
    });
  const fixedIn = Array.isArray(value.fixedIn) ? value.fixedIn.map(String) : [];
  const severity = text('severity') as SecurityAdvisory['severity'];
  return {
    id: text('id'),
    ecosystem: text('ecosystem') || 'npm',
    name: text('name'),
    vulnerable: text('vulnerable'),
    ...(fixedIn.length > 0 ? { fixedIn } : {}),
    ...(['critical', 'high', 'medium', 'low', 'unknown'].includes(severity) ? { severity } : {}),
    ...(text('summary') ? { summary: text('summary') } : {}),
  };
}

export interface PlanUpgradeInput {
  package: PackageSpec;
  /** Limits the batch to the repositories this advisory affects. */
  advisory?: AdvisoryStatement;
  /** Repositories that take the change first. Default: `technology.batch.canary`. */
  canary?: Id[];
  recipeId?: string;
}

export class LifecycleUseCases {
  readonly #parts: HarnessParts;
  readonly #principal: () => Principal;
  readonly #assurance: AssuranceUseCases;
  readonly #createTask: (input: CreateTaskInput) => Promise<{ task: TaskRecord }>;

  constructor(
    parts: HarnessParts,
    principal: () => Principal,
    assurance: AssuranceUseCases,
    createTask: (input: CreateTaskInput) => Promise<{ task: TaskRecord }>,
  ) {
    this.#parts = parts;
    this.#principal = principal;
    this.#assurance = assurance;
    this.#createTask = createTask;
  }

  // ---- What the system resolves ----------------------------------------------------------

  #allowed(action: 'repository.read' | 'repository.write', repositoryId: Id): boolean {
    const { kernel, workspace } = this.#parts;
    return kernel.authorize(
      {
        principal: this.#principal(),
        action,
        resource: `repository:${repositoryId}`,
        context: { workspaceId: workspace.id },
      },
      { recordAllowed: false },
    ).allowed;
  }

  #providers() {
    return this.#parts.extensions.registry.technologyProviders();
  }

  /** Inventory of every repository this principal may read. The rest is named, not hidden. */
  #entries(only?: Id): { entries: GraphEntry[]; notCovered: { repositoryId: Id; reason: string }[] } {
    const { workspace, registry } = this.#parts;
    const entries: GraphEntry[] = [];
    const notCovered: { repositoryId: Id; reason: string }[] = [];
    const repositories = only ? [registry.get(workspace.id, only)] : registry.list(workspace.id);
    for (const repository of repositories) {
      const root = repositoryPath(workspace, repository);
      if (!existsSync(root))
        notCovered.push({ repositoryId: repository.id, reason: 'not available on disk' });
      else if (!this.#allowed('repository.read', repository.id))
        notCovered.push({ repositoryId: repository.id, reason: 'no permission to read it' });
      else entries.push({ repositoryId: repository.id, inventory: readInventory(root, this.#providers()) });
    }
    return { entries, notCovered };
  }

  #graph(): SharedDependencyGraph {
    const { entries, notCovered } = this.#entries();
    return new SharedDependencyGraph(entries, notCovered);
  }

  /** Which repositories resolve which packages, and where versions differ. */
  graph(filter?: PackageSpec) {
    const graph = this.#graph();
    const view = (item: SharedPackage) => ({
      package: `${item.ecosystem}:${item.name}`,
      versions: [...item.versions].sort(compareVersions),
      repositories: [...item.repositories].sort(),
      uses: item.uses.map((use) => ({
        repository: use.repositoryId,
        version: use.version ?? null,
        range: use.range ?? null,
        relationship: use.relationship,
        scope: use.scope,
      })),
    });
    if (filter) {
      const item = graph.package(filter.ecosystem, filter.name);
      if (!item) throw new HdpError('not-found', `no repository that can be read uses ${filter.name}`);
      return { ...view(item), notCovered: graph.notCovered };
    }
    return {
      repositories: graph.repositories,
      notCovered: graph.notCovered,
      packages: graph.packages().length,
      distinctVersions: graph.distinct().length,
      shared: graph.shared().map(view),
      skew: graph.skew().map(view),
      // Repositories of the system that consume what another one publishes.
      internal: graph.internal(),
    };
  }

  /** CycloneDX document of one repository, or of every repository that can be read. */
  async sbom(options: { repositoryId?: Id; reproducible?: boolean } = {}) {
    const { workspace, registry, repositoryProvider, clock, journal, user } = this.#parts;
    const { entries, notCovered } = this.#entries(options.repositoryId);
    if (options.repositoryId && entries.length === 0)
      throw new HdpError('not-found', `${options.repositoryId}: ${notCovered[0]?.reason ?? 'not available'}`);
    const subjects = [];
    for (const entry of entries) {
      const head = await repositoryProvider.head(
        repositoryPath(workspace, registry.get(workspace.id, entry.repositoryId)),
      );
      subjects.push({
        ...entry,
        // A dirty tree is not the commit: the document then names no commit.
        ...(head.commitOid && !head.dirty ? { commitOid: head.commitOid } : {}),
      });
    }
    const document = generateSbom(subjects, {
      name: options.repositoryId ?? workspace.id,
      toolVersion: HDP_VERSION,
      notCovered,
      ...(options.reproducible ? {} : { timestamp: clock.now().toISOString() }),
    });
    journal.append({
      type: 'sbom.generated',
      workspaceId: workspace.id,
      principalId: user,
      payload: {
        serialNumber: document.serialNumber,
        repositories: entries.map((entry) => entry.repositoryId),
        components: document.components.length,
        notCovered: notCovered.map((item) => item.repositoryId),
      },
    });
    return document;
  }

  // ---- Advisories across the system ------------------------------------------------------

  /**
   * Which known repositories an advisory affects. The advisory is crossed with the graph:
   * no source is asked and no model is called, whatever the number of repositories.
   */
  impact(advisory: AdvisoryStatement) {
    const { journal, workspace, user, technology } = this.#parts;
    const graph = this.#graph();
    const queriesBefore = technology.queries;
    const exposure = graph.exposure(advisory.ecosystem, advisory.name, (version) =>
      satisfies(version, advisory.vulnerable),
    );
    const row = (use: (typeof exposure.affected)[number]) => ({
      repository: use.repositoryId,
      version: use.version ?? null,
      range: use.range ?? null,
      relationship: use.relationship,
      scope: use.scope,
    });
    const result = {
      advisory,
      affected: exposure.affected.map(row),
      notAffected: exposure.notAffected.map(row),
      // Exact version not known (no lockfile) or not comparable: neither affected nor clear.
      unknown: exposure.unknown.map(row),
      affectedRepositories: [...new Set(exposure.affected.map((use) => use.repositoryId))].sort(),
      repositoriesExamined: graph.repositories,
      notCovered: graph.notCovered,
      sourceQueries: technology.queries - queriesBefore,
      modelCalls: 0,
    };
    journal.append({
      type: 'technology.impact-assessed',
      workspaceId: workspace.id,
      principalId: user,
      payload: {
        advisory: advisory.id,
        package: `${advisory.ecosystem}:${advisory.name}`,
        affected: result.affectedRepositories,
        unknown: [...new Set(exposure.unknown.map((use) => use.repositoryId))].sort(),
        notCovered: graph.notCovered.map((item) => item.repositoryId),
      },
    });
    return result;
  }

  /**
   * Known vulnerabilities of everything the system resolves. Each distinct package version
   * is asked about once, however many repositories resolve it. Never reports "safe".
   */
  async scanSystem() {
    const { technology, journal, workspace, user } = this.#parts;
    const graph = this.#graph();
    const queriesBefore = technology.queries;
    const counts = { affected: 0, 'no-known-vulnerabilities': 0, unknown: 0, stale: 0 };
    const advisories = new Map<
      string,
      { advisory: SecurityAdvisory; packages: Set<string>; repositories: Set<Id> }
    >();
    const unknownReasons = new Set<string>();
    for (const identity of graph.distinct()) {
      const outcome = await technology.advisories(identity.ecosystem, identity.name, identity.version);
      const status = securityStatusOf(outcome);
      counts[status] += 1;
      if (outcome.status === 'unavailable') {
        unknownReasons.add(outcome.reason);
        continue;
      }
      const users = (graph.package(identity.ecosystem, identity.name)?.uses ?? [])
        .filter((use) => use.version === identity.version)
        .map((use) => use.repositoryId);
      for (const advisory of outcome.value) {
        const entry = advisories.get(advisory.id) ?? {
          advisory,
          packages: new Set(),
          repositories: new Set(),
        };
        entry.packages.add(identity.purl);
        for (const repositoryId of users) entry.repositories.add(repositoryId);
        advisories.set(advisory.id, entry);
      }
    }
    const incomplete =
      counts.unknown + counts.stale > 0 ||
      graph.notCovered.length > 0 ||
      graph.packages().some((item) => item.uses.some((use) => !use.version));
    const result = {
      mode: technology.mode,
      repositories: graph.repositories,
      notCovered: graph.notCovered,
      distinctVersions: graph.distinct().length,
      // One per distinct package version at most; fewer when the evidence was cached.
      sourceQueries: technology.queries - queriesBefore,
      modelCalls: 0,
      counts,
      advisories: [...advisories.values()]
        .map((entry) => ({
          id: entry.advisory.id,
          severity: entry.advisory.severity,
          summary: entry.advisory.summary,
          fixedIn: entry.advisory.fixedIn,
          packages: [...entry.packages].sort(),
          repositories: [...entry.repositories].sort(),
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      unknownReasons: [...unknownReasons],
      statement: incomplete
        ? 'incomplete: some of what the system resolves has no current security evidence'
        : 'no known vulnerabilities beyond the ones listed, in the evidence available at this time; not a guarantee of safety',
    };
    journal.append({
      type: 'technology.scanned',
      workspaceId: workspace.id,
      principalId: user,
      payload: {
        repositories: graph.repositories,
        sourceQueries: result.sourceQueries,
        advisories: result.advisories.map((item) => item.id),
      },
    });
    return result;
  }

  // ---- Lifecycle -------------------------------------------------------------------------

  async #lifecycleOf(product: string, version: string): Promise<LifecycleEvidence> {
    const { technology, clock } = this.#parts;
    const outcome = await technology.lifecycle(product);
    if (outcome.status === 'unavailable')
      return { product, version, status: 'unknown', source: outcome.source, detail: outcome.reason };
    return evaluateLifecycle({
      product,
      version,
      lifecycle: outcome.value ?? undefined,
      now: clock.now(),
      source: outcome.source,
      retrievedAt: outcome.retrievedAt,
    });
  }

  /**
   * Support status of the runtimes and direct dependencies of the system. Deprecated,
   * withdrawn, end of life and unknown are different answers and are kept apart.
   */
  /**
   * Support status of what the repositories run on and depend on. With `withinDays`, also
   * what stops holding in that time while it still holds today: support that ends and
   * accepted risks that expire, so that somebody acts before and not after.
   */
  async lifecycleReport(options: { withinDays?: number } = {}) {
    const { technology, clock, exceptions, workspace } = this.#parts;
    const { withinDays } = options;
    if (withinDays !== undefined && (!Number.isInteger(withinDays) || withinDays < 0))
      throw new HdpError('usage', 'the period is a whole number of days, e.g. 30');
    const soon = (days: number | undefined | null): days is number =>
      withinDays !== undefined && days !== undefined && days !== null && days >= 0 && days <= withinDays;
    const endingPackages: { package: string; version: string; daysLeft: number; repositories: Id[] }[] = [];
    const { entries, notCovered } = this.#entries();
    const graph = new SharedDependencyGraph(entries, notCovered);
    const now = clock.now();
    const runtimes = [];
    for (const entry of entries) {
      for (const [runtime, version] of Object.entries(entry.inventory.runtime)) {
        const evidence = await this.#lifecycleOf(`runtime:${runtime}`, version);
        runtimes.push({
          repository: entry.repositoryId,
          runtime,
          version,
          status: evidence.status,
          detail: evidence.detail,
          daysLeft: daysUntilEndOfLife(evidence, now) ?? null,
          source: evidence.source,
        });
      }
    }
    const packages = [];
    let withoutEvidence = 0;
    for (const item of graph.packages()) {
      const direct = item.uses.filter((use) => use.relationship === 'direct' && use.version);
      if (direct.length === 0) continue;
      const registry = await technology.package(item.ecosystem, item.name);
      const metadata = registry.status === 'unavailable' ? undefined : registry.value?.versions;
      for (const version of [...new Set(direct.map((use) => use.version as string))].sort(compareVersions)) {
        const lifecycle = await this.#lifecycleOf(`${item.ecosystem}:${item.name}`, version);
        const known = metadata?.find((candidate) => candidate.version === version);
        const usedBy = [
          ...new Set(direct.filter((use) => use.version === version).map((use) => use.repositoryId)),
        ].sort();
        const left = daysUntilEndOfLife(lifecycle, now);
        if (soon(left))
          endingPackages.push({
            package: `${item.ecosystem}:${item.name}`,
            version,
            daysLeft: left,
            repositories: usedBy,
          });
        const states = [
          ...(known?.deprecated ? ['deprecated'] : []),
          ...(known?.yanked ? ['withdrawn'] : []),
          ...(lifecycle.status === 'end-of-life' || lifecycle.status === 'security-only'
            ? [lifecycle.status]
            : []),
        ];
        if (states.length === 0) {
          // Nothing known against it is only worth saying when something was known at all.
          if (!metadata && lifecycle.status === 'unknown') withoutEvidence += 1;
          continue;
        }
        packages.push({
          package: `${item.ecosystem}:${item.name}`,
          version,
          states,
          detail: [known?.deprecated, lifecycle.status !== 'unknown' ? lifecycle.detail : undefined]
            .filter(Boolean)
            .join('; '),
          repositories: usedBy,
        });
      }
    }
    return {
      mode: technology.mode,
      asOf: now.toISOString(),
      runtimes,
      packages,
      ...(withinDays === undefined
        ? {}
        : {
            expiring: {
              withinDays,
              runtimes: runtimes
                .filter((item) => soon(item.daysLeft))
                .map(({ repository, runtime, version, daysLeft }) => ({
                  repository,
                  runtime,
                  version,
                  daysLeft,
                })),
              packages: endingPackages,
              // An accepted risk that lapses is a version that stops being admitted that day.
              exceptions: exceptions
                .list(workspace.id)
                .filter((exception) => exception.state === 'active')
                .map((exception) => ({
                  id: exception.id,
                  purl: exception.purl,
                  advisories: exception.advisories,
                  expiresAt: exception.expiresAt,
                  daysLeft: Math.floor((Date.parse(exception.expiresAt) - now.getTime()) / 86_400_000),
                }))
                .filter((exception) => soon(exception.daysLeft)),
            },
          }),
      // Direct dependencies about which neither the registry nor a lifecycle source said anything.
      withoutEvidence,
      notCovered,
      modelCalls: 0,
    };
  }

  /** What the lockfiles say about origin, integrity and install scripts; and what is not checked. */
  supplyChain(repositoryId?: Id) {
    const { loadedConfig, exceptions, workspace } = this.#parts;
    const { technology: config } = loadedConfig.config;
    const { entries, notCovered } = this.#entries(repositoryId);
    return {
      repositories: entries.map((entry) => {
        const findings = supplyChainFindings(entry.inventory, {
          approvedRegistries: config.policy.approvedRegistries,
          privateScopes: config.privateScopes,
          publicRegistries: DEFAULT_PUBLIC_REGISTRIES,
          requireIntegrity: config.policy.requireIntegrity,
        });
        return {
          repository: entry.repositoryId,
          packages: entry.inventory.packages.length,
          violations: findings.filter((finding) => finding.level === 'violation'),
          notices: findings.filter((finding) => finding.level === 'notice'),
        };
      }),
      notCovered,
      exceptions: exceptions.list(workspace.id).filter((exception) => exception.state === 'active'),
      scope: SUPPLY_CHAIN_SCOPE,
    };
  }

  // ---- Exceptions ------------------------------------------------------------------------

  /** A person accepts named advisories on one exact version, for a reason, until a date. */
  approveException(input: { package: PackageSpec; advisories: string[]; reason: string; expiresAt: string }) {
    const { kernel, workspace, exceptions, journal, user } = this.#parts;
    if (!input.package.version)
      throw new HdpError('usage', 'an exception is for one exact version: name@version');
    kernel.require({
      principal: this.#principal(),
      action: 'dependency.except',
      resource: `package:${input.package.ecosystem}/${input.package.name}`,
      context: { workspaceId: workspace.id },
    });
    const exception = exceptions.approve({
      workspaceId: workspace.id,
      ecosystem: input.package.ecosystem,
      name: input.package.name,
      version: input.package.version,
      advisories: input.advisories,
      reason: input.reason,
      expiresAt: input.expiresAt,
      approvedBy: user,
    });
    journal.append({
      type: 'dependency.exception-approved',
      workspaceId: workspace.id,
      principalId: user,
      payload: {
        exception: exception.id,
        purl: exception.purl,
        advisories: exception.advisories,
        expiresAt: exception.expiresAt,
        reason: exception.reason,
      },
    });
    return exception;
  }

  exceptions() {
    return this.#parts.exceptions.list(this.#parts.workspace.id);
  }

  revokeException(id: Id) {
    const { kernel, workspace, exceptions, journal, user } = this.#parts;
    kernel.require({
      principal: this.#principal(),
      action: 'dependency.except',
      resource: `exception:${id}`,
      context: { workspaceId: workspace.id },
    });
    const exception = exceptions.revoke(workspace.id, id);
    journal.append({
      type: 'dependency.exception-revoked',
      workspaceId: workspace.id,
      principalId: user,
      payload: { exception: id, purl: exception.purl },
    });
    return exception;
  }

  // ---- Update proposals ------------------------------------------------------------------

  async #evidenceFor(item: SharedPackage): Promise<PackageEvidence> {
    const { technology, clock, loadedConfig } = this.#parts;
    const installed = [...item.versions].sort(compareVersions);
    const advisories = new Map<string, SecurityAdvisory[]>();
    const lifecycle = new Map<string, LifecycleEvidence>();
    for (const version of installed) {
      const outcome = await technology.advisories(item.ecosystem, item.name, version);
      if (outcome.status === 'ok') advisories.set(version, outcome.value);
      lifecycle.set(version, await this.#lifecycleOf(`${item.ecosystem}:${item.name}`, version));
    }
    const registry = await technology.package(item.ecosystem, item.name);
    if (registry.status === 'unavailable')
      return { advisories, lifecycle, registryProblem: `registry metadata unavailable: ${registry.reason}` };
    if (registry.value === null)
      return { advisories, lifecycle, registryProblem: `${item.name} does not exist in ${registry.source}` };
    const metadata = registry.value;
    const oldest = installed[0];
    // Security evidence is fetched for the few newest candidates, not for every release.
    const newest = metadata.versions
      .filter(
        (candidate) =>
          !isPrerelease(candidate.version) && (!oldest || compareVersions(candidate.version, oldest) >= 0),
      )
      .sort((a, b) => compareVersions(b.version, a.version))
      .slice(0, 8);
    const security = new Map<string, ReturnType<typeof securityStatusOf>>();
    for (const candidate of newest)
      security.set(
        candidate.version,
        securityStatusOf(await technology.advisories(item.ecosystem, item.name, candidate.version)),
      );
    return {
      advisories,
      lifecycle,
      versions: new Map(metadata.versions.map((version) => [version.version, version])),
      ...(registry.status === 'stale'
        ? { registryProblem: `registry metadata is out of date (retrieved ${registry.retrievedAt})` }
        : {}),
      recommendation: recommendVersion({
        metadata: { ...metadata, versions: newest },
        runtime: {},
        now: clock.now(),
        policy: {
          channel: loadedConfig.config.technology.channel,
          maturityDays: loadedConfig.config.technology.maturityDays,
        },
        security,
        ...(oldest ? { installed: oldest } : {}),
      }),
    };
  }

  /**
   * What the system should move, to which version and why. Only what a repository declares
   * is proposed: a package that arrives through another one moves with that one.
   */
  async discoverUpgrades() {
    const { technology } = this.#parts;
    const graph = this.#graph();
    const queriesBefore = technology.queries;
    const findings: UpgradeFinding[] = [];
    let withoutEvidence = 0;
    for (const item of graph.packages()) {
      if (item.versions.length === 0) continue;
      const evidence = await this.#evidenceFor(item);
      if (evidence.registryProblem && evidence.advisories.size === 0) withoutEvidence += 1;
      const finding = upgradeFinding(item, evidence);
      if (finding) findings.push(finding);
    }
    return {
      mode: technology.mode,
      repositories: graph.repositories,
      notCovered: graph.notCovered,
      findings: sortFindings(findings),
      // Packages nothing could be said about: not "up to date", just not known.
      withoutEvidence,
      sourceQueries: technology.queries - queriesBefore,
      modelCalls: 0,
    };
  }

  // ---- Recipes ---------------------------------------------------------------------------

  recipes(): { recipe: Recipe; digest: Digest; path: string }[] {
    const dir = join(this.#parts.workspace.root, RECIPES_DIR);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((file) => /\.ya?ml$/.test(file))
      .sort()
      .map((file) => {
        const text = readFileSync(join(dir, file), 'utf8');
        return {
          recipe: parseRecipe(parse(text), `${RECIPES_DIR}/${file}`),
          digest: digestOf(text),
          path: join(dir, file),
        };
      });
  }

  #recipeFor(input: PlanUpgradeInput, installed: string[], target: string) {
    const all = this.recipes();
    if (input.recipeId) {
      const found = all.find((item) => item.recipe.metadata.id === input.recipeId);
      if (!found) throw new HdpError('not-found', `recipe ${input.recipeId} is not in ${RECIPES_DIR}`);
      return found;
    }
    // A recipe written for this move is used without being asked for; it is named in the plan.
    const matching = all.filter(({ recipe }) => {
      const applies = recipe.appliesTo;
      if (!applies || applies.ecosystem !== input.package.ecosystem || applies.package !== input.package.name)
        return false;
      const from = applies.from;
      const to = applies.to;
      return (
        (!from || installed.some((version) => satisfies(version, from) === true)) &&
        (!to || satisfies(target, to) === true)
      );
    });
    if (matching.length > 1)
      throw new HdpError('conflict', `more than one recipe applies to ${input.package.name}`, {
        issues: matching.map((item) => item.recipe.metadata.id),
        suggestedAction: 'name the one to use with --recipe',
      });
    return matching[0];
  }

  // ---- Batch changes ---------------------------------------------------------------------

  #manage(resource: string): void {
    const { kernel, workspace } = this.#parts;
    kernel.require({
      principal: this.#principal(),
      action: 'batch.manage',
      resource,
      context: { workspaceId: workspace.id },
    });
  }

  /**
   * Plans the update of one package across the repositories that declare it. The target is
   * checked against each repository before anything is touched; what cannot take it is left
   * out with its reason. No repository is changed by planning.
   */
  async planUpgrade(input: PlanUpgradeInput): Promise<BatchChange & { recipe: string | null }> {
    const { workspace, admission, profiles, loadedConfig, batches, journal, user } = this.#parts;
    const { ecosystem, name } = input.package;
    this.#manage(`package:${ecosystem}/${name}`);
    const graph = this.#graph();
    const item = graph.package(ecosystem, name);
    if (!item) throw new HdpError('not-found', `no repository that can be read uses ${name}`);

    let target = input.package.version;
    if (!target) {
      const finding = upgradeFinding(item, await this.#evidenceFor(item));
      target = finding?.target;
      if (!target)
        throw new HdpError('not-found', `no version of ${name} can be proposed`, {
          issues: [finding?.blocked ?? 'nothing newer is known with current evidence'],
        });
    }
    const version = target;
    const exposure = input.advisory
      ? graph.exposure(ecosystem, name, (candidate) =>
          satisfies(candidate, (input.advisory as AdvisoryStatement).vulnerable),
        )
      : undefined;
    if (input.advisory && satisfies(version, input.advisory.vulnerable) !== false)
      throw new HdpError(
        'governance-rejected',
        `${name}@${version} is itself in the range ${input.advisory.id} affects`,
      );

    const excluded: BatchChange['excluded'] = graph.notCovered.map((entry) => ({ ...entry }));
    const included: Id[] = [];
    const rejections: string[] = [];
    for (const repositoryId of [...item.repositories].sort()) {
      const uses = item.uses.filter((use) => use.repositoryId === repositoryId);
      const direct = uses.find((use) => use.relationship === 'direct');
      const leave = (reason: string) => excluded.push({ repositoryId, reason });
      if (!direct) leave('resolves it only through another package; it moves with that one');
      else if (!direct.version) leave('no lockfile: the exact version it resolves is unknown');
      else if (direct.version === version) leave(`already resolves ${version}`);
      else if (compareVersions(direct.version, version) > 0)
        leave(`resolves ${direct.version}, newer than ${version}; a batch does not downgrade`);
      else if (exposure && !exposure.affected.some((use) => use.repositoryId === repositoryId))
        leave(`resolves ${direct.version}, which ${input.advisory?.id} does not affect`);
      else if (!this.#allowed('repository.write', repositoryId)) leave('no permission to write it');
      else if (!profiles.get(workspace.id, repositoryId))
        leave('no approved quality profile: the change could not be verified');
      else {
        // Compatibility of the target with this repository: its runtime and what it resolves.
        const inventory = readInventory(
          repositoryPath(workspace, this.#parts.registry.get(workspace.id, repositoryId)),
          this.#providers(),
        );
        const decision = await admission.evaluate({
          workspaceId: workspace.id,
          ecosystem,
          name,
          version,
          runtime: inventory.runtime,
          installed: inventory.packages,
          decidedBy: user,
        });
        if (decision.status === 'admitted') included.push(repositoryId);
        else {
          rejections.push(`${repositoryId}: ${decision.status}: ${decision.reasons.join('; ')}`);
          leave(`${name}@${version} is ${decision.status} here: ${decision.reasons.join('; ')}`);
        }
      }
    }
    if (included.length === 0) {
      throw new HdpError(
        rejections.length > 0 ? 'governance-rejected' : 'conflict',
        `no repository can take ${name}@${version}`,
        { issues: excluded.map((entry) => `${entry.repositoryId}: ${entry.reason}`) },
      );
    }
    const recipe = this.#recipeFor(input, [...item.versions], version);
    const config = loadedConfig.config.technology.batch;
    const cohorts = planCohorts(included, {
      canary: input.canary ?? config.canary,
      cohortSize: config.cohortSize,
    });
    const batch = batches.create({
      workspaceId: workspace.id,
      title: `Update ${name} to ${version}${input.advisory ? ` (${input.advisory.id})` : ''}`,
      subject: {
        kind: 'dependency-upgrade',
        ecosystem,
        name,
        version,
        advisories: input.advisory ? [input.advisory.id] : [],
        ...(recipe ? { recipeId: recipe.recipe.metadata.id, recipeDigest: recipe.digest } : {}),
      },
      cohorts,
      items: cohorts.flatMap((cohort) =>
        cohort.repositories.map((repositoryId) => ({
          repositoryId,
          cohort: cohort.name,
          status: 'pending' as const,
        })),
      ),
      excluded,
      createdBy: user,
    });
    journal.append({
      type: 'batch.planned',
      workspaceId: workspace.id,
      principalId: user,
      payload: {
        batch: batch.id,
        package: `${ecosystem}:${name}@${version}`,
        cohorts: cohorts.map((cohort) => ({ name: cohort.name, repositories: cohort.repositories })),
        excluded: excluded.map((entry) => entry.repositoryId),
        recipe: recipe?.recipe.metadata.id ?? null,
      },
    });
    return { ...batch, recipe: recipe?.recipe.metadata.id ?? null };
  }

  batches(): BatchChange[] {
    return this.#parts.batches.list(this.#parts.workspace.id);
  }

  batch(id: Id): BatchChange {
    return this.#parts.batches.get(this.#parts.workspace.id, id);
  }

  #save(batch: BatchChange, item: BatchItem): BatchChange {
    return this.#parts.batches.update(batch.workspaceId, batch.id, batch.revision, (current) => {
      const index = current.items.findIndex((candidate) => candidate.repositoryId === item.repositoryId);
      if (index >= 0) current.items[index] = item;
    });
  }

  /**
   * Applies and verifies the next cohort, in isolated copies. The first cohort is the
   * canary: while any of its repositories has not passed, nothing else is attempted.
   */
  async applyNext(batchId: Id) {
    const { workspace, journal, user } = this.#parts;
    this.#manage(`batch:${batchId}`);
    let batch = this.batch(batchId);
    const cohort = nextCohort(batch);
    if (!cohort) return { batch, cohort: null, results: [] };
    const results: BatchItem[] = [];
    for (const pending of cohort.items) {
      const item = await this.#applyItem(batch, pending.repositoryId).catch(
        (error: unknown): BatchItem => ({
          repositoryId: pending.repositoryId,
          cohort: pending.cohort,
          status: 'failed',
          detail: `could not be applied: ${(error as Error).message}`,
        }),
      );
      batch = this.#save(batch, item);
      results.push(item);
    }
    const base = { workspaceId: workspace.id, principalId: user };
    journal.append({
      ...base,
      type: 'batch.cohort-applied',
      payload: {
        batch: batch.id,
        cohort: cohort.name,
        results: results.map((item) => ({ repository: item.repositoryId, status: item.status })),
      },
    });
    if (batch.status === 'blocked')
      journal.append({
        ...base,
        type: 'batch.blocked',
        payload: { batch: batch.id, cohort: cohort.name, reason: batch.blockedReason ?? '' },
      });
    if (batch.status === 'verified')
      journal.append({
        ...base,
        type: 'batch.completed',
        payload: {
          batch: batch.id,
          verified: batch.items.filter((item) => item.status === 'verified').map((item) => item.repositoryId),
          skipped: batch.items.filter((item) => item.status === 'skipped').map((item) => item.repositoryId),
        },
      });
    return { batch, cohort: cohort.name, results };
  }

  async #applyItem(batch: BatchChange, repositoryId: Id): Promise<BatchItem> {
    const {
      workspace,
      registry,
      profiles,
      admission,
      technology,
      repositoryProvider,
      artifacts,
      stateDir,
      user,
    } = this.#parts;
    const { subject } = batch;
    const base = itemOf(batch, repositoryId);
    const fail = (detail: string, followUp?: string): BatchItem => ({
      repositoryId,
      cohort: base.cohort,
      status: 'failed',
      detail,
      ...(followUp ? { followUp } : {}),
    });
    const ecosystem = subject.ecosystem as string;
    const name = subject.name as string;
    const version = subject.version as string;
    const root = repositoryPath(workspace, registry.get(workspace.id, repositoryId));
    const approvedProfile = profiles.get(workspace.id, repositoryId);
    if (!approvedProfile) return fail('no approved quality profile: the change cannot be verified');

    // The target is admitted for this repository with evidence that is current now.
    const inventory = readInventory(root, this.#providers());
    const decision = await admission.evaluate({
      workspaceId: workspace.id,
      ecosystem,
      name,
      version,
      runtime: inventory.runtime,
      installed: inventory.packages,
      decidedBy: user,
    });
    if (decision.status !== 'admitted')
      return fail(
        `${name}@${version} is ${decision.status}: ${decision.reasons.join('; ')}`,
        'a migration task for this repository, or another target version',
      );

    const provider = this.#providers().find(
      (candidate) => candidate.ecosystem === ecosystem && candidate.setVersion,
    );
    if (!provider?.setVersion) return fail(`nothing installed can edit ${ecosystem} manifests`);
    const recipe = subject.recipeId
      ? this.recipes().find((candidate) => candidate.recipe.metadata.id === subject.recipeId)
      : undefined;
    if (subject.recipeId && !recipe) return fail(`recipe ${subject.recipeId} is no longer in ${RECIPES_DIR}`);
    // A recipe that changed after the batch was planned is not the one that was reviewed.
    if (recipe && recipe.digest !== subject.recipeDigest)
      return fail(`recipe ${subject.recipeId} changed since the batch was planned; plan it again`);

    const capabilities = [
      ...new Set(approvedProfile.profile.checks.flatMap((check) => check.provides)),
    ].sort();
    if (capabilities.length === 0) return fail('its quality profile provides no verification capability');
    const specification: TaskSpecification = {
      objective: `${batch.title} in ${repositoryId} (${batch.id})`,
      category: 'maintenance-batch',
      requirements: [],
      invariants: [],
      acceptance: [
        {
          id: 'AC-001',
          behavior: `${repositoryId} resolves ${name}@${version} and every check of its profile passes`,
          verification: capabilities,
          mandatory: true,
        },
      ],
      scope: {
        read: [],
        write: [repositoryId],
        verify: [repositoryId],
        // The manifests of the ecosystem, and what the recipe may rewrite. Nothing else.
        allowedPaths: {
          [repositoryId]: [...provider.manifests, ...(recipe ? recipePaths(recipe.recipe) : [])],
        },
      },
      risk: 'low',
      protectedPaths: {},
    };
    const { task } = await this.#createTask({ specification, deterministic: true, repetitive: true });
    const approved = this.#assurance.specification(task.id);
    const baseline = approved.baselines[repositoryId];
    if (!baseline) return fail('the repository has no commit to build the candidate on');

    // The change is made in a copy that starts at the commit; the user's tree is not touched.
    const copy = join(stateDir, 'batches', batch.id, repositoryId);
    await rm(copy, { recursive: true, force: true });
    await repositoryProvider.clone(root, copy, { revision: baseline });
    const registryOutcome = await technology.package(ecosystem, name);
    const metadata: VersionMetadata | undefined =
      registryOutcome.status === 'unavailable'
        ? undefined
        : registryOutcome.value?.versions.find((candidate) => candidate.version === version);
    const edit = provider.setVersion(copy, name, version, {
      ...(metadata?.integrity ? { integrity: metadata.integrity } : {}),
      ...(metadata?.tarball ? { tarball: metadata.tarball } : {}),
      ...(metadata?.dependencies ? { dependencies: metadata.dependencies } : {}),
    });
    const identity = { taskId: task.id, baselineCommitOid: baseline };
    if ('problem' in edit)
      return {
        ...fail(edit.problem, 'update it with its package manager in a task of its own'),
        ...identity,
      };
    const changedFiles = [...edit.changed];
    if (recipe) {
      const applied = applyRecipe(copy, recipe.recipe);
      if (applied.unmatched.length > 0)
        return {
          ...fail(
            `recipe ${recipe.recipe.metadata.id}: step ${applied.unmatched.map((index) => index + 1).join(', ')} matched nothing`,
            'a migration task for this repository',
          ),
          ...identity,
        };
      changedFiles.push(...applied.changed.map((change) => change.file));
    }

    const report = await this.#assurance.verify(task.id, { roots: { [repositoryId]: copy } });
    const patchRef = artifacts.put(await repositoryProvider.createPatch(copy, baseline), 'text/x-diff');
    const evidence = {
      ...identity,
      verificationId: report.id,
      changedFiles: [...new Set(changedFiles)].sort(),
      ...(report.candidates[repositoryId]
        ? {
            candidateDigest: report.candidates[repositoryId].treeDigest,
            profileDigest: report.candidates[repositoryId].profileDigest,
          }
        : {}),
    };
    if (report.status !== 'passed') {
      const notPassed = report.results
        .filter(
          (result) => result.mandatory && result.status !== 'passed' && result.status !== 'not-applicable',
        )
        .map((result) => `${result.policyId} ${result.status}`);
      return {
        ...fail(
          `verification ${report.status}: ${notPassed.join(', ') || 'see the report'}`,
          'a migration task for this repository',
        ),
        ...evidence,
      };
    }
    return { repositoryId, cohort: base.cohort, status: 'verified', patchRef, ...evidence };
  }

  /**
   * Whether the evidence of a batch still holds: the branch each candidate was built on has
   * not moved, the quality profile it was verified with is still the approved one, the
   * recipe that wrote it is still the same, and the target is still admitted with evidence
   * that is current now. What no longer holds becomes `stale` and blocks the batch.
   */
  async verifyBatch(batchId: Id) {
    const { workspace, registry, repositoryProvider, admission, profiles, user } = this.#parts;
    this.#manage(`batch:${batchId}`);
    let batch = this.batch(batchId);
    const { subject } = batch;
    const stale: { repository: Id; reason: string }[] = [];
    // The recipe a candidate was written with, as it is on disk now.
    const recipeNow = subject.recipeId
      ? this.recipes().find((item) => item.recipe.metadata.id === subject.recipeId)
      : undefined;
    const recipeChanged =
      subject.recipeId && subject.recipeDigest && recipeNow?.digest !== subject.recipeDigest
        ? `recipe ${subject.recipeId} ${recipeNow ? 'changed' : 'is no longer there'} since the candidate was written with it`
        : undefined;
    for (const item of batch.items.filter((candidate) => candidate.status === 'verified')) {
      const root = repositoryPath(workspace, registry.get(workspace.id, item.repositoryId));
      let reason: string | undefined;
      const head = existsSync(root) ? await repositoryProvider.head(root) : undefined;
      if (head?.commitOid !== item.baselineCommitOid)
        reason = 'the branch moved since the candidate was built';
      else if (
        item.profileDigest &&
        profiles.get(workspace.id, item.repositoryId)?.digest !== item.profileDigest
      )
        reason = 'the approved quality profile changed since the candidate was verified';
      else if (recipeChanged) reason = recipeChanged;
      else if (subject.ecosystem && subject.name && subject.version) {
        let latest = admission.latest(workspace.id, subject.ecosystem, subject.name, subject.version);
        if (!latest?.valid) {
          const inventory = readInventory(root, this.#providers());
          const decision = await admission.evaluate({
            workspaceId: workspace.id,
            ecosystem: subject.ecosystem,
            name: subject.name,
            version: subject.version,
            runtime: inventory.runtime,
            installed: inventory.packages,
            decidedBy: user,
          });
          latest = { decision, valid: true };
        }
        if (latest.decision.status !== 'admitted')
          reason = `${subject.name}@${subject.version} is no longer admitted: ${latest.decision.reasons.join('; ')}`;
      }
      if (!reason) continue;
      stale.push({ repository: item.repositoryId, reason });
      batch = this.#save(batch, { ...item, status: 'stale', detail: reason });
    }
    return { batch, current: stale.length === 0 && batch.status !== 'blocked', stale };
  }

  /** Puts a repository that failed or went stale back in the queue of its cohort. */
  retry(batchId: Id, repositoryId: Id): BatchChange {
    this.#manage(`batch:${batchId}`);
    const batch = this.batch(batchId);
    const item = itemOf(batch, repositoryId);
    if (item.status !== 'failed' && item.status !== 'stale')
      throw new HdpError(
        'conflict',
        `${repositoryId} is ${item.status}; only what failed or went stale is retried`,
      );
    return this.#save(batch, { repositoryId, cohort: item.cohort, status: 'pending' });
  }

  /** A person leaves a repository out of the batch. The canary cannot be left out. */
  skip(batchId: Id, repositoryId: Id, reason: string): BatchChange {
    this.#manage(`batch:${batchId}`);
    const batch = this.batch(batchId);
    const item = itemOf(batch, repositoryId);
    if (item.cohort === CANARY)
      throw new HdpError(
        'governance-rejected',
        `${repositoryId} is a canary of ${batchId}: a canary that does not pass stops the batch, it is not skipped`,
      );
    if (item.status === 'verified' || item.status === 'delivered')
      throw new HdpError('conflict', `${repositoryId} is ${item.status}; there is nothing to skip`);
    if (reason.trim().length < 10) throw new HdpError('usage', 'skipping a repository needs a reason');
    return this.#save(batch, {
      ...item,
      status: 'skipped',
      detail: `${reason.trim()} (skipped by ${this.#parts.user}${item.detail ? `; it had failed: ${item.detail}` : ''})`,
      followUp: 'a task of its own for this repository',
    });
  }

  abandon(batchId: Id): BatchChange {
    this.#manage(`batch:${batchId}`);
    const batch = this.batch(batchId);
    return this.#parts.batches.update(batch.workspaceId, batch.id, batch.revision, (current) => {
      current.status = 'abandoned';
    });
  }

  /** The verified patch of each repository of a batch. */
  patches(batchId: Id): Record<Id, string> {
    const patches: Record<Id, string> = {};
    for (const item of this.batch(batchId).items) {
      const content = item.patchRef ? this.#parts.artifacts.get(item.patchRef) : undefined;
      if (content && (item.status === 'verified' || item.status === 'delivered'))
        patches[item.repositoryId] = Buffer.from(content).toString('utf8');
    }
    return patches;
  }

  /**
   * Puts the verified changes of a batch in the working trees. Nothing is committed, pushed,
   * merged or deployed. It needs every cohort to have passed and the evidence to be current.
   */
  async deliver(batchId: Id, only?: Id) {
    const { kernel, workspace, registry, repositoryProvider, journal, user } = this.#parts;
    this.#manage(`batch:${batchId}`);
    const check = await this.verifyBatch(batchId);
    let batch = check.batch;
    if (batch.status !== 'verified') {
      throw new HdpError(
        'conflict',
        `batch ${batchId} is ${batch.status}; only a batch whose cohorts all passed is delivered`,
        {
          issues: [
            ...(batch.blockedReason ? [batch.blockedReason] : []),
            ...check.stale.map((item) => `${item.repository}: ${item.reason}`),
          ],
        },
      );
    }
    const patches = this.patches(batchId);
    const targets = batch.items.filter(
      (item) => item.status === 'verified' && (!only || item.repositoryId === only),
    );
    if (only && targets.length === 0)
      throw new HdpError('conflict', `${only} has nothing verified to deliver`);
    const roots = new Map<Id, string>();
    for (const item of targets) {
      kernel.require({
        principal: this.#principal(),
        action: 'repository.write',
        resource: `repository:${item.repositoryId}`,
        context: { workspaceId: workspace.id },
      });
      const root = repositoryPath(workspace, registry.get(workspace.id, item.repositoryId));
      roots.set(item.repositoryId, root);
      const applies = await repositoryProvider.applyPatch(root, patches[item.repositoryId] ?? '', {
        checkOnly: true,
      });
      if (!applies.ok)
        throw new HdpError(
          'conflict',
          `the change does not apply cleanly to ${item.repositoryId} (${applies.reason}); its working tree has changes of its own`,
        );
    }
    const delivered: Id[] = [];
    for (const item of targets) {
      await repositoryProvider.applyPatch(
        roots.get(item.repositoryId) as string,
        patches[item.repositoryId] ?? '',
      );
      batch = this.#save(batch, { ...item, status: 'delivered' });
      delivered.push(item.repositoryId);
    }
    journal.append({
      type: 'batch.delivered',
      workspaceId: workspace.id,
      principalId: user,
      payload: { batch: batchId, repositories: delivered, committed: false },
    });
    return {
      batch,
      delivered,
      // What a batch never does on its own.
      notDone: ['commit', 'push', 'merge', 'deploy'],
    };
  }
}
