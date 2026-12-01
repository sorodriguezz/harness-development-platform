// Inference contracts and the model provider SPI (spec §13.4, §13.5).
import type { GovernanceMode, Phase, ResourceUsage } from './resources.ts';
import type { Id } from './task.ts';

export interface InferenceRequest {
  taskId: Id;
  agentId: Id;
  phase: Phase;
  system?: string;
  prompt: string;
  maxOutputTokens: number;
  /** Provider id; defaults to the configured default adapter. */
  provider?: string;
  model?: string;
  repositoryId?: Id;
  /** Logical key so a retried request never reserves or settles twice. */
  idempotencyKey?: string;
  timeoutMs?: number;
}

export interface ProviderRequest {
  system?: string;
  prompt: string;
  maxOutputTokens: number;
  model?: string;
  timeoutMs: number;
}

export interface ProviderResponse {
  text: string;
  model: string;
  usage: ResourceUsage;
  /** Provider usage payload exactly as reported, kept for audit and re-mapping. */
  rawUsage: unknown;
  mapperVersion: string;
}

export type CapabilityLevel = 'full' | 'partial' | 'none';

/**
 * Capability handshake of an adapter (spec §13.5). An adapter declares only what it can
 * demonstrably do; `strict` governance requires every strict-relevant capability at `full`.
 */
export interface AdapterCapabilities {
  usageReporting: CapabilityLevel;
  /** Every model inference is individually admitted by HDP before it starts. */
  preInferenceControl: CapabilityLevel;
  outputLimit: CapabilityLevel;
  contextControl: CapabilityLevel;
  cancellation: CapabilityLevel;
  toolInterception: CapabilityLevel;
  sandboxCompatibility: CapabilityLevel;
  providerStateManagement: CapabilityLevel;
  tokenCounting: 'exact' | 'estimated';
  /** Input tokens the adapter adds on its own to every call (measured, not guessed). */
  fixedOverheadTokens: number;
  notes: string[];
}

export const STRICT_REQUIRED_CAPABILITIES = [
  'usageReporting',
  'preInferenceControl',
  'outputLimit',
  'contextControl',
  'cancellation',
] as const satisfies readonly (keyof AdapterCapabilities)[];

export interface ModelProvider {
  readonly id: string;
  capabilities(): AdapterCapabilities;
  /** Exact input token count when the provider can supply it. */
  countInputTokens?(request: ProviderRequest): number;
  invoke(request: ProviderRequest, signal: AbortSignal): Promise<ProviderResponse>;
}

export interface InferenceResult {
  reservationId: Id;
  provider: string;
  model: string;
  mode: GovernanceMode;
  text: string;
  usage: ResourceUsage;
  /** True when real usage exceeded what had been reserved. */
  overrun: boolean;
}
