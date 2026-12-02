// Which scenarios an experiment is decided on (spec §18.3: holdout, versioned datasets and
// seeds). The split depends only on the scenarios and the seed, is made when the experiment
// is registered and does not move afterwards: what a candidate was tuned on while looking at
// the development part can never be what it is judged by.
import { createHash } from 'node:crypto';
import { type Digest, digestOfValue, HdpError } from '../../core/contracts/index.ts';

export interface ExperimentDataset {
  digest: Digest;
  seed: string;
  development: string[];
  holdout: string[];
}

export function splitScenarios(
  scenarios: readonly string[],
  options: { seed: string; holdoutRatio: number; minHoldout: number },
): ExperimentDataset {
  const ordered = [...new Set(scenarios)].sort(
    (a, b) => rank(options.seed, a).localeCompare(rank(options.seed, b)) || a.localeCompare(b),
  );
  if (ordered.length < options.minHoldout)
    throw new HdpError(
      'conflict',
      `not enough scenarios to decide an experiment on: ${ordered.length} found, ${options.minHoldout} needed`,
      { suggestedAction: 'run tasks where learning is allowed, then `hdp learning collect`' },
    );
  const size = Math.min(
    ordered.length,
    Math.max(options.minHoldout, Math.round(ordered.length * options.holdoutRatio)),
  );
  const holdout = ordered.slice(0, size);
  const development = ordered.slice(size);
  return {
    digest: digestOfValue({ seed: options.seed, holdout, development }),
    seed: options.seed,
    development,
    holdout,
  };
}

const rank = (seed: string, key: string) => createHash('sha256').update(`${seed}\n${key}`).digest('hex');
