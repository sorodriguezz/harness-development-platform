// Context Compiler (spec §14.2). It builds the request as an artifact: deduplicate, order
// for a stable prefix, count, fit to the budget. Protected content (constitution excerpt,
// task contract, invariants, acceptance criteria) is never dropped or summarized: if it does
// not fit, the inference is blocked instead of going ahead without its constraints.
import {
  type ContextBundle,
  type ContextItem,
  type ContextKind,
  digestOfValue,
  HdpError,
  type Id,
} from '../core/contracts/index.ts';

/** Order of the sections of a request. Stable, so the protected prefix can be cached. */
const SECTION_ORDER: ContextKind[] = [
  'policy',
  'requirement',
  'skill',
  'contract',
  'repository-map',
  'documentation',
  'source-code',
  'memory',
  'checkpoint',
  'tool-result',
];
/** Kinds that form the stable prefix sent as system instructions. */
const PREFIX_KINDS = new Set<ContextKind>(['policy', 'requirement', 'skill']);

export interface CompileInput {
  taskId: Id;
  items: ContextItem[];
  /** Input tokens available for context in this inference. */
  tokenBudget: number;
  /** Counts tokens the way the provider will. Defaults to the estimate carried by each item. */
  count?: (text: string) => number;
}

export function compileContext(input: CompileInput): ContextBundle {
  const count = (item: ContextItem) => (input.count ? input.count(item.content) : item.estimatedTokens);

  // 1. Exact deduplication: the same content is sent once, whatever its origin.
  // Which copy survives must not depend on input order: protected first, then relevance, id.
  const seen = new Set<string>();
  const canonical = [...input.items].sort(
    (a, b) =>
      Number(b.protected) - Number(a.protected) || b.relevance - a.relevance || a.id.localeCompare(b.id),
  );
  const unique = canonical.filter((item) => {
    if (seen.has(item.contentHash)) return false;
    seen.add(item.contentHash);
    return true;
  });

  // 2. Protected content must fit as a whole.
  const protectedItems = unique.filter((item) => item.protected);
  const protectedTokens = protectedItems.reduce((sum, item) => sum + count(item), 0);
  if (protectedTokens > input.tokenBudget) {
    throw new HdpError(
      'budget-exhausted',
      `protected context needs ${protectedTokens} tokens but only ${input.tokenBudget} are available; ` +
        'split the task or raise its budget — protected instructions are never dropped',
      { protectedTokens, tokenBudget: input.tokenBudget },
    );
  }

  // 3. Fill what is left with the most relevant items; report what did not fit.
  const optional = unique
    .filter((item) => !item.protected)
    .sort((a, b) => b.relevance - a.relevance || count(a) - count(b) || a.id.localeCompare(b.id));
  const selected = [...protectedItems];
  const dropped: ContextBundle['dropped'] = [];
  let used = protectedTokens;
  for (const item of optional) {
    const tokens = count(item);
    if (used + tokens <= input.tokenBudget) {
      selected.push(item);
      used += tokens;
    } else {
      dropped.push({
        id: item.id,
        kind: item.kind,
        estimatedTokens: tokens,
        ...(item.repositoryId ? { repositoryId: item.repositoryId } : {}),
      });
    }
  }

  // 4. Deterministic order: sections in a fixed order, items by id inside each one. Nothing
  // random or time-dependent goes into the prefix.
  const ordered = selected.sort(
    (a, b) => SECTION_ORDER.indexOf(a.kind) - SECTION_ORDER.indexOf(b.kind) || a.id.localeCompare(b.id),
  );
  const render = (items: ContextItem[]) =>
    items.map((item) => `## ${item.title}\n${item.content}`).join('\n\n');
  const prefix = ordered.filter((item) => PREFIX_KINDS.has(item.kind));
  const rest = ordered.filter((item) => !PREFIX_KINDS.has(item.kind));

  return {
    taskId: input.taskId,
    items: ordered,
    dropped,
    tokenBudget: input.tokenBudget,
    estimatedTokens: used,
    contextVersion: digestOfValue(ordered.map((item) => [item.id, item.contentHash])),
    prefixHash: digestOfValue(prefix.map((item) => item.contentHash)),
    system: render(prefix),
    body: render(rest),
  };
}

export interface ContextProfile {
  estimatedTokens: number;
  tokenBudget: number;
  byKind: { kind: ContextKind; items: number; tokens: number }[];
  byRepository: { repositoryId: string; items: number; tokens: number }[];
  protectedTokens: number;
  droppedItems: number;
  droppedTokens: number;
}

/** Where the tokens of a bundle go: one attribution axis by kind, another by repository. */
export function profileContext(bundle: ContextBundle): ContextProfile {
  const group = <K extends string>(key: (item: ContextItem) => K | undefined) => {
    const totals = new Map<K, { items: number; tokens: number }>();
    for (const item of bundle.items) {
      const id = key(item);
      if (id === undefined) continue;
      const entry = totals.get(id) ?? { items: 0, tokens: 0 };
      entry.items += 1;
      entry.tokens += item.estimatedTokens;
      totals.set(id, entry);
    }
    return [...totals.entries()].sort((a, b) => b[1].tokens - a[1].tokens);
  };
  return {
    estimatedTokens: bundle.estimatedTokens,
    tokenBudget: bundle.tokenBudget,
    byKind: group((item) => item.kind).map(([kind, value]) => ({ kind, ...value })),
    byRepository: group((item) => item.repositoryId).map(([repositoryId, value]) => ({
      repositoryId,
      ...value,
    })),
    protectedTokens: bundle.items
      .filter((item) => item.protected)
      .reduce((sum, item) => sum + item.estimatedTokens, 0),
    droppedItems: bundle.dropped.length,
    droppedTokens: bundle.dropped.reduce((sum, item) => sum + item.estimatedTokens, 0),
  };
}

/** What changed between two bundles of the same task: the delta a stateful session needs. */
export function contextDelta(previous: ContextBundle | undefined, next: ContextBundle) {
  const before = new Map((previous?.items ?? []).map((item) => [item.id, item.contentHash]));
  const added = next.items.filter((item) => before.get(item.id) !== item.contentHash);
  const kept = next.items.filter((item) => before.get(item.id) === item.contentHash);
  const nextIds = new Set(next.items.map((item) => item.id));
  return {
    added: added.map((item) => item.id),
    removed: [...before.keys()].filter((id) => !nextIds.has(id)),
    unchanged: kept.map((item) => item.id),
    addedTokens: added.reduce((sum, item) => sum + item.estimatedTokens, 0),
    /** Tokens that a stateless provider receives again although they did not change. */
    repeatedTokens: kept.reduce((sum, item) => sum + item.estimatedTokens, 0),
    prefixStable: !!previous && previous.prefixHash === next.prefixHash,
  };
}
