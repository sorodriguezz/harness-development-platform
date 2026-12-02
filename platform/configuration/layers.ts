// Configuration composition (spec §12.5). Layers are applied in order — packs, organization,
// system, user, session — over the foundation defaults. It is not a deep merge: each field
// has a meaning. A preference takes the last value; a control can be tightened by anyone but
// relaxed only by a layer with the authority to do so; obligations accumulate. An override
// that is not allowed is rejected and reported, never applied and never dropped silently.
import { type Digest, digestOfValue, HdpError } from '../../core/contracts/index.ts';
import { type LoadedHarnessConfig, parseHarnessConfig } from './harness-config.ts';

export type LayerName = 'pack' | 'organization' | 'system' | 'user' | 'session';

export interface ConfigLayer {
  name: LayerName;
  /** File, pack id or variable the document came from. */
  source: string;
  document: Record<string, unknown>;
}

/**
 * Controls. `min`: a higher number is stricter. `max`: a lower number is stricter, and no
 * value means no limit. `order`: later in the list is stricter. `on` / `off`: the stricter
 * boolean. `subset`: fewer entries are stricter. `union`: entries accumulate and can never be
 * removed by a later layer.
 */
type Control =
  /**
   * `subset`: a list of what is allowed, where empty allows nothing. `allowlist`: a list of
   * what is allowed, where empty means no restriction was set. `union`: a list that only grows.
   */
  | { kind: 'min' | 'max' | 'on' | 'off' | 'subset' | 'allowlist' | 'union' }
  | { kind: 'order'; order: readonly string[] };

const CONTROLS: [path: string, control: Control][] = [
  ['resources.enforcement', { kind: 'order', order: ['monitored', 'strict'] }],
  ['resources.budgets.finalizationReservePercent', { kind: 'min' }],
  ['resources.quotas.workspaceMaxTokens', { kind: 'max' }],
  ['tasks.tiers.*.initialTokens', { kind: 'max' }],
  ['tasks.tiers.*.maxTokens', { kind: 'max' }],
  ['tasks.tiers.*.maxModelCalls', { kind: 'max' }],
  ['tasks.tiers.T6.requireGlobalBudgetApproval', { kind: 'on' }],
  ['agents.governance.requireUsageReporting', { kind: 'on' }],
  ['agents.governance.rejectUnsupportedStrictBudgets', { kind: 'on' }],
  ['agents.governance.rejectUnobservableAgents', { kind: 'on' }],
  ['agents.governance.monitoredConsent', { kind: 'subset' }],
  // `auto` may resolve to `process`: it is weaker than asking for a boundary by name.
  ['execution.sandbox.mode', { kind: 'order', order: ['process', 'auto', 'os', 'container'] }],
  ['execution.sandbox.allowLoopback', { kind: 'off' }],
  ['coordination.requireIntegration', { kind: 'on' }],
  ['coordination.requireApproval', { kind: 'on' }],
  ['technology.mode', { kind: 'order', order: ['online', 'offline'] }],
  ['technology.privateScopes', { kind: 'union' }],
  ['technology.maturityDays.*', { kind: 'min' }],
  // Where packages may come from. Empty: any registry; once a list is set, it only narrows.
  ['technology.policy.approvedRegistries', { kind: 'allowlist' }],
  ['technology.policy.requireSupportedVersions', { kind: 'on' }],
  ['technology.policy.requireIntegrity', { kind: 'on' }],
  ['technology.exceptions.maxDays', { kind: 'max' }],
  ['tools.maxCallsPerTask', { kind: 'max' }],
  ['tools.codeMode.enabled', { kind: 'off' }],
  ['tools.codeMode.limits.*', { kind: 'max' }],
  ['quality.profiles.*.mutation.minimumScore', { kind: 'min' }],
  ['quality.profiles.*.requiredCapabilities', { kind: 'union' }],
  ['governance.protectedPaths', { kind: 'union' }],
  ['governance.separationOfDuties.decisions', { kind: 'union' }],
  // The lower the risk it starts at, the more deliveries need the second person.
  [
    'governance.separationOfDuties.deliveryFromRisk',
    { kind: 'order', order: ['critical', 'high', 'medium', 'low'] },
  ],
  // How often a comparison is repeated before it is believed: a layer may ask for more.
  ['metaHarness.experiments.repetitions', { kind: 'min' }],
  ['skills.optimization.repetitions', { kind: 'min' }],
  ['skills.optimization.allowExternalModel', { kind: 'off' }],
  // What a model is sent of what was remembered: a narrower layer does not send more of it.
  [
    'context.memory.maxClassification',
    { kind: 'order', order: ['restricted', 'confidential', 'internal', 'public'] },
  ],
];

/** Layers that may relax a control, and which one prevails. Everything else may only tighten. */
const AUTHORITY: Record<LayerName | 'foundation', number> = {
  foundation: 0,
  pack: 0,
  user: 0,
  session: 0,
  system: 1,
  organization: 2,
};

export function controlOf(path: string): Control | undefined {
  const parts = path.split('.');
  return CONTROLS.find(([pattern]) => {
    const expected = pattern.split('.');
    return (
      expected.length === parts.length &&
      expected.every((segment, index) => segment === '*' || segment === parts[index])
    );
  })?.[1];
}

const isPlain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function leaves(document: Record<string, unknown>, prefix = ''): [string, unknown][] {
  return Object.entries(document).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return isPlain(value) && Object.keys(value).length > 0 ? leaves(value, path) : [[path, value]];
  });
}

function getAt(document: unknown, path: string): unknown {
  let value = document;
  for (const part of path.split('.')) {
    if (!isPlain(value)) return undefined;
    value = value[part];
  }
  return value;
}

function setAt(document: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let target = document;
  for (const part of parts.slice(0, -1)) {
    if (!isPlain(target[part])) target[part] = {};
    target = target[part] as Record<string, unknown>;
  }
  target[parts.at(-1) as string] = value;
}

/** Why `next` is weaker than `current` under a control, or undefined when it is not. */
function weakening(control: Control, current: unknown, next: unknown): string | undefined {
  switch (control.kind) {
    case 'min':
      return typeof current === 'number' && typeof next === 'number' && next < current
        ? `it lowers a minimum from ${current} to ${next}`
        : undefined;
    case 'max':
      if (typeof current !== 'number') return undefined;
      if (typeof next !== 'number') return `it removes a limit of ${current}`;
      return next > current ? `it raises a limit from ${current} to ${next}` : undefined;
    case 'order': {
      const from = control.order.indexOf(String(current));
      const to = control.order.indexOf(String(next));
      return from >= 0 && to >= 0 && to < from ? `it relaxes "${current}" to "${next}"` : undefined;
    }
    case 'on':
      return current === true && next === false ? 'it turns a required control off' : undefined;
    case 'off':
      return current === false && next === true ? 'it enables something that was disabled' : undefined;
    case 'subset': {
      const allowed = new Set(Array.isArray(current) ? current : []);
      const extra = (Array.isArray(next) ? next : []).filter((item) => !allowed.has(item));
      return extra.length ? `it adds ${extra.map((item) => JSON.stringify(item)).join(', ')}` : undefined;
    }
    case 'allowlist': {
      const allowed = Array.isArray(current) ? current : [];
      // Nothing was restricted yet: any list is a restriction.
      if (allowed.length === 0) return undefined;
      const proposed = Array.isArray(next) ? next : [];
      if (proposed.length === 0) return 'it removes the list, which would allow everything';
      const extra = proposed.filter((item) => !allowed.includes(item));
      return extra.length ? `it adds ${extra.map((item) => JSON.stringify(item)).join(', ')}` : undefined;
    }
    case 'union':
      return undefined;
  }
}

/**
 * Controls that `next` sets weaker than `current`, comparing two complete configurations.
 * Unlike a layer, a whole configuration can also drop an entry of a list that only grows.
 */
export function relaxations(
  current: Record<string, unknown>,
  next: Record<string, unknown>,
): { path: string; reason: string }[] {
  const paths = new Set([...leaves(current), ...leaves(next)].map(([path]) => path));
  const found: { path: string; reason: string }[] = [];
  for (const path of [...paths].sort()) {
    const control = controlOf(path);
    if (!control) continue;
    const before = getAt(current, path);
    const after = getAt(next, path);
    let reason = weakening(control, before, after);
    if (!reason && control.kind === 'union') {
      const kept = new Set(Array.isArray(after) ? after : []);
      const removed = (Array.isArray(before) ? before : []).filter((item) => !kept.has(item));
      if (removed.length) reason = `it removes ${removed.map((item) => JSON.stringify(item)).join(', ')}`;
    }
    if (reason) found.push({ path, reason });
  }
  return found;
}

export interface Attempt {
  layer: LayerName;
  source: string;
  value: unknown;
  accepted: boolean;
  reason?: string;
}

export interface Provenance {
  path: string;
  value: unknown;
  /** Layer the effective value comes from. `foundation`: nobody set it. */
  layer: LayerName | 'foundation';
  source: string;
  control?: Control['kind'];
  /** Every layer that tried to set the value, in order. */
  attempts: Attempt[];
}

export interface Rejection {
  path: string;
  layer: LayerName;
  source: string;
  attempted: unknown;
  kept: unknown;
  reason: string;
}

export interface ResolvedConfiguration {
  loaded: LoadedHarnessConfig;
  layers: { name: LayerName; source: string }[];
  rejected: Rejection[];
  /** Digest of the effective configuration: what a lockfile pins. */
  resolvedHash: Digest;
  explain(path: string): Provenance[];
}

/** Composes the layers, in the order given, into the effective configuration. */
export function resolveConfiguration(layers: ConfigLayer[], systemPath?: string): ResolvedConfiguration {
  const defaults = parseHarnessConfig({}).config;
  const merged: Record<string, unknown> = {};
  const origin = new Map<string, { layer: LayerName; source: string }>();
  const attempts = new Map<string, Attempt[]>();
  const rejected: Rejection[] = [];

  for (const layer of layers) {
    for (const [path, value] of leaves(layer.document)) {
      const control = controlOf(path);
      const setBy = origin.get(path);
      const current = setBy ? getAt(merged, path) : getAt(defaults, path);
      const log = (accepted: boolean, reason?: string) =>
        attempts.set(path, [
          ...(attempts.get(path) ?? []),
          { layer: layer.name, source: layer.source, value, accepted, ...(reason ? { reason } : {}) },
        ]);

      if (control?.kind === 'union') {
        const union = [
          ...new Set([...(Array.isArray(current) ? current : []), ...(Array.isArray(value) ? value : [])]),
        ];
        setAt(merged, path, union);
        origin.set(path, { layer: layer.name, source: layer.source });
        log(true);
        continue;
      }
      const weaker = control ? weakening(control, current, value) : undefined;
      if (weaker) {
        const holder = setBy?.layer ?? 'foundation';
        const allowed = AUTHORITY[layer.name] > 0 && AUTHORITY[layer.name] >= AUTHORITY[holder];
        if (!allowed) {
          const reason =
            AUTHORITY[layer.name] === 0
              ? `${weaker}; the ${layer.name} layer may tighten a control, not relax it`
              : `${weaker}; the value was set by the ${holder} layer, which prevails`;
          rejected.push({
            path,
            layer: layer.name,
            source: layer.source,
            attempted: value,
            kept: current,
            reason,
          });
          log(false, reason);
          continue;
        }
      }
      setAt(merged, path, value);
      origin.set(path, { layer: layer.name, source: layer.source });
      log(true);
    }
  }

  const loaded = parseHarnessConfig(merged, systemPath);
  const effective = loaded.config as unknown as Record<string, unknown>;
  return {
    loaded,
    layers: layers.map(({ name, source }) => ({ name, source })),
    rejected,
    resolvedHash: digestOfValue(loaded.config),
    explain(path: string): Provenance[] {
      const value = getAt(effective, path);
      if (value === undefined) return [];
      const paths = isPlain(value) ? leaves(value, path).map(([leaf]) => leaf) : [path];
      return paths.map((leaf) => {
        const setBy = origin.get(leaf);
        const control = controlOf(leaf);
        return {
          path: leaf,
          value: getAt(effective, leaf),
          layer: setBy?.layer ?? 'foundation',
          source: setBy?.source ?? 'built-in default',
          ...(control ? { control: control.kind } : {}),
          attempts: attempts.get(leaf) ?? [],
        };
      });
    },
  };
}

/** Throws when a layer tried something it has no authority for. Run before executing anything. */
export function assertNoRejections(resolved: ResolvedConfiguration): void {
  if (resolved.rejected.length === 0) return;
  throw new HdpError('invalid-config', 'a configuration override was rejected', {
    issues: resolved.rejected.map(
      (rejection) => `${rejection.path} (${rejection.layer}: ${rejection.source}): ${rejection.reason}`,
    ),
  });
}
