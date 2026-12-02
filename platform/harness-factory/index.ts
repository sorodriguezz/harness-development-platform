// What a task is asked to do, as a surface hands it in: the same parser the use cases apply.
export { parseSpecification, type TaskSpecification } from '../../engineering/specifications/index.ts';
export { type CreateHarnessOptions, createHarness } from './create-harness.ts';
export { type CreateTaskInput, Harness, type InferInput, type RepositoryAccess } from './harness.ts';
export { type AdvisoryStatement, type PlanUpgradeInput, parseAdvisoryStatement } from './lifecycle.ts';
export { type PackageSpec, parsePackageSpec } from './technology.ts';
