// Statistics an experiment reports (spec §18.3, §22.1): rates with their uncertainty,
// medians and tails, and an interval for a paired difference. Everything is deterministic:
// the resampling draws from a generator seeded by the experiment, so that the same
// measurements always give the same interval.
import { createHash } from 'node:crypto';

const round = (value: number, digits = 3) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

/** 95% Wilson score interval for a proportion. With few observations it is wide, as it should be. */
export function wilson(successes: number, total: number): [number, number] {
  if (total === 0) return [0, 1];
  const z = 1.96;
  const p = successes / total;
  const denominator = 1 + (z * z) / total;
  const centre = (p + (z * z) / (2 * total)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / denominator;
  const clamp = (value: number) => round(Math.min(1, Math.max(0, value)));
  return [clamp(centre - margin), clamp(centre + margin)];
}

export const mean = (values: readonly number[]): number =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

/** Nearest-rank percentile: the value at or below which `p` of the observations fall. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? 0;
}

/** A generator of numbers in [0, 1) that depends only on the seed. */
export function seededRandom(seed: string): () => number {
  let state = createHash('sha256').update(seed).digest().readUInt32LE(0);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * 95% percentile-bootstrap interval for the mean of paired differences. With one pair there
 * is nothing to resample: the caller reports the difference without an interval.
 */
export function bootstrapMeanInterval(
  differences: readonly number[],
  seed: string,
  resamples = 2_000,
): [number, number] {
  if (differences.length === 0) return [0, 0];
  const random = seededRandom(seed);
  const means: number[] = [];
  for (let sample = 0; sample < resamples; sample += 1) {
    let sum = 0;
    for (let draw = 0; draw < differences.length; draw += 1)
      sum += differences[Math.floor(random() * differences.length)] ?? 0;
    means.push(sum / differences.length);
  }
  return [round(percentile(means, 2.5), 1), round(percentile(means, 97.5), 1)];
}
