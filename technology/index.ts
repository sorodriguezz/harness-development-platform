export {
  AdmissionController,
  type AdmissionRequest,
  securityStatusOf,
} from './dependency-admission/controller.ts';
export { AdmissionGate } from './dependency-admission/gate.ts';
export {
  type DocumentationRequest,
  type DocumentationResult,
  readInstalled,
  resolveDocumentation,
} from './documentation/resolver.ts';
export { type GatewayOptions, SourceGateway, type TechnologyMode } from './freshness/gateway.ts';
export {
  dependencyManifests,
  diffInventories,
  isResolved,
  purlOf,
  type RepositoryInventory,
  readInventory,
} from './inventory/inventory.ts';
export { cycleOf, daysUntilEndOfLife, evaluateLifecycle } from './lifecycle/tracker.ts';
export { generateSbom, SBOM_SPEC_VERSION, type Sbom, type SbomSubject } from './sbom/sbom.ts';
export {
  type Exposure,
  type GraphEntry,
  type InternalEdge,
  type PackageUse,
  SharedDependencyGraph,
  type SharedPackage,
} from './shared-graph/graph.ts';
export { type ExceptionState, ExceptionStore } from './supply-chain/exceptions.ts';
export {
  DEFAULT_PUBLIC_REGISTRIES,
  SUPPLY_CHAIN_SCOPE,
  type SupplyChainFinding,
  type SupplyChainPolicy,
  supplyChainFindings,
} from './supply-chain/integrity.ts';
export {
  type PackageEvidence,
  sortFindings,
  type UpgradeFinding,
  type UpgradeReason,
  upgradeFinding,
} from './upgrades/planner.ts';
export {
  applyRecipe,
  parseRecipe,
  type Recipe,
  type RecipeResult,
  recipePaths,
} from './upgrades/recipe.ts';
export {
  type Recommendation,
  recommendVersion,
  type SelectionPolicy,
  type VersionCandidate,
} from './versions/resolver.ts';
export { changeKind, compareVersions, isPrerelease, parseVersion, satisfies } from './versions/semver.ts';
