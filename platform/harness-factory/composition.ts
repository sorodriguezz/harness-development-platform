// Composition of a harness (spec §12.1, §12.7): foundation + packs + overlays + layered
// configuration + policies + plugins. Everything is resolved here, before anything runs, and
// every conflict is named. This file is part of the composition root: it is the only place
// where language adapters are attached to the extension points.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { GradleProvider, MavenProvider, NpmProvider } from '../../adapters/languages/index.ts';
import { DeclarativeAnalyzer } from '../../context/index.ts';
import {
  type Digest,
  digestOfValue,
  EXTENSION_API_VERSION,
  type ExtensionSource,
  HdpError,
} from '../../core/contracts/index.ts';
import { TemplateProfileDetector } from '../../engineering/verification/index.ts';
import { satisfies } from '../../technology/index.ts';
import {
  applyOverlay,
  type ConfigLayer,
  type Overlay,
  type PolicyEntry,
  parseOverlay,
  parsePolicy,
  type ResolvedConfiguration,
  resolveConfiguration,
} from '../configuration/index.ts';
import {
  findPackDirs,
  isActive,
  type LoadedPack,
  loadPack,
  type PackProblem,
  type PackRequest,
  resolvePacks,
} from '../packs/index.ts';
import {
  type ExtensionHost,
  ExtensionRegistry,
  findPluginDirs,
  type LoadedPlugin,
  loadPlugin,
  PluginAnalyzer,
  type PluginIsolation,
  type PluginStore,
} from '../plugins/index.ts';

export const BUILTIN_PACKS_DIR = fileURLToPath(new URL('../../packs', import.meta.url));
/** Capabilities the adapters wired below add to the foundation's. */
const ADAPTER_CAPABILITIES = ['ecosystem.npm', 'ecosystem.maven', 'ecosystem.gradle'];
const FOUNDATION: ExtensionSource = {
  kind: 'foundation',
  id: 'adapters/languages',
  version: EXTENSION_API_VERSION,
};

export const workspacePacksDir = (root: string) => join(root, '.harness', 'packs');
export const workspacePluginsDir = (root: string) => join(root, '.harness', 'plugins');
export const workspacePoliciesDir = (root: string) => join(root, '.harness', 'policies');
export const workspaceOverlaysDir = (root: string) => join(root, '.harness', 'overlays');

export interface AppliedOverlay {
  id: string;
  pack: string;
  source: string;
  changes: number;
}

export interface PluginView {
  id: string;
  version: string;
  dir: string;
  integrity: Digest;
  /**
   * `discovered`: on disk, never enabled. `changed`: enabled once, but its content is no
   * longer what was reviewed. `failed`: stopped after repeated failures.
   */
  state: 'discovered' | 'enabled' | 'disabled' | 'failed' | 'changed';
  trusted: boolean;
  isolation?: PluginIsolation;
  provides: { point: string; id: string; mode: string; replaces?: string }[];
  /** Asked for by the plugin. Asking grants nothing. */
  requestedPermissions: string[];
  grantedPermissions: string[];
  failures: number;
  lastError?: string;
}

export interface Composition {
  configuration: ResolvedConfiguration;
  requested: PackRequest[];
  available: LoadedPack[];
  packs: LoadedPack[];
  packProblems: PackProblem[];
  capabilities: Record<string, string>;
  overlays: AppliedOverlay[];
  /** Policies of packs and of the workspace. Repository policies are read with the repository. */
  policies: PolicyEntry[];
  /** What prevents the harness from running as configured. */
  fatal: string[];
}

function readYaml(path: string): unknown {
  try {
    return parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new HdpError('invalid-config', `cannot parse ${path}: ${(error as Error).message}`);
  }
}

function yamlIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => /\.ya?ml$/.test(entry))
    .sort()
    .map((entry) => join(dir, entry));
}

const messageOf = (error: unknown) => {
  const issues = error instanceof HdpError ? (error.details.issues as string[] | undefined) : undefined;
  return `${(error as Error).message}${issues?.length ? `: ${issues.join('; ')}` : ''}`;
};

/** A profile file: a fragment of harness configuration. Identity keys are not configuration. */
function profileDocument(path: string): Record<string, unknown> {
  const raw = readYaml(path);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new HdpError('invalid-config', `${path} is not a configuration document`);
  const {
    apiVersion: _api,
    kind: _kind,
    metadata: _metadata,
    packs: _packs,
    ...document
  } = raw as Record<string, unknown>;
  return document;
}

/** Resolves packs, overlays and configuration layers for a workspace. It reads; it runs nothing. */
export function composeConfiguration(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  /** Used in place of harness.yaml: the configuration an experiment measures. */
  systemOverride?: Record<string, unknown>,
): Composition {
  const fatal: string[] = [];
  const systemPath = join(workspaceRoot, 'harness.yaml');
  const system =
    systemOverride ??
    (existsSync(systemPath) ? ((readYaml(systemPath) ?? {}) as Record<string, unknown>) : {});

  // 1. Packs: what is installed, what the workspace asks for, what can actually be used.
  const available: LoadedPack[] = [];
  const packProblems: PackProblem[] = [];
  for (const [root, origin] of [
    [BUILTIN_PACKS_DIR, 'builtin'],
    [workspacePacksDir(workspaceRoot), 'workspace'],
  ] as const) {
    for (const dir of findPackDirs(root)) {
      try {
        const pack = loadPack(dir, origin);
        if (available.some((other) => other.id === pack.id))
          packProblems.push({ pack: pack.id, code: 'conflict', message: `${dir} redefines pack ${pack.id}` });
        else available.push(pack);
      } catch (error) {
        packProblems.push({ pack: dir, code: 'invalid', message: messageOf(error) });
      }
    }
  }
  const declared = system.packs as (string | { id: string; version?: string })[] | undefined;
  const requested: PackRequest[] = Array.isArray(declared)
    ? declared.map((entry) =>
        typeof entry === 'string'
          ? { id: entry }
          : { id: entry.id, ...(entry.version ? { version: entry.version } : {}) },
      )
    : // No list: every built-in pack is available, and each applies only where its rules say.
      available.filter((pack) => pack.origin === 'builtin').map((pack) => ({ id: pack.id }));
  const resolution = resolvePacks(requested, available, { capabilities: ADAPTER_CAPABILITIES });
  packProblems.push(...resolution.problems);
  if (Array.isArray(declared))
    fatal.push(...resolution.problems.map((problem) => `pack ${problem.pack}: ${problem.message}`));

  // 2. Overlays: explicit changes to what a pack proposes. One that does not apply stops everything.
  const defaults = new Map(resolution.packs.map((pack) => [pack.id, pack.manifest.defaults]));
  const overlays: AppliedOverlay[] = [];
  for (const path of yamlIn(workspaceOverlaysDir(workspaceRoot))) {
    try {
      const overlay: Overlay = parseOverlay(readYaml(path), path);
      const pack = resolution.packs.find((candidate) => candidate.id === overlay.target.pack);
      if (!pack) throw new HdpError('conflict', `its target pack ${overlay.target.pack} is not installed`);
      if (satisfies(pack.version, overlay.target.version) !== true) {
        throw new HdpError(
          'conflict',
          `it was written for ${pack.id} ${overlay.target.version}; ${pack.version} is installed`,
        );
      }
      defaults.set(pack.id, applyOverlay(defaults.get(pack.id) ?? {}, overlay));
      overlays.push({
        id: overlay.metadata.id,
        pack: pack.id,
        source: path,
        changes: overlay.changes.length,
      });
    } catch (error) {
      fatal.push(`overlay ${path}: ${messageOf(error)}`);
    }
  }

  // 3. Layers, lowest precedence first.
  const layers: ConfigLayer[] = resolution.packs
    .filter((pack) => Object.keys(defaults.get(pack.id) ?? {}).length > 0)
    .map((pack) => ({ name: 'pack', source: pack.id, document: defaults.get(pack.id) ?? {} }));
  const fileLayer = (name: 'organization' | 'user', variable: string) => {
    const path = env[variable];
    if (!path) return;
    if (!existsSync(path)) fatal.push(`${variable} points to ${path}, which does not exist`);
    else layers.push({ name, source: path, document: profileDocument(path) });
  };
  fileLayer('organization', 'HDP_ORGANIZATION_PROFILE');
  if (systemOverride || existsSync(systemPath))
    layers.push({ name: 'system', source: systemOverride ? 'experiment' : systemPath, document: system });
  fileLayer('user', 'HDP_USER_PROFILE');
  if (env.HDP_CONFIG_OVERRIDES) {
    let session: unknown;
    try {
      session = JSON.parse(env.HDP_CONFIG_OVERRIDES);
    } catch {
      throw new HdpError('invalid-config', 'HDP_CONFIG_OVERRIDES is not valid JSON');
    }
    if (!session || typeof session !== 'object' || Array.isArray(session))
      throw new HdpError('invalid-config', 'HDP_CONFIG_OVERRIDES must be a JSON object');
    layers.push({
      name: 'session',
      source: 'HDP_CONFIG_OVERRIDES',
      document: session as Record<string, unknown>,
    });
  }
  const configuration = resolveConfiguration(layers, existsSync(systemPath) ? systemPath : undefined);
  fatal.push(
    ...configuration.rejected.map(
      (rejection) => `${rejection.path} (${rejection.layer}: ${rejection.source}): ${rejection.reason}`,
    ),
  );

  // 4. Policies of packs (where the pack applies) and of the workspace (everywhere).
  const policies: PolicyEntry[] = resolution.packs.flatMap((pack) =>
    pack.policies.map((policy) => ({ policy, origin: `pack:${pack.id}` })),
  );
  for (const path of yamlIn(workspacePoliciesDir(workspaceRoot))) {
    try {
      policies.push({ policy: parsePolicy(readYaml(path), path), origin: 'workspace' });
    } catch (error) {
      // A policy that cannot be read is not skipped: its obligations would silently vanish.
      fatal.push(`policy ${path}: ${messageOf(error)}`);
    }
  }
  const seen = new Map<string, string>();
  for (const { policy, origin } of policies) {
    const other = seen.get(policy.metadata.id);
    if (other) fatal.push(`policy ${policy.metadata.id} is defined twice (${other} and ${origin})`);
    seen.set(policy.metadata.id, origin);
  }

  return {
    configuration,
    requested,
    available,
    packs: resolution.packs,
    packProblems,
    capabilities: resolution.capabilities,
    overlays,
    policies,
    fatal,
  };
}

/** The extensions in force for a workspace, and the means to recompute them after a change. */
export class Extensions {
  readonly #workspaceRoot: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #store: PluginStore;
  readonly #host: ExtensionHost;
  readonly #maxFailures: number;
  readonly #onStopped: (pluginId: string, error: string) => void;
  #composition: Composition;
  #registry!: ExtensionRegistry;
  #plugins: PluginView[] = [];
  #pluginProblems: string[] = [];

  constructor(deps: {
    workspaceRoot: string;
    env: NodeJS.ProcessEnv;
    composition: Composition;
    store: PluginStore;
    host: ExtensionHost;
    maxConsecutiveFailures: number;
    /** Told when a plugin is stopped for failing repeatedly. */
    onStopped?: (pluginId: string, error: string) => void;
  }) {
    this.#workspaceRoot = deps.workspaceRoot;
    this.#env = deps.env;
    this.#store = deps.store;
    this.#host = deps.host;
    this.#maxFailures = deps.maxConsecutiveFailures;
    this.#onStopped = deps.onStopped ?? (() => undefined);
    this.#composition = deps.composition;
    this.#build();
  }

  get composition(): Composition {
    return this.#composition;
  }

  get registry(): ExtensionRegistry {
    return this.#registry;
  }

  get host(): ExtensionHost {
    return this.#host;
  }

  get store(): PluginStore {
    return this.#store;
  }

  plugins(): PluginView[] {
    return this.#plugins;
  }

  /** Everything that is inconsistent in the composition. Empty when it can be trusted. */
  problems(): string[] {
    return [
      ...this.#composition.fatal,
      ...this.#composition.packProblems.map((problem) => `pack ${problem.pack}: ${problem.message}`),
      ...this.#registry.problems(),
      ...this.#pluginProblems,
    ].filter((problem, index, all) => all.indexOf(problem) === index);
  }

  /** Reads packs, policies and plugins again. Configuration needs a new harness to change. */
  reload(): void {
    this.#composition = composeConfiguration(this.#workspaceRoot, this.#env);
    this.#build();
  }

  pack(id: string): LoadedPack | undefined {
    return this.#composition.packs.find((pack) => pack.id === id);
  }

  /** Packs that apply to a repository, given its root and its tracked files. */
  activePacks(root: string, files: readonly string[]): LoadedPack[] {
    const extensions = new Set(files.map((file) => extname(file)));
    return this.#composition.packs.filter((pack) =>
      isActive(pack, { hasFile: (path) => existsSync(join(root, path)), extensions }),
    );
  }

  /** Identity of everything that shapes a run besides configuration: what a lockfile pins. */
  identity() {
    return {
      extensionApi: EXTENSION_API_VERSION,
      packs: Object.fromEntries(
        this.#composition.packs.map((pack) => [
          pack.id,
          { version: pack.version, integrity: pack.integrity },
        ]),
      ),
      plugins: Object.fromEntries(
        this.#plugins
          .filter((plugin) => plugin.state === 'enabled')
          .map((plugin) => [plugin.id, { version: plugin.version, integrity: plugin.integrity }]),
      ),
      policies: Object.fromEntries(
        this.#composition.policies.map(({ policy }) => [
          policy.metadata.id,
          { version: policy.metadata.version, integrity: digestOfValue(policy) },
        ]),
      ),
    };
  }

  #build(): void {
    const registry = new ExtensionRegistry();
    for (const provider of [new NpmProvider(), new MavenProvider(), new GradleProvider()])
      registry.addTechnologyProvider(provider, FOUNDATION);
    for (const pack of this.#composition.packs) {
      const source: ExtensionSource = {
        kind: 'pack',
        id: pack.id,
        version: pack.version,
        integrity: pack.integrity,
      };
      for (const definition of pack.analyzers)
        registry.addAnalyzer(new DeclarativeAnalyzer(definition), source);
      for (const template of pack.profiles)
        registry.addProfileDetector(new TemplateProfileDetector(template, pack.id), source);
    }

    this.#plugins = [];
    this.#pluginProblems = [];
    for (const dir of findPluginDirs(workspacePluginsDir(this.#workspaceRoot))) {
      let plugin: LoadedPlugin;
      try {
        plugin = loadPlugin(dir);
      } catch (error) {
        this.#pluginProblems.push(`plugin ${dir}: ${messageOf(error)}`);
        continue;
      }
      const record = this.#store.get(plugin.id);
      const state: PluginView['state'] = !record
        ? 'discovered'
        : record.integrity !== plugin.integrity
          ? 'changed'
          : record.state;
      const trusted = record?.trusted === true && state === 'enabled';
      const isolation = this.#host.isolationOf(plugin, trusted);
      this.#plugins.push({
        id: plugin.id,
        version: plugin.version,
        dir: plugin.dir,
        integrity: plugin.integrity,
        state,
        trusted,
        ...(isolation ? { isolation } : {}),
        provides: plugin.manifest.provides.map((provided) => ({
          point: provided.point,
          id: provided.id,
          mode: provided.mode,
          ...(provided.replaces ? { replaces: provided.replaces } : {}),
        })),
        requestedPermissions: plugin.manifest.permissions.requested,
        // Extension API 1 passes a plugin the inputs of each call and nothing else.
        grantedPermissions: [],
        failures: record?.failures ?? 0,
        ...(record?.lastError ? { lastError: record.lastError } : {}),
      });
      if (state === 'changed')
        this.#pluginProblems.push(
          `plugin ${plugin.id} changed after it was enabled; review it and enable it again`,
        );
      if (state === 'failed') {
        this.#pluginProblems.push(
          `plugin ${plugin.id} was stopped after ${record?.failures} consecutive failures (${record?.lastError ?? 'no detail'})`,
        );
      }
      if (state !== 'enabled') continue;
      this.register(registry, plugin, trusted);
    }
    this.#registry = registry;
  }

  /** Attaches what an enabled plugin provides to a registry. */
  register(registry: ExtensionRegistry, plugin: LoadedPlugin, trusted: boolean): void {
    const source: ExtensionSource = {
      kind: 'plugin',
      id: plugin.id,
      version: plugin.version,
      integrity: plugin.integrity,
    };
    for (const provided of plugin.manifest.provides) {
      if (provided.point !== 'repository.analyzer') continue;
      if (provided.mode === 'disable') {
        registry.disable('repository.analyzer', provided.replaces as string, source);
        continue;
      }
      registry.addAnalyzer(
        new PluginAnalyzer({
          host: this.#host,
          plugin,
          provided: { id: provided.id, extensions: provided.extensions ?? [] },
          trusted,
          onOutcome: (error) => this.#outcome(plugin.id, error),
        }),
        source,
        { mode: provided.mode, ...(provided.replaces ? { replaces: provided.replaces } : {}) },
      );
    }
  }

  /** Counts consecutive failures; past the limit the plugin is stopped until enabled again. */
  #outcome(pluginId: string, error?: Error): void {
    const record = this.#store.get(pluginId);
    if (!record) return;
    const failures = this.#store.outcome(pluginId, error?.message);
    if (error && failures >= this.#maxFailures && record.state === 'enabled') {
      // The provider it replaced, if any, is responsible again: the gap is reported, not hidden.
      this.#store.setState(pluginId, 'failed');
      this.#onStopped(pluginId, error.message);
      this.reload();
    }
  }
}
