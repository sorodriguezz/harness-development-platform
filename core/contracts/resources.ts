// Resource governance contracts (spec §13.4).
import type { Id } from './task.ts';

/**
 * Normalized token usage. Semantics used by HDP (documented, single definition):
 *   totalInputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens
 *   totalTokens      = totalInputTokens + outputTokens
 * `reasoningTokens` is a breakdown of `outputTokens` and is never added again.
 * Cached input still counts against the gross budget.
 */
export interface NormalizedTokenUsage {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalInputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  totalTokens: number;
  source: 'provider' | 'local-runtime' | 'estimated';
  precision: 'reported' | 'estimated' | 'unavailable';
}

export interface ResourceUsage {
  tokens: NormalizedTokenUsage;
  modelCalls: number;
  toolCalls: number;
  wallTimeMs: number;
  estimatedCostUsd?: number;
  billedCostUsd?: number;
}

export type ReservationStatus = 'reserved' | 'settled' | 'released' | 'uncertain';

/** Phase a token is spent in. One axis of harness-tax attribution (spec §22.5). */
export const PHASES = [
  'classification',
  'resolution',
  'coordination',
  'review',
  'context-management',
  'finalization',
] as const;
export type Phase = (typeof PHASES)[number];

export type GovernanceMode = 'strict' | 'monitored';

export interface InferenceReservation {
  id: Id;
  taskId: Id;
  agentId: Id;
  phase: Phase;
  estimatedInputTokens: number;
  maxOutputTokens: number;
  reservedTokens: number;
  status: ReservationStatus;
}

export type BudgetScopeKind = 'task' | 'workspace' | 'user' | 'phase' | 'agent';
export type BudgetStatus = 'open' | 'blocked' | 'closed';

export interface BudgetState {
  id: Id;
  scopeKind: BudgetScopeKind;
  scopeRef: string;
  status: BudgetStatus;
  blockedReason?: string;
  /** Currently authorized limit. */
  maxTokens: number;
  /** Ceiling up to which the limit may be raised without a new authorization. */
  ceilingTokens: number;
  maxModelCalls?: number;
  finalizationReservePercent: number;
  /** Tokens confirmed by settlement. */
  consumedTokens: number;
  /** Tokens retained for reservations whose real usage is unknown. */
  uncertainTokens: number;
  /** Tokens held by in-flight reservations. */
  reservedTokens: number;
  availableTokens: number;
  /** Tokens available to phases other than finalization. */
  availableBeforeFinalizationTokens: number;
  modelCalls: number;
}

export function emptyUsage(source: NormalizedTokenUsage['source'] = 'estimated'): NormalizedTokenUsage {
  return {
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    source,
    precision: source === 'estimated' ? 'estimated' : 'reported',
  };
}

/** Builds a usage record enforcing the documented totals, so mappers cannot double count. */
export function normalizeUsage(parts: {
  uncachedInputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  reasoningTokens?: number;
  source: NormalizedTokenUsage['source'];
  precision: NormalizedTokenUsage['precision'];
}): NormalizedTokenUsage {
  const cacheReadTokens = parts.cacheReadTokens ?? 0;
  const cacheWriteTokens = parts.cacheWriteTokens ?? 0;
  const totalInputTokens = parts.uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
  const usage: NormalizedTokenUsage = {
    uncachedInputTokens: parts.uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalInputTokens,
    outputTokens: parts.outputTokens,
    totalTokens: totalInputTokens + parts.outputTokens,
    source: parts.source,
    precision: parts.precision,
  };
  if (parts.reasoningTokens !== undefined) usage.reasoningTokens = parts.reasoningTokens;
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value === 'number' && (!Number.isInteger(value) || value < 0)) {
      throw new RangeError(`token usage field ${key} must be a non-negative integer, got ${value}`);
    }
  }
  return usage;
}

/** Rough token count for sizing text when no tokenizer applies. Conservative on purpose. */
export function approximateTokens(text: string, charsPerToken = 3): number {
  return Math.ceil(text.length / charsPerToken);
}
