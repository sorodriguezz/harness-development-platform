export { ABLATIONS, type Ablation } from './ablations.ts';
export { type ExperimentDataset, splitScenarios } from './dataset.ts';
export { compareArms, decideExperiment, type ExperimentDecisionOptions, summarizeArm } from './decision.ts';
export {
  COMPONENTS,
  type Component,
  type ExperimentManifest,
  mergePatch,
  parseExperiment,
  patchProblems,
  touchedPaths,
} from './manifest.ts';
export { bootstrapMeanInterval, mean, percentile, seededRandom, wilson } from './statistics.ts';
export { ExperimentStore } from './store.ts';
