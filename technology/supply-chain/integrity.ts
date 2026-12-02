// Supply chain findings that can be read from a lockfile (spec §15.7): where each package
// was resolved from, whether its content is pinned, and whether it runs code on install.
// Provenance and signatures are not verified here, and the report says so: nothing is
// presented as verified that was not.
import type { TechnologyIdentity } from '../../core/contracts/index.ts';
import type { RepositoryInventory } from '../inventory/inventory.ts';

export interface SupplyChainPolicy {
  /** Registry hosts packages may be resolved from. Empty: any host. */
  approvedRegistries: string[];
  /** Name prefixes of private packages, which must never come from a public registry. */
  privateScopes: string[];
  /** Hosts that are public registries. */
  publicRegistries: string[];
  requireIntegrity: boolean;
}

export type SupplyChainFindingCode =
  | 'unapproved-registry'
  | 'private-from-public'
  | 'missing-integrity'
  | 'install-script'
  | 'not-pinned';

export interface SupplyChainFinding {
  code: SupplyChainFindingCode;
  /** `violation` breaks policy; `notice` is something a reviewer should know. */
  level: 'violation' | 'notice';
  purl?: string;
  message: string;
}

export const DEFAULT_PUBLIC_REGISTRIES = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'repo.maven.apache.org',
];

const isPrivate = (identity: TechnologyIdentity, scopes: string[]) =>
  scopes.some((scope) => identity.name === scope || identity.name.startsWith(scope));

export function supplyChainFindings(
  inventory: RepositoryInventory,
  policy: SupplyChainPolicy,
): SupplyChainFinding[] {
  const findings: SupplyChainFinding[] = [];
  for (const ecosystem of inventory.ecosystems) {
    if (ecosystem.coverage !== 'resolved')
      findings.push({
        code: 'not-pinned',
        level: 'violation',
        message: `${ecosystem.ecosystem}: no lockfile, so what would be installed is not pinned and cannot be checked`,
      });
  }
  for (const identity of inventory.packages) {
    if (identity.registry) {
      if (isPrivate(identity, policy.privateScopes) && policy.publicRegistries.includes(identity.registry))
        findings.push({
          code: 'private-from-public',
          level: 'violation',
          purl: identity.purl,
          message: `${identity.name} is a private package resolved from the public registry ${identity.registry}`,
        });
      else if (policy.approvedRegistries.length > 0 && !policy.approvedRegistries.includes(identity.registry))
        findings.push({
          code: 'unapproved-registry',
          level: 'violation',
          purl: identity.purl,
          message: `${identity.name}@${identity.version} was resolved from ${identity.registry}, which is not an approved registry`,
        });
    }
    if (!identity.integrityHash)
      findings.push({
        code: 'missing-integrity',
        level: policy.requireIntegrity ? 'violation' : 'notice',
        purl: identity.purl,
        message: `${identity.name}@${identity.version} has no integrity hash in the lockfile`,
      });
    if (identity.installScript)
      findings.push({
        code: 'install-script',
        level: 'notice',
        purl: identity.purl,
        message: `${identity.name}@${identity.version} runs a script when it is installed`,
      });
  }
  return findings.sort((a, b) => `${a.code}${a.purl ?? ''}`.localeCompare(`${b.code}${b.purl ?? ''}`));
}

/** What this report verified and what it did not. Always part of the answer. */
export const SUPPLY_CHAIN_SCOPE = {
  verified: ['registry of origin', 'integrity hash present in the lockfile', 'install scripts declared'],
  notVerified: [
    'that the artifact matches its integrity hash (nothing is downloaded)',
    'signatures and build provenance (no source is configured)',
    'licenses of transitive dependencies',
  ],
} as const;
