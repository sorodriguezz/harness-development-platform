// What a task is asked to do, as a surface hands it in: the same parser the use cases apply.
export { parseSpecification, type TaskSpecification } from '../../engineering/specifications/index.ts';
export { type CreateHarnessOptions, createHarness } from './create-harness.ts';
export { type GuardVerdict, guardShellCommand } from './guard.ts';
export { type CreateTaskInput, Harness, type InferInput, type RepositoryAccess } from './harness.ts';
export {
  type FileChange,
  INTEGRATION_AGENTS,
  type IntegrationAgent,
  type IntegrationResult,
  type IntegrationStatus,
  type SetupResult,
} from './integrations.ts';
export { type AdvisoryStatement, type PlanUpgradeInput, parseAdvisoryStatement } from './lifecycle.ts';
export { PROFILES, type Profile, type RequestOptions } from './managed.ts';
export {
  SESSION_INSTRUCTIONS,
  SESSION_TOOLS,
  type SessionActor,
  type SessionTool,
  summarizeVerification,
} from './session.ts';
export { type PackageSpec, parsePackageSpec } from './technology.ts';
