import { createHash } from 'node:crypto';
import type { Digest } from './task.ts';

/** JSON with object keys sorted recursively, so equal values always hash equally. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

export function digestOf(content: string | Uint8Array): Digest {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

export function digestOfValue(value: unknown): Digest {
  return digestOf(canonicalJson(value));
}

/** Digest of the canonical empty system graph, used until a graph exists (MVP 3). */
export const EMPTY_GRAPH_HASH: Digest = digestOfValue({ nodes: [], edges: [] });
