// Admission by capability handshake (spec §13.5). `strict` is only promised for adapters
// that can actually be controlled; an opaque agent is never activated as if it were strict.
import {
  type AdapterCapabilities,
  type GovernanceMode,
  STRICT_REQUIRED_CAPABILITIES,
} from '../../core/contracts/index.ts';

export interface GovernancePolicy {
  enforcement: GovernanceMode;
  rejectUnobservableAgents: boolean;
  /** Adapters the user accepted in monitored mode while enforcement stays strict. */
  monitoredConsent: string[];
}

export type GovernanceDecision =
  | { admitted: true; mode: GovernanceMode; reason: string; missing: string[] }
  | { admitted: false; reason: string; missing: string[] };

export function missingForStrict(capabilities: AdapterCapabilities): string[] {
  const missing: string[] = STRICT_REQUIRED_CAPABILITIES.filter((name) => capabilities[name] !== 'full');
  if (capabilities.tokenCounting !== 'exact') missing.push('tokenCounting');
  return missing;
}

export function decideGovernance(
  providerId: string,
  capabilities: AdapterCapabilities,
  policy: GovernancePolicy,
): GovernanceDecision {
  const missing = missingForStrict(capabilities);
  if (capabilities.usageReporting === 'none' && policy.rejectUnobservableAgents) {
    return {
      admitted: false,
      reason: `${providerId} reports no usage and unobservable agents are rejected`,
      missing,
    };
  }
  if (missing.length === 0) {
    return { admitted: true, mode: 'strict', reason: 'adapter satisfies every strict capability', missing };
  }
  if (policy.enforcement === 'monitored') {
    return { admitted: true, mode: 'monitored', reason: 'enforcement is monitored', missing };
  }
  if (policy.monitoredConsent.includes(providerId)) {
    return {
      admitted: true,
      mode: 'monitored',
      reason: `explicit consent for ${providerId} in agents.governance.monitoredConsent`,
      missing,
    };
  }
  return {
    admitted: false,
    reason:
      `${providerId} cannot honour strict budgets (missing: ${missing.join(', ')}). ` +
      `Add it to agents.governance.monitoredConsent to accept monitored mode.`,
    missing,
  };
}
