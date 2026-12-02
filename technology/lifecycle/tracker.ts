// Lifecycle Tracker (spec §15.8). Whether a release line is still supported is a dated fact
// from a source, not something deduced from how old a version looks. A product the source
// does not know, or a line it gives no date for, is `unknown`: never "supported".
import type { LifecycleCycle, LifecycleEvidence, ProductLifecycle } from '../../core/contracts/index.ts';

const parts = (version: string) =>
  version
    .replace(/^v/, '')
    .split(/[.+-]/)
    .filter((part) => part !== '');

/** The release line a version belongs to: the cycle whose components are its longest prefix. */
export function cycleOf(version: string, cycles: readonly LifecycleCycle[]): LifecycleCycle | undefined {
  const wanted = parts(version);
  let best: LifecycleCycle | undefined;
  let bestLength = 0;
  for (const cycle of cycles) {
    const prefix = parts(cycle.cycle);
    if (prefix.length === 0 || prefix.length > wanted.length || prefix.length <= bestLength) continue;
    if (prefix.every((part, index) => part === wanted[index])) {
      best = cycle;
      bestLength = prefix.length;
    }
  }
  return best;
}

const passed = (date: string | boolean | undefined, now: Date): boolean | undefined => {
  if (date === undefined) return undefined;
  if (typeof date === 'boolean') return date;
  const time = Date.parse(date);
  return Number.isNaN(time) ? undefined : time <= now.getTime();
};

export function evaluateLifecycle(input: {
  product: string;
  version: string;
  lifecycle: ProductLifecycle | undefined;
  now: Date;
  source: string;
  retrievedAt?: string;
}): LifecycleEvidence {
  const { product, version, lifecycle, now, source } = input;
  const base = {
    product,
    version,
    source,
    ...(input.retrievedAt ? { retrievedAt: input.retrievedAt } : {}),
  };
  if (!lifecycle)
    return { ...base, status: 'unknown', detail: `${source} has no lifecycle data for ${product}` };
  const cycle = cycleOf(version, lifecycle.cycles);
  if (!cycle)
    return {
      ...base,
      status: 'unknown',
      detail: `${version} belongs to no release line ${source} knows for ${product}`,
    };
  const endOfLife = typeof cycle.endOfLife === 'string' ? { endOfLife: cycle.endOfLife } : {};
  const ended = passed(cycle.endOfLife, now);
  if (ended === true)
    return {
      ...base,
      ...endOfLife,
      cycle: cycle.cycle,
      status: 'end-of-life',
      detail:
        typeof cycle.endOfLife === 'string'
          ? `${product} ${cycle.cycle} reached end of life on ${cycle.endOfLife}`
          : `${product} ${cycle.cycle} is past end of life`,
    };
  if (ended === undefined)
    return {
      ...base,
      cycle: cycle.cycle,
      status: 'unknown',
      detail: `${source} gives no end-of-life date for ${product} ${cycle.cycle}`,
    };
  if (passed(cycle.activeSupportEnds, now) === true)
    return {
      ...base,
      ...endOfLife,
      cycle: cycle.cycle,
      status: 'security-only',
      detail: `${product} ${cycle.cycle} receives security fixes only${typeof cycle.endOfLife === 'string' ? ` until ${cycle.endOfLife}` : ''}`,
    };
  return {
    ...base,
    ...endOfLife,
    cycle: cycle.cycle,
    status: 'supported',
    detail: `${product} ${cycle.cycle} is supported${typeof cycle.endOfLife === 'string' ? ` until ${cycle.endOfLife}` : ''}`,
  };
}

/** Days left before a supported line ends, for reports. Negative when it already ended. */
export function daysUntilEndOfLife(evidence: LifecycleEvidence, now: Date): number | undefined {
  if (!evidence.endOfLife) return undefined;
  const time = Date.parse(evidence.endOfLife);
  return Number.isNaN(time) ? undefined : Math.floor((time - now.getTime()) / 86_400_000);
}
