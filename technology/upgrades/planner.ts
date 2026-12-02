// Update proposals (spec §15.9). Given what the system resolves and the evidence there is
// about it, says what should move, to which version and why. It decides nothing by itself
// being newer: a target is a version the selection policy accepts with current evidence, and
// when there is none the proposal says what is missing instead of proposing the latest.
import type { Id, LifecycleEvidence, SecurityAdvisory, VersionMetadata } from '../../core/contracts/index.ts';
import type { SharedPackage } from '../shared-graph/graph.ts';
import type { Recommendation } from '../versions/resolver.ts';
import { changeKind, compareVersions } from '../versions/semver.ts';

export type UpgradeReason = 'vulnerable' | 'deprecated' | 'withdrawn' | 'end-of-life' | 'outdated';

export interface UpgradeFinding {
  ecosystem: string;
  name: string;
  /** Repositories that declare it. Only these are changed by an update of this package. */
  repositories: Id[];
  /** Repositories that resolve it only through another package. */
  transitiveOnly: Id[];
  installed: string[];
  reasons: { reason: UpgradeReason; versions: string[]; detail: string }[];
  /** The version current evidence accepts, if there is one. */
  target?: string;
  kind?: 'patch' | 'minor' | 'major';
  /** Orientative tier of the work (spec §15.9). The real risk prevails over the number. */
  tierHint?: string;
  /** Why no target is proposed. */
  blocked?: string;
  /** A newer major exists; it is a migration, not part of this proposal. */
  migrationAvailable?: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'unknown' | 'none';
}

export interface PackageEvidence {
  /** Registry metadata per installed version, when the registry is known. */
  versions?: Map<string, VersionMetadata>;
  registryProblem?: string;
  /** Advisories per installed version. A version missing here has no security evidence. */
  advisories: Map<string, SecurityAdvisory[]>;
  lifecycle: Map<string, LifecycleEvidence>;
  /** What version selection recommends over the oldest installed version. */
  recommendation?: Recommendation;
}

const SEVERITY = ['none', 'unknown', 'low', 'medium', 'high', 'critical'] as const;
const TIER: Record<'patch' | 'minor' | 'major', string> = {
  patch: 'T0–T1',
  minor: 'T1–T2',
  major: 'T3–T4',
};

export function upgradeFinding(item: SharedPackage, evidence: PackageEvidence): UpgradeFinding | undefined {
  const direct = [
    ...new Set(item.uses.filter((use) => use.relationship === 'direct').map((use) => use.repositoryId)),
  ].sort();
  const transitiveOnly = item.repositories.filter((repositoryId) => !direct.includes(repositoryId)).sort();
  const installed = [...item.versions].sort(compareVersions);
  const reasons: UpgradeFinding['reasons'] = [];
  let severity: UpgradeFinding['severity'] = 'none';

  const vulnerable = installed.filter((version) => (evidence.advisories.get(version)?.length ?? 0) > 0);
  if (vulnerable.length > 0) {
    const advisories = vulnerable.flatMap((version) => evidence.advisories.get(version) ?? []);
    for (const advisory of advisories)
      if (SEVERITY.indexOf(advisory.severity) > SEVERITY.indexOf(severity)) severity = advisory.severity;
    reasons.push({
      reason: 'vulnerable',
      versions: vulnerable,
      detail: [...new Set(advisories.map((advisory) => advisory.id))].sort().join(', '),
    });
  }
  const deprecated = installed.filter((version) => evidence.versions?.get(version)?.deprecated);
  if (deprecated.length > 0)
    reasons.push({
      reason: 'deprecated',
      versions: deprecated,
      detail: evidence.versions?.get(deprecated[0] as string)?.deprecated ?? '',
    });
  const withdrawn = installed.filter((version) => evidence.versions?.get(version)?.yanked);
  if (withdrawn.length > 0)
    reasons.push({ reason: 'withdrawn', versions: withdrawn, detail: 'withdrawn from the registry' });
  const ended = installed.filter((version) => evidence.lifecycle.get(version)?.status === 'end-of-life');
  if (ended.length > 0)
    reasons.push({
      reason: 'end-of-life',
      versions: ended,
      detail: evidence.lifecycle.get(ended[0] as string)?.detail ?? '',
    });

  const target = evidence.recommendation?.recommended;
  const oldest = installed[0];
  const moves = target && oldest ? compareVersions(target, oldest) > 0 || installed.length > 1 : false;
  if (reasons.length === 0 && moves && target)
    reasons.push({
      reason: 'outdated',
      versions: installed.filter((version) => compareVersions(version, target) < 0),
      detail: `${target} is available`,
    });
  if (reasons.length === 0) return undefined;

  const base = {
    ecosystem: item.ecosystem,
    name: item.name,
    repositories: direct,
    transitiveOnly,
    installed,
    reasons,
    severity,
    ...(evidence.recommendation?.migrationAvailable
      ? { migrationAvailable: evidence.recommendation.migrationAvailable }
      : {}),
  };
  if (!target || !moves) {
    const why =
      evidence.registryProblem ??
      evidence.recommendation?.candidates.find((candidate) => !candidate.eligible)?.reasons.join('; ') ??
      'no newer version is known';
    return { ...base, blocked: `no version can be proposed: ${why}` };
  }
  const kind = oldest ? changeKind(oldest, target) : undefined;
  return {
    ...base,
    target,
    ...(kind && kind !== 'none' ? { kind, tierHint: TIER[kind] } : {}),
    ...(direct.length === 0
      ? { blocked: 'no repository declares it: it changes by updating the package that brings it' }
      : {}),
  };
}

/** Most urgent first: what is exploitable before what is merely old. */
export function sortFindings(findings: UpgradeFinding[]): UpgradeFinding[] {
  const rank = (finding: UpgradeFinding) =>
    SEVERITY.indexOf(finding.severity) * 10 +
    (finding.reasons.some((reason) => reason.reason === 'end-of-life') ? 5 : 0) +
    (finding.reasons.some((reason) => reason.reason === 'deprecated' || reason.reason === 'withdrawn')
      ? 3
      : 0);
  return [...findings].sort(
    (a, b) => rank(b) - rank(a) || `${a.ecosystem}:${a.name}`.localeCompare(`${b.ecosystem}:${b.name}`),
  );
}
