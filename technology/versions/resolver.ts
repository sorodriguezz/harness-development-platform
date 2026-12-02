// Version selection (spec §15.5). The latest version is not automatically the best one: a
// candidate must be a stable release, not deprecated, compatible with the runtime, old enough
// to have been observed, and free of known vulnerabilities according to current evidence.
import type { PackageMetadata, SecurityStatus, VersionMetadata } from '../../core/contracts/index.ts';
import { changeKind, compareVersions, isPrerelease, satisfies } from './semver.ts';

export interface SelectionPolicy {
  /** `latest-compatible` stays within the installed major; `latest-stable` may cross it. */
  channel: 'latest-compatible' | 'latest-stable';
  /** Days a release must have been published before it is recommended, by size of change. */
  maturityDays: { patch: number; minor: number; major: number };
}

export interface VersionCandidate {
  version: string;
  eligible: boolean;
  reasons: string[];
  publishedAt?: string;
}

export interface Recommendation {
  recommended?: string;
  installed?: string;
  candidates: VersionCandidate[];
  /** A newer major exists but needs its own migration task. */
  migrationAvailable?: string;
}

export function recommendVersion(input: {
  metadata: PackageMetadata;
  installed?: string;
  runtime: { node?: string };
  now: Date;
  policy: SelectionPolicy;
  /** Security status per version, from current evidence. Missing means unknown. */
  security: Map<string, SecurityStatus>;
  /** Only versions at or above this one are considered. Defaults to the installed version. */
  floor?: string;
}): Recommendation {
  const { metadata, installed } = input;
  const floor = input.floor ?? installed;
  const versions = [...metadata.versions]
    .filter((item) => !floor || compareVersions(item.version, floor) >= 0)
    .sort((a, b) => compareVersions(b.version, a.version));

  const candidates = versions.map((item) => evaluate(item, input));
  const recommended = candidates.find((candidate) => candidate.eligible)?.version;
  const migration = candidates.find(
    (candidate) => candidate.reasons.length === 1 && candidate.reasons[0]?.startsWith('requires a migration'),
  )?.version;
  return {
    candidates,
    ...(recommended ? { recommended } : {}),
    ...(installed ? { installed } : {}),
    ...(migration ? { migrationAvailable: migration } : {}),
  };
}

function evaluate(item: VersionMetadata, input: Parameters<typeof recommendVersion>[0]): VersionCandidate {
  const { installed, runtime, now, policy, security } = input;
  const reasons: string[] = [];
  if (isPrerelease(item.version)) reasons.push('prerelease');
  if (item.deprecated) reasons.push(`deprecated: ${item.deprecated}`);
  if (item.yanked) reasons.push('withdrawn from the registry');

  const kind = installed ? changeKind(installed, item.version) : 'none';
  if (kind === 'major' && policy.channel === 'latest-compatible') {
    reasons.push(`requires a migration (major change from ${installed})`);
  }

  const nodeRange = item.engines?.node;
  if (nodeRange && runtime.node) {
    const compatible = satisfies(runtime.node, nodeRange);
    if (compatible === false) reasons.push(`needs node ${nodeRange}, the project runs ${runtime.node}`);
    if (compatible === undefined)
      reasons.push(`cannot tell whether node ${runtime.node} satisfies ${nodeRange}`);
  }

  if (item.publishedAt && kind && kind !== 'none') {
    const ageDays = (now.getTime() - Date.parse(item.publishedAt)) / 86_400_000;
    const required = policy.maturityDays[kind];
    if (ageDays < required)
      reasons.push(`published ${Math.floor(ageDays)} day(s) ago; a ${kind} change waits ${required}`);
  }

  const status = security.get(item.version) ?? 'unknown';
  if (status === 'affected') reasons.push('has known vulnerabilities');
  if (status === 'unknown') reasons.push('no security evidence available');
  if (status === 'stale') reasons.push('security evidence is out of date');

  return {
    version: item.version,
    eligible: reasons.length === 0,
    reasons,
    ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
  };
}
