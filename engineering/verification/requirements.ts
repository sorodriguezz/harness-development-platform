// Quality requirements (spec §7.1, §12.5): minimums that policies impose on the profile of a
// repository. They only add up: every applicable source is kept, the strictest value wins,
// and a profile that does not meet them cannot be approved or used to verify.
import type { QualityProfile } from './profile.ts';

export interface QualityRequirements {
  /** Verification capabilities that must have a blocking check at every risk level. */
  requiredCapabilities: string[];
  /** Lowest score a mutation check of the profile may ask for. */
  mutationMinimumScore?: number;
  /** Policies the requirements come from, for the finding and the audit trail. */
  sources: string[];
}

export const NO_REQUIREMENTS: QualityRequirements = { requiredCapabilities: [], sources: [] };

/** Why a profile does not meet the requirements. Empty when it does. */
export function profileViolations(profile: QualityProfile, requirements: QualityRequirements): string[] {
  const violations: string[] = [];
  const guaranteed = new Set(
    profile.checks
      .filter((check) => check.severity === 'blocking' && check.requiredFrom === 'low')
      .flatMap((check) => check.provides),
  );
  for (const capability of requirements.requiredCapabilities) {
    if (!guaranteed.has(capability)) {
      violations.push(
        `no blocking check that applies at every risk level provides "${capability}", which policy requires`,
      );
    }
  }
  const floor = requirements.mutationMinimumScore;
  if (floor !== undefined) {
    for (const check of profile.checks) {
      if (check.kind === 'mutation' && check.minimumScore < floor) {
        violations.push(
          `mutation check "${check.id}" asks for ${check.minimumScore}%; policy requires at least ${floor}%`,
        );
      }
    }
  }
  return violations;
}
