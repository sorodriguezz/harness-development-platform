// Tool Output Gateway (spec §10.6). The model gets a compact view under a token limit; the
// complete result is kept as an artifact and is what any policy decision must read. Nothing
// is dropped silently: the view says what it left out and where the rest is.
import { type ArtifactStore, approximateTokens, type CompactResult } from '../../core/contracts/index.ts';

export interface CompactOptions {
  maxInlineTokens: number;
  /** Keep only these fields of every object in the result (field selection). */
  fields?: string[];
}

const size = (value: unknown) =>
  approximateTokens(typeof value === 'string' ? value : (JSON.stringify(value) ?? ''));

function select(value: unknown, fields: string[]): unknown {
  if (Array.isArray(value)) return value.map((item) => select(item, fields));
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value as Record<string, unknown>);
  const hasSelected = entries.some(([key]) => fields.includes(key));
  return Object.fromEntries(
    entries
      // An object that carries selected fields keeps only those; a container is walked.
      .filter(([key, item]) =>
        hasSelected ? fields.includes(key) : typeof item === 'object' && item !== null,
      )
      .map(([key, item]) => [key, fields.includes(key) ? item : select(item, fields)]),
  );
}

/**
 * Shrinks a value until it fits: the longest array or string is halved, repeatedly. Counts
 * and scalar fields survive, so "200 findings, 5 shown" stays visible in the view.
 */
function shrink(value: unknown, maxTokens: number, omitted: Record<string, number>): unknown {
  let current = structuredClone(value);
  for (let round = 0; round < 64 && size(current) > maxTokens; round += 1) {
    let target:
      | {
          holder: Record<string, unknown> | unknown[] | null;
          key: string | number;
          path: string;
          weight: number;
        }
      | undefined;
    const visit = (
      node: unknown,
      holder: Record<string, unknown> | unknown[] | null,
      key: string | number,
      path: string,
    ) => {
      if (Array.isArray(node)) {
        const weight = size(node);
        if (node.length > 1 && (!target || weight > target.weight)) target = { holder, key, path, weight };
        node.forEach((item, index) => {
          visit(item, node, index, `${path}[${index}]`);
        });
      } else if (typeof node === 'string') {
        const weight = size(node);
        if (node.length > 200 && (!target || weight > target.weight)) target = { holder, key, path, weight };
      } else if (typeof node === 'object' && node !== null) {
        for (const [name, item] of Object.entries(node))
          visit(item, node as Record<string, unknown>, name, `${path}.${name}`);
      }
    };
    visit(current, null, '', '$');
    if (!target) break;
    const { holder, key, path } = target;
    const node = holder === null ? current : (holder as Record<string | number, unknown>)[key];
    let replacement: unknown;
    if (Array.isArray(node)) {
      const keep = Math.max(1, Math.floor(node.length / 2));
      omitted[path] = (omitted[path] ?? 0) + node.length - keep;
      replacement = node.slice(0, keep);
    } else {
      const text = node as string;
      const keep = Math.max(100, Math.floor(text.length / 2));
      omitted[path] = (omitted[path] ?? 0) + text.length - keep;
      // Both ends: a report usually opens with what ran and closes with the verdict.
      replacement = `${text.slice(0, Math.ceil(keep * 0.6))}\n…\n${text.slice(text.length - Math.floor(keep * 0.4))}`;
    }
    if (holder === null) current = replacement;
    else (holder as Record<string | number, unknown>)[key] = replacement;
  }
  return current;
}

export function compactOutput(
  output: unknown,
  artifacts: ArtifactStore,
  options: CompactOptions,
): CompactResult {
  const raw = typeof output === 'string' ? output : JSON.stringify(output ?? null);
  const artifact = artifacts.put(raw, typeof output === 'string' ? 'text/plain' : 'application/json');
  const omitted: Record<string, number> = {};
  const selected = options.fields?.length ? select(output, options.fields) : output;
  const view = shrink(selected, options.maxInlineTokens, omitted);
  const truncated = Object.keys(omitted).length > 0 || selected !== output;
  return { view, artifact, bytes: Buffer.byteLength(raw), truncated, omitted, estimatedTokens: size(view) };
}
