// Self-maintenance (spec §18.5). What has gone stale in an installation: memory past its
// date, skills nobody loads or that say the same thing, checks that give different answers
// for the same code, copies left behind by replays. Finding is separate from removing: only
// what is marked removable is ever deleted, and evidence is never among it.
import type { Digest, Id } from '../../core/contracts/index.ts';

export type MaintenanceKind =
  | 'memory-expired'
  | 'skill-not-loadable'
  | 'skill-redundant'
  | 'skill-unused'
  | 'verifier-flaky'
  | 'replay-workspace'
  | 'experiment-unmeasured'
  | 'mechanism-dominated'
  | 'knowledge-outdated'
  | 'lock-drift'
  | 'reservation-uncertain'
  | 'adapter-unavailable'
  | 'model-unknown'
  | 'extension-problem'
  | 'schema';

export interface MaintenanceFinding {
  kind: MaintenanceKind;
  /** What it is about: a record, a skill, a check, a directory. */
  subject: string;
  detail: string;
  /** What a person would do about it. */
  action: string;
  /** `hdp maintenance clean` may delete it: it is a copy or a cache, never evidence. */
  removable: boolean;
  bytes?: number;
}

export interface CheckObservation {
  repositoryId: Id;
  checkId: string;
  /** Digest of exactly what the check ran on. */
  candidate: Digest;
  status: string;
  verificationId: Id;
}

/**
 * Checks that gave different verdicts for the same content: the code did not change, the
 * answer did. Errors of the environment are not counted as a verdict.
 */
export function flakyChecks(observations: CheckObservation[]): {
  repositoryId: Id;
  checkId: string;
  candidate: Digest;
  statuses: string[];
  verifications: Id[];
}[] {
  const groups = new Map<string, CheckObservation[]>();
  for (const observation of observations) {
    if (observation.status !== 'passed' && observation.status !== 'failed') continue;
    const key = `${observation.repositoryId}\n${observation.checkId}\n${observation.candidate}`;
    groups.set(key, [...(groups.get(key) ?? []), observation]);
  }
  return [...groups.values()]
    .filter((group) => new Set(group.map((item) => item.status)).size > 1)
    .map((group) => {
      const [first] = group;
      return {
        repositoryId: first?.repositoryId ?? '',
        checkId: first?.checkId ?? '',
        candidate: first?.candidate ?? '',
        statuses: [...new Set(group.map((item) => item.status))].sort(),
        verifications: group.map((item) => item.verificationId),
      };
    })
    .sort((a, b) => `${a.repositoryId}:${a.checkId}`.localeCompare(`${b.repositoryId}:${b.checkId}`));
}

/** Items whose text is the same once whitespace is ignored: one of them is enough. */
export function redundantTexts(items: { id: string; text: string }[]): string[][] {
  const groups = new Map<string, string[]>();
  for (const item of items) {
    const key = item.text.replace(/\s+/g, ' ').trim().toLowerCase();
    if (key) groups.set(key, [...(groups.get(key) ?? []), item.id]);
  }
  return [...groups.values()].filter((group) => group.length > 1).map((group) => group.sort());
}

export function summarizeFindings(findings: MaintenanceFinding[]) {
  const byKind: Record<string, number> = {};
  for (const finding of findings) byKind[finding.kind] = (byKind[finding.kind] ?? 0) + 1;
  const removable = findings.filter((finding) => finding.removable);
  return {
    findings: findings.length,
    byKind,
    removable: removable.length,
    removableBytes: removable.reduce((sum, finding) => sum + (finding.bytes ?? 0), 0),
  };
}
