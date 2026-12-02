// Use cases of the extensible platform (spec §12, MVP 9): packs, plugins, policies, layered
// configuration, the harness lockfile and the factory that exports and imports a harness.
// Installing is not activating and activating grants nothing: every step that widens what
// the harness does is taken by a person and leaves an event.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parse, parseDocument, stringify } from 'yaml';
import {
  ARCHITECTURE_VERSION,
  approximateTokens,
  type Digest,
  digestOf,
  digestOfValue,
  EXTENSION_API_VERSION,
  HdpError,
  type Id,
  type Principal,
  TASK_CATEGORIES,
  TERMINAL_STATUSES,
} from '../../core/contracts/index.ts';
import {
  NO_REQUIREMENTS,
  type QualityProfile,
  type QualityRequirements,
} from '../../engineering/verification/index.ts';
import { KnowledgeIndex, ToolRegistry } from '../../execution/tools/index.ts';
import { readSkill } from '../../learning/skills/index.ts';
import { repositoryPath } from '../../systems/workspace/index.ts';
import {
  applies,
  type EffectivePolicy,
  effectivePolicy,
  type PolicyEntry,
  parsePolicy,
  type RepositoryFacts,
} from '../configuration/index.ts';
import { directoryDigest, type LoadedPack, loadPack, resolvePacks } from '../packs/index.ts';
import { type AnalyzerCase, analyzerConformance, type ConformanceResult } from '../plugin-sdk/index.ts';
import { type LoadedPlugin, loadPlugin, PluginAnalyzer } from '../plugins/index.ts';
import { workspacePacksDir, workspacePluginsDir, workspacePoliciesDir } from './composition.ts';
import type { HarnessParts } from './harness.ts';
import { TASK_RULES } from './task-rules.ts';

export const LOCK_FILE = 'harness.lock';
const DISTRIBUTION_FILE = 'distribution.yaml';
/** What a distribution carries besides `harness.yaml` and the lockfile. */
const EXPORTED_DIRECTORIES = ['packs', 'skills', 'policies', 'overlays', 'plugins'];

export interface HarnessLock {
  architectureVersion: string;
  extensionApi: string;
  packs: Record<string, { version: string; integrity: Digest }>;
  skills: Record<string, { version: string; integrity: Digest }>;
  plugins: Record<string, { version: string; integrity: Digest }>;
  policies: Record<string, { version: string; integrity: Digest }>;
  configuration: { resolvedHash: Digest };
  connectionSchemas: Record<string, { hash: Digest }>;
}

export interface LockDrift {
  section: string;
  id: string;
  locked?: string;
  current?: string;
}

interface SecretFinding {
  file: string;
  where: string;
  why: string;
}

const SECRET_KEY = /(secret|token|password|passwd|api[-_]?key|credential|private[-_]?key)/i;
const SECRET_VALUE: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\b(sk|rk)-[A-Za-z0-9_-]{20,}/, 'an API key'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, 'a GitHub token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key id'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/, 'a signed token'],
];
/** A reference to a secret kept somewhere else, e.g. `env://NAME` or `vault://path`. */
const SECRET_REFERENCE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/;

/** Text that suggests a plugin reaches beyond computing an answer from its input. */
const AUDIT_SIGNALS: [RegExp, string][] = [
  [/\bchild_process\b|\bsubprocess\b|\bos\.system\b|\bexecFile\b|\bspawn\(/, 'starts processes'],
  [
    /\bnode:(net|http|https|dgram|tls|dns)\b|\bfetch\(|\burllib\b|\brequests\.|\bsocket\b/,
    'uses the network',
  ],
  [/\bprocess\.env\b|\bos\.environ\b|\bgetenv\(/, 'reads the environment'],
  // A bare `exec(`: a method such as `pattern.exec(` is not it.
  [/\beval\(|\bnew Function\(|(?<![.\w])exec\(/, 'evaluates code at run time'],
  [/\bwriteFile|\bappendFile|\bunlink|\brmSync|\bopen\([^)]*['"][wa]/, 'writes or deletes files'],
];

const MAX_TREE_ENTRIES = 20_000;

/**
 * Files of a repository as they are on disk, without asking git: enough to tell which
 * languages it holds. Hidden directories and installed dependencies are not its sources.
 */
function sourceTree(root: string): string[] {
  const files: string[] = [];
  const pending = [root];
  while (pending.length > 0 && files.length < MAX_TREE_ENTRIES) {
    const dir = pending.pop() as string;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.startsWith('.') || entry === 'node_modules') continue;
      const path = join(dir, entry);
      let stats: ReturnType<typeof statSync>;
      try {
        stats = statSync(path);
      } catch {
        continue;
      }
      if (stats.isDirectory()) pending.push(path);
      else files.push(relative(root, path));
    }
  }
  return files;
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .flatMap((entry) => {
      const path = join(dir, entry);
      return statSync(path).isDirectory() ? filesUnder(path) : [path];
    });
}

/** Secrets written into a file. The value itself is never returned. */
function findSecrets(file: string, text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  text.split('\n').forEach((line, index) => {
    const where = `line ${index + 1}`;
    for (const [pattern, why] of SECRET_VALUE) if (pattern.test(line)) findings.push({ file, where, why });
    const pair = /^\s*-?\s*["']?([A-Za-z0-9_.-]+)["']?\s*[:=]\s*["']?([^"'#\s][^"'#]*?)["']?\s*(#.*)?$/.exec(
      line,
    );
    if (!pair?.[1] || !pair[2]) return;
    const [, key, value] = pair;
    if (!SECRET_KEY.test(key) || /ref$/i.test(key)) return;
    if (SECRET_REFERENCE.test(value) || /^(true|false|null|~|\d+|\{\{.*\}\}|\$\{.*\})$/.test(value)) return;
    findings.push({
      file,
      where: `${where}, key "${key}"`,
      why: 'a literal value under a key that names a secret',
    });
  });
  return findings;
}

export class ExtensionsUseCases {
  readonly #parts: HarnessParts;
  readonly #principal: () => Principal;
  /** Read only here: what is connected and indexed is decided through the tool use cases. */
  readonly #tools: ToolRegistry;
  readonly #knowledge: KnowledgeIndex;

  constructor(parts: HarnessParts, principal: () => Principal) {
    this.#parts = parts;
    this.#principal = principal;
    const deps = { db: parts.db, clock: parts.clock, workspaceId: parts.workspace.id };
    this.#tools = new ToolRegistry(deps);
    this.#knowledge = new KnowledgeIndex(deps);
  }

  #manage(resource: string): void {
    const { kernel, workspace } = this.#parts;
    kernel.require({
      principal: this.#principal(),
      action: 'extension.manage',
      resource,
      context: { workspaceId: workspace.id },
    });
  }

  #event(
    type: Parameters<HarnessParts['journal']['append']>[0]['type'],
    payload: Record<string, unknown>,
  ): void {
    const { journal, workspace, user } = this.#parts;
    journal.append({ type, workspaceId: workspace.id, principalId: user, payload });
  }

  // ---- Repositories as the extensions see them ------------------------------------------

  /** What decides which packs and policies apply to a repository. Undefined: not on disk. */
  facts(repositoryId: Id): (RepositoryFacts & { root: string; packs: LoadedPack[] }) | undefined {
    const { workspace, registry, extensions } = this.#parts;
    const root = repositoryPath(workspace, registry.get(workspace.id, repositoryId));
    if (!existsSync(root)) return undefined;
    const files = sourceTree(root);
    const analyzers = extensions.registry.analyzers();
    const languages = new Set<string>();
    for (const file of files) {
      const responsible = analyzers.responsible(file);
      if (responsible) languages.add(responsible.analyzer.id);
    }
    // A language is the id of an analyzer. One that was replaced still names the language.
    for (const pack of extensions.composition.packs) {
      for (const definition of pack.analyzers) {
        if (files.some((file) => definition.extensions.some((extension) => file.endsWith(extension))))
          languages.add(definition.id);
      }
    }
    return { repositoryId, root, languages, packs: extensions.activePacks(root, files) };
  }

  /** Packs that apply to at least one of the repositories, with their skill budget. */
  packsFor(repositoryIds: readonly Id[]): Map<string, { activeSkillsMaxTokens: number }> {
    const { extensions } = this.#parts;
    const active = new Map<string, { activeSkillsMaxTokens: number }>();
    const budget = (pack: LoadedPack) => ({
      activeSkillsMaxTokens: pack.manifest.context.activeSkillsMaxTokens,
    });
    // A pack without activation rules applies even to a task with no repository.
    for (const pack of extensions.composition.packs)
      if (pack.manifest.activation.anyOf.length === 0) active.set(pack.id, budget(pack));
    for (const repositoryId of repositoryIds) {
      for (const pack of this.facts(repositoryId)?.packs ?? []) active.set(pack.id, budget(pack));
    }
    return active;
  }

  // ---- Policies -------------------------------------------------------------------------

  /** Every policy that applies to a repository, combined: obligations only add up. */
  policyFor(repositoryId: Id): EffectivePolicy & { policies: { id: string; origin: string }[] } {
    const { extensions, loadedConfig } = this.#parts;
    const facts = this.facts(repositoryId);
    const active = new Set((facts?.packs ?? []).map((pack) => `pack:${pack.id}`));
    const entries: PolicyEntry[] = extensions.composition.policies.filter(
      (entry) => !entry.origin.startsWith('pack:') || active.has(entry.origin),
    );
    const { workspace } = this.#parts;
    // Where the repository is the workspace itself, its policies were already read as the workspace's.
    if (facts && resolve(facts.root) !== resolve(workspace.root)) {
      const dir = join(facts.root, '.harness', 'policies');
      for (const file of existsSync(dir)
        ? readdirSync(dir)
            .filter((entry) => /\.ya?ml$/.test(entry))
            .sort()
        : []) {
        const policy = parsePolicy(parse(readFileSync(join(dir, file), 'utf8')), join(dir, file));
        // A repository speaks for itself only, whatever scope its file declares.
        entries.push({
          policy: { ...policy, scope: { repositories: [repositoryId] } },
          origin: `repository:${repositoryId}`,
        });
      }
    }
    const repository: RepositoryFacts = facts ?? { repositoryId, languages: new Set() };
    const combined = effectivePolicy(entries, repository);
    const everywhere = loadedConfig.config.governance.protectedPaths;
    return {
      ...combined,
      protectedPaths: [...new Set([...combined.protectedPaths, ...everywhere])].sort(),
      policies: entries
        .filter((entry) => applies(entry, repository))
        .map((entry) => ({
          id: `${entry.policy.metadata.id}@${entry.policy.metadata.version}`,
          origin: entry.origin,
        })),
    };
  }

  /** What the policies and the configured minimums demand of a repository's quality profile. */
  requirementsFor(repositoryId: Id, profile: QualityProfile | undefined): QualityRequirements {
    const policy = this.policyFor(repositoryId);
    const configured = profile
      ? this.#parts.loadedConfig.config.quality.profiles[profile.profile]
      : undefined;
    const scores = [policy.mutationMinimumScore, configured?.mutation.minimumScore].filter(
      (score): score is number => score !== undefined,
    );
    const requiredCapabilities = [
      ...new Set([...policy.requiredCapabilities, ...(configured?.requiredCapabilities ?? [])]),
    ].sort();
    const fromConfiguration =
      configured &&
      (configured.requiredCapabilities.length > 0 || configured.mutation.minimumScore !== undefined);
    const sources = [
      ...policy.sources,
      ...(fromConfiguration ? [`quality.profiles.${profile?.profile}`] : []),
    ];
    if (sources.length === 0) return NO_REQUIREMENTS;
    return {
      requiredCapabilities,
      ...(scores.length ? { mutationMinimumScore: Math.max(...scores) } : {}),
      sources,
    };
  }

  policies() {
    const { extensions, loadedConfig } = this.#parts;
    return {
      policies: extensions.composition.policies.map(({ policy, origin }) => ({
        id: policy.metadata.id,
        version: policy.metadata.version,
        origin,
        scope: policy.scope,
        rules: policy.rules,
      })),
      configuration: {
        protectedPaths: loadedConfig.config.governance.protectedPaths,
        profiles: loadedConfig.config.quality.profiles,
      },
    };
  }

  /** Adds a policy to the workspace. It can only add obligations; nothing removes one from here. */
  addPolicy(path: string) {
    const { workspace, extensions } = this.#parts;
    const source = resolve(workspace.root, path);
    if (!existsSync(source)) throw new HdpError('not-found', `nothing at ${source}`);
    const policy = parsePolicy(parse(readFileSync(source, 'utf8')), source);
    this.#manage(`policy:${policy.metadata.id}`);
    const existing = extensions.composition.policies.find(
      (entry) => entry.policy.metadata.id === policy.metadata.id,
    );
    if (existing && existing.origin !== 'workspace')
      throw new HdpError('conflict', `policy ${policy.metadata.id} is already defined by ${existing.origin}`);
    const target = join(workspacePoliciesDir(workspace.root), `${policy.metadata.id}.yaml`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(source));
    extensions.reload();
    this.#event('policy.added', {
      policy: policy.metadata.id,
      version: policy.metadata.version,
      digest: digestOfValue(policy),
      replaced: !!existing,
    });
    return {
      id: policy.metadata.id,
      version: policy.metadata.version,
      path: target,
      scope: policy.scope,
      rules: policy.rules,
    };
  }

  // ---- Skills ---------------------------------------------------------------------------

  /**
   * Adds a skill of the user's to the workspace. It is validated first; an invalid one or one
   * that carries a secret changes nothing. It overrides a pack's skill of the same id.
   */
  addSkill(path: string) {
    const { workspace, skills } = this.#parts;
    const source = resolve(workspace.root, path);
    if (!existsSync(source)) throw new HdpError('not-found', `nothing at ${source}`);
    const skill = readSkill(source);
    if ('problems' in skill)
      throw new HdpError('invalid-config', `${source} is not a valid skill`, { issues: skill.problems });
    this.#manage(`skill:${skill.id}`);
    const secrets = filesUnder(source).flatMap((file) =>
      findSecrets(relative(source, file), readFileSync(file, 'utf8')),
    );
    if (secrets.length > 0) {
      throw new HdpError('governance-rejected', `skill ${skill.id} carries secrets`, {
        issues: secrets.map((finding) => `${finding.file} (${finding.where}): ${finding.why}`),
      });
    }
    const target = join(workspace.root, '.harness', 'skills', skill.id);
    if (resolve(target) !== source) {
      rmSync(target, { recursive: true, force: true });
      mkdirSync(dirname(target), { recursive: true });
      cpSync(source, target, { recursive: true });
    }
    const previous = skills.get(skill.id);
    const installed = readSkill(target);
    if ('problems' in installed)
      throw new HdpError('internal', `skill ${skill.id} did not survive its copy`, {
        issues: installed.problems,
      });
    skills.add(installed);
    this.#event('skill.added', {
      skill: skill.id,
      version: skill.version,
      digest: skill.digest,
      overrides: previous ? (previous.pack ?? 'workspace') : null,
    });
    return {
      id: skill.id,
      version: skill.version,
      path: target,
      categories: skill.categories,
      minimumTier: skill.minimumTier,
      discoveryTokens: skill.discoveryTokens,
      activationTokens: skill.activationTokens,
      overrides: previous ? (previous.pack ?? 'workspace') : null,
    };
  }

  // ---- Packs ----------------------------------------------------------------------------

  packs() {
    const { extensions, workspace, registry } = this.#parts;
    const { composition } = extensions;
    const activation: Record<Id, string[]> = {};
    for (const repository of registry.list(workspace.id)) {
      const facts = this.facts(repository.id);
      if (facts) activation[repository.id] = facts.packs.map((pack) => pack.id);
    }
    const resolved = new Set(composition.packs.map((pack) => pack.id));
    return {
      requested: composition.requested,
      packs: composition.available.map((pack) => ({
        id: pack.id,
        version: pack.version,
        origin: pack.origin,
        integrity: pack.integrity,
        status: resolved.has(pack.id) ? ('resolved' as const) : ('not-used' as const),
        provides: pack.manifest.provides,
        requires: pack.manifest.requires,
        dependencies: pack.manifest.dependencies,
        permissionsRequested: pack.manifest.permissions.requested,
        contributes: {
          analyzers: pack.analyzers.map((analyzer) => analyzer.id),
          profiles: pack.profiles.map((profile) => profile.id),
          policies: pack.policies.map((policy) => policy.metadata.id),
          tools: pack.tools,
          skills: !!pack.skillsDir,
          knowledge: !!pack.knowledgeManifest,
        },
      })),
      order: composition.packs.map((pack) => pack.id),
      problems: composition.packProblems,
      capabilities: composition.capabilities,
      activation,
    };
  }

  /**
   * Installs a pack: a built-in one by id, or a directory. It is validated and resolved
   * against what is installed first; if it does not fit, nothing changes.
   */
  installPack(source: string) {
    const { workspace, extensions } = this.#parts;
    const { composition } = extensions;
    const builtin = composition.available.find((pack) => pack.id === source);
    const directory = resolve(workspace.root, source);
    let pack: LoadedPack;
    let copyFrom: string | undefined;
    if (builtin) pack = builtin;
    else if (existsSync(join(directory, 'pack.yaml'))) {
      pack = loadPack(directory, 'workspace');
      copyFrom = directory;
    } else throw new HdpError('not-found', `${source} is neither an installed pack id nor a pack directory`);
    this.#manage(`pack:${pack.id}`);

    const others = composition.available.filter((candidate) => candidate.id !== pack.id);
    const existing = composition.available.find((candidate) => candidate.id === pack.id);
    if (copyFrom && existing && existing.integrity !== pack.integrity) {
      throw new HdpError(
        'conflict',
        `pack ${pack.id} is already installed (${existing.version}, ${existing.origin}) with different content; remove it first`,
      );
    }
    const requested = [...composition.requested.filter((request) => request.id !== pack.id), { id: pack.id }];
    const trial = resolvePacks(requested, [...others, pack], {
      capabilities: Object.entries(composition.capabilities)
        .filter(([, provider]) => provider === 'foundation')
        .map(([capability]) => capability),
    });
    // Only what the new pack causes blocks it: problems that were already there are not its fault.
    const before = new Set(composition.packProblems.map((problem) => `${problem.pack}:${problem.code}`));
    const caused = trial.problems.filter((problem) => !before.has(`${problem.pack}:${problem.code}`));
    if (caused.length > 0) {
      throw new HdpError('governance-rejected', `pack ${pack.id}@${pack.version} cannot be installed`, {
        issues: caused.map((problem) => `${problem.pack}: ${problem.message}`),
      });
    }
    if (copyFrom && !existing) {
      const target = join(workspacePacksDir(workspace.root), pack.id);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(copyFrom, target, { recursive: true });
    }
    this.#writePacks(requested.map((request) => request.id));
    extensions.reload();
    this.#event('pack.installed', {
      pack: pack.id,
      version: pack.version,
      integrity: pack.integrity,
      origin: copyFrom ? 'workspace' : 'builtin',
    });
    return {
      id: pack.id,
      version: pack.version,
      integrity: pack.integrity,
      permissionsRequested: pack.manifest.permissions.requested,
      // Installing connects no tool, indexes no document and grants nothing.
      offered: { tools: pack.tools, knowledge: !!pack.knowledgeManifest },
    };
  }

  /** Removes a pack, unless something installed or something running still depends on it. */
  removePack(id: string) {
    const { workspace, extensions, runs, tasks } = this.#parts;
    const { composition } = extensions;
    const pack = composition.available.find((candidate) => candidate.id === id);
    if (!pack || !composition.requested.some((request) => request.id === id))
      throw new HdpError('not-found', `pack ${id} is not installed in this workspace`);
    this.#manage(`pack:${id}`);

    const dependents = composition.packs.filter(
      (other) =>
        other.id !== id &&
        (id in other.manifest.dependencies ||
          other.manifest.requires.some((capability) => composition.capabilities[capability] === id)),
    );
    const inUse: string[] = [];
    for (const run of runs.list(workspace.id)) {
      if (TERMINAL_STATUSES.includes(run.status)) continue;
      const scope = tasks.get(run.taskId).contract.scope;
      const active = this.packsFor([...new Set([...scope.read, ...scope.write, ...scope.verify])]);
      if (active.has(id)) inUse.push(`${run.id} (${run.status})`);
    }
    if (dependents.length > 0 || inUse.length > 0) {
      throw new HdpError('conflict', `pack ${id} cannot be removed`, {
        issues: [
          ...dependents.map((other) => `pack ${other.id} depends on it`),
          ...inUse.map((run) => `run ${run} is using it; let it finish or cancel it`),
        ],
      });
    }
    this.#writePacks(
      composition.requested.filter((request) => request.id !== id).map((request) => request.id),
    );
    if (pack.origin === 'workspace') rmSync(pack.dir, { recursive: true, force: true });
    extensions.reload();
    this.#event('pack.removed', { pack: id, version: pack.version });
    return { id, version: pack.version, removedFiles: pack.origin === 'workspace' };
  }

  /** Rewrites the `packs` list of harness.yaml, keeping the rest of the file as it is. */
  #writePacks(ids: string[]): void {
    const path = join(this.#parts.workspace.root, 'harness.yaml');
    const document = existsSync(path)
      ? parseDocument(readFileSync(path, 'utf8'))
      : parseDocument('apiVersion: hdp.io/v1\nkind: Harness\n');
    document.set('packs', ids);
    writeFileSync(path, document.toString());
  }

  // ---- Plugins --------------------------------------------------------------------------

  plugins() {
    const { extensions } = this.#parts;
    return {
      plugins: extensions.plugins(),
      registry: extensions.registry.describe(),
      problems: extensions.problems(),
    };
  }

  /** Copies a plugin into the workspace. It is validated, not run, and stays off. */
  addPlugin(path: string) {
    const { workspace, extensions } = this.#parts;
    const source = resolve(workspace.root, path);
    const plugin = loadPlugin(source);
    this.#manage(`plugin:${plugin.id}`);
    const target = join(workspacePluginsDir(workspace.root), plugin.id.replaceAll('/', '--'));
    if (resolve(target) !== source) {
      rmSync(target, { recursive: true, force: true });
      mkdirSync(dirname(target), { recursive: true });
      cpSync(source, target, { recursive: true });
    }
    extensions.reload();
    return this.#view(plugin.id);
  }

  #view(id: string) {
    const view = this.#parts.extensions.plugins().find((plugin) => plugin.id === id);
    if (!view)
      throw new HdpError(
        'not-found',
        `plugin ${id} is not in ${workspacePluginsDir(this.#parts.workspace.root)}`,
      );
    return view;
  }

  /** Reads a plugin directory and says what it is and what it asks for. Nothing is executed. */
  validatePlugin(path: string) {
    const { workspace, extensions } = this.#parts;
    const plugin = loadPlugin(resolve(workspace.root, path));
    const isolation = extensions.host.isolationOf(plugin, false);
    return {
      id: plugin.id,
      version: plugin.version,
      integrity: plugin.integrity,
      runtime: plugin.manifest.runtime.type,
      provides: plugin.manifest.provides,
      requestedPermissions: plugin.manifest.permissions.requested,
      isolation: isolation ?? 'none: needs container sandbox or explicit trust',
    };
  }

  /**
   * What a reviewer needs before turning a plugin on: its files, what it asks for, what it
   * would run with, and what its text suggests it reaches for. Nothing is executed. The
   * signals are textual hints for a person to follow, not proof of behaviour or of its absence.
   */
  auditPlugin(path: string) {
    const { workspace, extensions, journal } = this.#parts;
    const known = extensions.plugins().find((view) => view.id === path);
    const plugin = loadPlugin(known ? known.dir : resolve(workspace.root, path));
    const files = filesUnder(plugin.dir);
    const signals: { file: string; line: number; signal: string }[] = [];
    const secrets: SecretFinding[] = [];
    let bytes = 0;
    for (const file of files) {
      const content = readFileSync(file);
      bytes += content.length;
      // A binary file is listed, not read as text.
      if (content.includes(0)) continue;
      const name = relative(plugin.dir, file);
      const text = content.toString('utf8');
      secrets.push(...findSecrets(name, text));
      text.split('\n').forEach((line, index) => {
        for (const [pattern, signal] of AUDIT_SIGNALS)
          if (pattern.test(line)) signals.push({ file: name, line: index + 1, signal });
      });
    }
    const record = extensions.store.get(plugin.id);
    return {
      id: plugin.id,
      version: plugin.version,
      integrity: plugin.integrity,
      runtime: plugin.manifest.runtime,
      provides: plugin.manifest.provides,
      requestedPermissions: plugin.manifest.permissions.requested,
      // API 1 grants a plugin nothing beyond reading its own directory.
      grantedPermissions: [] as string[],
      isolation: {
        untrusted: extensions.host.isolationOf(plugin, false) ?? null,
        trusted: extensions.host.isolationOf(plugin, true) ?? null,
      },
      state: known?.state ?? 'not-installed',
      reviewedIntegrity: record?.integrity ?? null,
      files: files.map((file) => ({
        path: relative(plugin.dir, file),
        bytes: statSync(file).size,
        digest: digestOf(readFileSync(file)),
      })),
      bytes,
      signals,
      secrets: secrets.map((finding) => `${finding.file} (${finding.where}): ${finding.why}`),
      history: journal
        .query({ types: ['extension.enabled', 'extension.disabled', 'extension.failed'] })
        .filter((event) => event.payload.plugin === plugin.id)
        .map((event) => ({ at: event.occurredAt, type: event.type, by: event.principalId })),
    };
  }

  /** Golden cases of the analyzer a provider replaces: the behaviour it must not lose. */
  #goldenCases(analyzerId: string | undefined): AnalyzerCase[] {
    if (!analyzerId) return [];
    return this.#parts.extensions.composition.packs
      .flatMap((pack) => pack.analyzerCases)
      .filter((cases) => cases.analyzer === analyzerId)
      .flatMap((cases) => cases.cases);
  }

  /** Runs the conformance suite on a plugin, in the isolation it would run with. */
  async testPlugin(path: string, options: { trusted?: boolean } = {}) {
    const { workspace, extensions, loadedConfig } = this.#parts;
    const known = extensions.plugins().find((view) => view.id === path);
    const plugin: LoadedPlugin = loadPlugin(known ? known.dir : resolve(workspace.root, path));
    const trusted = options.trusted === true;
    const results: ConformanceResult[] = [];
    try {
      await extensions.host.describe(plugin, { trusted });
      results.push({ check: 'describe', passed: true, detail: '' });
    } catch (error) {
      results.push({ check: 'describe', passed: false, detail: (error as Error).message });
    }
    if (results[0]?.passed) {
      for (const provided of plugin.manifest.provides) {
        if (provided.point !== 'repository.analyzer' || provided.mode === 'disable') continue;
        const analyzer = new PluginAnalyzer({
          host: extensions.host,
          plugin,
          provided: { id: provided.id, extensions: provided.extensions ?? [] },
          trusted,
        });
        const cases = this.#goldenCases(provided.mode === 'replace' ? provided.replaces : undefined);
        const outcome = await analyzerConformance(analyzer, cases, {
          timeoutMs: loadedConfig.config.extensions.plugins.timeoutMs,
        });
        results.push(...outcome.map((result) => ({ ...result, check: `${provided.id}:${result.check}` })));
      }
    }
    return {
      id: plugin.id,
      version: plugin.version,
      isolation: extensions.host.isolationOf(plugin, trusted),
      passed: results.every((result) => result.passed),
      results,
    };
  }

  /**
   * A person turns a plugin on. It must pass conformance in the isolation it will run with,
   * and what it provides must fit what is registered. `trusted` accepts an executable the
   * sandbox cannot confine; it is recorded.
   */
  async enablePlugin(id: string, options: { trusted?: boolean } = {}) {
    const { extensions, user } = this.#parts;
    const view = this.#view(id);
    this.#manage(`plugin:${id}`);
    const plugin = loadPlugin(view.dir);
    const trusted = options.trusted === true;
    const isolation = extensions.host.isolationOf(plugin, trusted);
    if (!isolation) {
      throw new HdpError(
        'governance-rejected',
        `plugin ${id} is an arbitrary executable and the sandbox in use is not a security boundary; use container mode, or enable it with explicit trust`,
      );
    }
    const conformance = await this.testPlugin(id, { trusted });
    if (!conformance.passed) {
      throw new HdpError('governance-rejected', `plugin ${id} does not pass the conformance suite`, {
        issues: conformance.results
          .filter((result) => !result.passed)
          .map((result) => `${result.check}: ${result.detail}`),
      });
    }
    const previous = extensions.store.get(id);
    extensions.store.enable({
      id,
      version: plugin.version,
      dir: plugin.dir,
      integrity: plugin.integrity,
      trusted,
      by: user,
    });
    extensions.reload();
    const mine = extensions.registry.problems().filter((problem) => problem.includes(`plugin ${id}@`));
    if (mine.length > 0) {
      // What it provides collides with what is there: back to how it was.
      if (previous) extensions.store.setState(id, 'disabled');
      else extensions.store.remove(id);
      extensions.reload();
      throw new HdpError('conflict', `plugin ${id} cannot be enabled`, { issues: mine });
    }
    this.#event('extension.enabled', {
      plugin: id,
      version: plugin.version,
      integrity: plugin.integrity,
      isolation,
      trusted,
      requestedPermissions: plugin.manifest.permissions.requested,
      grantedPermissions: [],
    });
    return { ...this.#view(id), conformance: conformance.results.length };
  }

  disablePlugin(id: string) {
    const { extensions } = this.#parts;
    this.#manage(`plugin:${id}`);
    if (!extensions.store.get(id)) throw new HdpError('not-found', `plugin ${id} was never enabled`);
    extensions.store.setState(id, 'disabled');
    extensions.reload();
    this.#event('extension.disabled', { plugin: id });
    return this.#view(id);
  }

  // ---- Configuration inspector ----------------------------------------------------------

  configuration() {
    const { configuration, overlays } = this.#parts.extensions.composition;
    return {
      config: configuration.loaded.config,
      layers: configuration.layers,
      overlays,
      resolvedHash: configuration.resolvedHash,
      rejected: configuration.rejected,
      notImplemented: configuration.loaded.notImplemented,
    };
  }

  /** Whether the harness can run as configured, and everything that says it cannot. */
  validateConfiguration() {
    const { configuration, fatal } = this.#parts.extensions.composition;
    return {
      valid: fatal.length === 0,
      problems: fatal,
      rejected: configuration.rejected,
      // Accepted keys of capabilities this version does not run: they have no effect.
      notImplemented: configuration.loaded.notImplemented,
      resolvedHash: configuration.resolvedHash,
    };
  }

  explain(path: string) {
    const entries = this.#parts.extensions.composition.configuration.explain(path);
    if (entries.length === 0) throw new HdpError('not-found', `the configuration has no value at ${path}`);
    return { path, entries };
  }

  /** Every value that some layer set: what differs from the foundation, and who decided it. */
  configurationDiff() {
    const { configuration } = this.#parts.extensions.composition;
    return Object.keys(configuration.loaded.config)
      .flatMap((section) => configuration.explain(section))
      .filter((entry) => entry.attempts.length > 0)
      .map((entry) => ({
        path: entry.path,
        value: entry.value,
        layer: entry.layer,
        source: entry.source,
        rejected: entry.attempts.filter((attempt) => !attempt.accepted),
      }));
  }

  // ---- Lockfile -------------------------------------------------------------------------

  /** The lock the harness has right now, computed from files and resolved configuration. */
  currentLock(): HarnessLock {
    const { extensions, skills } = this.#parts;
    const { composition } = extensions;
    const identity = extensions.identity();
    return {
      architectureVersion: ARCHITECTURE_VERSION,
      extensionApi: EXTENSION_API_VERSION,
      packs: identity.packs,
      skills: Object.fromEntries(
        skills.list().map((skill) => [skill.id, { version: skill.version, integrity: skill.digest }]),
      ),
      // Every plugin present, enabled or not: enabling is a local decision, the content is not.
      plugins: Object.fromEntries(
        extensions
          .plugins()
          .map((plugin) => [plugin.id, { version: plugin.version, integrity: plugin.integrity }]),
      ),
      policies: identity.policies,
      configuration: { resolvedHash: composition.configuration.resolvedHash },
      // Schemas of the tools each connection offers, as last synchronized.
      connectionSchemas: Object.fromEntries(
        Object.entries(this.#tools.schemaDigests()).map(([connection, hash]) => [connection, { hash }]),
      ),
    };
  }

  buildLock() {
    const { workspace } = this.#parts;
    this.#manage('harness:lock');
    // Everything `validate` asks for, except agreeing with the lockfile this is about to replace.
    const problems = this.validate().problems.filter(
      (problem) => !problem.startsWith('harness.lock is out of date'),
    );
    if (problems.length > 0)
      throw new HdpError('invalid-config', 'the harness has problems; it is not locked as it is', {
        issues: problems,
      });
    const lock = this.currentLock();
    const path = join(workspace.root, LOCK_FILE);
    writeFileSync(path, stringify(lock, { sortMapEntries: true }));
    this.#event('harness.locked', { digest: digestOfValue(lock), packs: Object.keys(lock.packs).length });
    return { path, digest: digestOfValue(lock), lock };
  }

  /**
   * How the harness differs from its lockfile. No lockfile: nothing is pinned. A connection
   * the lock names and this workspace has not made is `pending`, not drift: connecting is an
   * approval each workspace gives, and a tool that is not there cannot be called.
   */
  lockStatus(): { present: boolean; current: boolean; drift: LockDrift[]; pending: string[] } {
    const path = join(this.#parts.workspace.root, LOCK_FILE);
    if (!existsSync(path)) return { present: false, current: false, drift: [], pending: [] };
    let locked: Partial<HarnessLock>;
    try {
      locked = (parse(readFileSync(path, 'utf8')) ?? {}) as Partial<HarnessLock>;
    } catch {
      return {
        present: true,
        current: false,
        drift: [{ section: 'lockfile', id: LOCK_FILE, current: 'unreadable' }],
        pending: [],
      };
    }
    const now = this.currentLock() as unknown as Record<string, unknown>;
    const drift: LockDrift[] = [];
    const pending: string[] = [];
    // Compared by content, whatever order the keys were written in.
    const canonical = (value: unknown) => (value === undefined ? undefined : digestOfValue(value));
    for (const section of Object.keys(now).sort()) {
      const before = (locked as Record<string, unknown>)[section];
      const after = now[section];
      if (typeof after !== 'object' || after === null) {
        if (before !== after)
          drift.push({ section, id: section, locked: String(before), current: String(after) });
        continue;
      }
      const left = (before ?? {}) as Record<string, unknown>;
      const right = after as Record<string, unknown>;
      for (const id of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
        const a = canonical(left[id]);
        const b = canonical(right[id]);
        if (a === b) continue;
        if (section === 'connectionSchemas' && b === undefined) pending.push(id);
        else drift.push({ section, id, ...(a ? { locked: a } : {}), ...(b ? { current: b } : {}) });
      }
    }
    return { present: true, current: drift.length === 0, drift, pending };
  }

  /** Refuses to run agents on a harness that no longer is what its lockfile says. */
  assertLocked(): void {
    const status = this.lockStatus();
    if (!status.present || status.current) return;
    throw new HdpError('conflict', 'the harness changed since harness.lock was built', {
      issues: status.drift.map(
        (drift) =>
          `${drift.section} ${drift.id}: ${drift.locked ? 'changed' : 'added'}${drift.current ? '' : ' (removed)'}`,
      ),
      suggestedAction: 'review the change, then `hdp harness build`',
    });
  }

  // ---- Harness factory ------------------------------------------------------------------

  /**
   * Defines the harness of this workspace as a named composition of packs. The packs must
   * resolve together; if they do not, nothing is written.
   */
  createDefinition(name: string, packIds: string[]) {
    const { workspace, extensions } = this.#parts;
    const { composition } = extensions;
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name))
      throw new HdpError('usage', 'a harness name is lowercase words separated by hyphens');
    if (packIds.length === 0) throw new HdpError('usage', 'a harness is composed of at least one pack');
    this.#manage('harness:create');
    const unknown = packIds.filter((id) => !composition.available.some((pack) => pack.id === id));
    if (unknown.length > 0) {
      throw new HdpError('not-found', 'packs that are not installed', {
        issues: unknown,
        suggestedAction: '`hdp pack list` shows what is available; `hdp pack install <dir>` adds one',
      });
    }
    const trial = resolvePacks(
      packIds.map((id) => ({ id })),
      composition.available,
      {
        capabilities: Object.entries(composition.capabilities)
          .filter(([, provider]) => provider === 'foundation')
          .map(([capability]) => capability),
      },
    );
    if (trial.problems.length > 0) {
      throw new HdpError('governance-rejected', `harness ${name} cannot be composed`, {
        issues: trial.problems.map((problem) => `${problem.pack}: ${problem.message}`),
      });
    }
    const path = join(workspace.root, 'harness.yaml');
    const document = existsSync(path)
      ? parseDocument(readFileSync(path, 'utf8'))
      : parseDocument('apiVersion: hdp.io/v1\nkind: Harness\n');
    document.setIn(['metadata', 'name'], name);
    document.set('packs', packIds);
    writeFileSync(path, document.toString());
    extensions.reload();
    return {
      name,
      path,
      packs: trial.packs.map((pack) => `${pack.id}@${pack.version}`),
      next: ['hdp harness validate', 'hdp harness build'],
    };
  }

  /**
   * What the harness itself costs in context (spec §12.7). Measured on what the assembler
   * really puts ahead of the content of a task: the rules, and the bodies of the skills the
   * task activates. Skills depend on which packs apply, so the cost is given per repository,
   * for the task category and tier where it is highest. The catalog (descriptions of skills
   * and packs) is not sent with a task; its size is what listing it to a model would cost.
   */
  profileContext() {
    const { extensions, skills, loadedConfig, workspace, registry } = this.#parts;
    const { composition } = extensions;
    const rules = approximateTokens(TASK_RULES);
    const limit = loadedConfig.config.skills.maxActive;
    const worstCase = (packs: Map<string, { activeSkillsMaxTokens: number }>) => {
      let worst = { tokens: 0, category: null as string | null, skills: [] as string[] };
      for (const category of TASK_CATEGORIES) {
        for (const tier of [1, 2, 3, 4, 5, 6] as const) {
          const selection = skills.select({ category, tier }, limit, packs);
          if (selection.activationTokens > worst.tokens)
            worst = {
              tokens: selection.activationTokens,
              category,
              skills: selection.active.map((skill) => skill.id),
            };
        }
      }
      return worst;
    };
    const budget = loadedConfig.config.context.budgetByTier.T1;
    const row = (scope: string, packs: Map<string, { activeSkillsMaxTokens: number }>) => {
      const worst = worstCase(packs);
      return {
        scope,
        packs: [...packs.keys()],
        rulesTokens: rules,
        skillTokens: worst.tokens,
        worstCategory: worst.category,
        skills: worst.skills,
        fixedTokens: rules + worst.tokens,
        // Share of the smallest context budget that is gone before the task says anything.
        shareOfSmallestBudget: budget > 0 ? Math.round(((rules + worst.tokens) / budget) * 100) / 100 : null,
      };
    };
    const scopes = [
      row('(no repository)', this.packsFor([])),
      ...registry
        .list(workspace.id)
        .filter((repository) => this.facts(repository.id) !== undefined)
        .map((repository) => row(repository.id, this.packsFor([repository.id]))),
    ];
    const byPack = composition.packs.map((pack) => {
      const own = skills.list().filter((skill) => skill.pack === pack.id);
      const discovery = own.reduce((sum, skill) => sum + skill.discoveryTokens, 0);
      return {
        pack: pack.id,
        skills: own.length,
        discoveryTokens: discovery,
        discoveryLimit: pack.manifest.context.discoveryMaxTokens,
        largestActivation: Math.max(0, ...own.map((skill) => skill.activationTokens)),
        activeSkillsLimit: pack.manifest.context.activeSkillsMaxTokens,
        withinLimits: discovery <= pack.manifest.context.discoveryMaxTokens,
      };
    });
    const fixed = Math.max(...scopes.map((scope) => scope.fixedTokens));
    return {
      categories: {
        rules,
        skillsWorstCase: fixed - rules,
        // Retrieved on demand: nothing of them is in a context until a task asks.
        knowledge: 0,
        toolSchemas: 0,
      },
      fixedTokens: fixed,
      smallestTaskBudget: budget,
      fits: fixed <= budget,
      scopes,
      catalog: {
        skillDescriptions: skills.list().reduce((sum, skill) => sum + skill.discoveryTokens, 0),
        packDescriptions: composition.packs.reduce(
          (sum, pack) => sum + approximateTokens(pack.manifest.metadata.description),
          0,
        ),
      },
      packs: byPack,
      workspaceSkills: skills.list().filter((skill) => !skill.pack).length,
    };
  }

  /** Everything that must hold before the harness is built or exported. */
  validate() {
    const { extensions, skills } = this.#parts;
    const footprint = this.profileContext();
    const lock = this.lockStatus();
    const problems = [
      ...extensions.problems(),
      ...skills.problems().map((problem) => `skill ${problem.path}: ${problem.problems.join('; ')}`),
      ...footprint.packs
        .filter((pack) => !pack.withinLimits)
        .map(
          (pack) =>
            `pack ${pack.pack}: its skills take ${pack.discoveryTokens} discovery tokens, over its own limit of ${pack.discoveryLimit}`,
        ),
      ...(footprint.fits
        ? []
        : [
            `rules and skills take ${footprint.fixedTokens} tokens before any task content; the smallest context budget is ${footprint.smallestTaskBudget}`,
          ]),
      ...(lock.present && !lock.current
        ? [`harness.lock is out of date (${lock.drift.length} differences)`]
        : []),
    ];
    return { valid: problems.length === 0, problems, footprint, lock };
  }

  /**
   * Writes the harness as a distribution: configuration, lockfile and the workspace's own
   * extensions. Secrets and private documents are not part of it; a file that carries a
   * secret stops the export. Two exports of the same harness are byte-identical.
   */
  exportHarness(destination: string) {
    const { workspace } = this.#parts;
    this.#manage('harness:export');
    const validation = this.validate();
    const blocking = validation.problems.filter(
      (problem) => !problem.startsWith('harness.lock is out of date'),
    );
    if (blocking.length > 0)
      throw new HdpError('invalid-config', 'the harness has problems; it is not exported as it is', {
        issues: blocking,
      });
    const target = isAbsolute(destination) ? destination : resolve(workspace.root, destination);
    if (existsSync(target) && readdirSync(target).length > 0)
      throw new HdpError('conflict', `${target} exists and is not empty`);

    const files: string[] = [];
    const system = join(workspace.root, 'harness.yaml');
    if (existsSync(system)) files.push(system);
    for (const directory of EXPORTED_DIRECTORIES)
      files.push(...filesUnder(join(workspace.root, '.harness', directory)));
    const secrets = files.flatMap((file) => {
      const text = readFileSync(file, 'utf8');
      return findSecrets(relative(workspace.root, file), text);
    });
    if (secrets.length > 0) {
      throw new HdpError('governance-rejected', 'the export would carry secrets', {
        issues: secrets.map((finding) => `${finding.file} (${finding.where}): ${finding.why}`),
        suggestedAction: 'replace the value with a reference such as env://NAME',
      });
    }

    mkdirSync(target, { recursive: true });
    const contents: Record<string, Digest> = {};
    for (const file of files) {
      const path = relative(workspace.root, file);
      mkdirSync(dirname(join(target, path)), { recursive: true });
      writeFileSync(join(target, path), readFileSync(file));
      contents[path] = digestOf(readFileSync(file));
    }
    const lock = this.currentLock();
    writeFileSync(join(target, LOCK_FILE), stringify(lock, { sortMapEntries: true }));
    const distribution = {
      apiVersion: 'hdp.io/v1',
      kind: 'HarnessDistribution',
      name: basename(target),
      architectureVersion: ARCHITECTURE_VERSION,
      extensionApi: EXTENSION_API_VERSION,
      lock: digestOfValue(lock),
      contents,
      // Left behind on purpose. Whoever imports the distribution connects their own.
      notIncluded: {
        knowledge: this.#knowledge
          .sources()
          .map((source) => source.metadata.id)
          .sort(),
        connections: Object.keys(lock.connectionSchemas).sort(),
        approvals: ['connections', 'plugins', 'quality profiles', 'repository grants'],
        layers: ['organization profile', 'user profile', 'session overrides'],
      },
    };
    writeFileSync(join(target, DISTRIBUTION_FILE), stringify(distribution, { sortMapEntries: true }));
    this.#event('harness.exported', { files: files.length, lock: distribution.lock });
    return {
      path: target,
      files: Object.keys(contents).sort(),
      lock: distribution.lock,
      notIncluded: distribution.notIncluded,
      digest: directoryDigest(target),
    };
  }

  /**
   * Brings a distribution into this workspace and says whether the result is the harness
   * that was exported. Approvals are not imported: plugins stay off and tools unconnected.
   */
  importHarness(source: string) {
    const { workspace, extensions } = this.#parts;
    this.#manage('harness:import');
    const origin = isAbsolute(source) ? source : resolve(workspace.root, source);
    const manifestPath = join(origin, DISTRIBUTION_FILE);
    if (!existsSync(manifestPath)) throw new HdpError('not-found', `${origin} is not a harness distribution`);
    const manifest = parse(readFileSync(manifestPath, 'utf8')) as {
      contents?: Record<string, string>;
      lock?: string;
    };
    const contents = manifest.contents ?? {};
    for (const [path, digest] of Object.entries(contents)) {
      if (isAbsolute(path) || path.split('/').includes('..'))
        throw new HdpError(
          'governance-rejected',
          `the distribution names a path outside the workspace: ${path}`,
        );
      const file = join(origin, path);
      if (!existsSync(file) || digestOf(readFileSync(file)) !== digest)
        throw new HdpError('conflict', `the distribution is damaged: ${path} is not what its manifest says`);
    }
    const existing = Object.keys(contents).filter((path) => existsSync(join(workspace.root, path)));
    if (existing.length > 0) {
      throw new HdpError('conflict', 'this workspace already has files the distribution would replace', {
        issues: existing,
      });
    }
    for (const path of Object.keys(contents)) {
      mkdirSync(dirname(join(workspace.root, path)), { recursive: true });
      writeFileSync(join(workspace.root, path), readFileSync(join(origin, path)));
    }
    const lockPath = join(origin, LOCK_FILE);
    if (existsSync(lockPath)) writeFileSync(join(workspace.root, LOCK_FILE), readFileSync(lockPath));
    extensions.reload();
    // The configuration is fixed when a harness is created: the comparison needs a new one.
    this.#event('harness.imported', { files: Object.keys(contents).length, lock: manifest.lock ?? null });
    return {
      imported: Object.keys(contents).sort(),
      pending: {
        plugins: extensions.plugins().map((plugin) => plugin.id),
        // Named by the lock; each workspace approves its own connections.
        connections: this.lockStatus().pending,
      },
      next: 'hdp harness validate',
    };
  }
}
